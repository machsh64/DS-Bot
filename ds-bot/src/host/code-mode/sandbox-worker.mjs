import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core'
import variant from '@jitl/quickjs-ng-wasmfile-release-sync'
import {
  DEFAULT_HEAP_BYTES,
  DEFAULT_MAX_PENDING_CALLS,
  DEFAULT_STACK_BYTES,
  IMAGE_DATA_PLACEHOLDER,
  MAX_HEADER_BYTES,
  MAX_INFLIGHT_INPUT_BYTES,
  MAX_SLOTS_BYTES,
  MAX_TIMER_DELAY_MS,
  MAX_TIMERS,
  PROTOCOL_VERSION,
  WIRE_INFLIGHT_WINDOW,
  createFrameReader,
  encodeFrame,
  liftStringSlots,
  omitImageData,
} from './protocol.js'
import { readMemoryAfterGrowth } from './quickjs-memory.js'
import { GUEST_WEB_API_NAMES, GUEST_WEB_APIS_SOURCE } from './guest-web-apis.js'

const BASE64_PATTERN = /^[A-Za-z0-9+/=\s]+$/
const DATA_IMAGE_URI_PATTERN = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/
const URL_PATTERN = /^(?:https?|file):\/\//
const TAINT_SENTINEL = '\u0000__DS_TAINT__\u0000'
const DEFAULT_DRY_RUN_TIMEOUT_MS = 500
const DEFAULT_DRY_RUN_HEAP_BYTES = 32 * 1024 * 1024
const DEFAULT_DRY_RUN_MAX_CALLS = DEFAULT_MAX_PENDING_CALLS
const MEM_USED_RE = /^memory used\s+\d+\s+(\d+)/m
const MEM_CHECK_INTERVAL_MS = 10
const MAX_VALUE_BYTES = Math.min(MAX_HEADER_BYTES, MAX_SLOTS_BYTES)
const MAX_TRUNCATED_RETURN_PREVIEW_BYTES = 256 * 1024
// Reading an error after the script failed: enough for any real error, and an end for one
// whose getters never return or keep allocating.
const ERROR_READ_MS = 1000
const ERROR_READ_HEAP_BYTES = 16 * 1024 * 1024

function readMemoryUsedBytes(rt) {
  try {
    const dump = rt.dumpMemoryUsage()
    const m = MEM_USED_RE.exec(dump)
    return m ? Number(m[1]) : 0
  } catch {
    return 0
  }
}

function measureSlotBuffersBytes(buffers) {
  let total = 0
  for (let i = 0; i < buffers.length; i++) total += buffers[i].length
  return total
}

function encodeCheckedFrame(header, buffers = []) {
  const slotBytes = measureSlotBuffersBytes(buffers)
  if (slotBytes > MAX_SLOTS_BYTES) {
    throw new RangeError(`Frame slot payload (${slotBytes} bytes) exceeds IPC limit (${MAX_SLOTS_BYTES} bytes)`)
  }
  return encodeFrame(header, buffers)
}

function writeEncodedParts(parts) {
  if (parts.length <= 2) {
    process.stdout.write(Buffer.concat(parts))
    return
  }
  for (let i = 0; i < parts.length; i++) {
    process.stdout.write(parts[i])
  }
}

function frameFitsLimits(header, buffers = []) {
  const slotsBytes = measureSlotBuffersBytes(buffers)
  if (slotsBytes > MAX_SLOTS_BYTES) return { fits: false, headerBytes: 0, slotsBytes }
  const headerBytes = Buffer.byteLength(JSON.stringify(header), 'utf8')
  return { fits: headerBytes > 0 && headerBytes <= MAX_HEADER_BYTES, headerBytes, slotsBytes }
}

function truncateUtf8ForFrame(str, maxBytes, suffix) {
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  if (maxBytes <= suffixBytes) return suffix.slice(0, Math.max(0, maxBytes))
  const buf = Buffer.from(str, 'utf8')
  const keep = maxBytes - suffixBytes
  if (buf.length <= keep) return str
  let end = keep
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  return buf.subarray(0, end).toString('utf8') + suffix
}

function writeFrame(header, buffers = []) {
  writeEncodedParts(encodeCheckedFrame(header, buffers))
}

function writeErrorFrame(error, queuedCallsCount = 0) {
  const extra = Number.isInteger(queuedCallsCount) && queuedCallsCount > 0 ? { queuedCalls: queuedCallsCount } : {}
  try {
    writeFrame({ type: 'error', error, ...extra })
  } catch {
    const rawMsg = typeof error?.message === 'string' ? error.message : String(error?.message ?? 'Unknown sandbox error')
    const compact = {
      origin: typeof error?.origin === 'string' ? error.origin : 'runtime',
      message: rawMsg.length > 65536 ? `${rawMsg.slice(0, 65536)}…` : rawMsg,
    }
    if (error?.position && Number.isFinite(error.position.line) && Number.isFinite(error.position.column)) {
      compact.position = { line: error.position.line, column: error.position.column }
    }
    if (error?.settled && typeof error.settled === 'object') {
      const label = typeof error.settled.label === 'string' ? error.settled.label.slice(0, 256) : ''
      if (label && Number.isInteger(error.settled.ordinal)) {
        compact.settled = { label, ordinal: error.settled.ordinal }
      }
    }
    if (typeof error?.toolUseId === 'string' && error.toolUseId.length > 0 && error.toolUseId.length <= 256) {
      compact.toolUseId = error.toolUseId
    }
    if (Number.isFinite(error?.heldElsewhere) && error.heldElsewhere > 0) compact.heldElsewhere = error.heldElsewhere
    writeFrame({ type: 'error', error: compact, ...extra })
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parsePositionFromStack(stack, scriptOrigin) {
  if (typeof stack !== 'string' || !stack) return undefined
  const pattern = new RegExp(`(?:\\(|\\bat\\s+)${escapeRegExp(scriptOrigin)}:(\\d+)(?::(\\d+))?\\)?`)
  const lines = stack.split('\n')
  let fallback
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const m = pattern.exec(line)
    // QuickJS only tracks the lines of calls and throws. Line 1 is the wrapper: no line is known.
    if (!m || Number(m[1]) === 1) continue
    const pos = {
      line: Number(m[1]) - 1,
      column: m[2] ? Number(m[2]) : 1,
    }
    if (!line.includes('at <eval>')) return pos
    if (!fallback) fallback = pos
  }
  return fallback
}

function validateAndNormalizeImage(value) {
  const errMsg = 'image() requires the image block a tool returned, { type: "image", source: { type: "base64", mediaType, data } } or a data:image/...;base64,... URI'

  if (typeof value === 'string') {
    const m = DATA_IMAGE_URI_PATTERN.exec(value)
    if (!m) return { error: `${errMsg}; URLs, file paths, and bare base64 strings are not accepted` }
    const mediaType = m[1].toLowerCase()
    const compact = m[2].replace(/\s+/g, '')
    if (compact.length === 0 || !BASE64_PATTERN.test(compact)) {
      return { error: `${errMsg}; invalid base64 payload in data URI` }
    }
    return {
      image: {
        type: 'image',
        source: { type: 'base64', mediaType, data: compact },
      },
    }
  }

  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { error: errMsg }
  }

  if (value.type !== 'image') return { error: errMsg }
  // read_image and MCP tools return a stored image. The host checks that it exists.
  if (typeof value.attachment?.attachmentId === 'string') return { image: { type: 'image', attachment: value.attachment } }
  // The result an MCP tool declares has the bytes in the block itself.
  const source = value.source ?? (typeof value.data === 'string'
    ? { type: 'base64', mediaType: value.mimeType ?? value.mediaType, data: value.data }
    : undefined)
  if (source === undefined || source === null || typeof source !== 'object' || Array.isArray(source)) {
    return { error: `${errMsg}; missing source object` }
  }
  if (source.type !== 'base64') {
    return { error: `${errMsg}; source.type must be "base64"` }
  }
  if (typeof source.mediaType !== 'string' || !/^image\/[a-zA-Z0-9.+-]+$/.test(source.mediaType)) {
    return { error: `${errMsg}; source.mediaType must be a valid image/* MIME type` }
  }
  if (typeof source.data !== 'string' || source.data.length === 0) {
    return { error: `${errMsg}; source.data must be a non-empty base64 string` }
  }
  // Not a test for a leading slash: the base64 of every JPEG starts with one.
  if (source.data === IMAGE_DATA_PLACEHOLDER || URL_PATTERN.test(source.data)) {
    return { error: `${errMsg}; source.data must contain raw base64 image bytes` }
  }
  const compact = source.data.replace(/\s+/g, '')
  if (compact.length === 0 || !BASE64_PATTERN.test(compact)) {
    return { error: `${errMsg}; source.data is not valid base64` }
  }

  return {
    image: {
      type: 'image',
      source: {
        type: 'base64',
        mediaType: source.mediaType.toLowerCase(),
        data: compact,
      },
    },
  }
}

function formatConsoleValue(item) {
  if (typeof item === 'string') return item
  if (item === undefined) return 'undefined'
  try {
    return JSON.stringify(item)
  } catch {
    return String(item)
  }
}

const SAFE_TRACK_FN_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/

// searchTools() over ALL_TOOLS, for scripts and for their dry run: the dry run checks the
// arguments of whichever tool a script picks from the matches, so both must rank alike.
const SEARCH_TOOLS_SOURCE = `  function cmpCodeUnit(a, b) {
    return a < b ? -1 : a > b ? 1 : 0
  }

  function tokenizeSearch(text) {
    const matches = String(text ?? '')
      .toLowerCase()
      .match(/[a-z0-9]+|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g)
    return matches ? matches.filter(Boolean) : []
  }

  function matchesNamespace(entryNs, filter) {
    if (!filter) return true
    const ns = String(filter).trim()
    if (!ns) return true
    return entryNs === ns || entryNs.startsWith(ns + '.')
  }

  function leafOfPath(dotPath) {
    const idx = dotPath.lastIndexOf('.')
    return idx >= 0 ? dotPath.slice(idx + 1) : dotPath
  }

  function scoreEntry(entry, rawQuery, queryTokens) {
    const nameLower = entry.name.toLowerCase()
    const pathLower = entry.path.toLowerCase()
    const leafLower = leafOfPath(pathLower)
    const nsLower = entry.namespace.toLowerCase()
    const descLower = entry.description.toLowerCase()

    let score = 0
    if (nameLower === rawQuery || pathLower === rawQuery) score += 1000
    else if (leafLower === rawQuery) score += 600
    else if (nsLower === rawQuery) score += 400
    else if (nameLower.startsWith(rawQuery) || pathLower.startsWith(rawQuery) || leafLower.startsWith(rawQuery)) score += 300
    else if (nsLower.startsWith(rawQuery)) score += 200
    else if (nameLower.includes(rawQuery) || pathLower.includes(rawQuery)) score += 150
    else if (descLower.includes(rawQuery)) score += 80

    if (queryTokens.length > 0) {
      const idTokens = new Set(tokenizeSearch(entry.name).concat(tokenizeSearch(entry.path)))
      const nsTokens = new Set(tokenizeSearch(entry.namespace))
      const descTokens = new Set(tokenizeSearch(entry.description))
      const idList = Array.from(idTokens)
      const descList = Array.from(descTokens)

      let matched = 0
      for (let i = 0; i < queryTokens.length; i++) {
        const tok = queryTokens[i]
        let ts = 0
        if (idTokens.has(tok)) ts = Math.max(ts, 100)
        else if (idList.some(t => t.startsWith(tok))) ts = Math.max(ts, 70)
        else if (nameLower.includes(tok) || pathLower.includes(tok)) ts = Math.max(ts, 40)

        if (nsTokens.has(tok)) ts = Math.max(ts, 60)
        else if (nsLower.startsWith(tok)) ts = Math.max(ts, 35)

        if (descTokens.has(tok)) ts = Math.max(ts, 25)
        else if (descList.some(t => t.startsWith(tok))) ts = Math.max(ts, 20)
        else if (descLower.includes(tok)) ts = Math.max(ts, 10)

        if (ts > 0) {
          matched++
          score += ts
        }
      }
      if (matched === queryTokens.length) score += 120
    }

    return score
  }

  function searchTools(query, opts) {
    const allTools = ensureDiscovery().allTools
    const options = opts && typeof opts === 'object' ? opts : {}
    const limit = typeof options.limit === 'number' && Number.isFinite(options.limit)
      ? Math.max(0, Math.floor(options.limit))
      : 12
    const nsFilter = options.namespace
    const filtered = []
    for (let i = 0; i < allTools.length; i++) {
      if (matchesNamespace(allTools[i].namespace, nsFilter)) filtered.push(allTools[i])
    }
    const rawQuery = String(query ?? '').trim().toLowerCase()
    if (!rawQuery) {
      filtered.sort((a, b) => cmpCodeUnit(a.path, b.path))
      return {
        matches: filtered.slice(0, limit).map(e => ({
          name: e.name,
          path: e.path,
          namespace: e.namespace,
          description: e.description,
        })),
        total: filtered.length,
      }
    }
    const queryTokens = tokenizeSearch(rawQuery)
    const scored = []
    for (let i = 0; i < filtered.length; i++) {
      const score = scoreEntry(filtered[i], rawQuery, queryTokens)
      if (score > 0) scored.push({ entry: filtered[i], score })
    }
    scored.sort((a, b) => (b.score - a.score) || cmpCodeUnit(a.entry.path, b.entry.path))
    return {
      matches: scored.slice(0, limit).map(s => ({
        name: s.entry.name,
        path: s.entry.path,
        namespace: s.entry.namespace,
        description: s.entry.description,
      })),
      total: scored.length,
    }
  }

  function collectClosest(missing) {
    const seen = new Set()
    const out = []
    for (let i = 0; i < missing.length; i++) {
      const res = searchTools(missing[i], { limit: 3 })
      for (let j = 0; j < res.matches.length; j++) {
        const label = res.matches[j].path || res.matches[j].name
        if (label && !seen.has(label)) {
          seen.add(label)
          out.push(label)
        }
      }
    }
    return out.slice(0, 6)
  }

  function resolveDocsForSelector(sel) {
    const { allTools, toolDocsExact, toolDocsLower } = ensureDiscovery()
    const lower = sel.toLowerCase()
    if (Object.hasOwn(toolDocsExact, sel)) return [toolDocsExact[sel]]
    if (Object.hasOwn(toolDocsLower, lower)) return [toolDocsLower[lower]]

    // Exact path match in ALL_TOOLS -> look up canonical doc by tool name.
    const byExactPath = []
    for (let i = 0; i < allTools.length; i++) {
      const entry = allTools[i]
      if (entry.path === sel || entry.path.toLowerCase() === lower || entry.name.toLowerCase() === lower) {
        const d = toolDocsExact[entry.name]
        if (typeof d === 'string' && d.length > 0) byExactPath.push(d)
      }
    }
    if (byExactPath.length > 0) return byExactPath

    // Namespace expansion (e.g. "mcp.github", "browser", or "mcp") lazily assembled from canonical per-tool docs.
    const byNamespace = []
    for (let i = 0; i < allTools.length; i++) {
      const entry = allTools[i]
      const nsLower = entry.namespace.toLowerCase()
      if (nsLower === lower || (lower === 'mcp' && nsLower.indexOf('mcp.') === 0)) {
        const d = toolDocsExact[entry.name]
        if (typeof d === 'string' && d.length > 0) byNamespace.push(d)
      }
    }
    return byNamespace
  }
`

const LAZY_DISCOVERY_SOURCE = `  const _discObjectKeys = Object.keys
  const _discObjectCreate = Object.create
  const _discObjectFreeze = Object.freeze
  const _discObjectHasOwn = Object.hasOwn
  const _discObjectDefineProperty = Object.defineProperty
  const _discArray = Array
  const _discArrayIsArray = Array.isArray
  const _discString = String
  const _discToLowerCase = String.prototype.toLowerCase
  let _discoveryState = null
  function ensureDiscovery() {
    if (_discoveryState !== null) return _discoveryState
    const raw = bridge.readDiscovery()
    const rawCatalog = raw && _discArrayIsArray(raw.catalog) ? raw.catalog : []
    const allToolsList = new _discArray(rawCatalog.length)
    for (let i = 0; i < rawCatalog.length; i++) {
      const item = rawCatalog[i]
      const entry = _discObjectFreeze({
        name: _discString(item && item.name !== undefined ? item.name : ''),
        path: _discString(item && item.path !== undefined ? item.path : ''),
        namespace: _discString(item && item.namespace !== undefined ? item.namespace : ''),
        description: _discString(item && item.description !== undefined ? item.description : ''),
      })
      _discObjectDefineProperty(allToolsList, i, {
        __proto__: null,
        value: entry,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }
    const allTools = _discObjectFreeze(allToolsList)
    const toolDocsExact = _discObjectCreate(null)
    const toolDocsLower = _discObjectCreate(null)
    if (raw && raw.toolDocs && typeof raw.toolDocs === 'object') {
      const docKeys = _discObjectKeys(raw.toolDocs)
      for (let i = 0; i < docKeys.length; i++) {
        const k = docKeys[i]
        const v = raw.toolDocs[k]
        if (typeof v !== 'string') continue
        toolDocsExact[k] = v
        const lower = _discToLowerCase.call(k)
        if (!_discObjectHasOwn(toolDocsLower, lower)) toolDocsLower[lower] = v
      }
    }
    _discoveryState = { allTools, toolDocsExact, toolDocsLower }
    return _discoveryState
  }
`

const DESCRIBE_TOOL_SOURCE = `  function describeTool(namesOrPaths) {
    const rawList = Array.isArray(namesOrPaths) ? namesOrPaths : [namesOrPaths]
    const selectors = []
    for (let i = 0; i < rawList.length; i++) {
      const sel = String(rawList[i] ?? '').trim()
      if (sel) selectors.push(sel)
    }
    if (selectors.length === 0) return ''

    const docs = []
    const seenDocs = new Set()
    const missing = []
    for (let i = 0; i < selectors.length; i++) {
      const sel = selectors[i]
      const matched = resolveDocsForSelector(sel)
      if (matched.length > 0) {
        for (let j = 0; j < matched.length; j++) {
          const doc = matched[j]
          if (!seenDocs.has(doc)) {
            seenDocs.add(doc)
            docs.push(doc)
          }
        }
      } else {
        missing.push(sel)
      }
    }

    if (docs.length === 0) {
      const suggestions = collectClosest(missing)
      const base = 'No tool documentation found for: ' + missing.join(', ') + '.'
      return suggestions.length > 0
        ? base + ' Closest matches: ' + suggestions.join(', ') + '.'
        : base
    }
    if (missing.length === 0) return docs.join('\\n\\n')
    const suggestions = collectClosest(missing)
    const hint = suggestions.length > 0 ? ' Closest matches: ' + suggestions.join(', ') + '.' : ''
    return docs.join('\\n\\n') + '\\nNot found: ' + missing.join(', ') + '.' + hint
  }

  // The top-level tool_search for a script that calls it as a function: same input, same answer.
  function tool_search(input) {
    const args = input !== null && typeof input === 'object' ? input : { query: input }
    const query = String(args.query ?? '').trim()
    const limit = Math.max(1, Math.min(25, Number.isInteger(args.limit) ? args.limit : 10))
    const { matches, total } = searchTools(query, { limit, namespace: args.namespace })
    if (matches.length === 0) {
      const allTools = ensureDiscovery().allTools
      const namespaces = Array.from(new Set(allTools.map(entry => entry.namespace))).sort(cmpCodeUnit)
      return 'No tools matched "' + query + '"' + (args.namespace ? ' in namespace "' + args.namespace + '"' : '')
        + '. Available namespaces: ' + (namespaces.join(', ') || '(none)') + '.'
    }
    const list = matches.map(m => '- ' + m.path + ' (' + m.name + '): ' + m.description).join('\\n')
    const found = 'Found ' + matches.length + ' of ' + total + ' matching tool(s)'
    return args.unlock === false
      ? found + ':\\n' + list
      : found + ' (ready to call in this script):\\n' + list + '\\n\\n' + describeTool(matches.map(m => m.name))
  }
`

const LAZY_WEB_APIS_HELPER_SOURCE = `
  function installLazyWebApis(dryHooks) {
    const _defineProp = Object.defineProperty
    const _getOwnPropDesc = Object.getOwnPropertyDescriptor
    const _TypedArrays = {
      __proto__: null,
      Int8Array,
      Uint8Array,
      Uint8ClampedArray,
      Int16Array,
      Uint16Array,
      Int32Array,
      Uint32Array,
      Float32Array,
      Float64Array,
    }
    if (typeof Float16Array === 'function') _TypedArrays.Float16Array = Float16Array
    if (typeof BigInt64Array === 'function') _TypedArrays.BigInt64Array = BigInt64Array
    if (typeof BigUint64Array === 'function') _TypedArrays.BigUint64Array = BigUint64Array
    const intrinsics = {
      __proto__: null,
      skipDefine: true,
      ObjectKeys: Object.keys,
      ObjectGetPrototypeOf: Object.getPrototypeOf,
      ObjectGetOwnPropertyDescriptor: _getOwnPropDesc,
      ObjectCreate: Object.create,
      ObjectDefineProperty: _defineProp,
      ArrayIsArray: Array.isArray,
      ArrayBufferIsView: ArrayBuffer.isView,
      StringFromCharCode: String.fromCharCode,
      StringFromCodePoint: String.fromCodePoint,
      Map,
      Set,
      WeakMap,
      Uint8Array,
      DatePrototype: Date.prototype,
      BigIntValueOf: typeof BigInt === 'function' ? BigInt.prototype.valueOf : null,
      SymbolValueOf: Symbol.prototype.valueOf,
      SymbolIterator: Symbol.iterator,
      SymbolToStringTag: Symbol.toStringTag,
      TypedArrays: _TypedArrays,
    }
    const webApiNames = ${JSON.stringify(GUEST_WEB_API_NAMES)}
    const lazyGetters = { __proto__: null }
    let loadedWebApis = null
    function ensureWebApis() {
      if (loadedWebApis !== null) return loadedWebApis
      const installer = bridge.loadWebApis()
      const globalsMap = installer(dryHooks, intrinsics)
      loadedWebApis = globalsMap
      for (let i = 0; i < webApiNames.length; i++) {
        const key = webApiNames[i]
        const current = _getOwnPropDesc(globalThis, key)
        if (current && current.get === lazyGetters[key]) {
          _defineProp(globalThis, key, {
            __proto__: null,
            value: globalsMap[key],
            writable: true,
            enumerable: false,
            configurable: true,
          })
        }
      }
      return loadedWebApis
    }
    for (let i = 0; i < webApiNames.length; i++) {
      const key = webApiNames[i]
      const getter = function () {
        const globalsMap = ensureWebApis()
        return globalsMap[key]
      }
      lazyGetters[key] = getter
      _defineProp(globalThis, key, {
        __proto__: null,
        get: getter,
        set(val) {
          _defineProp(globalThis, key, {
            __proto__: null,
            value: val,
            writable: true,
            enumerable: false,
            configurable: true,
          })
        },
        enumerable: false,
        configurable: true,
      })
    }
  }
`

const BOOTSTRAP_SOURCE = `(function bootstrapSandbox(bridge, config) {
  'use strict'

  for (const name of ['SharedArrayBuffer', 'process', 'fs', 'fetch', 'Bun', 'Deno', 'WebAssembly']) {
    try { delete globalThis[name] } catch {}
  }

  const executeResults = new WeakSet()

  const fnCall = Function.prototype.call
  const reflectApply = Reflect.apply
  const mapSet = fnCall.bind(Map.prototype.set)
  const mapHas = fnCall.bind(Map.prototype.has)
  const mapDelete = fnCall.bind(Map.prototype.delete)
  const mapForEach = fnCall.bind(Map.prototype.forEach)
  const getMapSize = fnCall.bind(Object.getOwnPropertyDescriptor(Map.prototype, 'size').get)
  const wmGet = fnCall.bind(WeakMap.prototype.get)
  const wmSet = fnCall.bind(WeakMap.prototype.set)
  const wmHas = fnCall.bind(WeakMap.prototype.has)
  const wmDelete = fnCall.bind(WeakMap.prototype.delete)
  const wsHas = fnCall.bind(WeakSet.prototype.has)
  const wsAdd = fnCall.bind(WeakSet.prototype.add)
  const strSlice = fnCall.bind(String.prototype.slice)
  const getOwnPropDesc = Object.getOwnPropertyDescriptor
  const defineProp = Object.defineProperty
  const setProtoOf = Object.setPrototypeOf
  const origString = String
  const OrigPromise = Promise
  const callPromiseThen = fnCall.bind(OrigPromise.prototype.then)
  const callPromiseResolve = fnCall.bind(OrigPromise.resolve)
  const callPromiseReject = fnCall.bind(OrigPromise.reject)
  const callPromiseAll = fnCall.bind(OrigPromise.all)
  const callPromiseRace = fnCall.bind(OrigPromise.race)
  const callPromiseAny = fnCall.bind(OrigPromise.any)
  const callPromiseAllSettled = fnCall.bind(OrigPromise.allSettled)
  const callPromiseWithResolvers = typeof OrigPromise.withResolvers === 'function'
    ? fnCall.bind(OrigPromise.withResolvers)
    : null

  // Track all guest Promises (tool calls, new Promise, .then chains, combinators, and
  // instrumented async functions) so rejections handled via .catch() or try { await } catch {}
  // never trigger false lateErrors after script return, while unhandled rejections (including
  // adoption through Promise.resolve().then() / new Promise()) still surface accurately.
  const MAX_LATE_ERRORS = 64
  const MAX_LATE_ERROR_CHARS = 4096
  const trackedPromises = new WeakMap()
  const wrappedAsyncFns = new WeakSet()
  const unhandledLateRejections = new Map()
  let droppedLateRejections = 0
  let scriptReturned = false
  let internalObserverDepth = 0
  const reflectConstruct = Reflect.construct
  const speciesSymbol = Symbol.species

  function clipLateReason(str) {
    return str.length > MAX_LATE_ERROR_CHARS ? strSlice(str, 0, MAX_LATE_ERROR_CHARS) + '…' : str
  }

  function formatLateReason(reason) {
    try {
      if (typeof reason === 'string') return reason.length > 0 ? clipLateReason(reason) : 'Tool call failed'
      if (reason !== null && typeof reason === 'object') {
        const desc = getOwnPropDesc(reason, 'message')
        if (desc && typeof desc.value === 'string' && desc.value.length > 0) return clipLateReason(desc.value)
        const msg = reason.message
        if (typeof msg === 'string' && msg.length > 0) return clipLateReason(msg)
      }
      if (reason === undefined) return 'Tool call failed'
      const text = origString(reason)
      return text.length > 0 ? clipLateReason(text) : 'Tool call failed'
    } catch {
      return 'Tool call failed'
    }
  }

  function trackPromise(p) {
    if (p === null || (typeof p !== 'object' && typeof p !== 'function')) return p
    if (wmHas(trackedPromises, p)) return p
    const node = { hasHandler: false, dropped: false }
    wmSet(trackedPromises, p, node)
    internalObserverDepth++
    try {
      callPromiseThen(p, undefined, function observeLateRejection(reason) {
        if (!node.hasHandler && scriptReturned) {
          if (mapHas(unhandledLateRejections, p) || getMapSize(unhandledLateRejections) < MAX_LATE_ERRORS) {
            mapSet(unhandledLateRejections, p, formatLateReason(reason))
          } else if (!node.dropped) {
            node.dropped = true
            droppedLateRejections += 1
          }
        }
      })
    } catch {
      // Custom [Symbol.species] may return a non-native-Promise object from .then().
      wmDelete(trackedPromises, p)
    } finally {
      internalObserverDepth--
    }
    return p
  }

  function trackAsyncFn(fn, methodArgs) {
    if (arguments.length >= 2) {
      return trackPromise(reflectApply(fn, undefined, methodArgs))
    }
    if (typeof fn !== 'function' || wsHas(wrappedAsyncFns, fn)) return fn
    const wrapped = {
      f() {
        return trackPromise(reflectApply(fn, this, arguments))
      },
    }.f
    try {
      defineProp(wrapped, 'name', { value: fn.name, configurable: true })
      defineProp(wrapped, 'length', { value: fn.length, configurable: true })
    } catch {}
    wsAdd(wrappedAsyncFns, wrapped)
    return wrapped
  }

  function WrappedPromise(executor) {
    if (!new.target) {
      throw new TypeError("Constructor Promise requires 'new'")
    }
    const p = reflectConstruct(OrigPromise, [executor], new.target)
    return internalObserverDepth > 0 ? p : trackPromise(p)
  }
  setProtoOf(WrappedPromise, OrigPromise)
  defineProp(WrappedPromise, 'name', { value: 'Promise', configurable: true })
  defineProp(WrappedPromise, 'length', { value: 1, configurable: true })
  defineProp(WrappedPromise, 'prototype', {
    value: OrigPromise.prototype,
    writable: false,
    enumerable: false,
    configurable: false,
  })
  defineProp(WrappedPromise, speciesSymbol, {
    get() {
      return internalObserverDepth > 0 ? OrigPromise : this
    },
    enumerable: false,
    configurable: true,
  })
  // Setting constructor to WrappedPromise ensures 'await p' inside async functions invokes
  // Promise.prototype.then (marking the awaited promise handled while the enclosing async
  // function's tracked promise owns the final outcome), while Promise.resolve(p) === p holds.
  // Trade-off (QuickJS-ng WASM does not export JS_SetHostPromiseRejectionTracker): each
  // 'await' takes the foreign-constructor resolution tick and dynamic eval()/new Function()
  // async wrappers bypass host-side AST instrumentation.
  defineProp(OrigPromise.prototype, 'constructor', {
    value: WrappedPromise,
    writable: true,
    enumerable: false,
    configurable: true,
  })

  defineProp(OrigPromise.prototype, 'then', {
    value: function then(onFulfilled, onRejected) {
      const child = callPromiseThen(this, onFulfilled, onRejected)
      if (this !== null && (typeof this === 'object' || typeof this === 'function')) {
        const node = wmGet(trackedPromises, this)
        if (node) {
          node.hasHandler = true
          if (node.dropped) {
            node.dropped = false
            if (droppedLateRejections > 0) droppedLateRejections -= 1
          }
          mapDelete(unhandledLateRejections, this)
        }
      }
      return trackPromise(child)
    },
    writable: true,
    enumerable: false,
    configurable: true,
  })

  function wrapStaticPromiseMethod(callOrigFn, name) {
    const wrapped = function promiseStatic(arg) {
      return trackPromise(callOrigFn(this, arg))
    }
    defineProp(wrapped, 'name', { value: name, configurable: true })
    defineProp(wrapped, 'length', { value: 1, configurable: true })
    return wrapped
  }

  defineProp(WrappedPromise, 'resolve', {
    value: wrapStaticPromiseMethod(callPromiseResolve, 'resolve'),
    writable: true,
    enumerable: false,
    configurable: true,
  })
  defineProp(WrappedPromise, 'reject', {
    value: wrapStaticPromiseMethod(callPromiseReject, 'reject'),
    writable: true,
    enumerable: false,
    configurable: true,
  })
  defineProp(WrappedPromise, 'all', {
    value: wrapStaticPromiseMethod(callPromiseAll, 'all'),
    writable: true,
    enumerable: false,
    configurable: true,
  })
  defineProp(WrappedPromise, 'race', {
    value: wrapStaticPromiseMethod(callPromiseRace, 'race'),
    writable: true,
    enumerable: false,
    configurable: true,
  })
  defineProp(WrappedPromise, 'any', {
    value: wrapStaticPromiseMethod(callPromiseAny, 'any'),
    writable: true,
    enumerable: false,
    configurable: true,
  })
  defineProp(WrappedPromise, 'allSettled', {
    value: wrapStaticPromiseMethod(callPromiseAllSettled, 'allSettled'),
    writable: true,
    enumerable: false,
    configurable: true,
  })
  if (callPromiseWithResolvers) {
    const wrappedWithResolvers = function withResolvers() {
      const out = callPromiseWithResolvers(this)
      if (out && out.promise) trackPromise(out.promise)
      return out
    }
    defineProp(wrappedWithResolvers, 'name', { value: 'withResolvers', configurable: true })
    defineProp(WrappedPromise, 'withResolvers', {
      value: wrappedWithResolvers,
      writable: true,
      enumerable: false,
      configurable: true,
    })
  }
  defineProp(globalThis, 'Promise', {
    value: WrappedPromise,
    writable: true,
    enumerable: false,
    configurable: true,
  })

  // Track Promises returned by async generators (.next/.return/.throw) so unawaited
  // generator steps surface lateErrors even though 'await' inside them handles inner Promises.
  const asyncGenProto = Object.getPrototypeOf((async function* () {}).prototype)
  if (asyncGenProto) {
    for (const methodName of ['next', 'return', 'throw']) {
      const origMethod = asyncGenProto[methodName]
      if (typeof origMethod === 'function') {
        const wrappedMethod = function () {
          return trackPromise(reflectApply(origMethod, this, arguments))
        }
        defineProp(wrappedMethod, 'name', { value: methodName, configurable: true })
        defineProp(wrappedMethod, 'length', { value: origMethod.length, configurable: true })
        defineProp(asyncGenProto, methodName, {
          value: wrappedMethod,
          writable: true,
          enumerable: false,
          configurable: true,
        })
      }
    }
  }

  function throwBridgeError(res) {
    if (res && typeof res === 'object' && res.__dsbErr === true) {
      const Ctor = res.kind === 'TypeError' ? TypeError
        : res.kind === 'RangeError' ? RangeError
        : res.kind === 'ReferenceError' ? ReferenceError
        : Error
      throw new Ctor(res.message)
    }
    return res
  }

  function makeError(kind, message, stack, toolUseId) {
    const Ctor = kind === 'TypeError' ? TypeError
      : kind === 'RangeError' ? RangeError
      : kind === 'ReferenceError' ? ReferenceError
      : Error
    const err = new Ctor(message)
    if (typeof stack === 'string' && stack.length > 0) err.stack = stack
    if (typeof toolUseId === 'string' && toolUseId.length > 0) err.toolUseId = toolUseId
    return err
  }

  const rootNode = { children: Object.create(null), toolName: null, path: null }
  const flatAliases = Object.create(null)
  const bindings = Array.isArray(config.bindings) ? config.bindings : []
  for (let i = 0; i < bindings.length; i++) {
    const entry = bindings[i]
    if (!entry || !Array.isArray(entry.path) || entry.path.length === 0) continue
    let cur = rootNode
    for (let j = 0; j < entry.path.length; j++) {
      const seg = String(entry.path[j])
      if (!Object.hasOwn(cur.children, seg)) {
        cur.children[seg] = { children: Object.create(null), toolName: null, path: null }
      }
      cur = cur.children[seg]
    }
    const toolName = String(entry.toolName)
    cur.toolName = toolName
    cur.path = entry.path.map(String)
    if (toolName.startsWith('mcp__') && toolName !== cur.path.join('.') && !Object.hasOwn(flatAliases, toolName)) {
      flatAliases[toolName] = { toolName, path: [toolName] }
    }
  }

  function makeToolFn(toolName, path) {
    const label = 'tools.' + path.join('.')
    const fn = function toolCall(input) {
      const stack = new Error().stack || ''
      return trackPromise(throwBridgeError(bridge.callTool(toolName, path, label, input, stack)))
    }
    return Object.freeze(fn)
  }

  function buildNamespace(node, prefix, isRoot) {
    const target = Object.create(null)
    const keys = Object.keys(node.children)
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      const child = node.children[k]
      const childKeys = Object.keys(child.children)
      if (child.toolName !== null && childKeys.length === 0) {
        target[k] = makeToolFn(child.toolName, child.path)
      } else {
        target[k] = buildNamespace(child, prefix + '.' + k, false)
      }
    }
    if (isRoot) {
      const aliasKeys = Object.keys(flatAliases)
      for (let i = 0; i < aliasKeys.length; i++) {
        const ak = aliasKeys[i]
        if (!Object.hasOwn(target, ak)) {
          const alias = flatAliases[ak]
          Object.defineProperty(target, ak, {
            value: makeToolFn(alias.toolName, alias.path),
            writable: false,
            enumerable: false,
            configurable: false,
          })
        }
      }
    }
    Object.freeze(target)
    return new Proxy(target, {
      get(t, prop, receiver) {
        if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver)
        if (prop === 'then' || prop === 'toJSON') return undefined
        if (Object.hasOwn(t, prop)) return t[prop]
        throw new TypeError('Unknown tool binding: ' + prefix + '.' + prop + '. Inspect Object.keys(tools).')
      },
      set() { throw new TypeError('tools is read-only') },
      defineProperty() { throw new TypeError('tools is read-only') },
      deleteProperty() { throw new TypeError('tools is read-only') },
      setPrototypeOf() { throw new TypeError('tools is read-only') },
    })
  }

  const toolsProxy = buildNamespace(rootNode, 'tools', true)

  const inputTarget = Object.create(null)
  if (config.inputs && typeof config.inputs === 'object') {
    const inputKeys = Object.keys(config.inputs)
    for (let i = 0; i < inputKeys.length; i++) {
      const k = inputKeys[i]
      inputTarget[k] = config.inputs[k]
    }
  }
  Object.freeze(inputTarget)
  const suppliedKeys = Object.keys(inputTarget)
  const suppliedList = suppliedKeys.length > 0 ? suppliedKeys.join(', ') : '(none)'

  const inputsProxy = new Proxy(inputTarget, {
    get(t, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver)
      if (prop === 'then' || prop === 'toJSON') return undefined
      if (Object.hasOwn(t, prop)) return t[prop]
      throw new ReferenceError('inputs.' + prop + ' was not supplied; supplied inputs: ' + suppliedList)
    },
    set() { throw new TypeError('inputs is read-only') },
    defineProperty() { throw new TypeError('inputs is read-only') },
    deleteProperty() { throw new TypeError('inputs is read-only') },
    setPrototypeOf() { throw new TypeError('inputs is read-only') },
  })

  function text(value) {
    if (arguments.length === 0) {
      throwBridgeError(bridge.emitText('', false))
      return
    }
    const isExec = arguments.length === 1 && value !== null && typeof value === 'object' && executeResults.has(value)
    throwBridgeError(bridge.emitText(value, isExec))
  }

  function consoleEmit() {
    if (arguments.length === 0) {
      throwBridgeError(bridge.emitText('', false))
      return
    }
    if (arguments.length === 1) {
      text(arguments[0])
      return
    }
    const items = []
    for (let i = 0; i < arguments.length; i++) items.push(arguments[i])
    throwBridgeError(bridge.emitConsole(items))
  }

  const consoleProxy = Object.freeze({
    log: consoleEmit,
    info: consoleEmit,
    debug: consoleEmit,
    warn: consoleEmit,
    error: consoleEmit,
  })

  function image(value) {
    throwBridgeError(bridge.emitImage(value))
  }

  function notify(message) {
    if (typeof message !== 'string' || message.trim().length === 0) {
      throw new TypeError('notify() requires a non-empty string message')
    }
    throwBridgeError(bridge.emitNotify(message))
  }

  function exit() {
    bridge.emitExit()
    throw new Error('__dsb_exit__')
  }

  const maxDelay = config.maxTimerDelayMs
  function scheduleTimer(isInterval, fn, delay) {
    if (typeof fn !== 'function') throw new TypeError('Timer callback must be a function')
    let ms = 0
    if (delay !== undefined) {
      ms = Number(delay)
      if (!Number.isFinite(ms) || ms < 0 || ms > maxDelay) {
        throw new RangeError('Timer delay must be between 0 and ' + maxDelay + ' ms')
      }
    }
    const args = []
    for (let i = 3; i < arguments.length; i++) args.push(arguments[i])
    const wrapped = args.length > 0 ? function timerCallback() { return fn.apply(undefined, args) } : fn
    return throwBridgeError(bridge.setTimer(wrapped, ms, isInterval))
  }

  function setTimeout(fn, delay) {
    const args = [false, fn, delay]
    for (let i = 2; i < arguments.length; i++) args.push(arguments[i])
    return scheduleTimer.apply(undefined, args)
  }

  function setInterval(fn, delay) {
    const args = [true, fn, delay]
    for (let i = 2; i < arguments.length; i++) args.push(arguments[i])
    return scheduleTimer.apply(undefined, args)
  }

  function clearTimeout(id) {
    bridge.clearTimer(id)
  }

  function clearInterval(id) {
    bridge.clearTimer(id)
  }

  function require() {
    throw new TypeError('require is not available inside a Script; use tools and inputs.')
  }

  function deepFreeze(value) {
    if (value === null || typeof value !== 'object') return value
    if (Object.isFrozen(value)) return value
    const keys = Object.keys(value)
    for (let i = 0; i < keys.length; i++) deepFreeze(value[keys[i]])
    return Object.freeze(value)
  }

${LAZY_DISCOVERY_SOURCE}
${SEARCH_TOOLS_SOURCE}
${DESCRIBE_TOOL_SOURCE}
  const FORBIDDEN_STORE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
  const rawStoreLimits = config.storeLimits && typeof config.storeLimits === 'object' ? config.storeLimits : {}
  const maxEntryBytes = Number.isFinite(rawStoreLimits.maxEntryBytes) && rawStoreLimits.maxEntryBytes >= 0
    ? Math.floor(rawStoreLimits.maxEntryBytes)
    : 8 * 1024 * 1024
  const maxTotalBytes = Number.isFinite(rawStoreLimits.maxTotalBytes) && rawStoreLimits.maxTotalBytes >= 0
    ? Math.floor(rawStoreLimits.maxTotalBytes)
    : 16 * 1024 * 1024
  const maxKeys = Number.isFinite(rawStoreLimits.maxKeys) && rawStoreLimits.maxKeys >= 0
    ? Math.floor(rawStoreLimits.maxKeys)
    : 256

  function utf8ByteLength(str) {
    let bytes = 0
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i)
      if (c < 0x80) bytes += 1
      else if (c < 0x800) bytes += 2
      else if (c >= 0xd800 && c <= 0xdbff) {
        const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4
          i += 1
        } else {
          bytes += 3
        }
      } else {
        bytes += 3
      }
    }
    return bytes
  }

  const storeMap = new Map()
  const initialStoreKeys = new Set()
  const storeOpsByKey = new Map()
  // The writes are read once the script is over and its limits no longer apply.
  const isArray = Array.isArray

  if (config.storeSnapshot && typeof config.storeSnapshot === 'object') {
    const snapKeys = Object.keys(config.storeSnapshot)
    for (let i = 0; i < snapKeys.length; i++) {
      const k = snapKeys[i]
      if (!k || FORBIDDEN_STORE_KEYS.has(k)) continue
      const entry = config.storeSnapshot[k]
      if (!entry || typeof entry !== 'object') continue
      const bytes = entry.bytes
      const desc = typeof entry.desc === 'string' ? entry.desc.slice(0, 160) : ''
      // The value itself stays outside this heap until load() asks for it.
      storeMap.set(k, { json: null, bytes, desc })
      initialStoreKeys.add(k)
    }
  }

  function validateStoreKey(key) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError('Store key must be a non-empty string')
    }
    if (FORBIDDEN_STORE_KEYS.has(key)) {
      throw new TypeError('Forbidden store key "' + key + '"')
    }
  }

  function load(key) {
    validateStoreKey(key)
    const entry = storeMap.get(key)
    return entry ? JSON.parse(entry.json ?? throwBridgeError(bridge.readStored(key))) : undefined
  }

  function store(key, value, desc) {
    validateStoreKey(key)
    if (value === undefined) {
      storeMap.delete(key)
      if (initialStoreKeys.has(key)) {
        mapSet(storeOpsByKey, key, { op: 'delete', key, json: undefined, desc: undefined })
      } else {
        // Never emit a delete op for a transient key created and deleted within this script,
        // so concurrent scripts creating the same key are never clobbered.
        mapDelete(storeOpsByKey, key)
      }
      return
    }
    // An object is written out in full wherever the value refers to it, so a small value can
    // need gigabytes. This counts what the text needs at least, and stops when that is too much.
    // The value itself comes first, under an empty name that the text does not contain.
    let room = maxEntryBytes + 3
    let json
    try {
      json = JSON.stringify(value, function (name, item) {
        const type = typeof item
        if (type === 'undefined' || type === 'function' || type === 'symbol') return item
        room -= (type === 'string' ? item.length : 1) + (isArray(this) ? 0 : name.length + 3)
        if (room < 0) throw new RangeError('too large')
        return item
      })
    } catch (err) {
      if (room < 0) throw new RangeError('Store entry "' + key + '" exceeds maxEntryBytes (more than ' + maxEntryBytes + ')')
      throw new TypeError('Store value is not JSON-serializable: ' + err.message)
    }
    if (json === undefined) {
      throw new TypeError('Store value is not JSON-serializable')
    }
    const bytes = utf8ByteLength(json)
    if (bytes > maxEntryBytes) {
      throw new RangeError('Store entry "' + key + '" exceeds maxEntryBytes (' + bytes + ' > ' + maxEntryBytes + ')')
    }
    // The limits on the whole store hold for what the script leaves behind, not for each step.
    const safeDesc = typeof desc === 'string' ? desc.slice(0, 160) : ''
    storeMap.set(key, { json, bytes, desc: safeDesc })
    // Keep only the already-serialized JSON string in storeOpsByKey so guest heap
    // is never doubled by a duplicate parsed object graph and binary-slot IPC lifts it zero-copy.
    mapSet(storeOpsByKey, key, { op: 'set', key, json, desc: safeDesc, bytes })
  }

  function storeKeys() {
    const out = []
    storeMap.forEach((entry, key) => {
      out.push({ key, bytes: entry.bytes, desc: entry.desc })
    })
    out.sort((a, b) => cmpCodeUnit(a.key, b.key))
    return out
  }

  const globals = {
    tools: toolsProxy,
    inputs: inputsProxy,
    text,
    console: consoleProxy,
    image,
    notify,
    exit,
    setTimeout,
    setInterval,
    clearTimeout,
    clearInterval,
    require,
    searchTools,
    describeTool,
    tool_search,
    store,
    load,
    storeKeys,
  }

  for (const name of Object.keys(globals)) {
    Object.defineProperty(globalThis, name, {
      value: globals[name],
      writable: false,
      enumerable: true,
      configurable: false,
    })
  }
  Object.defineProperty(globalThis, 'ALL_TOOLS', {
    get() { return ensureDiscovery().allTools },
    enumerable: true,
    configurable: false,
  })

  ${LAZY_WEB_APIS_HELPER_SOURCE}
  installLazyWebApis(null)

  return {
    registerExecuteResult(obj) {
      if (obj !== null && typeof obj === 'object') executeResults.add(obj)
    },
    makeError,
    isArray: Array.isArray,
    isError(v) { return v instanceof Error },
    isNull(v) { return v === null },
    isSame(a, b) { return Object.is(a, b) },
    isOneOf(value, ...others) {
      for (let i = 0; i < others.length; i++) if (others[i] === value) return true
      return false
    },
    keysOf: Object.keys,
    markReturned() {
      scriptReturned = true
    },
    trackAsyncFn,
    getLateErrors() {
      const fields = { __proto__: null }
      let length = 0
      mapForEach(unhandledLateRejections, (msg) => {
        if (length < MAX_LATE_ERRORS) fields[length++] = msg
      })
      fields.length = length
      fields.dropped = droppedLateRejections
      return fields
    },
    // Four fields per write, one after the other, on an object without a prototype: reading them
    // reaches no getter and no toJSON() of the script.
    getStoreOps() {
      const fields = { __proto__: null }
      let length = 0
      let keys = 0
      let bytes = 0
      mapForEach(storeOpsByKey, (entry) => {
        if (entry.op === 'set') {
          keys += 1
          bytes += entry.bytes
        }
        fields[length++] = entry.op
        fields[length++] = entry.key
        fields[length++] = entry.json
        fields[length++] = entry.desc
      })
      fields.length = length
      // The host checks the limits against what is stored by then. Writes that are over a limit
      // on their own can never fit, so they are not sent there.
      if (keys > maxKeys) fields.error = 'Store exceeds maxKeys (' + keys + ' > ' + maxKeys + ')'
      if (bytes > maxTotalBytes) fields.error = 'Store exceeds maxTotalBytes (' + bytes + ' > ' + maxTotalBytes + ')'
      return fields
    },
  }
})`

const DRY_RUN_BOOTSTRAP_SOURCE = `(function bootstrapDryRun(bridge, config) {
  'use strict'

  for (const name of ['SharedArrayBuffer', 'process', 'fs', 'fetch', 'Bun', 'Deno', 'WebAssembly']) {
    try { delete globalThis[name] } catch {}
  }

  const TAINT_SENTINEL = typeof config.taintSentinelJson === 'string'
    ? JSON.parse(config.taintSentinelJson)
    : String(config.taintSentinel || '')
  const TAINT_SENTINEL_LOWER = TAINT_SENTINEL.toLowerCase()
  const taintedProxies = new WeakSet()
  const origObjectKeys = Object.keys
  const origObjectValues = Object.values
  const origObjectEntries = Object.entries
  const origJsonParse = JSON.parse
  const origRegExpExec = RegExp.prototype.exec
  const origStrSplit = String.prototype.split
  const origStrMatch = String.prototype.match
  const origStrMatchAll = String.prototype.matchAll
  const origStrToLowerCase = String.prototype.toLowerCase
  const origStrIncludes = String.prototype.includes
  const INDEX_RE = /^(?:0|[1-9]\\d*)$/
  const TAINTED_STRING_METHODS = new Set([
    'slice',
    'trim',
    'trimStart',
    'trimEnd',
    'trimLeft',
    'trimRight',
    'toLowerCase',
    'toUpperCase',
    'toLocaleLowerCase',
    'toLocaleUpperCase',
    'replace',
    'replaceAll',
    'join',
    'substring',
    'substr',
    'padStart',
    'padEnd',
    'repeat',
    'concat',
    'normalize',
    'charAt',
    'at',
  ])
  const TAINTED_SPLIT_MATCH_METHODS = new Set([
    'split',
    'match',
    'exec',
    'matchAll',
  ])
  const TAINTED_ARRAY_SUB_METHODS = new Set([
    'slice',
    'splice',
    'concat',
    'flat',
    'reverse',
    'toReversed',
    'sort',
    'toSorted',
    'with',
  ])
  const MAX_TAINTED_ITER = 8
  const MAX_TOTAL_TAINTED_ITER_STEPS = 64
  let hasDynamicSource = false
  let totalBridgeCalls = 0
  let totalTaintedIterSteps = 0

  function isTaintedString(str) {
    return typeof str === 'string' && TAINT_SENTINEL.length > 0 && (
      origStrIncludes.call(str, TAINT_SENTINEL) ||
      origStrIncludes.call(origStrToLowerCase.call(str), TAINT_SENTINEL_LOWER)
    )
  }

  function isTaintedValue(val) {
    if (val !== null && (typeof val === 'object' || typeof val === 'function') && taintedProxies.has(val)) {
      return true
    }
    if (typeof val === 'number' && Number.isNaN(val)) {
      return true
    }
    if (isTaintedString(val)) {
      return true
    }
    return false
  }

  function createTaintedIterator(firstItem, hasFirst) {
    const callsAtStart = totalBridgeCalls
    let idx = 0
    return {
      next() {
        if (idx >= MAX_TAINTED_ITER) return { value: undefined, done: true }
        if (idx >= 1 && (totalBridgeCalls > callsAtStart || totalTaintedIterSteps >= MAX_TOTAL_TAINTED_ITER_STEPS)) {
          return { value: undefined, done: true }
        }
        totalTaintedIterSteps += 1
        const value = idx === 0 && hasFirst ? firstItem : makeTainted()
        idx += 1
        return { value, done: false }
      },
      [Symbol.iterator]() { return this },
    }
  }

  function makeTaintedArray(seed, markWholeTainted = true) {
    const target = Array.isArray(seed) && seed.length > 0 ? seed.slice() : [makeTainted()]
    const proxy = new Proxy(target, {
      get(t, prop, receiver) {
        if (prop === 'then') return undefined
        if (prop === 'toJSON') {
          return markWholeTainted ? function taintedToJSON() { return TAINT_SENTINEL } : undefined
        }
        if (prop === Symbol.toPrimitive) {
          return function toPrimitive(hint) {
            return hint === 'number' ? NaN : TAINT_SENTINEL
          }
        }
        if (prop === 'toString' || prop === 'valueOf') {
          return function toTaintedString() { return TAINT_SENTINEL }
        }
        if (prop === Symbol.iterator || prop === 'values') {
          return function taintedArrayIterator() {
            return createTaintedIterator(t[0], true)
          }
        }
        if (prop === 'entries') {
          return function taintedArrayEntries() {
            return createTaintedIterator([0, t[0]], true)
          }
        }
        if (prop === 'length') return t.length
        if (typeof prop === 'string' && INDEX_RE.test(prop)) {
          const n = Number(prop)
          return n < t.length ? t[n] : makeTainted()
        }
        if (prop === 'at') {
          return function taintedAt(index) {
            return index === 0 || index === -t.length ? t[0] : makeTainted()
          }
        }
        if (prop === 'map' || prop === 'flatMap') {
          return function taintedMap(cb) {
            if (typeof cb !== 'function') return makeTaintedArray()
            try {
              const out = cb(t[0], 0, proxy)
              if (prop === 'flatMap' && Array.isArray(out)) {
                if (out.length === 0) return makeTaintedArray()
                return makeTaintedArray(out, out.every(isTaintedValue))
              }
              return makeTaintedArray([out], isTaintedValue(out))
            } catch {
              return makeTaintedArray()
            }
          }
        }
        if (prop === 'filter') {
          return function taintedFilter(cb) {
            if (typeof cb !== 'function') return makeTaintedArray()
            if (markWholeTainted) {
              try { cb(t[0], 0, proxy) } catch {}
              return makeTaintedArray()
            }
            const kept = []
            for (let i = 0; i < t.length; i++) {
              let match = false
              try {
                match = Boolean(cb(t[i], i, proxy))
              } catch {
                return makeTaintedArray()
              }
              if (match) kept.push(t[i])
            }
            if (kept.length === 0) return makeTaintedArray()
            return makeTaintedArray(kept, kept.every(isTaintedValue))
          }
        }
        if (prop === 'forEach') {
          return function taintedForEach(cb) {
            if (typeof cb !== 'function') return
            try { cb(t[0], 0, proxy) } catch {}
          }
        }
        if (prop === 'find' || prop === 'findLast') {
          return function taintedFind(cb) {
            if (typeof cb !== 'function') return makeTainted()
            if (markWholeTainted) {
              try { cb(t[0], 0, proxy) } catch {}
              return makeTainted()
            }
            const start = prop === 'findLast' ? t.length - 1 : 0
            const step = prop === 'findLast' ? -1 : 1
            for (let i = start; i >= 0 && i < t.length; i += step) {
              let matched = false
              try {
                matched = Boolean(cb(t[i], i, proxy))
              } catch {
                return makeTainted()
              }
              if (matched) return t[i]
            }
            return makeTainted()
          }
        }
        if (prop === 'reduce' || prop === 'reduceRight') {
          return function taintedReduce(cb, init) {
            if (typeof cb !== 'function') return makeTainted()
            try {
              const acc = arguments.length >= 2 ? init : makeTainted()
              return cb(acc, t[0], 0, proxy)
            } catch {
              return makeTainted()
            }
          }
        }
        if (prop === 'some' || prop === 'every') {
          return function taintedSomeEvery(cb) {
            if (typeof cb !== 'function') return true
            try { return Boolean(cb(t[0], 0, proxy)) } catch { return true }
          }
        }
        if (prop === 'includes') {
          return function taintedIncludes() { return true }
        }
        if (prop === 'indexOf' || prop === 'lastIndexOf' || prop === 'findIndex' || prop === 'findLastIndex') {
          return function taintedIndexOf(arg) {
            if ((prop === 'findIndex' || prop === 'findLastIndex') && typeof arg === 'function') {
              try { arg(t[0], 0, proxy) } catch {}
            }
            return 0
          }
        }
        if (prop === 'pop' || prop === 'shift' || prop === 'join') {
          return function taintedArrayScalar() { return makeTainted() }
        }
        if (TAINTED_ARRAY_SUB_METHODS.has(prop)) {
          return function taintedArraySub() { return makeTaintedArray() }
        }
        if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver)
        if (prop in t) {
          const val = Reflect.get(t, prop, receiver)
          return typeof val === 'function' ? val.bind(t) : val
        }
        return makeTainted()
      },
      has() {
        return true
      },
    })
    if (markWholeTainted) taintedProxies.add(proxy)
    return proxy
  }

  function makeTainted() {
    const fn = function __tainted() {}
    const proxy = new Proxy(fn, {
      get(_target, prop) {
        if (prop === 'then') return undefined
        if (prop === Symbol.toPrimitive) {
          return function toPrimitive(hint) {
            return hint === 'number' ? NaN : TAINT_SENTINEL
          }
        }
        if (prop === 'toString' || prop === 'valueOf') {
          return function toTaintedString() { return TAINT_SENTINEL }
        }
        if (prop === Symbol.iterator) {
          return function taintedIterator() {
            return createTaintedIterator(undefined, false)
          }
        }
        if (prop === 'length') return 1
        if (prop === 'map' || prop === 'flatMap') {
          return function taintedMap(cb) {
            if (typeof cb !== 'function') return makeTaintedArray()
            try {
              const out = cb(makeTainted(), 0, makeTaintedArray())
              if (prop === 'flatMap' && Array.isArray(out)) {
                if (out.length === 0) return makeTaintedArray()
                return makeTaintedArray(out, out.every(isTaintedValue))
              }
              return makeTaintedArray([out], isTaintedValue(out))
            } catch {
              return makeTaintedArray()
            }
          }
        }
        if (prop === 'filter') {
          return function taintedFilter(cb) {
            if (typeof cb === 'function') {
              try {
                cb(makeTainted(), 0, makeTaintedArray())
              } catch {}
            }
            return makeTaintedArray()
          }
        }
        if (prop === 'forEach') {
          return function taintedForEach(cb) {
            if (typeof cb !== 'function') return
            try {
              cb(makeTainted(), 0, makeTaintedArray())
            } catch {}
          }
        }
        if (prop === 'find' || prop === 'findLast') {
          return function taintedFind(cb) {
            if (typeof cb === 'function') {
              try {
                cb(makeTainted(), 0, makeTaintedArray())
              } catch {}
            }
            return makeTainted()
          }
        }
        if (prop === 'reduce' || prop === 'reduceRight') {
          return function taintedReduce(cb, init) {
            if (typeof cb !== 'function') return makeTainted()
            try {
              const acc = arguments.length >= 2 ? init : makeTainted()
              return cb(acc, makeTainted(), 0, makeTaintedArray())
            } catch {
              return makeTainted()
            }
          }
        }
        if (TAINTED_SPLIT_MATCH_METHODS.has(prop)) {
          return function taintedSplitMatch() { return makeTaintedArray() }
        }
        if (TAINTED_STRING_METHODS.has(prop)) {
          return function taintedStringMethod() { return makeTainted() }
        }
        if (prop === 'toJSON') {
          return function taintedToJSON() { return TAINT_SENTINEL }
        }
        if (typeof prop === 'symbol') return undefined
        return makeTainted()
      },
      apply() {
        return makeTainted()
      },
      construct() {
        return makeTainted()
      },
      has() {
        return true
      },
      ownKeys() {
        return ['prototype', TAINT_SENTINEL]
      },
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'prototype') {
          return Reflect.getOwnPropertyDescriptor(target, 'prototype')
        }
        if (prop === TAINT_SENTINEL) {
          return {
            configurable: true,
            enumerable: true,
            writable: true,
            value: makeTainted(),
          }
        }
        return undefined
      },
    })
    taintedProxies.add(proxy)
    return proxy
  }

  JSON.parse = function dryJsonParse(inputText, reviver) {
    if (isTaintedValue(inputText)) return makeTainted()
    return origJsonParse.call(JSON, inputText, reviver)
  }

  RegExp.prototype.exec = function dryRegExpExec(inputStr) {
    if (isTaintedValue(inputStr)) {
      if (this.global || this.sticky) {
        if (this.lastIndex > 0) {
          this.lastIndex = 0
          return null
        }
        this.lastIndex = 1
      }
      return makeTaintedArray()
    }
    return origRegExpExec.call(this, inputStr)
  }

  String.prototype.split = function dryStrSplit(sep, limit) {
    if (isTaintedString(this) || isTaintedValue(sep) || isTaintedValue(limit)) return makeTaintedArray()
    return origStrSplit.call(this, sep, limit)
  }

  String.prototype.match = function dryStrMatch(re) {
    if (isTaintedString(this) || isTaintedValue(re)) return makeTaintedArray()
    return origStrMatch.call(this, re)
  }

  String.prototype.matchAll = function dryStrMatchAll(re) {
    if (isTaintedString(this) || isTaintedValue(re)) return makeTaintedArray()
    return origStrMatchAll.call(this, re)
  }

  const TAINTED_STRING_ARG_CHECK_METHODS = new Set([
    'concat',
    'replace',
    'replaceAll',
    'padStart',
    'padEnd',
    'slice',
    'substring',
    'substr',
    'charAt',
    'at',
    'repeat',
  ])
  for (const methodName of TAINTED_STRING_METHODS) {
    if (methodName === 'join') continue
    const origFn = String.prototype[methodName]
    if (typeof origFn !== 'function') continue
    const checkArgs = TAINTED_STRING_ARG_CHECK_METHODS.has(methodName)
    String.prototype[methodName] = function dryStrMethod() {
      if (isTaintedString(this)) return makeTainted()
      if (checkArgs) {
        for (let i = 0; i < arguments.length; i++) {
          if (isTaintedValue(arguments[i])) return makeTainted()
        }
      }
      return origFn.apply(this, arguments)
    }
  }

  Object.keys = function dryObjectKeys(obj) {
    if (isTaintedValue(obj)) return makeTaintedArray()
    return origObjectKeys(obj)
  }

  Object.values = function dryObjectValues(obj) {
    if (isTaintedValue(obj)) return makeTaintedArray()
    return origObjectValues(obj)
  }

  Object.entries = function dryObjectEntries(obj) {
    if (isTaintedValue(obj)) return makeTaintedArray()
    return origObjectEntries(obj)
  }

  function getRawArgType(arg, hasArg) {
    if (!hasArg || arg === undefined) return 'undefined'
    if (isTaintedValue(arg)) return 'tainted'
    if (arg === null) return 'null'
    if (Array.isArray(arg)) return 'array'
    return typeof arg
  }

  function serializeWithTaint(rootValue) {
    if (isTaintedValue(rootValue)) {
      return { value: TAINT_SENTINEL, tainted: true, taintedPaths: [], undefinedPaths: [] }
    }

    const taintedPaths = []
    const undefinedPaths = []
    const ancestors = new Set()

    function walk(node, pathPrefix, depth) {
      if (depth > 16) {
        if (pathPrefix) taintedPaths.push(pathPrefix)
        return TAINT_SENTINEL
      }
      if (isTaintedValue(node)) {
        if (pathPrefix) taintedPaths.push(pathPrefix)
        return TAINT_SENTINEL
      }
      if (node === null) return null
      const t = typeof node
      if (t === 'boolean' || t === 'string') return node
      if (t === 'number') return Number.isFinite(node) ? node : null
      if (t === 'undefined') {
        if (pathPrefix) undefinedPaths.push(pathPrefix)
        return undefined
      }
      if (t === 'function' || t === 'symbol' || t === 'bigint') return undefined

      if (ancestors.has(node)) {
        if (pathPrefix) taintedPaths.push(pathPrefix)
        return TAINT_SENTINEL
      }
      ancestors.add(node)
      try {
        let toJsonFn
        try {
          toJsonFn = node.toJSON
        } catch {
          if (pathPrefix) taintedPaths.push(pathPrefix)
          return TAINT_SENTINEL
        }
        if (typeof toJsonFn === 'function') {
          let converted
          try {
            converted = toJsonFn.call(node, '')
          } catch {
            if (pathPrefix) taintedPaths.push(pathPrefix)
            return TAINT_SENTINEL
          }
          if (converted !== node) {
            return walk(converted, pathPrefix, depth + 1)
          }
        }

        if (Array.isArray(node)) {
          const out = []
          for (let i = 0; i < node.length; i++) {
            const childPath = pathPrefix ? (pathPrefix + '.' + i) : String(i)
            const item = walk(node[i], childPath, depth + 1)
            out.push(item === undefined ? null : item)
          }
          return out
        }

        const out = {}
        const keys = origObjectKeys(node)
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]
          const childPath = pathPrefix ? (pathPrefix + '.' + k) : k
          let propVal
          try {
            propVal = node[k]
          } catch {
            taintedPaths.push(childPath)
            out[k] = TAINT_SENTINEL
            continue
          }
          const serialized = walk(propVal, childPath, depth + 1)
          if (serialized !== undefined) {
            out[k] = serialized
          }
        }
        return out
      } finally {
        ancestors.delete(node)
      }
    }

    const value = walk(rootValue, '', 0)
    return {
      value,
      tainted: isTaintedValue(value),
      taintedPaths,
      undefinedPaths,
    }
  }

  function recordBoundInvocation(toolName, path, argList) {
    const stack = new Error().stack || ''
    const hasArg = argList.length > 0
    const arg0 = hasArg ? argList[0] : undefined
    const rawArgType = getRawArgType(arg0, hasArg)
    const serialized = hasArg
      ? serializeWithTaint(arg0)
      : { value: undefined, tainted: false, taintedPaths: [], undefinedPaths: [] }
    const hadDynamicSource = hasDynamicSource
    totalBridgeCalls += 1
    hasDynamicSource = true
    bridge.recordCall(
      toolName,
      path,
      JSON.stringify({ ...serialized, hasDynamicSource: hadDynamicSource }),
      rawArgType,
      argList.length,
      stack,
    )
    return makeTainted()
  }

  function makeUnboundProxy(path) {
    const fn = function __unbound() {}
    return new Proxy(fn, {
      get(_target, prop) {
        if (prop === 'then') return undefined
        if (prop === Symbol.toPrimitive) {
          return function toPrimitive() { return TAINT_SENTINEL }
        }
        if (prop === 'toString' || prop === 'valueOf') {
          return function toUnboundString() { return TAINT_SENTINEL }
        }
        if (typeof prop === 'symbol') return undefined
        return makeUnboundProxy(path.concat(String(prop)))
      },
      apply() {
        const stack = new Error().stack || ''
        totalBridgeCalls += 1
        hasDynamicSource = true
        bridge.recordUnbound(path, stack)
        return makeTainted()
      },
    })
  }

  const rootNode = { children: Object.create(null), toolName: null, path: null }
  const flatAliases = Object.create(null)
  const bindings = Array.isArray(config.bindings) ? config.bindings : []
  for (let i = 0; i < bindings.length; i++) {
    const entry = bindings[i]
    if (!entry || !Array.isArray(entry.path) || entry.path.length === 0) continue
    let cur = rootNode
    for (let j = 0; j < entry.path.length; j++) {
      const seg = String(entry.path[j])
      if (!Object.hasOwn(cur.children, seg)) {
        cur.children[seg] = { children: Object.create(null), toolName: null, path: null }
      }
      cur = cur.children[seg]
    }
    const toolName = String(entry.toolName)
    cur.toolName = toolName
    cur.path = entry.path.map(String)
    if (toolName.startsWith('mcp__') && toolName !== cur.path.join('.') && !Object.hasOwn(flatAliases, toolName)) {
      flatAliases[toolName] = { toolName, path: [toolName] }
    }
  }

  function makeDryToolFn(toolName, path) {
    const fn = function dryToolCall() {
      return recordBoundInvocation(toolName, path, arguments)
    }
    return new Proxy(fn, {
      get(t, prop, receiver) {
        if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver)
        if (prop === 'then' || prop === 'toJSON') return undefined
        if (prop in t) return Reflect.get(t, prop, receiver)
        return makeUnboundProxy(path.concat(String(prop)))
      },
      apply(t, thisArg, argList) {
        return Reflect.apply(t, thisArg, argList)
      },
    })
  }

  function buildDryNamespace(node, path, isRoot) {
    const target = function __dryNs() {}
    const keys = Object.keys(node.children)
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      const child = node.children[k]
      const childKeys = Object.keys(child.children)
      const childPath = path.concat(k)
      if (child.toolName !== null && childKeys.length === 0) {
        target[k] = makeDryToolFn(child.toolName, child.path)
      } else {
        target[k] = buildDryNamespace(child, childPath, false)
      }
    }
    if (isRoot) {
      const aliasKeys = Object.keys(flatAliases)
      for (let i = 0; i < aliasKeys.length; i++) {
        const ak = aliasKeys[i]
        if (!Object.hasOwn(target, ak)) {
          const alias = flatAliases[ak]
          Object.defineProperty(target, ak, {
            value: makeDryToolFn(alias.toolName, alias.path),
            writable: false,
            enumerable: false,
            configurable: false,
          })
        }
      }
    }
    return new Proxy(target, {
      get(t, prop, receiver) {
        if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver)
        if (prop === 'then' || prop === 'toJSON') return undefined
        if (Object.hasOwn(t, prop)) return t[prop]
        return makeUnboundProxy(path.concat(String(prop)))
      },
      apply(_t, _thisArg, argList) {
        if (node.toolName !== null) {
          return recordBoundInvocation(node.toolName, node.path, argList)
        }
        if (path.length > 0) {
          const stack = new Error().stack || ''
          totalBridgeCalls += 1
          hasDynamicSource = true
          bridge.recordUnbound(path, stack)
        }
        return makeTainted()
      },
      set() { throw new TypeError('tools is read-only') },
      defineProperty() { throw new TypeError('tools is read-only') },
      deleteProperty() { throw new TypeError('tools is read-only') },
      setPrototypeOf() { throw new TypeError('tools is read-only') },
    })
  }

  const toolsProxy = buildDryNamespace(rootNode, [], true)

  const inputTarget = Object.create(null)
  if (config.inputs && typeof config.inputs === 'object') {
    const inputKeys = Object.keys(config.inputs)
    for (let i = 0; i < inputKeys.length; i++) {
      const k = inputKeys[i]
      inputTarget[k] = config.inputs[k]
    }
  }
  Object.freeze(inputTarget)
  const suppliedKeys = Object.keys(inputTarget)
  const suppliedList = suppliedKeys.length > 0 ? suppliedKeys.join(', ') : '(none)'

  const inputsProxy = new Proxy(inputTarget, {
    get(t, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver)
      if (prop === 'then' || prop === 'toJSON') return undefined
      if (Object.hasOwn(t, prop)) return t[prop]
      throw new ReferenceError('inputs.' + prop + ' was not supplied; supplied inputs: ' + suppliedList)
    },
    set() { throw new TypeError('inputs is read-only') },
    defineProperty() { throw new TypeError('inputs is read-only') },
    deleteProperty() { throw new TypeError('inputs is read-only') },
    setPrototypeOf() { throw new TypeError('inputs is read-only') },
  })

  function noop() {}
  function noopTimer() { return 0 }
  function exit() {
    bridge.emitExit()
    throw new Error('__dsb_dry_exit__')
  }
  function require() {
    throw new TypeError('require is not available inside a Script; use tools and inputs.')
  }

  function deepFreeze(value) {
    if (value === null || typeof value !== 'object') return value
    if (Object.isFrozen(value)) return value
    const keys = Object.keys(value)
    for (let i = 0; i < keys.length; i++) deepFreeze(value[keys[i]])
    return Object.freeze(value)
  }

${LAZY_DISCOVERY_SOURCE}
${SEARCH_TOOLS_SOURCE}
${DESCRIBE_TOOL_SOURCE}
  function dryLoad() {
    hasDynamicSource = true
    return makeTainted()
  }
  const dryKnownStoreKeys = Array.isArray(config.storeKeysMeta) ? config.storeKeysMeta : null
  // The saved keys are known exactly until the script stores or removes one itself.
  let dryStoreChanged = false
  function dryStore() { dryStoreChanged = true }
  function dryStoreKeys() {
    if (dryKnownStoreKeys && !dryStoreChanged) {
      return dryKnownStoreKeys.map(item => ({
        key: String(item && item.key !== undefined ? item.key : ''),
        bytes: typeof item?.bytes === 'number' ? item.bytes : 0,
        desc: typeof item?.desc === 'string' ? item.desc : '',
      }))
    }
    hasDynamicSource = true
    return makeTainted()
  }

  const consoleProxy = Object.freeze({
    log: noop,
    info: noop,
    debug: noop,
    warn: noop,
    error: noop,
  })

  const globals = {
    tools: toolsProxy,
    inputs: inputsProxy,
    text: noop,
    console: consoleProxy,
    image: noop,
    notify: noop,
    exit,
    setTimeout: noopTimer,
    setInterval: noopTimer,
    clearTimeout: noop,
    clearInterval: noop,
    require,
    searchTools,
    describeTool,
    tool_search,
    store: dryStore,
    load: dryLoad,
    storeKeys: dryStoreKeys,
  }

  for (const name of Object.keys(globals)) {
    Object.defineProperty(globalThis, name, {
      value: globals[name],
      writable: false,
      enumerable: true,
      configurable: false,
    })
  }
  Object.defineProperty(globalThis, 'ALL_TOOLS', {
    get() { return ensureDiscovery().allTools },
    enumerable: true,
    configurable: false,
  })

  ${LAZY_WEB_APIS_HELPER_SOURCE}
  installLazyWebApis({ isTaintedValue, makeTainted, taintSentinel: TAINT_SENTINEL })
})`

const AUTO_RETURN_IMAGE_KEYS = new Set([
  'type',
  'source',
  'attachment',
  'data',
  'mimeType',
  'mediaType',
  'path',
])

function isPlainAutoReturnImage(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || value.type !== 'image') {
    return false
  }
  const keys = Object.keys(value)
  for (let i = 0; i < keys.length; i++) {
    if (!AUTO_RETURN_IMAGE_KEYS.has(keys[i])) return false
  }
  return true
}

function tryFastJsonSerialize(value, remainingBudget) {
  if (value === null || typeof value !== 'object') return null
  let primitiveCount = 0
  let containerCount = 0
  const seen = new Set()
  function check(node, depth) {
    if (depth > 64) return false
    if (node === null) {
      primitiveCount += 1
      return true
    }
    const t = typeof node
    if (t === 'boolean' || t === 'string') {
      primitiveCount += 1
      return true
    }
    if (t === 'number') {
      if (!Number.isFinite(node) || Object.is(node, -0)) return false
      primitiveCount += 1
      return true
    }
    if (t !== 'object') return false
    if (seen.has(node)) return false
    seen.add(node)
    try {
      if (Array.isArray(node)) {
        containerCount += 1
        for (let i = 0; i < node.length; i++) {
          if (!(i in node) || node[i] === undefined) return false
          if (!check(node[i], depth + 1)) return false
        }
        return true
      }
      const proto = Object.getPrototypeOf(node)
      if (proto !== Object.prototype && proto !== null) return false
      if (typeof node.toJSON === 'function') return false
      containerCount += 1
      const keys = Object.keys(node)
      for (let i = 0; i < keys.length; i++) {
        const v = node[keys[i]]
        if (v === undefined) continue
        if (!check(v, depth + 1)) return false
      }
      return true
    } finally {
      seen.delete(node)
    }
  }
  if (!check(value, 0) || (primitiveCount + containerCount) < 8) return null
  const json = JSON.stringify(value)
  if (typeof json !== 'string') return null
  const jsonBytes = Buffer.byteLength(json, 'utf8')
  const estimatedBytes = jsonBytes + primitiveCount * 16 + containerCount * 64
  // Require both 4x JSON headroom and estimatedBytes to fit before entering the fast path
  // so dense primitive arrays or object-heavy graphs under tight heap limits fall back cleanly
  // to recursive accounting instead of parsing and throwing a spurious OOM.
  if (Number.isFinite(remainingBudget) && Math.max(jsonBytes * 4, estimatedBytes) >= remainingBudget) {
    return null
  }
  return { json, estimatedBytes }
}

function toGuestHandle(ctx, value, budget = null, jsonParseFn = null, isStopped = null) {
  if (value === null) return ctx.null
  if (value === undefined) return ctx.undefined
  const t = typeof value
  if (t === 'boolean') return value ? ctx.true : ctx.false
  if (t === 'number') {
    const h = ctx.newNumber(value)
    if (ctx.typeof(h) !== 'number') {
      h.dispose()
      throw new RangeError('out of memory')
    }
    return h
  }
  if (t === 'string') {
    if (budget !== null) {
      budget.remaining -= value.length + 32
      if (budget.remaining < 0) throw new RangeError('out of memory')
    }
    const h = ctx.newString(value)
    if (ctx.typeof(h) !== 'string') {
      h.dispose()
      throw new RangeError('out of memory')
    }
    return h
  }

  if (jsonParseFn && t === 'object') {
    const fast = tryFastJsonSerialize(value, budget ? budget.remaining : Infinity)
    if (fast !== null) {
      const strH = ctx.newString(fast.json)
      if (ctx.typeof(strH) !== 'string') {
        strH.dispose()
        throw new RangeError('out of memory')
      }
      let parsedRes
      try {
        parsedRes = ctx.callFunction(jsonParseFn, ctx.undefined, strH)
      } finally {
        strH.dispose()
      }
      if (!parsedRes.error) {
        if (budget !== null) {
          budget.remaining -= fast.estimatedBytes
        }
        return parsedRes.value
      }
      let parseErrMsg = ''
      try {
        if (ctx.typeof(parsedRes.error) === 'object') {
          const msgH = ctx.getProp(parsedRes.error, 'message')
          try {
            if (ctx.typeof(msgH) === 'string') parseErrMsg = ctx.getString(msgH)
          } finally {
            msgH.dispose()
          }
        } else if (ctx.typeof(parsedRes.error) === 'string') {
          parseErrMsg = ctx.getString(parsedRes.error)
        }
      } catch {}
      parsedRes.error.dispose()
      if (isStopped?.() || /out of memory/i.test(parseErrMsg)) {
        throw new RangeError(/out of memory/i.test(parseErrMsg) ? 'out of memory' : (parseErrMsg || 'interrupted'))
      }
      if (/interrupted/i.test(parseErrMsg)) {
        throw new Error(parseErrMsg)
      }
      // Fall through to recursive handle construction on unexpected non-fatal parse failure.
    }
  }

  if (Array.isArray(value)) {
    if (budget !== null) {
      budget.remaining -= 48 + value.length * 8
      if (budget.remaining < 0) throw new RangeError('out of memory')
    }
    const arr = ctx.newArray()
    if (ctx.typeof(arr) !== 'object') {
      arr.dispose()
      throw new RangeError('out of memory')
    }
    const assertArrayLen = expected => {
      const lenH = ctx.getProp(arr, 'length')
      let ok = false
      try {
        ok = ctx.typeof(lenH) === 'number' && ctx.getNumber(lenH) === expected
      } finally {
        lenH.dispose()
      }
      if (!ok) throw new RangeError('out of memory')
    }
    try {
      for (let i = 0; i < value.length; i++) {
        const child = toGuestHandle(ctx, value[i], budget)
        try {
          ctx.setProp(arr, i, child)
        } finally {
          child.dispose()
        }
        if (((i + 1) & 2047) === 0) assertArrayLen(i + 1)
      }
      if (value.length > 0) assertArrayLen(value.length)
      return arr
    } catch (err) {
      arr.dispose()
      throw err
    }
  }

  if (t === 'object') {
    const keys = Object.keys(value)
    if (budget !== null) {
      budget.remaining -= 48 + keys.length * 32
      if (budget.remaining < 0) throw new RangeError('out of memory')
    }
    const obj = ctx.newObject()
    if (ctx.typeof(obj) !== 'object') {
      obj.dispose()
      throw new RangeError('out of memory')
    }
    const assertPropStored = propKey => {
      const checkH = ctx.getProp(obj, propKey)
      let ok = false
      try {
        const kt = ctx.typeof(checkH)
        ok = kt !== 'undefined' && kt !== 'unknown'
      } finally {
        checkH.dispose()
      }
      if (!ok) throw new RangeError('out of memory')
    }
    try {
      let stored = 0
      let lastKey = null
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]
        if (value[k] === undefined) continue
        if (budget !== null) {
          budget.remaining -= k.length
          if (budget.remaining < 0) throw new RangeError('out of memory')
        }
        const keyH = ctx.newString(k)
        if (ctx.typeof(keyH) !== 'string') {
          keyH.dispose()
          throw new RangeError('out of memory')
        }
        let child
        try {
          child = toGuestHandle(ctx, value[k], budget)
          ctx.defineProp(obj, keyH, {
            value: child,
            writable: true,
            enumerable: true,
            configurable: true,
          })
        } finally {
          child?.dispose()
          keyH.dispose()
        }
        stored += 1
        lastKey = k
        if ((stored & 1023) === 0) assertPropStored(lastKey)
      }
      if (lastKey !== null) assertPropStored(lastKey)
      return obj
    } catch (err) {
      obj.dispose()
      throw err
    }
  }

  return ctx.undefined
}

class ValueTooLargeError extends RangeError {}

function makeBridgeErrorHandle(ctx, kind, message) {
  return toGuestHandle(ctx, { __dsbErr: true, kind, message })
}

function runEvaluation(quickjs, frame, evalDiscovery, onDone) {
  const scriptOrigin = typeof frame.scriptOrigin === 'string' && frame.scriptOrigin.length > 0
    ? frame.scriptOrigin
    : 'script.js'
  const limits = frame.limits && typeof frame.limits === 'object' ? frame.limits : {}
  const heapBytes = Number.isFinite(limits.heapBytes) && limits.heapBytes > 0 ? limits.heapBytes : DEFAULT_HEAP_BYTES
  const stackBytes = Number.isFinite(limits.stackBytes) && limits.stackBytes > 0 ? limits.stackBytes : DEFAULT_STACK_BYTES
  const hasExplicitMaxInflight = Number.isFinite(limits.maxInflightCalls) && limits.maxInflightCalls > 0
  const maxPendingCalls = hasExplicitMaxInflight
    ? Math.floor(limits.maxInflightCalls)
    : DEFAULT_MAX_PENDING_CALLS
  const wireWindow = Math.min(maxPendingCalls, WIRE_INFLIGHT_WINDOW)
  const maxInflightInputBytes = Number.isFinite(limits.maxInflightInputBytes) && limits.maxInflightInputBytes > 0
    ? limits.maxInflightInputBytes
    : MAX_INFLIGHT_INPUT_BYTES
  const stepCpuMs = Number.isFinite(limits.cpuMs) && limits.cpuMs > 0 ? limits.cpuMs : 0

  const rt = quickjs.newRuntime()
  readMemoryAfterGrowth(rt)
  rt.setMemoryLimit(heapBytes)
  rt.setMaxStackSize(stackBytes)
  const ctx = rt.newContext()
  const jsonParseRes = ctx.evalCode('JSON.parse', '<native-json-parse>')
  const nativeJsonParse = jsonParseRes.error ? (jsonParseRes.error.dispose(), null) : jsonParseRes.value

  let interrupted = false
  let cpuTimedOut = false
  let cpuDeadline = 0
  let oomTriggered = false
  let exited = false
  let ended = false
  let callSeq = 0
  let settledCount = 0
  let lastSettled = null
  let totalPendingCalls = 0
  let inFlightInputBytes = 0
  let timerSeq = 0
  let lastHeldElsewhere = Number.isFinite(frame.heldElsewhere) && frame.heldElsewhere > 0 ? frame.heldElsewhere : 0

  const pendingCalls = new Map()
  const queuedCalls = []
  let queuedHead = 0
  let returned = false
  const activeTimers = new Map()
  let mainPromiseHandle = null
  let helpers = null

  function clearAllTimers() {
    for (const entry of activeTimers.values()) {
      if (entry.isInterval) clearInterval(entry.handle)
      else clearTimeout(entry.handle)
      entry.fnHandle.dispose()
    }
    activeTimers.clear()
  }

  function flushQueuedCalls() {
    while (!ended && !exited && pendingCalls.size < wireWindow && queuedHead < queuedCalls.length) {
      const next = queuedCalls[queuedHead++]
      pendingCalls.set(next.id, {
        deferred: next.deferred,
        label: next.label,
        toolName: next.toolName,
        inputBytes: next.inputBytes,
        callSiteStack: next.callSiteStack,
      })
      writeEncodedParts(next.parts)
    }
    if (queuedHead > 0 && (queuedHead === queuedCalls.length || queuedHead >= 64)) {
      queuedCalls.splice(0, queuedHead)
      queuedHead = 0
    }
  }

  function disposeEval() {
    if (ended) return
    ended = true
    clearAllTimers()
    rt.removeInterruptHandler()
    rt.setMemoryLimit(-1)

    for (const entry of pendingCalls.values()) {
      entry.deferred.dispose()
    }
    pendingCalls.clear()
    for (let i = queuedHead; i < queuedCalls.length; i++) {
      queuedCalls[i].deferred.dispose()
    }
    queuedCalls.length = 0
    queuedHead = 0
    totalPendingCalls = 0

    if (mainPromiseHandle) {
      mainPromiseHandle.dispose()
      mainPromiseHandle = null
    }
    if (nativeJsonParse) {
      nativeJsonParse.dispose()
    }
    if (helpers) {
      helpers.registerExecuteResult.dispose()
      helpers.makeError.dispose()
      helpers.isArray.dispose()
      helpers.isError.dispose()
      helpers.isNull.dispose()
      helpers.isSame.dispose()
      helpers.isOneOf.dispose()
      helpers.keysOf.dispose()
      helpers.getStoreOps?.dispose()
      helpers.markReturned?.dispose()
      helpers.trackAsyncFn?.dispose()
      helpers.getLateErrors?.dispose()
      helpers = null
    }

    ctx.dispose()
    rt.dispose()
    onDone()
  }

  function callBoolHelper(helperFn, ...args) {
    const res = ctx.callFunction(helperFn, ctx.undefined, ...args)
    if (res.error) {
      res.error.dispose()
      return false
    }
    const out = ctx.dump(res.value) === true
    res.value.dispose()
    return out
  }

  function isNullHandle(handle) {
    if (helpers) return callBoolHelper(helpers.isNull, handle)
    return ctx.dump(handle) === null
  }

  function isSameHandle(a, b) {
    if (helpers) return callBoolHelper(helpers.isSame, a, b)
    return false
  }

  // Not ctx.getOwnPropertyNames(): with quickjs-emscripten-core 0.32 each call makes the engine
  // count 8 bytes less in use than there are. Once the count falls below zero every allocation
  // fails, so a script ran "out of memory" after some 1,700 tool calls.
  function keysOfHandle(handle) {
    const res = ctx.callFunction(helpers.keysOf, ctx.undefined, handle)
    if (res.error) {
      const msg = readErrorMessage(res.error)
      res.error.dispose()
      throw new TypeError(`Cannot read the keys of an object: ${msg}`)
    }
    const listH = res.value
    try {
      const keys = []
      const length = lengthOfHandle(listH)
      for (let i = 0; i < length; i++) {
        const keyH = ctx.getProp(listH, i)
        keys.push(ctx.getString(keyH))
        keyH.dispose()
      }
      return keys
    } finally {
      listH.dispose()
    }
  }

  function lengthOfHandle(handle) {
    const lenH = ctx.getProp(handle, 'length')
    try {
      return ctx.typeof(lenH) === 'number' ? ctx.getNumber(lenH) : 0
    } finally {
      lenH.dispose()
    }
  }

  // A value leaves the sandbox as JSON does it: an object is written out in full wherever the
  // value refers to it, so a small value can need gigabytes. `room` counts down the bytes the
  // JSON needs at least, and what cannot pass anyway is refused before it is built.
  function fromGuestHandle(handle, maxBytes = MAX_VALUE_BYTES) {
    const room = { maxBytes, left: maxBytes }
    return readGuestValue(handle, [], room)
  }

  function takeRoom(room, bytes) {
    room.left -= bytes
    if (room.left < 0) throw new ValueTooLargeError(`Value is too large to leave the script (exceeds IPC frame limit of ${room.maxBytes} bytes)`)
  }

  function readGuestValue(handle, ancestors, room) {
    if (cpuTimedOut || oomTriggered) throw new Error('Stopped while a value was read')
    const t = ctx.typeof(handle)
    if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined
    takeRoom(room, 1)
    if (t === 'boolean') return ctx.dump(handle) === true
    if (t === 'number') {
      const n = ctx.getNumber(handle)
      return Number.isFinite(n) ? n : null
    }
    if (t === 'string') {
      const value = ctx.getString(handle)
      takeRoom(room, Buffer.byteLength(value, 'utf8'))
      return value
    }
    if (t === 'bigint') throw new TypeError('Cannot serialize BigInt value')

    if (isNullHandle(handle)) return null

    // One call for all of them: a call into the sandbox costs far more than the comparison.
    if (ancestors.length > 0 && callBoolHelper(helpers.isOneOf, handle, ...ancestors)) {
      throw new TypeError('Cannot serialize circular structure')
    }

    ancestors.push(handle)
    try {
      const toJsonProp = ctx.getProp(handle, 'toJSON')
      const hasToJson = ctx.typeof(toJsonProp) === 'function'
      if (hasToJson) {
        const convertedRes = ctx.callFunction(toJsonProp, handle)
        toJsonProp.dispose()
        if (convertedRes.error) {
          const msg = readErrorMessage(convertedRes.error)
          convertedRes.error.dispose()
          throw new TypeError(`toJSON() threw: ${msg}`)
        }
        const converted = convertedRes.value
        try {
          if (!isSameHandle(converted, handle)) {
            return readGuestValue(converted, ancestors, room)
          }
        } finally {
          converted.dispose()
        }
      } else {
        toJsonProp.dispose()
      }

      if (helpers && callBoolHelper(helpers.isError, handle)) {
        const nameH = ctx.getProp(handle, 'name')
        let msgH
        try {
          msgH = ctx.getProp(handle, 'message')
          const name = ctx.typeof(nameH) === 'string' ? ctx.getString(nameH) : 'Error'
          const message = ctx.typeof(msgH) === 'string' ? ctx.getString(msgH) : String(ctx.dump(msgH) ?? '')
          return { name, message }
        } finally {
          msgH?.dispose()
          nameH.dispose()
        }
      }

      if (helpers && callBoolHelper(helpers.isArray, handle)) {
        const len = lengthOfHandle(handle)
        const out = []
        for (let i = 0; i < len; i++) {
          const itemH = ctx.getProp(handle, i)
          try {
            const val = readGuestValue(itemH, ancestors, room)
            out.push(val === undefined ? null : val)
          } finally {
            itemH.dispose()
          }
        }
        return out
      }

      const out = {}
      for (const k of keysOfHandle(handle)) {
        const valH = ctx.getProp(handle, k)
        try {
          const val = readGuestValue(valH, ancestors, room)
          if (val !== undefined) {
            takeRoom(room, Buffer.byteLength(k, 'utf8') + 3)
            Object.defineProperty(out, k, {
              value: val,
              writable: true,
              enumerable: true,
              configurable: true,
            })
          }
        } finally {
          valH.dispose()
        }
      }
      return out
    } finally {
      ancestors.pop()
    }
  }

  function readErrorMessage(errHandle) {
    if (ctx.typeof(errHandle) === 'object' && !isNullHandle(errHandle)) {
      const msgH = ctx.getProp(errHandle, 'message')
      const msg = ctx.typeof(msgH) === 'string' ? ctx.getString(msgH) : ''
      msgH.dispose()
      if (msg) return msg
    }
    return String(ctx.dump(errHandle) ?? 'Unknown error')
  }

  function extractErrorInfo(errHandle) {
    // Lift the script's limits before reading error properties so OOM/interrupt cannot block
    // diagnostics. An error can bring its own getters, so the read has limits of its own.
    const readUntil = Date.now() + ERROR_READ_MS
    const readHeapBytes = readMemoryUsedBytes(rt) + ERROR_READ_HEAP_BYTES
    let nextReadCheckAt = 0
    rt.setInterruptHandler(() => {
      const now = Date.now()
      if (now >= readUntil) return true
      if (now < nextReadCheckAt) return false
      nextReadCheckAt = now + MEM_CHECK_INTERVAL_MS
      return readMemoryUsedBytes(rt) > readHeapBytes
    })
    rt.setMemoryLimit(-1)

    let name = ''
    let rawMessage = ''
    let stack = ''
    let toolUseId

    if (ctx.typeof(errHandle) === 'object' && !isNullHandle(errHandle)) {
      const nameH = ctx.getProp(errHandle, 'name')
      const msgH = ctx.getProp(errHandle, 'message')
      const stackH = ctx.getProp(errHandle, 'stack')
      const idH = ctx.getProp(errHandle, 'toolUseId')

      if (ctx.typeof(nameH) === 'string') name = ctx.getString(nameH)
      if (ctx.typeof(msgH) === 'string') rawMessage = ctx.getString(msgH)
      if (ctx.typeof(stackH) === 'string') stack = ctx.getString(stackH)
      if (ctx.typeof(idH) === 'string') toolUseId = ctx.getString(idH)

      nameH.dispose()
      msgH.dispose()
      stackH.dispose()
      idH.dispose()
    } else {
      rawMessage = String(ctx.dump(errHandle) ?? '')
    }

    let origin = 'program'
    if (oomTriggered || /out of memory/i.test(rawMessage)) {
      origin = 'memory'
    } else if (interrupted || /interrupted/i.test(rawMessage)) {
      origin = 'interrupted'
    }

    let message = rawMessage
    if (origin === 'memory') {
      message = 'out of memory'
    } else if (origin === 'interrupted') {
      message = cpuTimedOut
        ? `Script CPU step limit exceeded (${stepCpuMs} ms)`
        : (rawMessage || 'Execution interrupted')
    } else if (name && name !== 'Error' && name !== 'InternalError' && !rawMessage.startsWith(`${name}:`)) {
      message = rawMessage ? `${name}: ${rawMessage}` : name
    }

    const position = parsePositionFromStack(stack, scriptOrigin)
    const error = { origin, message: message || 'Unknown error' }
    if (position) error.position = position
    if (lastSettled) error.settled = lastSettled
    if (toolUseId) error.toolUseId = toolUseId
    if (origin === 'memory' && lastHeldElsewhere > 0) error.heldElsewhere = lastHeldElsewhere
    return error
  }

  function finishWithError(errHandle) {
    if (ended) {
      if (errHandle?.alive) errHandle.dispose()
      return
    }
    if (exited) {
      if (errHandle?.alive) errHandle.dispose()
      disposeEval()
      return
    }
    let error
    try {
      error = extractErrorInfo(errHandle)
    } finally {
      if (errHandle?.alive) errHandle.dispose()
    }
    writeErrorFrame(error, queuedCalls.length - queuedHead)
    disposeEval()
  }

  function finishWithHostError(origin, message) {
    if (ended) return
    const error = { origin, message }
    if (lastSettled) error.settled = lastSettled
    if (origin === 'memory' && lastHeldElsewhere > 0) error.heldElsewhere = lastHeldElsewhere
    writeErrorFrame(error, queuedCalls.length - queuedHead)
    disposeEval()
  }

  function withStepCpuBudget(fn) {
    const outer = cpuDeadline
    if (stepCpuMs > 0) cpuDeadline = Date.now() + stepCpuMs
    try {
      return fn()
    } finally {
      cpuDeadline = outer
    }
  }

  function readStoreOps() {
    if (!helpers || !helpers.getStoreOps) return { ops: [], error: null }
    // The script is over: neither its memory limit nor its interrupt may cut this read short,
    // or the writes of a script that ended near heapBytes would be lost without a word.
    // With both lifted, nothing here may run code of the script (see getStoreOps).
    readingStoreOps = true
    try { rt.setMemoryLimit(-1) } catch {}
    try {
      const opsRes = ctx.callFunction(helpers.getStoreOps, ctx.undefined)
      if (opsRes.error) {
        opsRes.error.dispose()
        return { ops: [], error: 'Failed to collect store() operations from sandbox' }
      }
      const fieldsH = opsRes.value
      try {
        const field = (index) => {
          const valueH = ctx.getProp(fieldsH, index)
          try {
            return ctx.typeof(valueH) === 'string' ? ctx.getString(valueH) : undefined
          } finally {
            valueH.dispose()
          }
        }
        const refused = field('error')
        if (refused !== undefined) return { ops: [], error: refused }
        const lengthH = ctx.getProp(fieldsH, 'length')
        const length = ctx.getNumber(lengthH)
        lengthH.dispose()
        const ops = []
        for (let i = 0; i < length; i += 4) {
          const op = field(i)
          const key = field(i + 1)
          if (op === 'delete') {
            ops.push({ op, key })
            continue
          }
          const json = field(i + 2)
          // JSON.stringify and slice are the script's to replace, so either can be anything here.
          if (json === undefined) return { ops: [], error: 'Failed to read store() operations from sandbox' }
          ops.push({ op, key, json, desc: field(i + 3) ?? '' })
        }
        return { ops, error: null }
      } finally {
        fieldsH.dispose()
      }
    } catch (err) {
      return { ops: [], error: err instanceof Error ? err.message : String(err) }
    } finally {
      readingStoreOps = false
      try { rt.setMemoryLimit(heapBytes) } catch {}
    }
  }

  const MAX_LATE_ERRORS_READ = 65
  const MAX_LATE_ERROR_CHARS = 4096
  const MAX_LATE_ERRORS_TOTAL_BYTES = 256 * 1024

  function readLateErrors() {
    if (!helpers || !helpers.getLateErrors) return []
    readingStoreOps = true
    const readHeapLimit = heapBytes > 0 ? readMemoryUsedBytes(rt) + ERROR_READ_HEAP_BYTES : -1
    try { rt.setMemoryLimit(readHeapLimit) } catch {}
    try {
      const res = ctx.callFunction(helpers.getLateErrors, ctx.undefined)
      if (res.error) {
        res.error.dispose()
        return []
      }
      const fieldsH = res.value
      try {
        const lengthH = ctx.getProp(fieldsH, 'length')
        const rawLength = ctx.typeof(lengthH) === 'number' ? ctx.getNumber(lengthH) : 0
        lengthH.dispose()
        const droppedH = ctx.getProp(fieldsH, 'dropped')
        const rawDropped = ctx.typeof(droppedH) === 'number' ? ctx.getNumber(droppedH) : 0
        droppedH.dispose()
        const totalRecorded = Math.max(0, Math.floor(rawLength))
        const count = Math.min(totalRecorded, MAX_LATE_ERRORS_READ)
        let omitted = Math.max(0, Math.floor(rawDropped)) + (totalRecorded - count)
        const out = []
        let totalBytes = 0
        for (let i = 0; i < count; i++) {
          const itemH = ctx.getProp(fieldsH, i)
          try {
            if (ctx.typeof(itemH) === 'string') {
              const raw = ctx.getString(itemH)
              const clipped = raw.length > MAX_LATE_ERROR_CHARS ? `${raw.slice(0, MAX_LATE_ERROR_CHARS)}…` : raw
              const bytes = Buffer.byteLength(clipped, 'utf8')
              if (totalBytes + bytes > MAX_LATE_ERRORS_TOTAL_BYTES) {
                omitted += count - i
                break
              }
              totalBytes += bytes
              out.push(clipped)
            }
          } finally {
            itemH.dispose()
          }
        }
        if (omitted > 0) {
          out.push(`... and ${omitted} more unhandled rejection(s)`)
        }
        return out
      } finally {
        fieldsH.dispose()
      }
    } catch {
      return []
    } finally {
      readingStoreOps = false
      try { rt.setMemoryLimit(heapBytes) } catch {}
    }
  }

  function checkMainPromise() {
    if (ended || !mainPromiseHandle) return
    if (exited) {
      disposeEval()
      return
    }

    const state = ctx.getPromiseState(mainPromiseHandle)
    // Calls that were not awaited still belong to the script: ending here would cancel them.
    const waitsForCalls = state.type === 'fulfilled' && totalPendingCalls > 0
    if (waitsForCalls) {
      if (!returned) {
        returned = true
        if (helpers?.markReturned) {
          const markRes = ctx.callFunction(helpers.markReturned, ctx.undefined)
          if (markRes.error) markRes.error.dispose()
          else markRes.value.dispose()
        }
      }
      state.value.dispose()
    }
    if (state.type === 'pending' || waitsForCalls) {
      if (oomTriggered) {
        finishWithHostError('memory', 'out of memory')
      } else if (cpuTimedOut) {
        finishWithHostError('interrupted', `Script CPU step limit exceeded (${stepCpuMs} ms)`)
      } else if (interrupted) {
        finishWithHostError('interrupted', 'Execution cancelled')
      }
      return
    }

    if (state.type === 'rejected') {
      const errH = state.error
      try {
        finishWithError(errH)
      } finally {
        if (errH.alive) errH.dispose()
      }
      return
    }

    const valH = state.value
    if (oomTriggered) {
      valH.dispose()
      finishWithHostError('memory', 'out of memory')
      return
    }
    let rawReturn
    let returnValue
    let readError
    const ranOutBefore = cpuTimedOut || oomTriggered
    try {
      // A returned object can bring its own getters and toJSON().
      rawReturn = withStepCpuBudget(() => fromGuestHandle(valH))
    } catch (err) {
      readError = err
    }
    valH.dispose()
    if (!ranOutBefore && (cpuTimedOut || oomTriggered)) {
      if (oomTriggered) finishWithHostError('memory', 'out of memory')
      else finishWithHostError('interrupted', `Script CPU step limit exceeded (${stepCpuMs} ms)`)
      return
    }

    let { ops: storeOps, error: storeOpsError } = readStoreOps()
    let lateErrors = readLateErrors()
    let pendingAutoImageParts = null
    if (readError) {
      if (readError instanceof ValueTooLargeError && storeOps.length > 0) {
        returnValue = `[code-mode: return value omitted because it exceeded the ${MAX_VALUE_BYTES}-byte IPC frame limit]`
      } else {
        finishWithHostError('program', readError.message || String(readError))
        return
      }
    } else if (isPlainAutoReturnImage(rawReturn)) {
      const checkedImg = validateAndNormalizeImage(rawReturn)
      if (!checkedImg.error) {
        try {
          const { skeleton, slots, buffers } = liftStringSlots(checkedImg.image)
          const imgHeader = {
            type: 'image',
            autoReturn: true,
            slotTarget: 'value',
            value: skeleton,
          }
          if (slots.length > 0) imgHeader.slots = slots
          pendingAutoImageParts = encodeCheckedFrame(imgHeader, buffers)
          returnValue = undefined
        } catch {
          // Fall through to omitted-data text return if the image frame exceeds IPC limits.
          returnValue = omitImageData(rawReturn)
        }
      } else {
        returnValue = omitImageData(rawReturn)
      }
    } else {
      returnValue = omitImageData(rawReturn)
    }

    function buildDoneFrame(retVal, hasRet, ops, opsErr, errs = lateErrors) {
      let header
      let buffers = []
      if (ops.length > 0) {
        const { skeleton, slots, buffers: liftedBufs } = liftStringSlots({
          hasReturn: hasRet,
          returnValue: retVal,
          storeOps: ops,
        })
        header = {
          type: 'done',
          hasReturn: hasRet,
          slotTarget: 'payload',
          payload: skeleton,
        }
        if (slots.length > 0) header.slots = slots
        buffers = liftedBufs
      } else if (hasRet) {
        const { skeleton, slots, buffers: liftedBufs } = liftStringSlots(retVal)
        header = {
          type: 'done',
          hasReturn: true,
          slotTarget: 'returnValue',
          returnValue: skeleton,
        }
        if (slots.length > 0) header.slots = slots
        buffers = liftedBufs
      } else {
        header = { type: 'done', hasReturn: false }
      }
      if (opsErr) header.storeOpsError = opsErr
      if (errs.length > 0) header.lateErrors = errs
      if (activeTimers.size > 0) header.droppedTimers = activeTimers.size
      if (lastSettled) header.settled = lastSettled
      return { header, buffers }
    }

    const hasReturn = returnValue !== undefined
    let parts
    try {
      const built = buildDoneFrame(returnValue, hasReturn, storeOps, storeOpsError, lateErrors)
      parts = encodeCheckedFrame(built.header, built.buffers)
    } catch (err) {
      if (storeOps.length === 0) {
        if (lateErrors.length > 0) {
          let retryParts = null
          for (const trimmed of [[`${lateErrors.length} unhandled rejection(s) omitted to fit IPC frame limit`], []]) {
            try {
              const retryBuilt = buildDoneFrame(returnValue, hasReturn, storeOps, storeOpsError, trimmed)
              retryParts = encodeCheckedFrame(retryBuilt.header, retryBuilt.buffers)
              break
            } catch {}
          }
          if (retryParts) {
            writeEncodedParts(retryParts)
            disposeEval()
            return
          }
        }
        finishWithHostError('program', `Return value exceeds IPC frame limit: ${err instanceof Error ? err.message : String(err)}`)
        return
      }
      // Measure storeOps first so valid store() commits survive when returnValue or lateErrors
      // pushes the combined done frame past MAX_HEADER_BYTES or MAX_SLOTS_BYTES (32 MiB).
      try {
        let storeOnly = buildDoneFrame(undefined, false, storeOps, storeOpsError, lateErrors)
        if (!frameFitsLimits(storeOnly.header, storeOnly.buffers).fits && lateErrors.length > 0) {
          lateErrors = [`${lateErrors.length} unhandled rejection(s) omitted to fit IPC frame limit`]
          storeOnly = buildDoneFrame(undefined, false, storeOps, storeOpsError, lateErrors)
          if (!frameFitsLimits(storeOnly.header, storeOnly.buffers).fits) {
            lateErrors = []
            storeOnly = buildDoneFrame(undefined, false, storeOps, storeOpsError, lateErrors)
          }
        }
        if (!frameFitsLimits(storeOnly.header, storeOnly.buffers).fits) {
          storeOps = []
          storeOpsError = storeOpsError || `Store operations exceed IPC frame size limit (${MAX_SLOTS_BYTES} bytes)`
        }
        if (hasReturn) {
          const base = buildDoneFrame(undefined, false, storeOps, storeOpsError)
          const baseFit = frameFitsLimits(base.header, base.buffers)
          const availHeader = MAX_HEADER_BYTES - baseFit.headerBytes - 4096
          const availSlots = MAX_SLOTS_BYTES - baseFit.slotsBytes - 4096
          const previewBudget = Math.max(0, Math.min(MAX_TRUNCATED_RETURN_PREVIEW_BYTES, availHeader, availSlots))
          const suffix = '\n[code-mode: return value truncated to fit 32 MiB IPC frame limit]'
          const omitNotice = '[code-mode: return value omitted to fit 32 MiB IPC frame limit]'
          const truncatedReturn = typeof returnValue === 'string' && previewBudget >= 256
            ? truncateUtf8ForFrame(returnValue, previewBudget, suffix)
            : omitNotice
          let fallbackBuilt = buildDoneFrame(truncatedReturn, true, storeOps, storeOpsError)
          if (!frameFitsLimits(fallbackBuilt.header, fallbackBuilt.buffers).fits) {
            fallbackBuilt = buildDoneFrame(omitNotice, true, storeOps, storeOpsError)
          }
          if (!frameFitsLimits(fallbackBuilt.header, fallbackBuilt.buffers).fits) {
            fallbackBuilt = buildDoneFrame(undefined, false, storeOps, storeOpsError)
          }
          parts = encodeCheckedFrame(fallbackBuilt.header, fallbackBuilt.buffers)
        } else {
          const fallbackBuilt = buildDoneFrame(undefined, false, storeOps, storeOpsError)
          parts = encodeCheckedFrame(fallbackBuilt.header, fallbackBuilt.buffers)
        }
      } catch (fallbackErr) {
        finishWithHostError('program', `Return value exceeds IPC frame limit: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`)
        return
      }
    }
    if (pendingAutoImageParts !== null) {
      writeEncodedParts(pendingAutoImageParts)
    }
    writeEncodedParts(parts)
    disposeEval()
  }

  function pumpJobs() {
    if (ended) return
    if (cpuTimedOut) {
      finishWithHostError('interrupted', `Script CPU step limit exceeded (${stepCpuMs} ms)`)
      return
    }
    const jobRes = withStepCpuBudget(() => rt.executePendingJobs())
    if (jobRes.error) {
      const errH = jobRes.error
      try {
        finishWithError(errH)
      } finally {
        if (errH.alive) errH.dispose()
      }
      return
    }
    checkMainPromise()
  }

  let nextMemCheckAt = Date.now() + MEM_CHECK_INTERVAL_MS

  // QuickJS-ng WASM lacks malloc_usable_size, so rt.setMemoryLimit() only caps single
  // allocations; time-throttled dumpMemoryUsage() enforces cumulative heapBytes with
  // zero QuickJSHandle allocations inside the interrupt handler.
  let readingStoreOps = false
  rt.setInterruptHandler(() => {
    if (readingStoreOps) return false
    if (interrupted || exited) return true
    const now = Date.now()
    if (cpuDeadline > 0 && now >= cpuDeadline) {
      cpuTimedOut = true
      interrupted = true
      return true
    }
    if (heapBytes > 0 && now >= nextMemCheckAt) {
      nextMemCheckAt = now + MEM_CHECK_INTERVAL_MS
      if (readMemoryUsedBytes(rt) > heapBytes) {
        oomTriggered = true
        return true
      }
    }
    return false
  })

  // Build bridge object and initialize guest globals via bootstrap function.
  const bridgeObj = ctx.newObject()

  const callToolFn = ctx.newFunction('callTool', (toolNameH, pathH, labelH, inputH, stackH) => {
    if (ended || exited) return ctx.undefined
    if (totalPendingCalls >= maxPendingCalls) {
      return makeBridgeErrorHandle(ctx, 'RangeError', `Too many concurrent tool calls (limit: ${maxPendingCalls})`)
    }

    const toolName = ctx.getString(toolNameH)
    const path = fromGuestHandle(pathH)
    const label = ctx.getString(labelH)
    const callSiteStack = stackH && ctx.typeof(stackH) === 'string' ? ctx.getString(stackH) : ''

    let input
    try {
      input = inputH === undefined || ctx.typeof(inputH) === 'undefined' ? {} : fromGuestHandle(inputH, maxInflightInputBytes)
    } catch (err) {
      if (err instanceof ValueTooLargeError) {
        return makeBridgeErrorHandle(
          ctx,
          'RangeError',
          `In-flight tool input size (more than ${maxInflightInputBytes} bytes) exceeds limit (${maxInflightInputBytes} bytes)`,
        )
      }
      return makeBridgeErrorHandle(ctx, 'TypeError', err.message || String(err))
    }

    let lifted
    try {
      lifted = liftStringSlots(input)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, 'TypeError', err.message || String(err))
    }

    let inputBytes
    try {
      inputBytes = Buffer.byteLength(JSON.stringify(lifted.skeleton ?? null), 'utf8')
      for (let i = 0; i < lifted.buffers.length; i++) inputBytes += lifted.buffers[i].length
    } catch (err) {
      return makeBridgeErrorHandle(ctx, 'RangeError', err instanceof Error ? err.message : String(err))
    }
    if (inFlightInputBytes + inputBytes > maxInflightInputBytes) {
      return makeBridgeErrorHandle(
        ctx,
        'RangeError',
        `In-flight tool input size (${inFlightInputBytes + inputBytes} bytes) exceeds limit (${maxInflightInputBytes} bytes)`,
      )
    }

    const id = `call_${++callSeq}`
    const header = {
      type: 'tool_call',
      id,
      toolName,
      path,
      slotTarget: 'input',
      input: lifted.skeleton,
    }
    if (lifted.slots.length > 0) header.slots = lifted.slots
    let parts
    try {
      parts = encodeCheckedFrame(header, lifted.buffers)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, 'RangeError', err instanceof Error ? err.message : String(err))
    }

    const deferred = ctx.newPromise()
    totalPendingCalls++
    inFlightInputBytes += inputBytes
    if (pendingCalls.size < wireWindow && queuedHead === queuedCalls.length) {
      pendingCalls.set(id, { deferred, label, toolName, inputBytes, callSiteStack })
      writeEncodedParts(parts)
    } else {
      queuedCalls.push({ id, parts, deferred, label, toolName, inputBytes, callSiteStack })
    }

    return deferred.handle
  })
  ctx.setProp(bridgeObj, 'callTool', callToolFn)
  callToolFn.dispose()

  const emitTextFn = ctx.newFunction('emitText', (valH, isExecH) => {
    if (ended || exited) return ctx.undefined
    const isExec = isExecH !== undefined && ctx.dump(isExecH) === true
    let val
    try {
      val = valH === undefined ? undefined : fromGuestHandle(valH)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, err instanceof RangeError ? 'RangeError' : 'TypeError', err.message || String(err))
    }
    let parts
    try {
      const sanitized = omitImageData(val)
      const { skeleton, slots, buffers } = liftStringSlots(sanitized)
      const header = {
        type: 'text',
        slotTarget: 'value',
        value: skeleton,
      }
      if (isExec) header.render = 'execute'
      if (slots.length > 0) header.slots = slots
      parts = encodeCheckedFrame(header, buffers)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, 'RangeError', err instanceof Error ? err.message : String(err))
    }
    writeEncodedParts(parts)
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'emitText', emitTextFn)
  emitTextFn.dispose()

  const emitConsoleFn = ctx.newFunction('emitConsole', (itemsH) => {
    if (ended || exited) return ctx.undefined
    let items
    try {
      items = fromGuestHandle(itemsH)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, err instanceof RangeError ? 'RangeError' : 'TypeError', err.message || String(err))
    }
    let parts
    try {
      const cleaned = Array.isArray(items) ? items.map(item => formatConsoleValue(omitImageData(item))) : []
      const joined = cleaned.join(' ')
      const { skeleton, slots, buffers } = liftStringSlots(joined)
      const header = {
        type: 'text',
        slotTarget: 'value',
        value: skeleton,
      }
      if (slots.length > 0) header.slots = slots
      parts = encodeCheckedFrame(header, buffers)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, 'RangeError', err instanceof Error ? err.message : String(err))
    }
    writeEncodedParts(parts)
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'emitConsole', emitConsoleFn)
  emitConsoleFn.dispose()

  const emitImageFn = ctx.newFunction('emitImage', (valH) => {
    if (ended || exited) return ctx.undefined
    let val
    try {
      val = valH === undefined ? undefined : fromGuestHandle(valH)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, err instanceof RangeError ? 'RangeError' : 'TypeError', err.message || String(err))
    }
    const checked = validateAndNormalizeImage(val)
    if (checked.error) {
      return makeBridgeErrorHandle(ctx, 'TypeError', checked.error)
    }
    let parts
    try {
      const { skeleton, slots, buffers } = liftStringSlots(checked.image)
      const header = {
        type: 'image',
        slotTarget: 'value',
        value: skeleton,
      }
      if (slots.length > 0) header.slots = slots
      parts = encodeCheckedFrame(header, buffers)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, 'RangeError', err instanceof Error ? err.message : String(err))
    }
    writeEncodedParts(parts)
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'emitImage', emitImageFn)
  emitImageFn.dispose()

  const emitNotifyFn = ctx.newFunction('emitNotify', (msgH) => {
    if (ended || exited) return ctx.undefined
    let parts
    try {
      const message = ctx.getString(msgH)
      const { skeleton, slots, buffers } = liftStringSlots(message)
      const header = {
        type: 'notify',
        slotTarget: 'message',
        message: skeleton,
      }
      if (slots.length > 0) header.slots = slots
      parts = encodeCheckedFrame(header, buffers)
    } catch (err) {
      return makeBridgeErrorHandle(ctx, 'RangeError', err instanceof Error ? err.message : String(err))
    }
    writeEncodedParts(parts)
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'emitNotify', emitNotifyFn)
  emitNotifyFn.dispose()

  const emitExitFn = ctx.newFunction('emitExit', () => {
    if (ended || exited) return ctx.undefined
    const { ops: storeOps, error: storeOpsError } = readStoreOps()
    exited = true
    const remainingQueued = queuedCalls.length - queuedHead
    const droppedTimers = activeTimers.size
    clearAllTimers()
    if (storeOps.length > 0) {
      let parts = null
      let encodeErr = null
      try {
        const { skeleton, slots, buffers } = liftStringSlots(storeOps)
        const header = {
          type: 'exit',
          slotTarget: 'storeOps',
          storeOps: skeleton,
        }
        if (storeOpsError) header.storeOpsError = storeOpsError
        if (droppedTimers > 0) header.droppedTimers = droppedTimers
        if (remainingQueued > 0) header.queuedCalls = remainingQueued
        if (slots.length > 0) header.slots = slots
        if (lastSettled) header.settled = lastSettled
        parts = encodeCheckedFrame(header, buffers)
      } catch (err) {
        encodeErr = err instanceof Error ? err.message : String(err)
      }
      if (parts) {
        writeEncodedParts(parts)
      } else {
        const header = {
          type: 'exit',
          storeOpsError: storeOpsError || `store() operations exceed IPC frame limit: ${encodeErr}`,
        }
        if (droppedTimers > 0) header.droppedTimers = droppedTimers
        if (remainingQueued > 0) header.queuedCalls = remainingQueued
        if (lastSettled) header.settled = lastSettled
        writeFrame(header)
      }
    } else {
      const header = { type: 'exit' }
      if (storeOpsError) header.storeOpsError = storeOpsError
      if (droppedTimers > 0) header.droppedTimers = droppedTimers
      if (remainingQueued > 0) header.queuedCalls = remainingQueued
      if (lastSettled) header.settled = lastSettled
      writeFrame(header)
    }
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'emitExit', emitExitFn)
  emitExitFn.dispose()

  const setTimerFn = ctx.newFunction('setTimer', (fnH, delayH, isIntervalH) => {
    if (ended || exited) return ctx.newNumber(0)
    if (activeTimers.size >= MAX_TIMERS) {
      return makeBridgeErrorHandle(ctx, 'RangeError', `Too many active timers (limit: ${MAX_TIMERS})`)
    }
    const delayMs = ctx.getNumber(delayH)
    const isInterval = ctx.dump(isIntervalH) === true
    const id = ++timerSeq
    const dupFn = fnH.dup()

    const fire = () => {
      if (ended || exited || interrupted) return
      // Keep an invocation-scoped handle alive if the callback calls clearInterval(id) or exit().
      const invokeFn = isInterval ? dupFn.dup() : dupFn
      if (!isInterval) {
        activeTimers.delete(id)
      }
      const callRes = withStepCpuBudget(() => ctx.callFunction(invokeFn, ctx.undefined))
      if (!ended && invokeFn.alive) invokeFn.dispose()
      if (callRes.error) {
        const errH = callRes.error
        try {
          finishWithError(errH)
        } finally {
          if (errH.alive) errH.dispose()
        }
        return
      }
      if (callRes.value.alive) callRes.value.dispose()
      pumpJobs()
    }

    const handle = isInterval ? setInterval(fire, delayMs) : setTimeout(fire, delayMs)
    activeTimers.set(id, { handle, isInterval, fnHandle: dupFn })
    return ctx.newNumber(id)
  })
  ctx.setProp(bridgeObj, 'setTimer', setTimerFn)
  setTimerFn.dispose()

  const clearTimerFn = ctx.newFunction('clearTimer', (idH) => {
    if (idH === undefined || ctx.typeof(idH) !== 'number') return ctx.undefined
    const id = ctx.getNumber(idH)
    const entry = activeTimers.get(id)
    if (!entry) return ctx.undefined
    activeTimers.delete(id)
    if (entry.isInterval) clearInterval(entry.handle)
    else clearTimeout(entry.handle)
    entry.fnHandle.dispose()
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'clearTimer', clearTimerFn)
  clearTimerFn.dispose()

  const frameInputs = frame.payload && typeof frame.payload === 'object'
    ? frame.payload.inputs
    : frame.inputs
  const frameStoreSnapshot = frame.payload && typeof frame.payload === 'object'
    ? frame.payload.storeSnapshot
    : frame.storeSnapshot

  const storedJson = new Map()
  const storedMeta = Object.create(null)
  if (frameStoreSnapshot && typeof frameStoreSnapshot === 'object') {
    for (const key of Object.keys(frameStoreSnapshot)) {
      const { json, desc } = frameStoreSnapshot[key] ?? {}
      if (typeof json !== 'string') continue
      storedJson.set(key, json)
      storedMeta[key] = { bytes: Buffer.byteLength(json, 'utf8'), desc }
    }
  }
  const readStoredFn = ctx.newFunction('readStored', keyH => {
    const key = ctx.getString(keyH)
    try {
      const remaining = heapBytes > 0 ? Math.max(0, heapBytes - readMemoryUsedBytes(rt)) : Infinity
      return toGuestHandle(ctx, storedJson.get(key), { remaining })
    } catch {
      return makeBridgeErrorHandle(ctx, 'RangeError', `Stored value "${key}" does not fit in the memory left to this script`)
    }
  })
  ctx.setProp(bridgeObj, 'readStored', readStoredFn)
  readStoredFn.dispose()

  const isEvalStopped = () => interrupted || cpuTimedOut || oomTriggered || (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes)

  const readDiscoveryFn = ctx.newFunction('readDiscovery', () => {
    if (ended || exited) return ctx.undefined
    try {
      const remaining = heapBytes > 0 ? Math.max(0, heapBytes - readMemoryUsedBytes(rt)) : Infinity
      const handle = toGuestHandle(
        ctx,
        { catalog: evalDiscovery.catalog, toolDocs: evalDiscovery.toolDocs },
        Number.isFinite(remaining) ? { remaining } : null,
        nativeJsonParse,
        isEvalStopped,
      )
      if (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes) {
        handle.dispose()
        oomTriggered = true
        interrupted = true
        return { error: ctx.newError('out of memory') }
      }
      return handle
    } catch (err) {
      const actualOom = heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes
      if (actualOom) {
        oomTriggered = true
        interrupted = true
        return { error: ctx.newError('out of memory') }
      }
      const msg = err?.message || 'Failed to transfer tool discovery metadata'
      if (/out of memory/i.test(msg)) {
        // Pre-flight budget rejection caught before actual heap exhaustion: return a clean
        // catchable error without poisoning oomTriggered, matching readStored().
        return { error: ctx.newError('Tool discovery metadata does not fit in the memory left to this script') }
      }
      return { error: ctx.newError(msg) }
    }
  })
  ctx.setProp(bridgeObj, 'readDiscovery', readDiscoveryFn)
  readDiscoveryFn.dispose()

  const loadWebApisFn = ctx.newFunction('loadWebApis', () => {
    if (ended || exited) return ctx.undefined
    const res = ctx.evalCode(GUEST_WEB_APIS_SOURCE, '<guest-web-apis>')
    if (res.error) return res
    if (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes) {
      res.value.dispose()
      oomTriggered = true
      return { error: ctx.newError('out of memory') }
    }
    return res.value
  })
  ctx.setProp(bridgeObj, 'loadWebApis', loadWebApisFn)
  loadWebApisFn.dispose()

  let configHandle
  try {
    const remaining = heapBytes > 0 ? Math.max(0, heapBytes - readMemoryUsedBytes(rt)) : Infinity
    configHandle = toGuestHandle(ctx, {
      bindings: Array.isArray(frame.bindings) ? frame.bindings : [],
      inputs: frameInputs && typeof frameInputs === 'object' ? frameInputs : {},
      storeSnapshot: storedMeta,
      storeLimits: frame.storeLimits && typeof frame.storeLimits === 'object' ? frame.storeLimits : null,
      maxTimerDelayMs: MAX_TIMER_DELAY_MS,
    }, Number.isFinite(remaining) ? { remaining } : null, nativeJsonParse, isEvalStopped)
    if (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes) {
      configHandle.dispose()
      throw new RangeError('out of memory')
    }
  } catch (err) {
    bridgeObj.dispose()
    const msg = err?.message || 'Failed to transfer script config'
    const isOom = oomTriggered || /out of memory/i.test(msg) || (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes)
    if (isOom) finishWithHostError('memory', 'out of memory')
    else if (cpuTimedOut) finishWithHostError('interrupted', `Script CPU step limit exceeded (${stepCpuMs} ms)`)
    else if (interrupted) finishWithHostError('interrupted', 'Execution cancelled')
    else finishWithHostError('runtime', msg)
    return null
  }

  let bootEval
  try {
    bootEval = ctx.evalCode(BOOTSTRAP_SOURCE, '<sandbox-bootstrap>')
  } catch (err) {
    bridgeObj.dispose()
    configHandle.dispose()
    const msg = err?.message || 'Failed to evaluate sandbox bootstrap'
    const isOom = /out of memory/i.test(msg)
    finishWithHostError(isOom ? 'memory' : 'runtime', isOom ? 'out of memory' : msg)
    return null
  }
  if (bootEval.error) {
    const errH = bootEval.error
    bridgeObj.dispose()
    configHandle.dispose()
    try {
      finishWithError(errH)
    } finally {
      if (errH.alive) errH.dispose()
    }
    return null
  }
  const bootFn = bootEval.value
  let bootCall
  try {
    bootCall = ctx.callFunction(bootFn, ctx.undefined, bridgeObj, configHandle)
  } catch (err) {
    bootFn.dispose()
    bridgeObj.dispose()
    configHandle.dispose()
    const msg = err?.message || 'Failed to initialize sandbox bootstrap'
    const isOom = /out of memory/i.test(msg)
    finishWithHostError(isOom ? 'memory' : 'runtime', isOom ? 'out of memory' : msg)
    return null
  }
  bootFn.dispose()
  bridgeObj.dispose()
  configHandle.dispose()

  if (bootCall.error) {
    const errH = bootCall.error
    try {
      finishWithError(errH)
    } finally {
      if (errH.alive) errH.dispose()
    }
    return null
  }

  const helperObj = bootCall.value
  helpers = {
    registerExecuteResult: ctx.getProp(helperObj, 'registerExecuteResult'),
    makeError: ctx.getProp(helperObj, 'makeError'),
    isArray: ctx.getProp(helperObj, 'isArray'),
    isError: ctx.getProp(helperObj, 'isError'),
    isNull: ctx.getProp(helperObj, 'isNull'),
    isSame: ctx.getProp(helperObj, 'isSame'),
    isOneOf: ctx.getProp(helperObj, 'isOneOf'),
    keysOf: ctx.getProp(helperObj, 'keysOf'),
    getStoreOps: ctx.getProp(helperObj, 'getStoreOps'),
    markReturned: ctx.getProp(helperObj, 'markReturned'),
    trackAsyncFn: ctx.getProp(helperObj, 'trackAsyncFn'),
    getLateErrors: ctx.getProp(helperObj, 'getLateErrors'),
  }
  helperObj.dispose()

  writeFrame({ type: 'started' })

  // Defer user code by one immediate turn so the 'started' frame flushes even if user code spins.
  setImmediate(() => {
    if (ended) return
    if (interrupted) {
      finishWithHostError('interrupted', 'Execution cancelled')
      return
    }
    const codeText = String(frame.code ?? '')
    const trackFnName = typeof frame.trackFnName === 'string' && SAFE_TRACK_FN_NAME_RE.test(frame.trackFnName)
      ? frame.trackFnName
      : null
    let evalRes
    if (trackFnName) {
      const factorySource = `((${trackFnName}) => (async () => {\n${codeText}\n})())`
      const factoryRes = withStepCpuBudget(() => ctx.evalCode(factorySource, scriptOrigin))
      if (factoryRes.error) {
        evalRes = factoryRes
      } else {
        try {
          evalRes = withStepCpuBudget(() => ctx.callFunction(factoryRes.value, ctx.undefined, helpers.trackAsyncFn))
        } finally {
          factoryRes.value.dispose()
        }
      }
    } else {
      const wrapped = `(async () => {\n${codeText}\n})()`
      evalRes = withStepCpuBudget(() => ctx.evalCode(wrapped, scriptOrigin))
    }
    if (evalRes.error) {
      const errH = evalRes.error
      try {
        finishWithError(errH)
      } finally {
        if (errH.alive) errH.dispose()
      }
      return
    }
    mainPromiseHandle = evalRes.value
    pumpJobs()
  })

  return {
    handleToolResult(msg) {
      if (ended || exited) return
      if (Number.isFinite(msg.heldElsewhere) && msg.heldElsewhere >= 0) {
        lastHeldElsewhere = msg.heldElsewhere
      }
      const entry = pendingCalls.get(msg.id)
      if (!entry) return
      pendingCalls.delete(msg.id)
      totalPendingCalls = Math.max(0, totalPendingCalls - 1)
      inFlightInputBytes = Math.max(0, inFlightInputBytes - entry.inputBytes)
      lastSettled = { label: entry.label, ordinal: ++settledCount }

      if (msg.isError) {
        let errText
        if (typeof msg.value === 'string') {
          errText = msg.value
        } else if (msg.value && typeof msg.value === 'object' && typeof msg.value.message === 'string') {
          errText = msg.value.message
        } else {
          errText = msg.value !== undefined ? JSON.stringify(msg.value) : 'Tool call failed'
        }
        const fullMsg = `${entry.label}: ${errText}`
        let kindH
        let msgH
        let stackH
        let idH
        let transferErr = null
        try {
          const remaining = heapBytes > 0 ? Math.max(0, heapBytes - readMemoryUsedBytes(rt)) : Infinity
          const budget = Number.isFinite(remaining) ? { remaining } : null
          kindH = toGuestHandle(ctx, 'Error', budget)
          msgH = toGuestHandle(ctx, fullMsg, budget)
          stackH = toGuestHandle(ctx, entry.callSiteStack || '', budget)
          idH = toGuestHandle(ctx, msg.id, budget)
          if (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes) {
            throw new RangeError('out of memory')
          }
          const errRes = withStepCpuBudget(() => ctx.callFunction(helpers.makeError, ctx.undefined, kindH, msgH, stackH, idH))
          if (errRes.error) {
            errRes.error.dispose()
            if (oomTriggered || (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes)) {
              throw new RangeError('out of memory')
            }
            if (cpuTimedOut) {
              throw new Error(`Script CPU step limit exceeded (${stepCpuMs} ms)`)
            }
            const safeFallbackMsg = fullMsg.length > 4096 ? `${fullMsg.slice(0, 4096)}…` : fullMsg
            const fallbackErr = ctx.newError(safeFallbackMsg)
            if (ctx.typeof(fallbackErr) !== 'object') {
              fallbackErr.dispose()
              throw new RangeError('out of memory')
            }
            try {
              entry.deferred.reject(fallbackErr)
            } finally {
              fallbackErr.dispose()
            }
          } else {
            try {
              entry.deferred.reject(errRes.value)
            } finally {
              errRes.value.dispose()
            }
          }
        } catch (err) {
          transferErr = err
        } finally {
          kindH?.dispose()
          msgH?.dispose()
          stackH?.dispose()
          idH?.dispose()
          entry.deferred.dispose()
        }
        if (transferErr) {
          if (oomTriggered) {
            finishWithHostError('memory', 'out of memory')
          } else if (cpuTimedOut) {
            finishWithHostError('interrupted', `Script CPU step limit exceeded (${stepCpuMs} ms)`)
          } else {
            const errMsg = transferErr?.message || 'Failed to transfer tool error'
            const isOom = /out of memory/i.test(errMsg)
            finishWithHostError(isOom ? 'memory' : 'runtime', isOom ? 'out of memory' : errMsg)
          }
          return
        }
      } else {
        let valH
        try {
          const remaining = heapBytes > 0 ? Math.max(0, heapBytes - readMemoryUsedBytes(rt)) : Infinity
          valH = toGuestHandle(ctx, msg.value, Number.isFinite(remaining) ? { remaining } : null, nativeJsonParse, isEvalStopped)
          if (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes) {
            valH.dispose()
            throw new RangeError('out of memory')
          }
        } catch (err) {
          entry.deferred.dispose()
          const errMsg = err?.message || 'Failed to transfer tool result'
          const isOom = oomTriggered || /out of memory/i.test(errMsg) || (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes)
          if (isOom) finishWithHostError('memory', 'out of memory')
          else if (cpuTimedOut) finishWithHostError('interrupted', `Script CPU step limit exceeded (${stepCpuMs} ms)`)
          else if (interrupted) finishWithHostError('interrupted', 'Execution cancelled')
          else finishWithHostError('runtime', errMsg)
          return
        }
        let resolveErr = null
        try {
          // Resolving looks up `then` on the value, which a script can define on Object.prototype.
          withStepCpuBudget(() => {
            if (msg.isExecuteResult && msg.value !== null && typeof msg.value === 'object') {
              const regRes = ctx.callFunction(helpers.registerExecuteResult, ctx.undefined, valH)
              if (regRes.error) regRes.error.dispose()
              else regRes.value.dispose()
            }
            entry.deferred.resolve(valH)
          })
        } catch (err) {
          resolveErr = err
        } finally {
          valH.dispose()
          entry.deferred.dispose()
        }
        if (resolveErr) {
          const errMsg = resolveErr?.message || 'Failed to resolve tool result'
          const isOom = /out of memory/i.test(errMsg)
          finishWithHostError(isOom ? 'memory' : 'runtime', isOom ? 'out of memory' : errMsg)
          return
        }
      }

      pumpJobs()
      if (!ended && !exited) flushQueuedCalls()
    },
    cancel() {
      if (ended) return
      interrupted = true
      if (!exited) {
        finishWithHostError('interrupted', 'Execution cancelled')
      }
    },
    abortOnDisconnect() {
      if (!ended) disposeEval()
    },
  }
}

function runDryRunEvaluation(quickjs, frame, evalDiscovery, onDone) {
  const scriptOrigin = typeof frame.scriptOrigin === 'string' && frame.scriptOrigin.length > 0
    ? frame.scriptOrigin
    : 'script.js'
  const limits = frame.limits && typeof frame.limits === 'object' ? frame.limits : {}
  const timeoutMs = Number.isFinite(frame.timeoutMs) && frame.timeoutMs > 0
    ? frame.timeoutMs
    : DEFAULT_DRY_RUN_TIMEOUT_MS
  const heapBytes = Number.isFinite(limits.heapBytes) && limits.heapBytes > 0
    ? limits.heapBytes
    : DEFAULT_DRY_RUN_HEAP_BYTES
  const stackBytes = Number.isFinite(limits.stackBytes) && limits.stackBytes > 0
    ? limits.stackBytes
    : DEFAULT_STACK_BYTES
  const maxRecordedCalls = Number.isFinite(limits.maxRecordedCalls) && limits.maxRecordedCalls > 0
    ? limits.maxRecordedCalls
    : DEFAULT_DRY_RUN_MAX_CALLS

  const rt = quickjs.newRuntime()
  readMemoryAfterGrowth(rt)
  rt.setMemoryLimit(heapBytes)
  rt.setMaxStackSize(stackBytes)
  const ctx = rt.newContext()
  const jsonParseRes = ctx.evalCode('JSON.parse', '<dry-native-json-parse>')
  const nativeJsonParse = jsonParseRes.error ? (jsonParseRes.error.dispose(), null) : jsonParseRes.value

  const recordedCalls = []
  const unboundCalls = []
  let callsOverflowed = false
  let ended = false
  let exited = false
  let interrupted = false
  let timedOut = false
  let oomTriggered = false
  let deadline = Date.now() + timeoutMs
  let mainPromiseHandle = null

  function disposeDryRun() {
    if (ended) return
    ended = true
    rt.removeInterruptHandler()
    rt.setMemoryLimit(-1)
    if (mainPromiseHandle) {
      mainPromiseHandle.dispose()
      mainPromiseHandle = null
    }
    if (nativeJsonParse) {
      nativeJsonParse.dispose()
    }
    ctx.dispose()
    rt.dispose()
    onDone()
  }

  function sendDryResult(payload) {
    if (ended) return
    try {
      writeFrame({
        type: 'dry_run_result',
        ...(callsOverflowed ? { callsOverflowed: true } : {}),
        ...payload,
        recordedCalls,
        unboundCalls,
      })
    } catch (err) {
      writeFrame({
        type: 'dry_run_result',
        ok: false,
        truncated: true,
        reason: 'error',
        error: `Dry-run result exceeds IPC frame limit: ${err instanceof Error ? err.message : String(err)}`,
        recordedCalls: [],
        unboundCalls: [],
      })
    }
    disposeDryRun()
  }

  function readDryErrorMessage(errHandle) {
    // Lift the script's limits before reading error properties so OOM/timeout cannot block
    // diagnostics, while still bounding error getters with their own CPU and heap budget.
    const readMs = Math.min(ERROR_READ_MS, Math.max(100, Math.min(timeoutMs, 250)))
    const readUntil = Date.now() + readMs
    const readHeapBytes = readMemoryUsedBytes(rt) + ERROR_READ_HEAP_BYTES
    let nextReadCheckAt = 0
    let readAborted = false
    rt.setInterruptHandler(() => {
      const now = Date.now()
      if (now >= readUntil) {
        readAborted = true
        return true
      }
      if (now < nextReadCheckAt) return false
      nextReadCheckAt = now + MEM_CHECK_INTERVAL_MS
      if (readMemoryUsedBytes(rt) > readHeapBytes) {
        readAborted = true
        return true
      }
      return false
    })
    rt.setMemoryLimit(readHeapBytes)
    try {
      if (ctx.typeof(errHandle) === 'object') {
        const msgH = ctx.getProp(errHandle, 'message')
        try {
          if (readAborted) return 'Dry-run error'
          const msg = ctx.typeof(msgH) === 'string' ? ctx.getString(msgH) : ''
          return msg || 'Dry-run error'
        } finally {
          msgH.dispose()
        }
      }
      const dumped = ctx.dump(errHandle)
      if (readAborted) return 'Dry-run error'
      return String(dumped ?? 'Dry-run error')
    } catch {
      return 'Dry-run error'
    }
  }

  function readStringArray(arrHandle) {
    const out = []
    if (!arrHandle || ctx.typeof(arrHandle) !== 'object') return out
    const lenH = ctx.getProp(arrHandle, 'length')
    const len = ctx.typeof(lenH) === 'number' ? ctx.getNumber(lenH) : 0
    lenH.dispose()
    for (let i = 0; i < len; i++) {
      const itemH = ctx.getProp(arrHandle, i)
      if (ctx.typeof(itemH) === 'string') out.push(ctx.getString(itemH))
      itemH.dispose()
    }
    return out
  }

  let nextMemCheckAt = Date.now() + MEM_CHECK_INTERVAL_MS

  rt.setInterruptHandler(() => {
    if (interrupted || exited) return true
    const now = Date.now()
    if (now >= deadline) {
      timedOut = true
      return true
    }
    if (heapBytes > 0 && now >= nextMemCheckAt) {
      nextMemCheckAt = now + MEM_CHECK_INTERVAL_MS
      if (readMemoryUsedBytes(rt) > heapBytes) {
        oomTriggered = true
        return true
      }
    }
    return false
  })

  const bridgeObj = ctx.newObject()

  const recordCallFn = ctx.newFunction('recordCall', (toolNameH, pathH, inputJsonH, rawArgTypeH, argCountH, stackH) => {
    if (ended || exited) return ctx.undefined
    if (recordedCalls.length >= maxRecordedCalls) {
      callsOverflowed = true
      return ctx.undefined
    }

    const toolName = ctx.getString(toolNameH)
    const path = readStringArray(pathH)
    const rawArgType = ctx.typeof(rawArgTypeH) === 'string' ? ctx.getString(rawArgTypeH) : 'undefined'
    const argCount = ctx.typeof(argCountH) === 'number' ? ctx.getNumber(argCountH) : 0
    const callSiteStack = stackH && ctx.typeof(stackH) === 'string' ? ctx.getString(stackH) : ''
    const pos = parsePositionFromStack(callSiteStack, scriptOrigin)

    let input = { value: undefined, tainted: false, taintedPaths: [], undefinedPaths: [] }
    let hasDynamicSource = false
    if (inputJsonH && ctx.typeof(inputJsonH) === 'string') {
      try {
        const parsed = JSON.parse(ctx.getString(inputJsonH))
        if (parsed && typeof parsed === 'object') {
          hasDynamicSource = Boolean(parsed.hasDynamicSource)
          input = {
            value: parsed.value,
            tainted: Boolean(parsed.tainted),
            taintedPaths: Array.isArray(parsed.taintedPaths) ? parsed.taintedPaths : [],
            undefinedPaths: Array.isArray(parsed.undefinedPaths) ? parsed.undefinedPaths : [],
          }
        }
      } catch {
        input = { value: TAINT_SENTINEL, tainted: true, taintedPaths: [], undefinedPaths: [] }
      }
    }

    const entry = {
      path,
      dotPath: path.join('.'),
      toolName,
      input,
      rawArgType,
      argCount,
      hasDynamicSource,
    }
    if (pos) {
      entry.line = pos.line
      entry.column = pos.column
    }
    recordedCalls.push(entry)
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'recordCall', recordCallFn)
  recordCallFn.dispose()

  const recordUnboundFn = ctx.newFunction('recordUnbound', (pathH, stackH) => {
    if (ended || exited) return ctx.undefined
    if (unboundCalls.length >= maxRecordedCalls) {
      callsOverflowed = true
      return ctx.undefined
    }

    const path = readStringArray(pathH)
    const callSiteStack = stackH && ctx.typeof(stackH) === 'string' ? ctx.getString(stackH) : ''
    const pos = parsePositionFromStack(callSiteStack, scriptOrigin)
    const entry = {
      path,
      dotPath: path.join('.'),
      unbound: true,
    }
    if (pos) {
      entry.line = pos.line
      entry.column = pos.column
    }
    unboundCalls.push(entry)
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'recordUnbound', recordUnboundFn)
  recordUnboundFn.dispose()

  const emitExitFn = ctx.newFunction('emitExit', () => {
    exited = true
    return ctx.undefined
  })
  ctx.setProp(bridgeObj, 'emitExit', emitExitFn)
  emitExitFn.dispose()

  const isDryStopped = () => interrupted || timedOut || oomTriggered || (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes)

  const readDiscoveryFn = ctx.newFunction('readDiscovery', () => {
    if (ended || exited) return ctx.undefined
    try {
      const remaining = heapBytes > 0 ? Math.max(0, heapBytes - readMemoryUsedBytes(rt)) : Infinity
      const handle = toGuestHandle(
        ctx,
        { catalog: evalDiscovery.catalog, toolDocs: evalDiscovery.toolDocs },
        Number.isFinite(remaining) ? { remaining } : null,
        nativeJsonParse,
        isDryStopped,
      )
      if (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes) {
        handle.dispose()
        oomTriggered = true
        interrupted = true
        return { error: ctx.newError('out of memory') }
      }
      return handle
    } catch (err) {
      const actualOom = heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes
      if (actualOom) {
        oomTriggered = true
        interrupted = true
        return { error: ctx.newError('out of memory') }
      }
      const msg = err?.message || 'Failed to transfer dry-run discovery metadata'
      if (/out of memory/i.test(msg)) {
        return { error: ctx.newError('Tool discovery metadata does not fit in the memory left to this script') }
      }
      return { error: ctx.newError(msg) }
    }
  })
  ctx.setProp(bridgeObj, 'readDiscovery', readDiscoveryFn)
  readDiscoveryFn.dispose()

  const loadWebApisFn = ctx.newFunction('loadWebApis', () => {
    if (ended || exited) return ctx.undefined
    const res = ctx.evalCode(GUEST_WEB_APIS_SOURCE, '<guest-web-apis>')
    if (res.error) return res
    if (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes) {
      res.value.dispose()
      oomTriggered = true
      return { error: ctx.newError('out of memory') }
    }
    return res.value
  })
  ctx.setProp(bridgeObj, 'loadWebApis', loadWebApisFn)
  loadWebApisFn.dispose()

  let configHandle
  try {
    const remaining = heapBytes > 0 ? Math.max(0, heapBytes - readMemoryUsedBytes(rt)) : Infinity
    configHandle = toGuestHandle(ctx, {
      bindings: Array.isArray(frame.bindings) ? frame.bindings : [],
      inputs: frame.inputs && typeof frame.inputs === 'object' ? frame.inputs : {},
      storeKeysMeta: Array.isArray(frame.storeKeysMeta) ? frame.storeKeysMeta : undefined,
      taintSentinelJson: JSON.stringify(TAINT_SENTINEL),
    }, Number.isFinite(remaining) ? { remaining } : null, nativeJsonParse, isDryStopped)
    if (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes) {
      configHandle.dispose()
      throw new RangeError('out of memory')
    }
  } catch (err) {
    bridgeObj.dispose()
    const msg = err?.message || 'Failed to transfer dry-run config'
    const isOom = oomTriggered || /out of memory/i.test(msg) || (heapBytes > 0 && readMemoryUsedBytes(rt) > heapBytes)
    const reason = isOom ? 'memory' : timedOut ? 'timeout' : interrupted ? 'cancelled' : 'error'
    sendDryResult({
      ok: false,
      truncated: true,
      reason,
      ...(reason === 'error' ? { error: msg } : {}),
    })
    return null
  }

  let bootEval
  try {
    bootEval = ctx.evalCode(DRY_RUN_BOOTSTRAP_SOURCE, '<dry-run-bootstrap>')
  } catch (err) {
    bridgeObj.dispose()
    configHandle.dispose()
    const msg = err?.message || 'Failed to evaluate dry-run bootstrap'
    const isOom = /out of memory/i.test(msg)
    sendDryResult({
      ok: false,
      truncated: true,
      reason: isOom ? 'memory' : 'error',
      ...(isOom ? {} : { error: msg }),
    })
    return null
  }
  if (bootEval.error) {
    const errH = bootEval.error
    bridgeObj.dispose()
    configHandle.dispose()
    const msg = readDryErrorMessage(errH)
    errH.dispose()
    sendDryResult({ ok: false, truncated: true, reason: /out of memory/i.test(msg) ? 'memory' : 'error', error: msg })
    return null
  }
  const bootFn = bootEval.value
  let bootCall
  try {
    bootCall = ctx.callFunction(bootFn, ctx.undefined, bridgeObj, configHandle)
  } catch (err) {
    bootFn.dispose()
    bridgeObj.dispose()
    configHandle.dispose()
    const msg = err?.message || 'Failed to initialize dry-run bootstrap'
    const isOom = /out of memory/i.test(msg)
    sendDryResult({
      ok: false,
      truncated: true,
      reason: isOom ? 'memory' : 'error',
      ...(isOom ? {} : { error: msg }),
    })
    return null
  }
  bootFn.dispose()
  bridgeObj.dispose()
  configHandle.dispose()

  if (bootCall.error) {
    const errH = bootCall.error
    const msg = readDryErrorMessage(errH)
    errH.dispose()
    sendDryResult({ ok: false, truncated: true, reason: /out of memory/i.test(msg) ? 'memory' : 'error', error: msg })
    return null
  }
  bootCall.value.dispose()

  setImmediate(() => {
    if (ended) return
    if (interrupted) {
      sendDryResult({ ok: false, truncated: true, reason: 'cancelled' })
      return
    }
    deadline = Date.now() + timeoutMs

    const wrapped = `(async () => {\n${String(frame.code ?? '')}\n})()`
    const evalRes = ctx.evalCode(wrapped, scriptOrigin)
    if (evalRes.error) {
      const errH = evalRes.error
      const msg = readDryErrorMessage(errH)
      errH.dispose()
      if (exited) {
        sendDryResult({ ok: true, truncated: false })
      } else if (timedOut) {
        sendDryResult({ ok: false, truncated: true, reason: 'timeout' })
      } else if (oomTriggered || /out of memory/i.test(msg)) {
        sendDryResult({ ok: false, truncated: true, reason: 'memory' })
      } else if (interrupted) {
        sendDryResult({ ok: false, truncated: true, reason: 'cancelled' })
      } else {
        sendDryResult({ ok: false, truncated: true, reason: 'error', error: msg })
      }
      return
    }

    mainPromiseHandle = evalRes.value
    const jobRes = rt.executePendingJobs()
    if (jobRes.error) {
      const errH = jobRes.error
      const msg = readDryErrorMessage(errH)
      errH.dispose()
      if (exited) {
        sendDryResult({ ok: true, truncated: false })
      } else if (timedOut) {
        sendDryResult({ ok: false, truncated: true, reason: 'timeout' })
      } else if (oomTriggered || /out of memory/i.test(msg)) {
        sendDryResult({ ok: false, truncated: true, reason: 'memory' })
      } else if (interrupted) {
        sendDryResult({ ok: false, truncated: true, reason: 'cancelled' })
      } else {
        sendDryResult({ ok: false, truncated: true, reason: 'error', error: msg })
      }
      return
    }

    if (exited) {
      sendDryResult({ ok: true, truncated: false })
      return
    }

    const state = ctx.getPromiseState(mainPromiseHandle)
    if (state.type === 'fulfilled') {
      state.value.dispose()
      sendDryResult({ ok: true, truncated: false })
      return
    }

    if (state.type === 'rejected') {
      const errH = state.error
      const msg = readDryErrorMessage(errH)
      errH.dispose()
      if (exited) {
        sendDryResult({ ok: true, truncated: false })
      } else if (timedOut) {
        sendDryResult({ ok: false, truncated: true, reason: 'timeout' })
      } else if (oomTriggered || /out of memory/i.test(msg)) {
        sendDryResult({ ok: false, truncated: true, reason: 'memory' })
      } else if (interrupted) {
        sendDryResult({ ok: false, truncated: true, reason: 'cancelled' })
      } else {
        sendDryResult({ ok: false, truncated: true, reason: 'error', error: msg })
      }
      return
    }

    // Promise stayed pending with no real async I/O in dry-run (e.g., setTimeout wait).
    const reason = timedOut
      ? 'timeout'
      : oomTriggered
        ? 'memory'
        : interrupted
          ? 'cancelled'
          : 'pending'
    sendDryResult({ ok: false, truncated: true, reason })
  })

  return {
    handleToolResult() {},
    cancel() {
      if (ended) return
      interrupted = true
      sendDryResult({ ok: false, truncated: true, reason: 'cancelled' })
    },
    abortOnDisconnect() {
      if (!ended) disposeDryRun()
    },
  }
}

async function main() {
  const quickjs = await newQuickJSWASMModuleFromVariant(variant)
  let activeEval = null
  let cachedDiscovery = { catalog: [], toolDocs: {} }

  function resolveDiscovery(frame) {
    if (frame.reuseDiscovery === true) return cachedDiscovery
    cachedDiscovery = {
      catalog: Array.isArray(frame.catalog) ? frame.catalog : [],
      toolDocs: frame.toolDocs && typeof frame.toolDocs === 'object' ? frame.toolDocs : {},
    }
    return cachedDiscovery
  }

  const reader = createFrameReader({
    onFrame(frame) {
      if (frame.type === 'eval') {
        if (activeEval) {
          writeFrame({
            type: 'error',
            error: { origin: 'runtime', message: 'Worker already has an active evaluation' },
          })
          return
        }
        activeEval = runEvaluation(quickjs, frame, resolveDiscovery(frame), () => {
          activeEval = null
        })
        return
      }

      if (frame.type === 'dry_run') {
        if (activeEval) {
          writeFrame({
            type: 'dry_run_result',
            ok: false,
            truncated: true,
            reason: 'busy',
            error: 'Worker already has an active evaluation',
            recordedCalls: [],
            unboundCalls: [],
          })
          return
        }
        activeEval = runDryRunEvaluation(quickjs, frame, resolveDiscovery(frame), () => {
          activeEval = null
        })
        return
      }

      if (frame.type === 'tool_result') {
        if (activeEval) activeEval.handleToolResult(frame)
        return
      }

      if (frame.type === 'cancel') {
        if (activeEval) activeEval.cancel()
        return
      }
    },
    onError(err) {
      try {
        writeErrorFrame({ origin: 'runtime', message: `IPC protocol error: ${err?.message || String(err)}` })
      } catch {}
      if (activeEval) activeEval.abortOnDisconnect()
      process.exit(1)
    },
  })

  process.stdin.on('data', chunk => reader.push(chunk))
  process.stdin.on('end', () => {
    if (activeEval) activeEval.abortOnDisconnect()
    process.exit(0)
  })
  process.stdin.on('error', () => {
    if (activeEval) activeEval.abortOnDisconnect()
    process.exit(0)
  })
  process.stdout.on('error', () => {
    if (activeEval) activeEval.abortOnDisconnect()
    process.exit(0)
  })

  writeFrame({ type: 'ready', protocolVersion: PROTOCOL_VERSION })
}

main().catch(err => {
  try {
    writeFrame({
      type: 'error',
      error: { origin: 'runtime', message: err?.message || String(err) },
    })
  } catch {}
  process.exit(1)
})
