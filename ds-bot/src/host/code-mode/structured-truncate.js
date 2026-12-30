function cutHeadTailUtf8Local(text, budgetBytes, pointer) {
  const buf = Buffer.from(text, 'utf8')
  const total = buf.length
  if (total <= budgetBytes) return text
  const pointerSuffix = pointer ? `; full output: ${pointer}` : ''
  let omitted = total
  let marker = ''
  let kept = 0
  let prev
  do {
    prev = omitted
    marker = `\n[... ${omitted} bytes cut from the middle of ${total} bytes${pointerSuffix}]\n`
    kept = Math.max(0, budgetBytes - Buffer.byteLength(marker, 'utf8'))
    omitted = Math.max(0, total - kept)
  } while (omitted !== prev)
  if (kept === 0) {
    const markerBuf = Buffer.from(marker, 'utf8')
    return markerBuf.subarray(0, clampUtf8Head(markerBuf, budgetBytes)).toString('utf8')
  }
  const headTarget = Math.ceil(kept * 0.7)
  const tailTarget = kept - headTarget
  const headEnd = clampUtf8Head(buf, headTarget)
  const tailStart = tailTarget > 0 ? clampUtf8Tail(buf, total - tailTarget) : total
  const headText = buf.subarray(0, headEnd).toString('utf8')
  const tailText = tailStart < total ? buf.subarray(tailStart).toString('utf8') : ''
  return `${headText}${marker}${tailText}`
}

const DEFAULT_PRESERVE_STRING_LENGTH = 160
const DEFAULT_HEAD_ARRAY_ITEMS = 5
const DEFAULT_TAIL_ARRAY_ITEMS = 5
const DEFAULT_HEAD_OBJECT_KEYS = 6
const DEFAULT_TAIL_OBJECT_KEYS = 4
// Less than this shows no more than the marker between both ends.
const MIN_JSON_PREVIEW_BYTES = 64
const DEFAULT_MAX_DEPTH = 3
const DEFAULT_DISPLAY_HEAD_BYTES = 24 * 1024
const DEFAULT_DISPLAY_TAIL_BYTES = 8 * 1024

const URL_RE = /^https?:\/\/[^\s"'<>]+$/i
const ABS_OR_WIN_PATH_RE = /^(?:~\/|\.\.?\/|\/|[A-Za-z]:[\\/])[^\r\n]+$/
const REL_PATH_RE = /^[\w.-]+(?:\/[\w.-]+)+(?::\d+(?::\d+)?)?$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_ID_RE = /^(?:0x)?[0-9a-f]{16,128}$/i
const PREFIXED_ID_RE = /^(?:sha(?:1|256|384|512):[0-9a-f]{16,128}|(?:req|res|msg|call|tool|run|ses|session|job|task|bot|grp|group|usr|user|org|doc|file|id|pk|sk|ghp|tok|trace|span)[_-][A-Za-z0-9._-]{8,220})$/i

function defineOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function clampUtf8Head(buf, maxBytes) {
  let i = Math.min(Math.max(0, Math.floor(maxBytes)), buf.length)
  if (i >= buf.length) return buf.length
  while (i > 0 && (buf[i] & 0xc0) === 0x80) i -= 1
  return i
}

function clampUtf8Tail(buf, minIndex) {
  let j = Math.max(0, Math.min(buf.length, Math.floor(minIndex)))
  while (j < buf.length && (buf[j] & 0xc0) === 0x80) j += 1
  return j
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8')
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isOmissionMarkerObject(value) {
  return isPlainObject(value)
    && Object.keys(value).length === 1
    && Object.hasOwn(value, '__omittedItems')
}

export function safeJsonEncode(value, pretty = false) {
  const encode = item => JSON.stringify(item, (_key, entry) => {
    if (typeof entry === 'bigint') return entry.toString()
    if (entry instanceof Error) return { name: entry.name, message: entry.message }
    return entry
  }, pretty ? 2 : undefined) ?? String(value)
  try {
    return encode(value)
  } catch {
    // Most likely a cycle. Only that is replaced: an object used twice is written out twice.
    try {
      return encode(normalizeClone(value))
    } catch {
      return String(value)
    }
  }
}

function serializeValue(value, pretty = false, forceJson = false) {
  if (!forceJson && typeof value === 'string') return value
  return safeJsonEncode(value, pretty)
}

function normalizeClone(value, seen = new Set()) {
  if (typeof value === 'bigint') return value.toString()
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Error) return { name: value.name, message: value.message }
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    const own = typeof value.toJSON === 'function' ? value.toJSON() : value
    if (own !== value) return normalizeClone(own, seen)
    if (Array.isArray(value)) {
      return value.map(item => normalizeClone(item, seen))
    }
    const out = Object.create(null)
    for (const key of Object.keys(value)) {
      const item = value[key]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      defineOwn(out, key, normalizeClone(item, seen))
    }
    return out
  } finally {
    seen.delete(value)
  }
}

const DEFAULT_MAX_PRESERVED_URI_CHARS = 2048

function isPreservedString(str, maxShort = DEFAULT_PRESERVE_STRING_LENGTH, maxPreservedChars = DEFAULT_MAX_PRESERVED_URI_CHARS) {
  if (str.length <= maxShort) return true
  if (str.length > maxPreservedChars) return false
  const trimmed = str.trim()
  if (trimmed.length === 0 || /[\r\n]/.test(trimmed)) return false
  if (URL_RE.test(trimmed)) return true
  if (UUID_RE.test(trimmed) || HEX_ID_RE.test(trimmed) || PREFIXED_ID_RE.test(trimmed)) return true
  if (trimmed.split(/\s+/).length <= 3) {
    if (ABS_OR_WIN_PATH_RE.test(trimmed) && !/[.!?]$/.test(trimmed)) return true
    if (REL_PATH_RE.test(trimmed)) return true
  }
  return false
}

function sliceCodePointsHead(str, count) {
  let i = 0
  let cp = 0
  const len = str.length
  while (i < len && cp < count) {
    const code = str.charCodeAt(i)
    i += (code >= 0xd800 && code <= 0xdbff && i + 1 < len && (str.charCodeAt(i + 1) & 0xfc00) === 0xdc00) ? 2 : 1
    cp += 1
  }
  return { text: str.slice(0, i), endIndex: i }
}

function sliceCodePointsTail(str, count) {
  let i = str.length
  let cp = 0
  while (i > 0 && cp < count) {
    const code = str.charCodeAt(i - 1)
    i -= (code >= 0xdc00 && code <= 0xdfff && i - 2 >= 0 && (str.charCodeAt(i - 2) & 0xfc00) === 0xd800) ? 2 : 1
    cp += 1
  }
  return { text: str.slice(i), startIndex: i }
}

function shortenLeafString(str, { maxShort, maxPreservedChars, headChars, tailChars }) {
  if (isPreservedString(str, maxShort, maxPreservedChars)) return str
  // Fast UTF-16 boundary-safe O(headChars + tailChars) slice avoids allocating millions
  // of single-char strings via Array.from(str) during Stage 1 binary search.
  if (str.length <= headChars + tailChars + 18) return str
  const head = sliceCodePointsHead(str, headChars)
  const tail = sliceCodePointsTail(str, tailChars)
  if (head.endIndex >= tail.startIndex) return str
  const omitted = tail.startIndex - head.endIndex
  if (omitted <= 18) return str
  return `${head.text}…[+${omitted} chars]…${tail.text}`
}

function measureStructureStats(value, seen = new Set()) {
  const stats = { maxStringLen: 0, maxArrayLen: 0, maxObjectKeys: 0 }
  function visit(node) {
    if (typeof node === 'string') {
      if (node.length > stats.maxStringLen) stats.maxStringLen = node.length
      return
    }
    if (node === null || typeof node !== 'object') return
    if (node instanceof Error) {
      const len = String(node.message ?? '').length
      if (len > stats.maxStringLen) stats.maxStringLen = len
      return
    }
    if (seen.has(node)) return
    seen.add(node)
    try {
      if (Array.isArray(node)) {
        if (node.length > stats.maxArrayLen) stats.maxArrayLen = node.length
        for (let i = 0; i < node.length; i += 1) visit(node[i])
      } else {
        const keys = Object.keys(node)
        if (keys.length > stats.maxObjectKeys) stats.maxObjectKeys = keys.length
        for (let i = 0; i < keys.length; i += 1) visit(node[keys[i]])
      }
    } finally {
      seen.delete(node)
    }
  }
  visit(value)
  return stats
}

function applyStage1(value, opts, seen = new Set()) {
  if (typeof value === 'string') return shortenLeafString(value, opts)
  if (typeof value === 'bigint') return value.toString()
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Error) {
    return {
      name: value.name,
      message: shortenLeafString(String(value.message ?? ''), opts),
    }
  }
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    const own = typeof value.toJSON === 'function' ? value.toJSON() : value
    if (own !== value) return applyStage1(own, opts, seen)
    if (Array.isArray(value)) {
      return value.map(item => applyStage1(item, opts, seen))
    }
    const out = Object.create(null)
    for (const key of Object.keys(value)) {
      const item = value[key]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      defineOwn(out, key, applyStage1(item, opts, seen))
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function applyStage2(value, headItems, tailItems) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const mapped = value.map(item => applyStage2(item, headItems, tailItems))
    if (mapped.length <= headItems + tailItems) return mapped
    const omitted = mapped.length - headItems - tailItems
    const head = mapped.slice(0, headItems)
    const tail = tailItems > 0 ? mapped.slice(mapped.length - tailItems) : []
    const allStrings = mapped.every(item => typeof item === 'string')
    const marker = allStrings
      ? `[... ${omitted} omitted items]`
      : { __omittedItems: omitted }
    return [...head, marker, ...tail]
  }
  if (isOmissionMarkerObject(value)) return value
  const out = Object.create(null)
  for (const key of Object.keys(value)) {
    defineOwn(out, key, applyStage2(value[key], headItems, tailItems))
  }
  return out
}

function applyStage3(value, headKeys, tailKeys) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map(item => applyStage3(item, headKeys, tailKeys))
  }
  if (isOmissionMarkerObject(value)) return value
  const keys = Object.keys(value)
  if (keys.length <= headKeys + tailKeys) {
    const out = Object.create(null)
    for (const key of keys) {
      defineOwn(out, key, applyStage3(value[key], headKeys, tailKeys))
    }
    return out
  }
  const omitted = keys.length - headKeys - tailKeys
  const out = Object.create(null)
  for (const key of keys.slice(0, headKeys)) {
    defineOwn(out, key, applyStage3(value[key], headKeys, tailKeys))
  }
  defineOwn(out, '__omittedKeys', omitted)
  const tailStart = tailKeys > 0 ? keys.length - tailKeys : keys.length
  for (const key of keys.slice(tailStart)) {
    if (key === '__omittedKeys') continue
    defineOwn(out, key, applyStage3(value[key], headKeys, tailKeys))
  }
  return out
}

function applyStage4(value, maxDepth, depth = 0) {
  if (value === null || typeof value !== 'object') return value
  if (isOmissionMarkerObject(value)) return value
  if (Array.isArray(value)) {
    if (depth >= maxDepth) {
      return `[Array (${value.length} items)]`
    }
    return value.map(item => applyStage4(item, maxDepth, depth + 1))
  }
  const keys = Object.keys(value)
  if (depth >= maxDepth) {
    return `[Object (${keys.length} keys)]`
  }
  const out = Object.create(null)
  for (const key of keys) {
    defineOwn(out, key, applyStage4(value[key], maxDepth, depth + 1))
  }
  return out
}

function buildResult(value, text, stage, originalBytes) {
  return {
    value,
    text,
    compacted: stage > 0,
    stage,
    originalBytes,
    finalBytes: utf8Bytes(text),
  }
}

function makeStage1Opts(capChars, maxPreservedChars, explicitHead, explicitTail, preserveStringLength) {
  if (capChars <= preserveStringLength) {
    return {
      maxShort: preserveStringLength,
      maxPreservedChars,
      headChars: Math.max(16, Math.floor(explicitHead ?? preserveStringLength * 0.4)),
      tailChars: Math.max(12, Math.floor(explicitTail ?? preserveStringLength * 0.25)),
    }
  }
  const usable = Math.max(32, capChars - 22)
  return {
    maxShort: capChars,
    maxPreservedChars,
    headChars: Math.max(16, Math.floor(usable * 0.65)),
    tailChars: Math.max(12, usable - Math.floor(usable * 0.65)),
  }
}

// `{ __truncatedJson }` with as much of both ends of the value's JSON as fits, if any does.
function previewJsonEnds(value, budget) {
  const source = serializeValue(value, false, true)
  let best
  let lo = MIN_JSON_PREVIEW_BYTES
  let hi = budget
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const preview = { __truncatedJson: cutHeadTailUtf8Local(source, mid) }
    const text = JSON.stringify(preview)
    if (utf8Bytes(text) <= budget) {
      best = { value: preview, text }
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

export function compactStructuredValue(value, maxBytes, options = {}) {
  const budget = Math.max(0, Math.floor(Number.isFinite(maxBytes) ? maxBytes : 0))
  const pretty = options.pretty === true
  const preserveStringLength = Math.max(24, Math.floor(options.preserveStringLength ?? DEFAULT_PRESERVE_STRING_LENGTH))
  const hasExplicitArrayCap = options.headArrayItems !== undefined || options.tailArrayItems !== undefined
  const explicitHeadArray = hasExplicitArrayCap
    ? Math.max(1, Math.floor(options.headArrayItems ?? DEFAULT_HEAD_ARRAY_ITEMS))
    : null
  const explicitTailArray = hasExplicitArrayCap
    ? Math.max(0, Math.floor(options.tailArrayItems ?? DEFAULT_TAIL_ARRAY_ITEMS))
    : null
  const hasExplicitObjectCap = options.headObjectKeys !== undefined || options.tailObjectKeys !== undefined
  const explicitHeadKeys = hasExplicitObjectCap
    ? Math.max(1, Math.floor(options.headObjectKeys ?? DEFAULT_HEAD_OBJECT_KEYS))
    : null
  const explicitTailKeys = hasExplicitObjectCap
    ? Math.max(0, Math.floor(options.tailObjectKeys ?? DEFAULT_TAIL_OBJECT_KEYS))
    : null
  const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? DEFAULT_MAX_DEPTH))

  const rawText = serializeValue(value, pretty)
  const originalBytes = utf8Bytes(rawText)

  // Stage 0: Already fits within budget.
  if (originalBytes <= budget) {
    return buildResult(value, rawText, 0, originalBytes)
  }

  const stats = measureStructureStats(value)
  // Stage 1: Budget-adaptive leaf string shortening (maximizes kept text within budget,
  // while preserving short strings, URLs/paths, and IDs). A shortened URL is a broken one, so
  // long URLs are given up only when shortening everything else does not make the value fit.
  const stage1With = (preserved) => {
    const stageValue = applyStage1(value, makeStage1Opts(
      preserveStringLength,
      preserved,
      options.headStringChars,
      options.tailStringChars,
      preserveStringLength,
    ))
    return { preserved, value: stageValue, text: serializeValue(stageValue, pretty) }
  }
  let minStage1 = stage1With(budget)
  if (utf8Bytes(minStage1.text) > budget) {
    minStage1 = stage1With(Math.min(
      DEFAULT_MAX_PRESERVED_URI_CHARS,
      Math.max(preserveStringLength, Math.floor(budget * 0.25)),
    ))
  }
  const { preserved: maxPreservedChars, value: minStage1Value, text: minStage1Text } = minStage1
  if (utf8Bytes(minStage1Text) <= budget) {
    // Expand leaf-string cap via binary search so large log fields utilize the available
    // budget (e.g. ~63 KiB of a 64 KiB budget) instead of collapsing to 160 chars.
    let bestValue = minStage1Value
    let bestText = minStage1Text
    if (
      options.headStringChars === undefined
      && options.tailStringChars === undefined
      && stats.maxStringLen > preserveStringLength
    ) {
      let lo = preserveStringLength
      let hi = Math.min(stats.maxStringLen, budget)
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (mid <= preserveStringLength) {
          lo = mid + 1
          continue
        }
        const candidateOpts = makeStage1Opts(mid, maxPreservedChars, undefined, undefined, preserveStringLength)
        const candidate = applyStage1(value, candidateOpts)
        const candidateText = serializeValue(candidate, pretty)
        if (utf8Bytes(candidateText) <= budget) {
          bestValue = candidate
          bestText = candidateText
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
    }
    return buildResult(bestValue, bestText, 1, originalBytes)
  }

  const stage1Value = minStage1Value

  // Stage 2: Budget-adaptive array head+tail trimming (keeps as many head+tail items as
  // fit in budget instead of hard-clamping large arrays to 5+5 items).
  let stage2Value = stage1Value
  if (stats.maxArrayLen > 2) {
    const maxTotalKeep = hasExplicitArrayCap
      ? Math.min(stats.maxArrayLen - 1, explicitHeadArray + explicitTailArray)
      : Math.max(2, stats.maxArrayLen - 1)
    const splitArrayKeep = (totalKeep) => {
      if (hasExplicitArrayCap) {
        const h = Math.min(explicitHeadArray, Math.max(1, Math.ceil(totalKeep * (explicitHeadArray / Math.max(1, explicitHeadArray + explicitTailArray)))))
        const t = Math.min(explicitTailArray, Math.max(0, totalKeep - h))
        return [h, t]
      }
      const h = Math.ceil(totalKeep / 2)
      const t = totalKeep - h
      return [h, t]
    }

    const minCandidate = applyStage2(stage1Value, 1, 1)
    const minCandidateText = serializeValue(minCandidate, pretty)
    if (utf8Bytes(minCandidateText) <= budget) {
      let bestValue = minCandidate
      let bestText = minCandidateText
      let lo = 2
      let hi = maxTotalKeep
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2)
        const [h, t] = splitArrayKeep(mid)
        const candidate = applyStage2(stage1Value, h, t)
        const candidateText = serializeValue(candidate, pretty)
        if (utf8Bytes(candidateText) <= budget) {
          bestValue = candidate
          bestText = candidateText
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      return buildResult(bestValue, bestText, 2, originalBytes)
    }
    stage2Value = minCandidate
  }

  // Stage 3: Budget-adaptive wide object key trimming (keeps maximum head+tail keys).
  let stage3Value = stage2Value
  if (stats.maxObjectKeys > 2) {
    const maxKeyKeep = hasExplicitObjectCap
      ? Math.min(stats.maxObjectKeys - 1, explicitHeadKeys + explicitTailKeys)
      : Math.max(2, stats.maxObjectKeys - 1)
    const splitKeyKeep = (totalKeep) => {
      if (hasExplicitObjectCap) {
        const h = Math.min(explicitHeadKeys, Math.max(1, Math.ceil(totalKeep * (explicitHeadKeys / Math.max(1, explicitHeadKeys + explicitTailKeys)))))
        const t = Math.min(explicitTailKeys, Math.max(0, totalKeep - h))
        return [h, t]
      }
      const h = Math.max(1, Math.ceil(totalKeep * 0.6))
      const t = Math.max(1, totalKeep - h)
      return [h, t]
    }

    const minCandidate = applyStage3(stage2Value, 1, 1)
    const minCandidateText = serializeValue(minCandidate, pretty)
    if (utf8Bytes(minCandidateText) <= budget) {
      let bestValue = minCandidate
      let bestText = minCandidateText
      let lo = 2
      let hi = maxKeyKeep
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2)
        const [h, t] = splitKeyKeep(mid)
        const candidate = applyStage3(stage2Value, h, t)
        const candidateText = serializeValue(candidate, pretty)
        if (utf8Bytes(candidateText) <= budget) {
          bestValue = candidate
          bestText = candidateText
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      return buildResult(bestValue, bestText, 3, originalBytes)
    }
    stage3Value = minCandidate
  }

  // Stage 4: Collapse deeply nested structures (depth > maxDepth). Collapsing the root or its
  // direct items would leave only their counts, so both ends of the JSON as text come before that.
  const isStructured = value !== null && typeof value === 'object'
  let stage4Value = stage3Value
  let stage4Text = serializeValue(stage3Value, pretty, isStructured)
  for (let depth = maxDepth; depth >= 0; depth -= 1) {
    if (depth === Math.min(maxDepth, 1)) {
      const preview = isStructured ? previewJsonEnds(stage3Value, budget) : undefined
      if (preview !== undefined) return buildResult(preview.value, preview.text, 4, originalBytes)
    }
    stage4Value = applyStage4(stage3Value, depth)
    stage4Text = serializeValue(stage4Value, pretty, isStructured)
    if (utf8Bytes(stage4Text) <= budget) {
      return buildResult(stage4Value, stage4Text, 4, originalBytes)
    }
  }

  // Also try compact non-pretty serialization before string slicing.
  if (pretty) {
    const compactText = serializeValue(stage4Value, false, isStructured)
    if (utf8Bytes(compactText) <= budget) {
      return buildResult(stage4Value, compactText, 4, originalBytes)
    }
    stage4Text = compactText
  }

  // Guarantee UTF-8 byte ceiling strictly when maxBytes > 0.
  const fallbackSource = stage4Text.length > 0 ? stage4Text : normalizeClone(value)
  const fallbackText = cutHeadTailUtf8Local(
    typeof fallbackSource === 'string' ? fallbackSource : serializeValue(fallbackSource, false),
    budget,
    'truncated',
  )
  return buildResult(fallbackText, fallbackText, 4, originalBytes)
}

export function capDisplayOutput(text, {
  headBytes = DEFAULT_DISPLAY_HEAD_BYTES,
  tailBytes = DEFAULT_DISPLAY_TAIL_BYTES,
} = {}) {
  const str = String(text ?? '')
  const buf = Buffer.from(str, 'utf8')
  const totalBytes = buf.length
  const safeHead = Math.max(0, Math.floor(headBytes))
  const safeTail = Math.max(0, Math.floor(tailBytes))
  if (totalBytes <= safeHead + safeTail) return str

  const headEnd = clampUtf8Head(buf, safeHead)
  let tailStart = clampUtf8Tail(buf, totalBytes - safeTail)
  if (headEnd > tailStart) tailStart = headEnd
  const omittedBytes = tailStart - headEnd
  const notice = `[... ${omittedBytes} bytes omitted from display (${totalBytes} bytes total) ...]`
  const head = headEnd > 0 ? buf.subarray(0, headEnd).toString('utf8') : ''
  const tail = tailStart < totalBytes ? buf.subarray(tailStart).toString('utf8') : ''

  if (head && tail) return `${head}\n\n${notice}\n\n${tail}`
  if (head) return `${head}\n\n${notice}`
  if (tail) return `${notice}\n\n${tail}`
  return notice
}
