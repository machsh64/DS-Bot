import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { probePermissionFlag as probePermissionWithEnv, unpackedAsarPath, workerReadAllowArgs } from '../sandbox-permission.js'
import {
  DEFAULT_HEAP_BYTES,
  DEFAULT_MAX_PENDING_CALLS,
  MAX_HEADER_BYTES,
  MAX_SLOTS_BYTES,
  PROTOCOL_VERSION,
  createFrameReader,
  encodeFrame,
  liftStringSlots,
  omitImageData,
} from './protocol.js'

const WORKER_MODULE_PATH = join(import.meta.dirname, 'sandbox-worker.mjs')

let cachedAcorn = null
function getAcorn() {
  if (!cachedAcorn) {
    cachedAcorn = createRequire(import.meta.url)('acorn')
  }
  return cachedAcorn
}

function findAsyncKeywordSpan(acorn, code, from, to) {
  const slice = code.slice(from, to)
  try {
    for (const token of acorn.tokenizer(slice, { ecmaVersion: 'latest' })) {
      if (token.type?.label === 'name' && token.value === 'async') {
        return { start: from + token.start, end: from + token.end }
      }
    }
  } catch {
    // Ignore incomplete slices; QuickJS reports syntax errors directly.
  }
  return null
}

function findParamsCloseOffset(acorn, code, from, to) {
  const slice = code.slice(from, to)
  let lastEnd = -1
  try {
    for (const token of acorn.tokenizer(slice, { ecmaVersion: 'latest' })) {
      if (token.type?.label === ')') {
        lastEnd = from + token.end
      }
    }
  } catch {
    return -1
  }
  return lastEnd
}

function hasUseStrictDirective(statements) {
  if (!Array.isArray(statements)) return false
  for (const stmt of statements) {
    if (stmt && stmt.type === 'ExpressionStatement' && typeof stmt.directive === 'string') {
      if (stmt.directive === 'use strict') return true
      continue
    }
    break
  }
  return false
}

function expectedParamCount(params) {
  if (!Array.isArray(params)) return 0
  let count = 0
  for (const p of params) {
    if (!p || p.type === 'AssignmentPattern' || p.type === 'RestElement') break
    count += 1
  }
  return count
}

function directiveEndOffset(statements, fallbackStart) {
  let offset = fallbackStart
  for (const stmt of statements) {
    if (stmt && stmt.type === 'ExpressionStatement' && typeof stmt.directive === 'string') {
      offset = stmt.end
      continue
    }
    break
  }
  return offset
}

function findOpenBraceOffset(acorn, code, from, to) {
  const slice = code.slice(from, to)
  try {
    for (const token of acorn.tokenizer(slice, { ecmaVersion: 'latest' })) {
      if (token.type?.label === '{') {
        return from + token.end
      }
    }
  } catch {
    return -1
  }
  return -1
}

// Wrap async functions/methods in the host process (keeping sandbox-worker.mjs free of acorn
// and --permission allowlist expansion) without adding newlines so QuickJS line numbers stay exact.
// Trade-off: recursive self-calls inside named async function expressions and sloppy-mode
// parameter-to-arguments aliasing inside async methods remain unwrapped/outer-bound.
export function instrumentAsyncFunctions(code) {
  if (typeof code !== 'string' || !/\basync\b/.test(code)) {
    return { code, trackFnName: null }
  }
  const acorn = getAcorn()
  let ast
  try {
    ast = acorn.parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    })
  } catch {
    return { code, trackFnName: null }
  }

  let trackFnName = '__t'
  while (code.includes(trackFnName)) trackFnName += '_'
  let paramPrefix = '__p'
  while (code.includes(paramPrefix)) paramPrefix += '_'

  const edits = []
  let hasAsync = false

  function walkStatements(statements, containerStart) {
    if (!Array.isArray(statements) || statements.length === 0) return
    const declAsyncByName = new Map()
    for (const stmt of statements) {
      if (stmt && stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
        declAsyncByName.set(stmt.id.name, Boolean(stmt.async && !stmt.generator))
      }
    }
    const hoistedNames = []
    for (const [name, isAsync] of declAsyncByName) {
      if (isAsync) hoistedNames.push(name)
    }
    if (hoistedNames.length > 0) {
      hasAsync = true
      const insertAt = directiveEndOffset(statements, containerStart)
      const prefix = insertAt > containerStart && code[insertAt - 1] !== ';' ? ';' : ''
      const assigns = hoistedNames.map(n => `${n}=${trackFnName}(${n});`).join('')
      edits.push({ pos: insertAt, delLen: 0, text: prefix + assigns, order: 0 })
    }
    for (const stmt of statements) walk(stmt, null)
  }

  function walk(node, parent) {
    if (!node || typeof node !== 'object') return

    if (node.type === 'Program') {
      walkStatements(node.body, 0)
      return
    }
    if (node.type === 'BlockStatement') {
      walkStatements(node.body, node.start + 1)
      return
    }
    if (node.type === 'StaticBlock') {
      const bodyStart = findOpenBraceOffset(acorn, code, node.start, node.end)
      if (bodyStart >= 0) {
        walkStatements(node.body, bodyStart)
      } else {
        for (const stmt of node.body ?? []) walk(stmt, node)
      }
      return
    }
    if (node.type === 'SwitchStatement') {
      if (node.discriminant) walk(node.discriminant, node)
      const cases = Array.isArray(node.cases) ? node.cases : []
      // FunctionDeclarations across switch cases hoist to the switch block scope, so collect
      // all async declarations once and insert idempotent wrappers at every non-empty case entry.
      const declAsyncByName = new Map()
      for (const sc of cases) {
        for (const stmt of sc?.consequent ?? []) {
          if (stmt && stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
            declAsyncByName.set(stmt.id.name, Boolean(stmt.async && !stmt.generator))
          }
        }
      }
      const hoistedNames = []
      for (const [name, isAsync] of declAsyncByName) {
        if (isAsync) hoistedNames.push(name)
      }
      const assigns = hoistedNames.length > 0
        ? hoistedNames.map(n => `${n}=${trackFnName}(${n});`).join('')
        : ''
      if (assigns) hasAsync = true
      for (const sc of cases) {
        if (!sc) continue
        if (sc.test) walk(sc.test, sc)
        if (Array.isArray(sc.consequent) && sc.consequent.length > 0) {
          if (assigns) {
            edits.push({ pos: sc.consequent[0].start, delLen: 0, text: assigns, order: 0 })
          }
          for (const stmt of sc.consequent) walk(stmt, sc)
        }
      }
      return
    }

    const isAsyncMethod =
      (node.type === 'MethodDefinition' && node.kind === 'method' && node.value?.async && !node.value?.generator) ||
      (node.type === 'Property' && node.method === true && node.value?.async && !node.value?.generator)

    if (isAsyncMethod) {
      const span = findAsyncKeywordSpan(acorn, code, node.start, node.key.start)
      const paramsClose = node.value?.body?.type === 'BlockStatement'
        ? findParamsCloseOffset(acorn, code, node.value.start, node.value.body.start)
        : -1
      if (span && paramsClose >= 0) {
        hasAsync = true
        const strictPrefix = hasUseStrictDirective(node.value.body.body) ? "'use strict';" : ''
        const paramCount = expectedParamCount(node.value.params)
        const outerParams = paramCount > 0
          ? Array.from({ length: paramCount }, (_, i) => `${paramPrefix}${i}`).join(',')
          : ''
        edits.push({ pos: span.start, delLen: span.end - span.start, text: ' '.repeat(span.end - span.start), order: 0 })
        edits.push({ pos: node.value.start, delLen: 0, text: `(${outerParams}){${strictPrefix}return ${trackFnName}(async`, order: 1 })
        edits.push({ pos: paramsClose, delLen: 0, text: '=>', order: 1 })
        edits.push({ pos: node.value.body.end, delLen: 0, text: ',arguments)}', order: 0 })
      }
      if (node.computed) walk(node.key, node)
      if (node.value) {
        for (const p of node.value.params ?? []) walk(p, node.value)
        walk(node.value.body, node.value)
      }
      return
    }

    const isWrappedExpr =
      (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') &&
      node.async &&
      !node.generator &&
      !(parent && (parent.type === 'MethodDefinition' || (parent.type === 'Property' && parent.method === true)) && parent.value === node)

    if (isWrappedExpr) {
      hasAsync = true
      edits.push({ pos: node.start, delLen: 0, text: `${trackFnName}(`, order: 2 })
      edits.push({ pos: node.end, delLen: 0, text: ')', order: -1 })
    }

    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue
      const child = node[key]
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item.type === 'string') walk(item, node)
        }
      } else if (child && typeof child.type === 'string') {
        walk(child, node)
      }
    }
  }

  walk(ast, null)
  if (!hasAsync || edits.length === 0) {
    return { code, trackFnName: null }
  }

  edits.sort((a, b) => (b.pos - a.pos) || (b.order - a.order))
  let out = code
  for (const e of edits) {
    out = out.slice(0, e.pos) + e.text + out.slice(e.pos + e.delLen)
  }
  return { code: out, trackFnName }
}

export function resolveWorkerScriptPath(basePath = WORKER_MODULE_PATH, options) {
  return unpackedAsarPath(basePath, options)
}

export const DEFAULT_GLOBAL_HELD_BYTES = 512 * 1024 * 1024
const DEFAULT_DRY_RUN_TIMEOUT_MS = 500
const DEFAULT_DRY_RUN_HEAP_BYTES = 32 * 1024 * 1024
const DEFAULT_DRY_RUN_MAX_CALLS = DEFAULT_MAX_PENDING_CALLS

const ALLOWED_ENV_EXACT = new Set([
  'TZ',
  'LANG',
  'LANGUAGE',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SYSTEMROOT',
  'WINDIR',
])

export function minimalWorkerEnv(sourceEnv = process.env, versions = process.versions) {
  const out = {}
  if (sourceEnv && typeof sourceEnv === 'object') {
    for (const key of Object.keys(sourceEnv)) {
      const upper = key.toUpperCase()
      if (!ALLOWED_ENV_EXACT.has(upper) && !upper.startsWith('LC_')) continue
      const val = sourceEnv[key]
      if (typeof val === 'string') out[key] = val
    }
  }
  // On macOS/Windows desktop app the Host is the Electron binary run as Node;
  // mirror browser/script-runner.js so worker spawns never open a second app instance.
  if (versions?.electron) out.ELECTRON_RUN_AS_NODE = '1'
  return out
}

export function workerSpawnOptions(sourceEnv = process.env, versions = process.versions) {
  return {
    env: minimalWorkerEnv(sourceEnv, versions),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  }
}

export function probePermissionFlag() {
  return probePermissionWithEnv(minimalWorkerEnv())
}

function writeEncodedParts(stream, parts) {
  if (!stream || stream.destroyed || !stream.writable) return false
  if (parts.length <= 2) {
    stream.write(Buffer.concat(parts))
    return true
  }
  for (let i = 0; i < parts.length; i++) {
    stream.write(parts[i])
  }
  return true
}

function writeFrameToStream(stream, header, buffers = []) {
  if (!stream || stream.destroyed || !stream.writable) return false
  return writeEncodedParts(stream, encodeFrame(header, buffers))
}

function measureSlotBuffersBytes(buffers) {
  let total = 0
  for (let i = 0; i < buffers.length; i++) {
    total += buffers[i].length
  }
  return total
}

function unpackToolResult(raw) {
  if (
    raw !== null &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    'value' in raw &&
    (typeof raw.isExecuteResult === 'boolean' || typeof raw.isError === 'boolean')
  ) {
    return {
      value: raw.value,
      isError: Boolean(raw.isError),
      isExecuteResult: Boolean(raw.isExecuteResult),
    }
  }
  return {
    value: raw,
    isError: false,
    isExecuteResult: false,
  }
}

function measureLiftedBytes(lifted) {
  let total = Buffer.byteLength(JSON.stringify(lifted.skeleton ?? null), 'utf8')
  for (let i = 0; i < lifted.buffers.length; i++) {
    total += lifted.buffers[i].length
  }
  return total
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

function formatErrorMessage(err, fallback = 'Unknown error') {
  if (err === null || err === undefined) return fallback
  if (typeof err === 'string') return err || fallback
  if (err instanceof Error || typeof err === 'object') {
    try {
      if (typeof err.message === 'string' && err.message) return err.message
    } catch {
      return fallback
    }
  }
  try {
    return String(err) || fallback
  } catch {
    return fallback
  }
}

function formatGlobalMemoryError(projected, limit, heldElsewhere) {
  return `Global script memory limit exceeded (${formatBytes(projected)} > ${formatBytes(limit)}; held elsewhere: ${formatBytes(heldElsewhere)}). Filter or slice large outputs instead of holding them across concurrent scripts.`
}

function normalizeWorkerBindings(bindings) {
  if (!bindings) return []
  const items = bindings instanceof Map ? [...bindings.values()] : (Array.isArray(bindings) ? bindings : [])
  const out = []
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') continue
    const path = Array.isArray(entry.path) && entry.path.length > 0
      ? entry.path.map(String)
      : (typeof entry.dotPath === 'string' && entry.dotPath.length > 0 ? entry.dotPath.split('.') : null)
    if (!path || path.length === 0) continue
    const toolName = typeof entry.toolName === 'string' && entry.toolName.length > 0
      ? entry.toolName
      : path.join('.')
    out.push({ path, toolName })
  }
  return out
}

function computeDiscoveryFingerprint(catalog, toolDocs) {
  const hasCatalog = Array.isArray(catalog) && catalog.length > 0
  const hasToolDocs = toolDocs !== null && typeof toolDocs === 'object'
  const catalogJson = hasCatalog ? JSON.stringify(catalog) : ''
  const toolDocsJson = hasToolDocs ? JSON.stringify(toolDocs) : ''
  const toolDocsBytes = toolDocsJson ? Buffer.byteLength(toolDocsJson, 'utf8') : 0
  const digest = (catalogJson || toolDocsJson)
    ? createHash('sha1').update(catalogJson).update('\0').update(toolDocsJson).digest('hex')
    : 'empty'
  return { digest, toolDocsBytes }
}

class WorkerHandle {
  constructor(child) {
    this.child = child
    this.alive = true
    this.heldBytes = 0
    this.discoveryDigest = null
    this.stderrTail = ''
    this.onFrame = null
    this.onProtocolError = null
    this.onExit = null

    this.reader = createFrameReader({
      onFrame: frame => {
        if (this.onFrame) this.onFrame(frame)
      },
      onError: err => {
        if (this.onProtocolError) this.onProtocolError(err)
      },
    })

    child.stdout.on('data', chunk => {
      this.reader.push(chunk)
    })

    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8')
      this.stderrTail = (this.stderrTail + text).slice(-4096)
    })

    child.stdin.on('error', () => {})

    child.on('exit', (code, sig) => {
      this.alive = false
      if (this.onExit) this.onExit(code, sig)
    })

    child.on('error', err => {
      this.alive = false
      if (this.onProtocolError) this.onProtocolError(err)
    })
  }

  sendParts(parts) {
    if (!this.alive) return false
    try {
      return writeEncodedParts(this.child.stdin, parts)
    } catch {
      return false
    }
  }

  send(header, buffers = []) {
    if (!this.alive) return false
    try {
      return writeFrameToStream(this.child.stdin, header, buffers)
    } catch {
      return false
    }
  }

  ref() {
    this.child.ref?.()
    this.child.stdin?.ref?.()
    this.child.stdout?.ref?.()
    this.child.stderr?.ref?.()
  }

  unref() {
    this.child.unref?.()
    this.child.stdin?.unref?.()
    this.child.stdout?.unref?.()
    this.child.stderr?.unref?.()
  }

  kill(signal = 'SIGKILL') {
    this.alive = false
    this.heldBytes = 0
    this.discoveryDigest = null
    this.onFrame = null
    this.onProtocolError = null
    this.onExit = null
    try {
      this.child.kill(signal)
    } catch {}
  }
}

function spawnWorker(readyTimeoutMs = 15_000, spawning = null) {
  const workerScript = resolveWorkerScriptPath()
  const args = probePermissionFlag()
    ? ['--permission', ...workerReadAllowArgs(), workerScript]
    : [workerScript]

  const child = spawn(process.execPath, args, workerSpawnOptions())
  const worker = new WorkerHandle(child)

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let abortSpawn = null
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      worker.kill('SIGKILL')
      rejectPromise(new Error('Sandbox worker timed out waiting for ready frame'))
    }, readyTimeoutMs)
    timer.unref()

    const cleanup = () => {
      clearTimeout(timer)
      if (spawning && abortSpawn) spawning.delete(abortSpawn)
      worker.onFrame = null
      worker.onProtocolError = null
      worker.onExit = null
    }

    abortSpawn = () => {
      if (settled) return
      settled = true
      cleanup()
      worker.kill('SIGKILL')
      rejectPromise(new Error('ScriptWorkerPool has been disposed'))
    }
    if (spawning) spawning.add(abortSpawn)

    worker.onFrame = frame => {
      if (settled) return
      if (frame.type !== 'ready') {
        settled = true
        cleanup()
        worker.kill('SIGKILL')
        rejectPromise(new Error(`Unexpected initial worker frame: ${frame.type}`))
        return
      }
      if (frame.protocolVersion !== PROTOCOL_VERSION) {
        settled = true
        cleanup()
        worker.kill('SIGKILL')
        rejectPromise(new Error(`Protocol version mismatch: expected ${PROTOCOL_VERSION}, got ${frame.protocolVersion}`))
        return
      }
      settled = true
      cleanup()
      resolvePromise(worker)
    }

    worker.onProtocolError = err => {
      if (settled) return
      settled = true
      cleanup()
      worker.kill('SIGKILL')
      rejectPromise(err)
    }

    worker.onExit = (code, sig) => {
      if (settled) return
      settled = true
      cleanup()
      const detail = worker.stderrTail.trim()
      const suffix = detail ? `: ${detail}` : ''
      rejectPromise(new Error(`Sandbox worker exited before ready (code=${code}, signal=${sig})${suffix}`))
    }
  })
}

export class ScriptWorkerPool {
  constructor({
    idleTtlMs = 30_000,
    graceMs = 500,
    maxGlobalHeldBytes = DEFAULT_GLOBAL_HELD_BYTES,
  } = {}) {
    this._idleTtlMs = idleTtlMs
    this._graceMs = graceMs
    this._maxGlobalHeldBytes = Number.isFinite(maxGlobalHeldBytes) && maxGlobalHeldBytes > 0
      ? maxGlobalHeldBytes
      : DEFAULT_GLOBAL_HELD_BYTES
    this._idle = null
    this._active = new Set()
    this._activeFinishers = new Map()
    this._spawning = new Set()
    this._disposed = false
  }

  get totalHeldBytes() {
    let sum = 0
    for (const worker of this._active) {
      if (worker.alive) sum += worker.heldBytes
    }
    return sum
  }

  _heldElsewhere(excludeWorker) {
    let sum = 0
    for (const worker of this._active) {
      if (worker !== excludeWorker && worker.alive) {
        sum += worker.heldBytes
      }
    }
    return sum
  }

  _takeIdle() {
    if (!this._idle) return null
    const { worker, timer } = this._idle
    this._idle = null
    clearTimeout(timer)
    worker.heldBytes = 0
    worker.onExit = null
    worker.onProtocolError = null
    worker.onFrame = null
    if (!worker.alive) {
      worker.kill('SIGKILL')
      return null
    }
    worker.ref()
    return worker
  }

  _parkIdle(worker) {
    worker.heldBytes = 0
    if (this._disposed || !worker.alive || this._idle !== null) {
      worker.kill('SIGKILL')
      return
    }
    worker.onFrame = null
    worker.onProtocolError = null
    const timer = setTimeout(() => {
      if (this._idle?.worker === worker) {
        this._idle = null
        worker.kill('SIGKILL')
      }
    }, this._idleTtlMs)
    timer.unref()

    worker.onExit = () => {
      if (this._idle?.worker === worker) {
        clearTimeout(timer)
        this._idle = null
      }
    }
    worker.unref()
    this._idle = { worker, timer }
  }

  run({
    code,
    inputs,
    bindings,
    limits,
    catalog,
    toolDocs,
    storeSnapshot,
    storeLimits,
    signal,
    scriptOrigin = 'script.js',
    onToolCall,
    onText,
    onImage,
    onNotify,
  }) {
    const heapBytes = Number.isFinite(limits?.heapBytes) ? limits.heapBytes : DEFAULT_HEAP_BYTES
    let resolveStarted
    const started = new Promise(r => { resolveStarted = r })
    let startedResolved = false
    const markStarted = () => {
      if (startedResolved) return
      startedResolved = true
      resolveStarted()
    }

    const result = new Promise(resolveResult => {
      if (this._disposed) {
        markStarted()
        resolveResult({
          status: 'failed',
          error: { origin: 'runtime', message: 'ScriptWorkerPool has been disposed' },
          inFlightCount: 0,
        })
        return
      }

      if (signal?.aborted) {
        markStarted()
        resolveResult({ status: 'cancelled', inFlightCount: 0 })
        return
      }

      let worker = null
      // What was sent to the script, but never more than its heap can hold. A long script that
      // reads a lot and keeps little is not to be stopped for what it let go of.
      const hold = bytes => { worker.heldBytes = Math.min(worker.heldBytes + bytes, heapBytes) }
      let finished = false
      let cancelled = false
      let killTimer = null
      const inFlight = new Set()
      const runAbort = new AbortController()

      const cleanupListeners = () => {
        if (killTimer) {
          clearTimeout(killTimer)
          killTimer = null
        }
        if (signal) signal.removeEventListener('abort', handleAbort)
      }

      const finish = (outcome, recycle) => {
        if (finished) return
        finished = true
        cleanupListeners()
        markStarted()

        if (worker) {
          worker.heldBytes = 0
          this._active.delete(worker)
          this._activeFinishers.delete(worker)
          if (recycle && !this._disposed && worker.alive) {
            this._parkIdle(worker)
          } else {
            worker.kill('SIGKILL')
          }
          worker = null
        }
        if (!runAbort.signal.aborted) {
          try { runAbort.abort() } catch {}
        }
        resolveResult(outcome)
      }

      const handleAbort = () => {
        if (finished) return
        cancelled = true
        if (!runAbort.signal.aborted) runAbort.abort(signal?.reason)
        if (!worker) return
        worker.send({ type: 'cancel' })
        killTimer = setTimeout(() => {
          if (!finished && worker) {
            worker.kill('SIGKILL')
            finish({ status: 'cancelled', inFlightCount: inFlight.size }, false)
          }
        }, this._graceMs)
        killTimer.unref()
      }

      if (signal) signal.addEventListener('abort', handleAbort, { once: true })

      const acquire = async () => {
        const pooled = this._takeIdle()
        if (pooled) return pooled
        return spawnWorker(undefined, this._spawning)
      }

      acquire().then(acquired => {
        if (finished || cancelled || this._disposed) {
          acquired.kill('SIGKILL')
          finish(
            cancelled
              ? { status: 'cancelled', inFlightCount: 0 }
              : {
                  status: 'failed',
                  error: { origin: 'runtime', message: 'ScriptWorkerPool has been disposed' },
                  inFlightCount: 0,
                },
            false,
          )
          return
        }

        worker = acquired
        worker.heldBytes = 0
        this._active.add(worker)
        this._activeFinishers.set(worker, () => {
          finish(
            cancelled
              ? { status: 'cancelled', inFlightCount: inFlight.size }
              : {
                  status: 'failed',
                  error: { origin: 'runtime', message: 'ScriptWorkerPool has been disposed' },
                  inFlightCount: inFlight.size,
                },
            false,
          )
        })

        const sendCompactToolError = (callId, message, heldElsewhere) => {
          if (finished || !worker) return false
          const rawMsg = formatErrorMessage(message, 'Tool call failed')
          const safeMsg = rawMsg.length > 4096 ? `${rawMsg.slice(0, 4096)}…` : rawMsg
          const ok = worker.send({
            type: 'tool_result',
            id: callId,
            isError: true,
            heldElsewhere,
            value: safeMsg,
          })
          if (!ok) {
            finish(
              cancelled
                ? { status: 'cancelled', inFlightCount: inFlight.size }
                : {
                    status: 'failed',
                    error: { origin: 'runtime', message: 'Failed to write tool_result frame to sandbox worker' },
                    inFlightCount: inFlight.size,
                  },
              false,
            )
          }
          return ok
        }

        const sendToolResult = (callId, rawRes) => {
          if (finished || !worker) return
          const heldElsewhere = this._heldElsewhere(worker)
          let value
          let isError
          let isExecuteResult
          let lifted
          try {
            ({ value, isError, isExecuteResult } = unpackToolResult(rawRes))
            lifted = liftStringSlots(value)
          } catch (err) {
            sendCompactToolError(callId, `Tool result is not serializable: ${formatErrorMessage(err)}`, heldElsewhere)
            return
          }
          const slotBytes = measureSlotBuffersBytes(lifted.buffers)
          if (slotBytes > MAX_SLOTS_BYTES) {
            sendCompactToolError(
              callId,
              `Tool result payload (${formatBytes(slotBytes)}) exceeds IPC slot limit (${formatBytes(MAX_SLOTS_BYTES)}).`,
              heldElsewhere,
            )
            return
          }
          let payloadBytes
          try {
            payloadBytes = measureLiftedBytes(lifted)
          } catch (err) {
            sendCompactToolError(callId, `Tool result is not serializable: ${formatErrorMessage(err)}`, heldElsewhere)
            return
          }
          const projected = heldElsewhere + worker.heldBytes + payloadBytes
          if (projected > this._maxGlobalHeldBytes) {
            sendCompactToolError(
              callId,
              formatGlobalMemoryError(projected, this._maxGlobalHeldBytes, heldElsewhere),
              heldElsewhere,
            )
            return
          }
          const header = {
            type: 'tool_result',
            id: callId,
            isError,
            ...(isError ? {} : { isExecuteResult }),
            heldElsewhere,
            slotTarget: 'value',
            value: lifted.skeleton,
          }
          if (lifted.slots.length > 0) header.slots = lifted.slots
          let parts
          try {
            parts = encodeFrame(header, lifted.buffers)
          } catch (err) {
            sendCompactToolError(
              callId,
              `Tool result exceeds IPC header limit (${formatBytes(MAX_HEADER_BYTES)}): ${formatErrorMessage(err)}`,
              heldElsewhere,
            )
            return
          }
          if (!worker.sendParts(parts)) {
            // A multi-part write may have already put bytes of this frame on the
            // pipe. Appending another frame there would be read as its missing
            // slot bytes, so fail closed and kill the worker instead.
            finish(
              cancelled
                ? { status: 'cancelled', inFlightCount: inFlight.size }
                : {
                    status: 'failed',
                    error: { origin: 'runtime', message: 'Failed to write tool_result frame to sandbox worker' },
                    inFlightCount: inFlight.size,
                  },
              false,
            )
            return
          }
          hold(payloadBytes)
        }

        let autoImageFallback = null

        worker.onFrame = frame => {
          if (finished) return

          if (frame.type === 'started') {
            markStarted()
            return
          }

          const failFromCallback = err => {
            finish({
              status: 'failed',
              error: {
                origin: 'runtime',
                message: formatErrorMessage(err, 'Output callback failed'),
              },
              inFlightCount: inFlight.size,
            }, false)
          }

          if (frame.type === 'text') {
            try {
              onText?.({ value: frame.value, ...(frame.render ? { render: frame.render } : {}) })
            } catch (err) {
              failFromCallback(err)
            }
            return
          }

          if (frame.type === 'image') {
            if (typeof onImage !== 'function') {
              if (frame.autoReturn) autoImageFallback = omitImageData(frame.value)
              return
            }
            try {
              const admitted = onImage(frame.value, frame.autoReturn ? { autoReturn: true } : undefined)
              if (frame.autoReturn && admitted && admitted.delivered === false && admitted.reason === 'output-cap') {
                // Auto-returned top-level images that exceed output budget gracefully fall back
                // to omitted-data text on completion instead of failing the run and losing storeOps.
                autoImageFallback = omitImageData(frame.value)
              }
            } catch (err) {
              if (frame.autoReturn && err?.code === 'OUTPUT_CAP') {
                autoImageFallback = omitImageData(frame.value)
              } else {
                failFromCallback(err)
              }
            }
            return
          }

          if (frame.type === 'notify') {
            try {
              onNotify?.(frame.message)
            } catch (err) {
              failFromCallback(err)
            }
            return
          }

          if (frame.type === 'tool_call') {
            const callId = frame.id
            inFlight.add(callId)
            const runTool = async () => {
              if (typeof onToolCall !== 'function') {
                throw new Error(`No onToolCall handler configured for ${frame.toolName}`)
              }
              return onToolCall({
                id: callId,
                toolName: frame.toolName,
                path: frame.path,
                input: frame.input,
                signal: runAbort.signal,
              })
            }

            runTool().then(
              rawRes => {
                if (finished || !worker) return
                inFlight.delete(callId)
                sendToolResult(callId, rawRes)
              },
              err => {
                if (finished || !worker) return
                inFlight.delete(callId)
                const errMsg = formatErrorMessage(err, 'Tool call failed')
                sendToolResult(callId, { value: errMsg, isError: true, isExecuteResult: false })
              },
            )
            return
          }

          if (frame.type === 'done') {
            const out = {
              status: 'completed',
              inFlightCount: inFlight.size,
            }
            if (frame.payload && typeof frame.payload === 'object') {
              if (frame.hasReturn || frame.payload.hasReturn) out.returnValue = frame.payload.returnValue
              out.storeOps = Array.isArray(frame.payload.storeOps) ? frame.payload.storeOps : []
            } else {
              if (frame.hasReturn) out.returnValue = frame.returnValue
              out.storeOps = Array.isArray(frame.storeOps) ? frame.storeOps : []
            }
            if (out.returnValue === undefined && autoImageFallback !== null) {
              out.returnValue = autoImageFallback
            }
            if (typeof frame.storeOpsError === 'string' && frame.storeOpsError) {
              out.storeOpsError = frame.storeOpsError
            }
            if (Array.isArray(frame.lateErrors)) out.lateErrors = frame.lateErrors
            if (Number.isInteger(frame.droppedTimers)) out.droppedTimers = frame.droppedTimers
            if (frame.settled) out.settled = frame.settled
            finish(out, true)
            return
          }

          if (frame.type === 'exit') {
            const queued = Number.isInteger(frame.queuedCalls) && frame.queuedCalls > 0 ? frame.queuedCalls : 0
            const out = {
              status: 'exited',
              inFlightCount: inFlight.size + queued,
              storeOps: Array.isArray(frame.storeOps) ? frame.storeOps : [],
            }
            if (typeof frame.storeOpsError === 'string' && frame.storeOpsError) {
              out.storeOpsError = frame.storeOpsError
            }
            if (Number.isInteger(frame.droppedTimers)) out.droppedTimers = frame.droppedTimers
            if (frame.settled) out.settled = frame.settled
            finish(out, false)
            return
          }

          if (frame.type === 'error') {
            const err = frame.error || { origin: 'runtime', message: 'Unknown sandbox error' }
            const isCancelled = cancelled || (err.origin === 'interrupted' && Boolean(signal?.aborted))
            const queued = Number.isInteger(frame.queuedCalls) && frame.queuedCalls > 0 ? frame.queuedCalls : 0
            const out = {
              status: isCancelled ? 'cancelled' : 'failed',
              error: err,
              inFlightCount: inFlight.size + queued,
            }
            if (err.settled) out.settled = err.settled
            finish(out, false)
          }
        }

        worker.onProtocolError = err => {
          if (finished) return
          if (cancelled) {
            finish({ status: 'cancelled', inFlightCount: inFlight.size }, false)
          } else {
            finish({
              status: 'failed',
              error: { origin: 'runtime', message: formatErrorMessage(err, 'Sandbox IPC error') },
              inFlightCount: inFlight.size,
            }, false)
          }
        }

        worker.onExit = (code, sig) => {
          if (finished) return
          if (cancelled) {
            finish({ status: 'cancelled', inFlightCount: inFlight.size }, false)
          } else {
            const detail = worker?.stderrTail?.trim()
            const suffix = detail ? `: ${detail}` : ''
            finish({
              status: 'failed',
              error: {
                origin: 'runtime',
                message: `Sandbox worker crashed (code=${code}, signal=${sig})${suffix}`,
              },
              inFlightCount: inFlight.size,
            }, false)
          }
        }

        const hasStoreSnapshot = storeSnapshot !== undefined && storeSnapshot !== null && typeof storeSnapshot === 'object'
        let liftedPayload
        try {
          liftedPayload = liftStringSlots(
            hasStoreSnapshot
              ? { inputs: inputs ?? {}, storeSnapshot }
              : (inputs ?? {}),
          )
        } catch (err) {
          finish({
            status: 'failed',
            error: { origin: 'runtime', message: `Failed to serialize inputs: ${formatErrorMessage(err)}` },
            inFlightCount: 0,
          }, true)
          return
        }

        const inputSlotBytes = measureSlotBuffersBytes(liftedPayload.buffers)
        if (inputSlotBytes > MAX_SLOTS_BYTES) {
          finish({
            status: 'failed',
            error: {
              origin: 'runtime',
              message: `Inputs payload (${formatBytes(inputSlotBytes)}) exceeds IPC slot limit (${formatBytes(MAX_SLOTS_BYTES)}).`,
            },
            inFlightCount: 0,
          }, true)
          return
        }

        let discovery
        let inputBytes
        try {
          discovery = computeDiscoveryFingerprint(catalog, toolDocs)
          inputBytes = measureLiftedBytes(liftedPayload) + discovery.toolDocsBytes
        } catch (err) {
          finish({
            status: 'failed',
            error: { origin: 'runtime', message: `Failed to serialize inputs: ${formatErrorMessage(err)}` },
            inFlightCount: 0,
          }, true)
          return
        }
        const heldElsewhere = this._heldElsewhere(worker)
        const projected = heldElsewhere + worker.heldBytes + inputBytes
        if (projected > this._maxGlobalHeldBytes) {
          finish({
            status: 'failed',
            error: {
              origin: 'memory',
              message: formatGlobalMemoryError(projected, this._maxGlobalHeldBytes, heldElsewhere),
            },
            inFlightCount: 0,
          }, true)
          return
        }
        hold(inputBytes)

        const reuseDiscovery = worker.discoveryDigest !== null && worker.discoveryDigest === discovery.digest
        const { code: instrumentedCode, trackFnName } = instrumentAsyncFunctions(String(code ?? ''))
        const evalHeader = {
          type: 'eval',
          code: instrumentedCode,
          ...(trackFnName ? { trackFnName } : {}),
          bindings: normalizeWorkerBindings(bindings),
          limits: limits && typeof limits === 'object' ? limits : {},
          scriptOrigin,
          heldElsewhere,
        }
        if (reuseDiscovery) {
          evalHeader.reuseDiscovery = true
        } else {
          if (Array.isArray(catalog)) evalHeader.catalog = catalog
          if (toolDocs && typeof toolDocs === 'object') evalHeader.toolDocs = toolDocs
        }
        if (storeLimits && typeof storeLimits === 'object') evalHeader.storeLimits = storeLimits
        if (hasStoreSnapshot) {
          evalHeader.slotTarget = 'payload'
          evalHeader.payload = liftedPayload.skeleton
        } else {
          evalHeader.slotTarget = 'inputs'
          evalHeader.inputs = liftedPayload.skeleton
        }
        if (liftedPayload.slots.length > 0) evalHeader.slots = liftedPayload.slots

        if (!worker.send(evalHeader, liftedPayload.buffers)) {
          finish({
            status: 'failed',
            error: { origin: 'runtime', message: 'Failed to write eval frame to sandbox worker' },
            inFlightCount: 0,
          }, false)
          return
        }
        worker.discoveryDigest = discovery.digest
      }, err => {
        if (cancelled) {
          finish({ status: 'cancelled', inFlightCount: 0 }, false)
        } else {
          finish({
            status: 'failed',
            error: { origin: 'runtime', message: formatErrorMessage(err, 'Failed to spawn sandbox worker') },
            inFlightCount: 0,
          }, false)
        }
      })
    })

    return { started, result }
  }

  runDryRun({
    code,
    inputs,
    bindings,
    catalog,
    toolDocs,
    storeKeysMeta,
    timeoutMs = DEFAULT_DRY_RUN_TIMEOUT_MS,
    signal,
    scriptOrigin = 'script.js',
    limits,
  } = {}) {
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_DRY_RUN_TIMEOUT_MS

    return new Promise(resolveResult => {
      if (this._disposed) {
        resolveResult({
          ok: false,
          truncated: true,
          reason: 'disposed',
          recordedCalls: [],
          unboundCalls: [],
        })
        return
      }

      if (signal?.aborted) {
        resolveResult({
          ok: false,
          truncated: true,
          reason: 'cancelled',
          recordedCalls: [],
          unboundCalls: [],
        })
        return
      }

      let worker = null
      let finished = false
      let cancelled = false
      let hardTimer = null
      let killTimer = null

      const cleanupTimers = () => {
        if (hardTimer) {
          clearTimeout(hardTimer)
          hardTimer = null
        }
        if (killTimer) {
          clearTimeout(killTimer)
          killTimer = null
        }
        if (signal) signal.removeEventListener('abort', handleAbort)
      }

      const finish = (outcome, recycle) => {
        if (finished) return
        finished = true
        cleanupTimers()
        if (worker) {
          worker.heldBytes = 0
          this._active.delete(worker)
          this._activeFinishers.delete(worker)
          if (recycle && !this._disposed && worker.alive) {
            this._parkIdle(worker)
          } else {
            worker.kill('SIGKILL')
          }
          worker = null
        }
        resolveResult(outcome)
      }

      const handleAbort = () => {
        if (finished) return
        cancelled = true
        if (!worker) return
        worker.send({ type: 'cancel' })
        killTimer = setTimeout(() => {
          if (!finished && worker) {
            worker.kill('SIGKILL')
            finish({
              ok: false,
              truncated: true,
              reason: 'cancelled',
              recordedCalls: [],
              unboundCalls: [],
            }, false)
          }
        }, this._graceMs)
        killTimer.unref()
      }

      if (signal) signal.addEventListener('abort', handleAbort, { once: true })

      const acquire = async () => {
        const pooled = this._takeIdle()
        if (pooled) return pooled
        return spawnWorker(undefined, this._spawning)
      }

      acquire().then(acquired => {
        if (finished || cancelled || this._disposed) {
          acquired.kill('SIGKILL')
          finish({
            ok: false,
            truncated: true,
            reason: cancelled ? 'cancelled' : 'disposed',
            recordedCalls: [],
            unboundCalls: [],
          }, false)
          return
        }

        worker = acquired
        worker.heldBytes = 0
        this._active.add(worker)
        this._activeFinishers.set(worker, () => {
          finish({
            ok: false,
            truncated: true,
            reason: cancelled ? 'cancelled' : 'disposed',
            recordedCalls: [],
            unboundCalls: [],
          }, false)
        })

        const hostTimeoutMs = Math.max(effectiveTimeoutMs + this._graceMs, 1000)
        hardTimer = setTimeout(() => {
          if (!finished) {
            finish({
              ok: false,
              truncated: true,
              reason: 'timeout',
              recordedCalls: [],
              unboundCalls: [],
            }, false)
          }
        }, hostTimeoutMs)
        hardTimer.unref()

        worker.onFrame = frame => {
          if (finished) return
          if (frame.type === 'dry_run_result') {
            const recycle = frame.reason !== 'memory' && frame.reason !== 'busy'
            const out = {
              ok: Boolean(frame.ok),
              truncated: Boolean(frame.truncated),
              recordedCalls: Array.isArray(frame.recordedCalls) ? frame.recordedCalls : [],
              unboundCalls: Array.isArray(frame.unboundCalls) ? frame.unboundCalls : [],
            }
            if (frame.callsOverflowed === true) out.callsOverflowed = true
            if (typeof frame.reason === 'string') out.reason = frame.reason
            if (typeof frame.error === 'string') out.error = frame.error
            finish(out, recycle)
            return
          }
          if (frame.type === 'error') {
            finish({
              ok: false,
              truncated: true,
              reason: 'runtime',
              error: frame.error?.message || 'Dry-run sandbox error',
              recordedCalls: [],
              unboundCalls: [],
            }, false)
          }
        }

        worker.onProtocolError = err => {
          if (finished) return
          finish({
            ok: false,
            truncated: true,
            reason: cancelled ? 'cancelled' : 'runtime',
            error: formatErrorMessage(err, 'Dry-run IPC error'),
            recordedCalls: [],
            unboundCalls: [],
          }, false)
        }

        worker.onExit = () => {
          if (finished) return
          finish({
            ok: false,
            truncated: true,
            reason: cancelled ? 'cancelled' : 'runtime',
            recordedCalls: [],
            unboundCalls: [],
          }, false)
        }

        let liftedInputs
        try {
          liftedInputs = liftStringSlots(inputs ?? {})
        } catch (err) {
          finish({
            ok: false,
            truncated: true,
            reason: 'error',
            error: `Failed to serialize inputs: ${formatErrorMessage(err)}`,
            recordedCalls: [],
            unboundCalls: [],
          }, true)
          return
        }

        const inputSlotBytes = measureSlotBuffersBytes(liftedInputs.buffers)
        if (inputSlotBytes > MAX_SLOTS_BYTES) {
          finish({
            ok: false,
            truncated: true,
            reason: 'error',
            error: `Inputs payload (${formatBytes(inputSlotBytes)}) exceeds IPC slot limit (${formatBytes(MAX_SLOTS_BYTES)}).`,
            recordedCalls: [],
            unboundCalls: [],
          }, true)
          return
        }

        const dryLimits = {
          heapBytes: DEFAULT_DRY_RUN_HEAP_BYTES,
          maxRecordedCalls: DEFAULT_DRY_RUN_MAX_CALLS,
          ...(limits && typeof limits === 'object' ? limits : {}),
        }

        let discovery
        try {
          discovery = computeDiscoveryFingerprint(catalog, toolDocs)
        } catch (err) {
          finish({
            ok: false,
            truncated: true,
            reason: 'error',
            error: `Failed to serialize discovery metadata: ${formatErrorMessage(err)}`,
            recordedCalls: [],
            unboundCalls: [],
          }, true)
          return
        }

        const reuseDiscovery = worker.discoveryDigest !== null && worker.discoveryDigest === discovery.digest
        const dryHeader = {
          type: 'dry_run',
          code: String(code ?? ''),
          bindings: normalizeWorkerBindings(bindings),
          timeoutMs: effectiveTimeoutMs,
          limits: dryLimits,
          scriptOrigin,
          slotTarget: 'inputs',
          inputs: liftedInputs.skeleton,
        }
        if (reuseDiscovery) {
          dryHeader.reuseDiscovery = true
        } else {
          if (Array.isArray(catalog)) dryHeader.catalog = catalog
          if (toolDocs && typeof toolDocs === 'object') dryHeader.toolDocs = toolDocs
        }
        if (Array.isArray(storeKeysMeta)) dryHeader.storeKeysMeta = storeKeysMeta
        if (liftedInputs.slots.length > 0) dryHeader.slots = liftedInputs.slots

        if (!worker.send(dryHeader, liftedInputs.buffers)) {
          finish({
            ok: false,
            truncated: true,
            reason: 'runtime',
            error: 'Failed to write dry_run frame to sandbox worker',
            recordedCalls: [],
            unboundCalls: [],
          }, false)
          return
        }
        worker.discoveryDigest = discovery.digest
      }, err => {
        finish({
          ok: false,
          truncated: true,
          reason: cancelled ? 'cancelled' : (this._disposed ? 'disposed' : 'runtime'),
          ...(this._disposed ? {} : { error: formatErrorMessage(err, 'Failed to spawn sandbox worker') }),
          recordedCalls: [],
          unboundCalls: [],
        }, false)
      })
    })
  }

  dispose() {
    this._disposed = true
    if (this._idle) {
      clearTimeout(this._idle.timer)
      this._idle.worker.kill('SIGKILL')
      this._idle = null
    }
    for (const abortSpawn of Array.from(this._spawning)) {
      abortSpawn()
    }
    this._spawning.clear()
    for (const onDispose of Array.from(this._activeFinishers.values())) {
      onDispose()
    }
    this._activeFinishers.clear()
    for (const worker of Array.from(this._active)) {
      worker.heldBytes = 0
      worker.kill('SIGKILL')
    }
    this._active.clear()
  }
}
