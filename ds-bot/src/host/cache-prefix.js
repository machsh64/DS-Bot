// Prompt-cache prefix reuse markers, warm-cache heuristics, cache-aware pruning
// and tail calibration, and session-scoped system-prompt pinning.
import { createHash } from 'node:crypto'

// Intentionally module-level: weakly keyed by transient compaction `options`
// object references, so entries are garbage-collected automatically with no
// cross-runtime state leakage or retention risk.
const prefixReusableCompactions = new WeakSet()

// A prefix used within the last 5 minutes counts as warm on every route. Past
// that, routes differ by orders of magnitude (some gateways drop a prefix after
// 5 minutes, DeepSeek keeps it for hours), so a session only counts as cold once
// its route's recent evidence shows prefixes expiring after a gap that long.
// Treating a warm prefix as cold would make cold-wakeup cleanup bust a cache that
// still hits; treating a cold one as warm only skips that cleanup.
export const DEFAULT_WARM_CACHE_WINDOW_MS = 5 * 60_000
export const DEFAULT_WARM_CACHE_MIN_PROMPT_TOKENS = 8_000
export const DEFAULT_PRUNE_MIN_SAVINGS_RATIO = 0.75
export const DEFAULT_PRUNE_MIN_HEADROOM_RATIO = 0.15
export const DEFAULT_PRUNE_MAX_HEADROOM_TOKENS = 24_000
export const DEFAULT_MIN_RETAIN_TOKENS = 2_000
export const DEFAULT_TRANSIENT_ABSENCE_STEPS = 2

const USAGE_SCAN_LIMIT = 400
const MIN_CALIBRATION_REAL_DELTA = 12_000
const MIN_CALIBRATION_HEURISTIC_DELTA = 4_000

// Retention evidence: a request that read at least half of the previous prompt from
// cache shows the prefix survived the gap; one that read under a tenth of it with no
// history or header change in between shows the prefix expired.
const RETENTION_SURVIVED_RATIO = 0.5
const RETENTION_EXPIRED_RATIO = 0.1
const RETENTION_MIN_EXPIRIES = 2
const RETENTION_FIRST_SCAN_LIMIT = 2_000
const RETENTION_ROUTES_MAX = 256
const RETENTION_SAMPLES_MAX = 32
// Evidence older than this stops counting, so a wrong verdict (or a route whose
// policy changed) cannot stick: the route falls back to warm and is measured again.
const RETENTION_SAMPLE_MAX_AGE_MS = 24 * 60 * 60_000
const SENT_SESSIONS_MAX = 512
const SENDS_PER_SESSION_MAX = 16
const HASH_STRING_CHUNK_CHARS = 32_768
// Reused scratch buffer for raw UTF-16LE string hashing so large strings never
// allocate temporary per-chunk `Buffer`/`ArrayBuffer` instances that wait on GC.
// Its 64 KiB footprint is reserved out of the 8 MiB default send budget below.
const HASH_SCRATCH_U8 = new Uint8Array(HASH_STRING_CHUNK_CHARS * 2)
// Total byte budget for pending sends across every session. Settled requests are
// reclaimed as their step or turn ends (settleSentRequests) and a released session
// drops its pending sends, so this only ever bounds in-flight or never-settled
// sends; it is a backstop, not the primary reclamation. Costs are the exact
// typed-array byteLength of a send's digests plus a fixed overhead per record that
// covers the object, its index entries, the session key, and backing-store slack,
// and the default budget reserves `HASH_SCRATCH_U8.byteLength` so total native
// ArrayBuffer retention (digests + fixed hash scratch) stays strictly <= 8 MiB.
const SENT_BYTES_MAX = 8 * 1024 * 1024 - HASH_SCRATCH_U8.byteLength
// Each per-message prefix digest is the first 12 bytes (96 bits) of the request
// hash — the collision strength of the 16 base64 characters stored before — packed
// contiguously into one flat Uint8Array per send instead of one string per message.
export const SENT_DIGEST_BYTES = 12
const SENT_SEND_OVERHEAD_BYTES = 256
const SENT_ENTRY_OVERHEAD_BYTES = 256
const SENT_BASELINE_BYTES = 192
// Tracked heap cost and sequence state live inside each createPrefixTracker()
// instance so runtimes and parallel tests remain isolated and dispose cleanly.

export function markPrefixReusableCompaction(options) {
  if (options !== null && typeof options === 'object') prefixReusableCompactions.add(options)
  return options
}

export function unmarkPrefixReusableCompaction(options) {
  if (options !== null && typeof options === 'object') prefixReusableCompactions.delete(options)
}

export function isPrefixReusableCompaction(options) {
  return options !== null && typeof options === 'object' && prefixReusableCompactions.has(options)
}

export function carryPrefixReusableCompaction(from, to) {
  if (isPrefixReusableCompaction(from) && to !== null && typeof to === 'object') {
    prefixReusableCompactions.add(to)
  }
  return to
}

const nonNegativeInt = value => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)

// Prompt usage of one assistant/message, or undefined when it carries none.
function promptUsageOf(event) {
  const usage = event?.data?.usage
  if (usage === undefined || usage === null || typeof usage !== 'object') return undefined
  const inputTokens = nonNegativeInt(usage.inputTokens)
  const cacheReadTokens = nonNegativeInt(usage.cacheReadTokens)
  const cacheWriteTokens = nonNegativeInt(usage.cacheWriteTokens)
  const outputTokens = nonNegativeInt(usage.outputTokens)
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens
  if (promptTokens <= 0) return undefined
  return { inputTokens, cacheReadTokens, cacheWriteTokens, promptTokens, outputTokens }
}

// The provider and model that answered an assistant/message (DSH records both on
// the message source). Prefix retention is a property of this route; an answer
// without one has no route and yields no evidence. The log does not record the
// endpoint, so a provider name moved to another gateway keeps the old gateway's
// evidence until it ages out (a day at most).
function routeOf(event) {
  const source = event?.data?.message?.source
  const provider = typeof source?.provider === 'string' ? source.provider : ''
  const model = typeof source?.model === 'string' ? source.model : ''
  return provider === '' || model === '' ? undefined : `${provider}\n${model}`
}

// Reads the latest assistant/message with provider usage metadata from a Session.
export function lastSessionUsage(session) {
  if (typeof session?.eventAt !== 'function' || !Number.isInteger(session.seq) || session.seq <= 0) return undefined
  const baseSeq = Number.isInteger(session.baseSeq) && session.baseSeq >= 0 ? session.baseSeq : 0
  const floor = Math.max(baseSeq, session.seq - USAGE_SCAN_LIMIT)
  for (let seq = session.seq - 1; seq >= floor; seq -= 1) {
    const event = session.eventAt(seq)
    if (event?.type !== 'assistant/message') continue
    const usage = promptUsageOf(event)
    if (usage === undefined) continue
    return {
      seq,
      time: Number.isFinite(event.time) ? event.time : undefined,
      route: routeOf(event),
      ...usage,
    }
  }
  return undefined
}

// Per-runtime retention and sent-request maps live inside createPrefixTracker().

function hexNibble(code) {
  return code <= 57 ? code - 48 : (code | 32) - 87
}

// Writes the first `SENT_DIGEST_BYTES` of `hash.copy()` directly into `target`
// via `digest('hex')` (a JS string, zero `ArrayBuffer` / Node Buffer-pool slab
// allocation per message), keeping peak `arrayBuffers` strictly within budget.
function writeDigestPrefix(hash, target, offset) {
  const hex = hash.copy().digest('hex')
  for (let i = 0; i < SENT_DIGEST_BYTES; i += 1) {
    target[offset + i] = (hexNibble(hex.charCodeAt(i * 2)) << 4) | hexNibble(hex.charCodeAt(i * 2 + 1))
  }
}

// Streams a canonical structural representation directly into `hash` without
// allocating an intermediate `JSON.stringify` string (a 5 MiB string of control
// characters would otherwise expand into ~30 MiB of temporary escaped JSON).
// Strings are hashed as raw UTF-16LE code units so distinct lone surrogates
// (`\uD800`, `\uD801`, `\uFFFD`) and chunk-boundary surrogate pairs never collide.
function hashValue(hash, value, seen) {
  if (value === null || value === undefined) {
    hash.update('N;')
    return
  }
  const kind = typeof value
  if (kind === 'string') {
    hash.update(`S${value.length}:`)
    for (let offset = 0; offset < value.length; offset += HASH_STRING_CHUNK_CHARS) {
      const len = Math.min(HASH_STRING_CHUNK_CHARS, value.length - offset)
      for (let i = 0; i < len; i += 1) {
        const code = value.charCodeAt(offset + i)
        HASH_SCRATCH_U8[i * 2] = code & 0xff
        HASH_SCRATCH_U8[i * 2 + 1] = code >>> 8
      }
      hash.update(HASH_SCRATCH_U8.subarray(0, len * 2))
    }
    hash.update(';')
    return
  }
  if (kind === 'number') {
    hash.update(`D${Number.isFinite(value) ? Object.is(value, -0) ? '0' : String(value) : 'null'};`)
    return
  }
  if (kind === 'boolean') {
    hash.update(value ? 'T;' : 'F;')
    return
  }
  if (kind === 'bigint') {
    hash.update(`I${value};`)
    return
  }
  if (kind !== 'object') {
    hash.update('N;')
    return
  }
  if (seen.has(value)) throw new TypeError('Converting circular structure')
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      hash.update(`A${value.length}[`)
      for (let i = 0; i < value.length; i += 1) hashValue(hash, value[i], seen)
      hash.update(']')
      return
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      hash.update(`B${bytes.byteLength}:`)
      hash.update(bytes)
      hash.update(';')
      return
    }
    if (typeof value.toJSON === 'function') {
      hashValue(hash, value.toJSON(), seen)
      return
    }
    const keys = Object.keys(value)
    hash.update('O{')
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]
      const prop = value[key]
      if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue
      hashValue(hash, key, seen)
      hash.update(':')
      hashValue(hash, prop, seen)
    }
    hash.update('}')
  } finally {
    seen.delete(value)
  }
}

// Digests of the model-facing request (route, system, tools, then each message's
// role, content and tool-call link): the digest at position i covers the first i
// messages, packed contiguously into one flat Uint8Array (12 bytes per position)
// instead of one slice-string per message — a single allocation whose byteLength
// is the exact heap cost.
function promptPrints(options, printCount) {
  const prints = new Uint8Array(printCount * SENT_DIGEST_BYTES)
  try {
    const hash = createHash('sha256')
    const seen = new Set()
    hashValue(hash, [options.provider ?? null, options.model ?? null, options.system ?? null, options.tools ?? null, options.toolHistory ?? null], seen)
    writeDigestPrefix(hash, prints, 0)
    const messages = Array.isArray(options.messages) ? options.messages : []
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      hashValue(hash, [message?.role ?? null, message?.content ?? null, message?.toolCallId ?? null, message?.isError ?? null], seen)
      writeDigestPrefix(hash, prints, (index + 1) * SENT_DIGEST_BYTES)
    }
    return prints
  } catch (err) {
    releaseBackingBuffer(prints)
    throw err
  }
}

// Whether two packed digests are the same request prefix.
const sameDigest = (a, offsetA, b) => {
  if (a.length - offsetA < SENT_DIGEST_BYTES || b.length !== SENT_DIGEST_BYTES) return false
  for (let index = 0; index < SENT_DIGEST_BYTES; index += 1) {
    if (a[offsetA + index] !== b[index]) return false
  }
  return true
}

// Synchronously detaches and releases the backing ArrayBuffer of a dedicated
// digest Uint8Array via ES2024 `ArrayBuffer.prototype.transfer(0)` so evicted
// or dropped sends free native ArrayBuffer memory immediately without waiting
// for V8 GC (keeping real `process.memoryUsage().arrayBuffers` strictly <= maxBytes).
function releaseBackingBuffer(view) {
  if (view === null || view === undefined) return
  const buf = view.buffer
  if (
    buf instanceof ArrayBuffer
    && !buf.detached
    && typeof buf.transfer === 'function'
    && view.byteOffset === 0
    && view.byteLength === buf.byteLength
  ) {
    try { buf.transfer(0) } catch { /* non-transferable */ }
  }
}

const isRecent = (time, now) => now - time >= 0 && now - time <= RETENTION_SAMPLE_MAX_AGE_MS

// The route's retention estimate from its recent samples: the threshold T that
// misjudges the fewest of them (a survival at a gap >= T, or an expiry below T,
// is a misjudgment). Retention is monotone, so one threshold explains consistent
// evidence; stray misses or hits are outvoted rather than trusted. Ties keep the
// larger threshold, and "never expires" (Infinity) wins every tie, so a prefix is
// treated as gone only when the evidence clearly says so. Returns Infinity, or the
// second-shortest of the expiries at or above the best threshold (at least two),
// so one stray short miss cannot pull it down: an overnight expiry only says the
// prefix is gone within that long gap, and a miss already outvoted by survivals
// past it does not count.
function retentionThreshold(samples) {
  const expiries = samples.filter(sample => !sample.survived)
  if (expiries.length < RETENTION_MIN_EXPIRIES) return Infinity
  let best = Infinity
  let bestErrors = expiries.length
  const candidates = [...new Set(expiries.map(sample => sample.gap))].sort((a, b) => b - a)
  for (const threshold of candidates) {
    let errors = 0
    for (const sample of samples) {
      if (sample.survived ? sample.gap >= threshold : sample.gap < threshold) errors += 1
    }
    if (errors < bestErrors) {
      best = threshold
      bestErrors = errors
    }
  }
  if (best === Infinity) return Infinity
  const supported = expiries.filter(sample => sample.gap >= best).map(sample => sample.gap).sort((a, b) => a - b)
  return supported.length >= RETENTION_MIN_EXPIRIES ? supported[RETENTION_MIN_EXPIRIES - 1] : Infinity
}

// Request headers are compared by content: a header that differs from the previous
// one (new tools, model, or parameters) can bust the prefix on its own.
function headerKeyOf(event) {
  const header = event?.data?.header
  if (header === undefined) return undefined
  try {
    return JSON.stringify(header)
  } catch {
    return undefined
  }
}

const startsHeaderSeries = event => event.data?.reason === 'initial' || event.data?.reason === 'series' || event.data?.startsSeries === true

const hasToolUpdate = event => event?.type === 'developer/message'
  && Array.isArray(event.data?.message?.content)
  && event.data.message.content.some(block => block?.type === 'tool-addition' || block?.type === 'tool-removal')

const eventAtSafe = (session, seq) => {
  try {
    return session.eventAt(seq) ?? undefined
  } catch {
    return undefined
  }
}

// Header state a scan starts from when its window cuts into an existing log: the
// latest request/header before the window, and whether its declaration series may
// already carry tool updates (a new series then re-renders the tools).
function headerBefore(session, from, floor) {
  let seriesUpdates = false
  for (let seq = from - 1; seq >= floor; seq -= 1) {
    const event = eventAtSafe(session, seq)
    if (event === undefined) continue
    if (hasToolUpdate(event)) seriesUpdates = true
    if (event.type !== 'request/header') continue
    return { header: headerKeyOf(event), seriesUpdates: seriesUpdates || !startsHeaderSeries(event) }
  }
  return { header: undefined, seriesUpdates: true }
}

// Events that change the prompt prefix between two answers. A `system/message`
// appended at the tail (in-history routes) keeps the prefix; one that replaces
// node 0 is caught by its surfaceOp.
function changesPrefix(event) {
  if (event.type === 'compaction/prune' || event.type === 'compaction/summary' || event.type === 'image/offload') return true
  if (event.type === 'request/context' || event.type === 'model/selection') return true
  const op = event.surfaceOp?.op
  return op === 'replace' || op === 'remove'
}

// Runtime-scoped prompt-cache prefix tracker: owns all mutable sent-request
// baselines, pending send indexes, and per-route retention maps so hot reloads
// and parallel runtimes never leak state across instances.
export function createPrefixTracker() {
  // Tracked heap cost of everything `sentBySession` holds. Every insertion adds its
  // exact bytes and every removal subtracts exactly them, so a session whose sends
  // all settle or drop returns the total to what it was before.
  let sentBytesTotal = 0
  // Insertion sequence of every pending send: the causal order the requests went out
  // in, immune to wall-clock step-backs. Eviction victims come out of these indexes
  // oldest-first in O(1) — real sends and tombstones each in insertion order —
  // instead of rescanning every session's queue for the minimum stamped time.
  let sendSeq = 0
  const pendingRealBySeq = new Map()
  const pendingStoneBySeq = new Map()
  // Per route, the most recent long-gap samples (gap at least the warm floor):
  // whether the prefix was still read from cache after that gap.
  const retentionByRoute = new Map()
  let retentionScans = new WeakMap()
  // Per route, when it last reported a cache read above zero. Some adapters (pi-ai)
  // leave the cache-read count out when it is zero, and so does a gateway that never
  // reports cache use: a miss without the count is evidence only on a route that is
  // known to report it.
  const cacheReadsByRoute = new Map()
  // Send-time proof that a request repeated its predecessor's prefix.
  const sentBySession = new Map()

  function releaseEmptyEntry(sessionId, entry) {
    if (entry.sends.length === 0 && entry.answered === undefined) {
      if (sentBySession.delete(sessionId)) sentBytesTotal -= SENT_ENTRY_OVERHEAD_BYTES
    }
  }

  function setBaseline(entry, baseline) {
    if (entry.answered !== undefined) {
      releaseBackingBuffer(entry.answered.digest)
      sentBytesTotal -= SENT_BASELINE_BYTES
    }
    entry.answered = baseline
    if (baseline !== undefined) sentBytesTotal += SENT_BASELINE_BYTES
  }

  function dropSend(send) {
    sentBytesTotal -= send.bytes
    const index = send.prints === null ? pendingStoneBySeq : pendingRealBySeq
    index.delete(send.seq)
    if (send.prints !== null) {
      releaseBackingBuffer(send.prints)
      send.prints = null
    }
  }

  function convertToTombstone(send) {
    if (send.prints === null) return
    releaseBackingBuffer(send.prints)
    send.prints = null
    pendingRealBySeq.delete(send.seq)
    pendingStoneBySeq.set(send.seq, send)
    sentBytesTotal -= send.bytes - SENT_SEND_OVERHEAD_BYTES
    send.bytes = SENT_SEND_OVERHEAD_BYTES
  }

  function evictOldestSend(keepSessionId) {
    const realSeq = pendingRealBySeq.keys().next()
    if (!realSeq.done) {
      convertToTombstone(pendingRealBySeq.get(realSeq.value))
      return true
    }
    const stoneSeq = pendingStoneBySeq.keys().next()
    if (stoneSeq.done) return false
    const victim = pendingStoneBySeq.get(stoneSeq.value)
    dropSend(victim)
    const entry = sentBySession.get(victim.sessionId)
    if (entry !== undefined) {
      const at = entry.sends.indexOf(victim)
      if (at !== -1) entry.sends.splice(at, 1)
      if (victim.sessionId !== keepSessionId) releaseEmptyEntry(victim.sessionId, entry)
    }
    return true
  }

  function trackSend(entry, send, maxBytes) {
    entry.sends.push(send)
    sentBytesTotal += send.bytes
    ;(send.prints === null ? pendingStoneBySeq : pendingRealBySeq).set(send.seq, send)
    while (entry.sends.length > SENDS_PER_SESSION_MAX) {
      dropSend(entry.sends.shift())
    }
    while (sentBytesTotal > maxBytes) {
      if (!evictOldestSend()) break
    }
  }

  function noteSentRequest(sessionId, options, { now = Date.now(), maxBytes = SENT_BYTES_MAX, atSeq, owner } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '' || options === null || typeof options !== 'object') return
    let entry = sentBySession.get(sessionId)
    if (entry === undefined) {
      if (sentBySession.size >= SENT_SESSIONS_MAX) {
        const evictedId = sentBySession.keys().next().value
        const evicted = sentBySession.get(evictedId)
        for (const send of evicted.sends) dropSend(send)
        if (evicted.answered !== undefined) setBaseline(evicted, undefined)
        if (sentBySession.delete(evictedId)) sentBytesTotal -= SENT_ENTRY_OVERHEAD_BYTES
      }
      entry = { answered: undefined, sends: [] }
      sentBySession.set(sessionId, entry)
      sentBytesTotal += SENT_ENTRY_OVERHEAD_BYTES
    }
    const messages = Array.isArray(options.messages) ? options.messages : []
    const printCount = messages.length + 1
    const digestBytes = printCount * SENT_DIGEST_BYTES
    const bytes = digestBytes + SENT_SEND_OVERHEAD_BYTES
    const singleSendDigestCap = Math.floor(maxBytes / 2)
    const seqStamp = Number.isInteger(atSeq) && atSeq >= 0 ? atSeq : undefined
    const send = { seq: ++sendSeq, time: now, atSeq: seqStamp, sessionId, owner, prints: null, bytes: SENT_SEND_OVERHEAD_BYTES }
    if (bytes <= maxBytes && digestBytes <= singleSendDigestCap) {
      while (sentBytesTotal + bytes > maxBytes) {
        if (!evictOldestSend(sessionId)) break
      }
      if (sentBytesTotal + bytes <= maxBytes) {
        try {
          send.prints = promptPrints(options, printCount)
          send.bytes = bytes
        } catch {
          // A request that cannot be fingerprinted leaves a tombstone.
        }
      }
    }
    trackSend(entry, send, maxBytes)
  }

  function sentRequestFootprint() {
    let sessions = 0
    let sends = 0
    let stones = 0
    for (const entry of sentBySession.values()) {
      sessions += 1
      sends += entry.sends.length
      for (const send of entry.sends) if (send.prints === null) stones += 1
    }
    return { sessions, sends, stones, bytes: sentBytesTotal }
  }

  function settleSentRequests(sessionId, through) {
    void through
    if (typeof sessionId !== 'string' || sessionId === '') return
    const entry = sentBySession.get(sessionId)
    if (entry === undefined) return
    for (const send of entry.sends) dropSend(send)
    entry.sends = []
    releaseEmptyEntry(sessionId, entry)
  }

  function clearPendingSentRequests(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const entry = sentBySession.get(sessionId)
    if (entry === undefined) return
    for (const send of entry.sends) dropSend(send)
    entry.sends = []
    releaseEmptyEntry(sessionId, entry)
  }

  function clearPendingSentRequestsByOwner(owner) {
    if (owner === undefined) return
    for (const [sessionId, entry] of sentBySession) {
      if (entry.sends.length === 0) continue
      const kept = []
      let changed = false
      for (const send of entry.sends) {
        if (send.owner === owner) {
          dropSend(send)
          changed = true
        } else {
          kept.push(send)
        }
      }
      if (changed) {
        entry.sends = kept
        releaseEmptyEntry(sessionId, entry)
      }
    }
  }

  function releaseSentRequests(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const entry = sentBySession.get(sessionId)
    if (entry === undefined) return
    for (const send of entry.sends) dropSend(send)
    if (entry.answered !== undefined) setBaseline(entry, undefined)
    entry.sends = []
    releaseEmptyEntry(sessionId, entry)
  }

  function takeSend(sessionId, answerTime, answerSeq) {
    const entry = typeof sessionId === 'string' ? sentBySession.get(sessionId) : undefined
    if (entry === undefined || !Number.isFinite(answerTime)) return undefined
    if (
      entry.sends.length === 0
      && entry.answered !== undefined
      && Number.isInteger(answerSeq)
      && Number.isInteger(entry.answered.seq)
      && answerSeq <= entry.answered.seq
    ) {
      return undefined
    }
    let found
    const later = []
    const consumed = []
    const hasAnswerSeq = Number.isInteger(answerSeq) && answerSeq >= 0
    for (const send of entry.sends) {
      const isLater = hasAnswerSeq && send.atSeq !== undefined
        ? send.atSeq > answerSeq
        : send.time > answerTime
      if (isLater) later.push(send)
      else {
        consumed.push(send)
        found = send
      }
    }
    if (consumed.length === 0) {
      if (
        entry.answered !== undefined
        && (!hasAnswerSeq || !Number.isInteger(entry.answered.seq) || answerSeq > entry.answered.seq)
      ) {
        setBaseline(entry, undefined)
        releaseEmptyEntry(sessionId, entry)
      }
      return undefined
    }
    const baseline = entry.answered
    if (found.prints === null) {
      for (const send of consumed) dropSend(send)
      entry.sends = later
      setBaseline(entry, undefined)
      releaseEmptyEntry(sessionId, entry)
      return undefined
    }
    const length = found.prints.byteLength / SENT_DIGEST_BYTES - 1
    const digest = found.prints.slice(length * SENT_DIGEST_BYTES, (length + 1) * SENT_DIGEST_BYTES)
    const unchanged = baseline !== undefined && sameDigest(found.prints, baseline.length * SENT_DIGEST_BYTES, baseline.digest)
    for (const send of consumed) dropSend(send)
    entry.sends = later
    setBaseline(entry, { length, digest, seq: hasAnswerSeq ? answerSeq : undefined })
    releaseEmptyEntry(sessionId, entry)
    return { unchanged }
  }

  function noteCacheReads(route, time) {
    if (!cacheReadsByRoute.has(route) && cacheReadsByRoute.size >= RETENTION_ROUTES_MAX) {
      cacheReadsByRoute.delete(cacheReadsByRoute.keys().next().value)
    }
    cacheReadsByRoute.set(route, Math.max(cacheReadsByRoute.get(route) ?? -Infinity, time))
  }

  function recordRetention(route, sample) {
    let samples = retentionByRoute.get(route)
    if (samples === undefined) {
      if (retentionByRoute.size >= RETENTION_ROUTES_MAX) retentionByRoute.delete(retentionByRoute.keys().next().value)
      samples = []
      retentionByRoute.set(route, samples)
    }
    if (samples.some(existing => existing.at === sample.at && existing.gap === sample.gap)) return
    samples.push(sample)
    samples.sort((a, b) => a.at - b.at)
    if (samples.length > RETENTION_SAMPLES_MAX) samples.splice(0, samples.length - RETENTION_SAMPLES_MAX)
  }

  function routeDropsPrefixAfter(route, elapsed, now) {
    const samples = retentionByRoute.get(route)
    if (samples === undefined) return false
    const reads = cacheReadsByRoute.get(route)
    const reportsReads = reads !== undefined && now - reads <= RETENTION_SAMPLE_MAX_AGE_MS
    const recent = samples.filter(sample => isRecent(sample.at, now) && (sample.survived || sample.reported || reportsReads))
    if (elapsed < retentionThreshold(recent)) return false
    let dead = 0
    let alive = 0
    for (const sample of recent) {
      if (sample.survived) {
        if (sample.gap >= elapsed) alive += 1
      } else if (sample.gap <= elapsed) {
        dead += 1
      }
    }
    return dead >= RETENTION_MIN_EXPIRIES && dead > alive
  }

  function ingestRetention(session) {
    if (typeof session?.eventAt !== 'function' || !Number.isInteger(session.seq)) return
    const baseSeq = Number.isInteger(session.baseSeq) && session.baseSeq >= 0 ? session.baseSeq : 0
    let state = retentionScans.get(session)
    if (state === undefined || state.next < baseSeq || state.next > session.seq) {
      const next = Math.max(baseSeq, session.seq - RETENTION_FIRST_SCAN_LIMIT)
      const { header, seriesUpdates } = next > baseSeq
        ? headerBefore(session, next, Math.max(baseSeq, next - RETENTION_FIRST_SCAN_LIMIT))
        : { header: undefined, seriesUpdates: false }
      state = { next, prev: undefined, stepStart: undefined, stepAnswered: false, changed: false, header, seriesUpdates }
      retentionScans.set(session, state)
    }
    for (let seq = state.next; seq < session.seq; seq += 1) {
      const event = eventAtSafe(session, seq)
      if (event === undefined) continue
      switch (event.type) {
        case 'assistant/message': {
          const usage = event.data?.interrupted === true ? undefined : promptUsageOf(event)
          const route = routeOf(event)
          const prev = state.prev
          const send = takeSend(session.id, event.time, seq)
          if (usage !== undefined && route !== undefined && usage.cacheReadTokens > 0 && Number.isFinite(event.time)) {
            noteCacheReads(route, event.time)
          }
          if (
            usage !== undefined
            && route !== undefined
            && prev?.route === route
            && prev.promptTokens >= DEFAULT_WARM_CACHE_MIN_PROMPT_TOKENS
            && Number.isFinite(state.stepStart)
          ) {
            const gap = state.stepStart - prev.time
            if (gap >= DEFAULT_WARM_CACHE_WINDOW_MS) {
              const at = Number.isFinite(event.time) ? event.time : state.stepStart
              if (usage.cacheReadTokens >= prev.promptTokens * RETENTION_SURVIVED_RATIO) {
                recordRetention(route, { at, gap, survived: true })
              } else if (!state.changed && send?.unchanged === true && usage.cacheReadTokens < prev.promptTokens * RETENTION_EXPIRED_RATIO) {
                const reported = Number.isFinite(event.data?.usage?.cacheReadTokens)
                recordRetention(route, { at, gap, survived: false, reported })
              }
            }
          }
          state.prev = usage !== undefined && route !== undefined && Number.isFinite(event.time)
            ? { route, time: event.time, promptTokens: usage.promptTokens }
            : undefined
          state.stepStart = undefined
          state.stepAnswered = true
          state.changed = false
          break
        }
        case 'step/start':
          state.stepStart = Number.isFinite(event.time) ? event.time : undefined
          state.stepAnswered = false
          break
        case 'step/end':
          if (!state.stepAnswered) state.prev = undefined
          break
        case 'assistant/attempt':
        case 'llm/retry':
        case 'llm/retry-started':
          state.prev = undefined
          break
        case 'session/end-seed':
          if (event.data?.inherited === true) state.prev = undefined
          break
        case 'request/header': {
          const key = headerKeyOf(event)
          const comparable = key !== undefined && state.header !== undefined
          if (comparable ? key !== state.header : event.data?.reason !== 'initial') state.changed = true
          if (startsHeaderSeries(event)) {
            if (state.seriesUpdates) state.changed = true
            state.seriesUpdates = false
          }
          if (key !== undefined) state.header = key
          break
        }
        default:
          if (hasToolUpdate(event)) {
            state.seriesUpdates = true
            state.changed = true
          } else if (changesPrefix(event)) {
            state.changed = true
          }
      }
    }
    state.next = session.seq
  }

  function observeCacheRetention(session) {
    try {
      ingestRetention(session)
    } catch {
      // Evidence is best effort; a malformed log must never break the caller.
    }
  }

  function isSessionPrefixWarm(session, {
    now = Date.now(),
    warmWindowMs = DEFAULT_WARM_CACHE_WINDOW_MS,
    minPromptTokens = DEFAULT_WARM_CACHE_MIN_PROMPT_TOKENS,
  } = {}) {
    const latest = lastSessionUsage(session)
    if (latest === undefined || latest.time === undefined) return false
    if (latest.promptTokens < minPromptTokens) return false
    const elapsed = now - latest.time
    if (latest.route !== undefined) observeCacheRetention(session)
    if (elapsed < warmWindowMs) return true
    if (latest.route === undefined) return true
    return !routeDropsPrefixAfter(latest.route, elapsed, now)
  }

  function dispose() {
    for (const entry of sentBySession.values()) {
      for (const send of entry.sends) {
        if (send.prints !== null) {
          releaseBackingBuffer(send.prints)
          send.prints = null
        }
      }
      if (entry.answered !== undefined) {
        releaseBackingBuffer(entry.answered.digest)
        entry.answered = undefined
      }
    }
    sentBySession.clear()
    pendingRealBySeq.clear()
    pendingStoneBySeq.clear()
    retentionByRoute.clear()
    retentionScans = new WeakMap()
    cacheReadsByRoute.clear()
    sentBytesTotal = 0
    sendSeq = 0
  }

  return {
    noteSentRequest,
    sentRequestFootprint,
    settleSentRequests,
    clearPendingSentRequests,
    clearPendingSentRequestsByOwner,
    releaseSentRequests,
    observeCacheRetention,
    isSessionPrefixWarm,
    dispose,
    stats: () => ({
      ...sentRequestFootprint(),
      sendSeq,
      pendingReal: pendingRealBySeq.size,
      pendingStone: pendingStoneBySeq.size,
      retentionRoutes: retentionByRoute.size,
      cacheReadRoutes: cacheReadsByRoute.size,
    }),
  }
}

export const defaultPrefixTracker = createPrefixTracker()

export function noteSentRequest(sessionId, options, opts) {
  return defaultPrefixTracker.noteSentRequest(sessionId, options, opts)
}

export function sentRequestFootprint() {
  return defaultPrefixTracker.sentRequestFootprint()
}

export function settleSentRequests(sessionId, through) {
  return defaultPrefixTracker.settleSentRequests(sessionId, through)
}

export function clearPendingSentRequests(sessionId) {
  return defaultPrefixTracker.clearPendingSentRequests(sessionId)
}

export function clearPendingSentRequestsByOwner(owner) {
  return defaultPrefixTracker.clearPendingSentRequestsByOwner(owner)
}

export function releaseSentRequests(sessionId) {
  return defaultPrefixTracker.releaseSentRequests(sessionId)
}

export function observeCacheRetention(session) {
  return defaultPrefixTracker.observeCacheRetention(session)
}

export function isSessionPrefixWarm(session, opts) {
  return defaultPrefixTracker.isSessionPrefixWarm(session, opts)
}

// Read-only dry-run measuring both reclaimed tokens and the cached suffix that
// mutating the earliest prunable tool/result would invalidate.
export function assessPruneCacheImpact(session, pruner, { beforeSeq, meter, fallbackMessageTokens } = {}) {
  if (typeof pruner?.pruneContent !== 'function' || typeof session?.eventAt !== 'function') return undefined
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes)) return undefined
  const priceOf = (message) => {
    if (typeof meter?.estimateMessage === 'function') {
      try {
        const value = meter.estimateMessage(message)
        if (Number.isFinite(value) && value >= 0) return value
      } catch {}
    }
    return typeof fallbackMessageTokens === 'function' ? fallbackMessageTokens(message) : 0
  }
  let count = 0
  let saved = 0
  let suffixTotal = 0
  let firstPrunedIndex = -1
  for (let index = 0; index < nodes.length; index += 1) {
    const seq = nodes[index]
    const event = session.eventAt(seq)
    if (event === undefined || event === null) continue
    let message
    try {
      message = typeof session.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event)
        : (event.type === 'user/message' ? event.data : event.data?.message)
    } catch {
      continue
    }
    if (message === undefined || message === null) continue
    const before = priceOf(message)
    let nodeSaved = 0
    if (event.type === 'tool/result' && (beforeSeq === undefined || seq < beforeSeq) && Array.isArray(message.content)) {
      const pruned = pruner.pruneContent(message.content)
      if (pruned !== null) {
        const after = priceOf({ ...message, content: pruned })
        nodeSaved = Math.max(0, before - after)
        count += 1
        saved += nodeSaved
        if (firstPrunedIndex === -1) firstPrunedIndex = index
      }
    }
    if (firstPrunedIndex !== -1) suffixTotal += before
  }
  const invalidatedSuffix = firstPrunedIndex === -1 ? 0 : Math.max(0, suffixTotal - saved)
  return { count, saved, invalidatedSuffix, firstPrunedIndex }
}

// Decides whether model-free tool-result pruning is net-positive for prompt cache.
// On cold caches pruning has zero invalidation penalty and directly shrinks the
// cold reload; on warm caches it only runs when savings justify invalidating the
// trailing suffix and buy substantial headroom below `target`.
export function shouldPruneForCache({
  warm,
  tokens,
  target,
  usable,
  saved,
  invalidatedSuffix,
  count,
  minSavingsRatio = DEFAULT_PRUNE_MIN_SAVINGS_RATIO,
  minHeadroomRatio = DEFAULT_PRUNE_MIN_HEADROOM_RATIO,
  maxHeadroomTokens = DEFAULT_PRUNE_MAX_HEADROOM_TOKENS,
} = {}) {
  if (!Number.isFinite(count) || count <= 0 || !Number.isFinite(saved) || saved <= 0) return false
  if (!warm) return true
  const suffix = Number.isFinite(invalidatedSuffix) && invalidatedSuffix > 0 ? invalidatedSuffix : 0
  if (saved < suffix * minSavingsRatio) return false
  if (Number.isFinite(target) && Number.isFinite(tokens) && Number.isFinite(usable) && usable > 0) {
    const minHeadroom = Math.min(Math.floor(usable * minHeadroomRatio), maxHeadroomTokens)
    const clearsTarget = tokens - saved < target
    const buysRoom = saved >= minHeadroom || tokens - saved <= target - minHeadroom
    if (!clearsTarget || !buysRoom) return false
  }
  return true
}

// Real DSH session event types and surfaceOp markers that mutate history or
// shift fixed request overhead between two usage snapshots.
const HISTORY_MUTATION_EVENTS = new Set([
  'compaction/prune',
  'compaction/summary',
  'image/offload',
  'system/message',
])

function isHistoryMutationEvent(event) {
  if (event === undefined || event === null) return false
  if (HISTORY_MUTATION_EVENTS.has(event.type)) return true
  const op = event.surfaceOp?.op
  return op === 'replace' || op === 'remove'
}

function isCalibrationBoundaryEvent(event) {
  return isHistoryMutationEvent(event) || event?.type === 'request/header' || event?.type === 'model/selection'
}

// Measures heuristic-vs-provider tokenizer density using the delta between two
// comparable assistant usage records on the current surface (with no intervening
// model/tool header shift or history rewrite, and no post-usage history mutation)
// so fixed system+tools overhead cancels out cleanly.
function measureDensityScale(session, { meter, fallbackMessageTokens } = {}) {
  if (typeof session?.eventAt !== 'function') return 1
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length < 2) return 1
  const usagePromptOf = (event) => {
    if (event?.type !== 'assistant/message') return undefined
    const usage = event.data?.usage
    if (usage === undefined || usage === null || typeof usage !== 'object') return undefined
    const total = nonNegativeInt(usage.inputTokens) + nonNegativeInt(usage.cacheReadTokens) + nonNegativeInt(usage.cacheWriteTokens)
    return total > 0 ? total : undefined
  }
  let lastIndex = -1
  let lastPrompt = 0
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const promptTokens = usagePromptOf(session.eventAt(nodes[index]))
    if (promptTokens !== undefined) {
      lastIndex = index
      lastPrompt = promptTokens
      break
    }
  }
  if (lastIndex <= 0) return 1
  const lastSeq = nodes[lastIndex]
  const earliestSeq = nodes[0]
  if (Number.isInteger(lastSeq)) {
    // Reject calibration if a history rewrite (e.g. compaction/prune, compaction/summary,
    // image/offload, or surfaceOp replace) occurred AFTER the latest usage record:
    // the current surface messages no longer match what `lastPrompt` measured.
    const upperSeq = Number.isInteger(session.seq) && session.seq > lastSeq ? session.seq - 1 : lastSeq
    for (let seq = upperSeq; seq > lastSeq; seq -= 1) {
      if (isHistoryMutationEvent(session.eventAt(seq))) return 1
    }
  }
  let minComparableSeq = earliestSeq
  if (Number.isInteger(lastSeq) && Number.isInteger(earliestSeq)) {
    for (let seq = lastSeq - 1; seq > earliestSeq; seq -= 1) {
      if (isCalibrationBoundaryEvent(session.eventAt(seq))) {
        minComparableSeq = seq + 1
        break
      }
    }
  }
  let firstIndex = -1
  let firstPrompt = 0
  for (let index = 0; index < lastIndex; index += 1) {
    if (Number.isInteger(minComparableSeq) && nodes[index] < minComparableSeq) continue
    const promptTokens = usagePromptOf(session.eventAt(nodes[index]))
    if (promptTokens !== undefined) {
      firstIndex = index
      firstPrompt = promptTokens
      break
    }
  }
  if (firstIndex === -1 || lastIndex <= firstIndex) return 1
  const deltaReal = lastPrompt - firstPrompt
  if (deltaReal < MIN_CALIBRATION_REAL_DELTA) return 1
  const priceOf = (message) => {
    if (typeof meter?.estimateMessage === 'function') {
      try {
        const value = meter.estimateMessage(message)
        if (Number.isFinite(value) && value >= 0) return value
      } catch {}
    }
    return typeof fallbackMessageTokens === 'function' ? fallbackMessageTokens(message) : 0
  }
  let deltaHeuristic = 0
  for (let index = firstIndex; index < lastIndex; index += 1) {
    const event = session.eventAt(nodes[index])
    if (event === undefined || event === null) continue
    let message
    try {
      message = typeof session.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event)
        : (event.type === 'user/message' ? event.data : event.data?.message)
    } catch {
      continue
    }
    if (message !== undefined && message !== null) deltaHeuristic += priceOf(message)
  }
  if (deltaHeuristic < MIN_CALIBRATION_HEURISTIC_DELTA || deltaReal <= deltaHeuristic * 1.1) return 1
  return Math.max(0.4, Math.min(1, deltaHeuristic / deltaReal))
}

// Verbatim-tail retention budget for mid-turn compaction: ~16% of the usable window,
// capped below the check line, so the recent tail scales with the model's window.
// The budget is in provider tokens; dense CJK/JSON content that the local meter
// undercounts is converted via usage deltas so the real tail matches it (actual
// retention may exceed it slightly when preserving an atomic tool-call/result pair).
export function calibratedRetainTokens({
  usable,
  check,
  session,
  meter,
  fallbackMessageTokens,
  maxRetainTokens = Infinity,
  minRetainTokens = DEFAULT_MIN_RETAIN_TOKENS,
} = {}) {
  const budgets = [maxRetainTokens]
  if (Number.isFinite(usable) && usable > 0) budgets.push(Math.floor(usable * 0.16))
  if (Number.isFinite(check) && check > 0) budgets.push(Math.floor(check * 0.35))
  const targetReal = Math.min(...budgets)
  if (!Number.isFinite(targetReal) || targetReal <= 0) return 0
  const scale = measureDensityScale(session, { meter, fallbackMessageTokens })
  if (scale < 1) {
    return Math.max(Math.min(minRetainTokens, targetReal), Math.floor(targetReal * scale))
  }
  return targetReal
}

// Strict allowlist of external volatile prompt-section namespaces (MCP server
// instructions, MCP resource listings, and third-party/browser plugin rules).
// Every DSH / DS Bot core, security, plan-mode (`plan:policy`), team (`team:policy`),
// computer-use (`computer-use:*`), tool, and future harness section is core-mutable
// by default and passes straight through to DSH's system-prompt assembly unchanged
// (where DSH places it according to the route's placement policy, e.g. appending
// updated system messages on `in-history` routes).
const VOLATILE_PINNABLE_SECTIONS = new Set([
  'mcp-resource-servers',
])

const VOLATILE_PINNABLE_PREFIXES = [
  'mcp:',
  'plugin:',
  'ds-bot-browser-slot:',
  'ds-bot-plugin-slot-',
]

export function isCoreMutablePromptSection(name) {
  if (typeof name !== 'string' || name === '') return true
  if (VOLATILE_PINNABLE_SECTIONS.has(name)) return false
  return !VOLATILE_PINNABLE_PREFIXES.some(prefix => name.startsWith(prefix))
}

// Only literal sections (either interpolate: false, or containing no `{{` template
// directives) are safe to pin and re-insert across plugin reloads without risking
// `unknown prompt variable` errors when a plugin unregisters its variables.
function isPinnablePromptSection(section) {
  if (!section || typeof section.name !== 'string' || isCoreMutablePromptSection(section.name)) return false
  if (section.interpolate === false) return true
  return !String(section.text ?? '').includes('{{')
}

function hasCommittedSystemHead(session) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0 || typeof session?.eventAt !== 'function') return false
  try {
    return session.eventAt(nodes[0])?.type === 'system/message'
  } catch {
    return false
  }
}

// Pins literal non-core system prompt sections (e.g. plugin browser rules and
// static MCP instruction blocks) for the duration of a Session's context epoch
// once surface node 0 is committed. Core/security sections, templated sections
// containing `{{...}}` variables, and explicit empty-text clears always reach
// node 0 directly.
export function createSystemPromptPinner({
  getEpoch = () => 0,
  maxTransientAbsenceSteps = DEFAULT_TRANSIENT_ABSENCE_STEPS,
  now = () => Date.now(),
  prefixTracker = defaultPrefixTracker,
} = {}) {
  const pinnedBySession = new Map()

  const captureBaseline = (epoch, assembled) => {
    const sections = Array.isArray(assembled.sections) ? assembled.sections : []
    const baselineOrder = []
    const volatileOrder = []
    const volatileSections = new Map()
    let personaPrefix = ''
    for (let index = 0; index < sections.length; index += 1) {
      const section = sections[index]
      if (!section || typeof section.name !== 'string') continue
      baselineOrder.push(section.name)
      if (section.name === 'deployment:persona-prefix') personaPrefix = String(section.text ?? '')
      if (!isPinnablePromptSection(section)) continue
      // Stored copy is guaranteed literal (interpolate: false or contains no `{{`),
      // so marking interpolate: false makes later re-insertion crash-proof.
      const copy = { ...section, interpolate: false }
      volatileOrder.push({ name: section.name, baselineIndex: baselineOrder.length - 1 })
      volatileSections.set(section.name, copy)
    }
    return { epoch, personaPrefix, baselineOrder, volatileOrder, volatileSections, missedCounts: new Map() }
  }

  const deferredContextFor = (section, text) => ({
    name: `deferred-section:${section.name}`,
    text,
    ...(section.interpolate === false ? { interpolate: false } : {}),
  })

  function stabilize(agent, sessionId, assembled) {
    if (typeof sessionId !== 'string' || sessionId === '' || assembled === undefined || assembled === null) return assembled
    if (!Array.isArray(assembled.sections)) return assembled
    const session = agent?.session
    const epoch = getEpoch(sessionId) ?? 0
    const committed = hasCommittedSystemHead(session)
    const personaPrefix = String(assembled.sections.find(s => s?.name === 'deployment:persona-prefix')?.text ?? '')
    const existing = pinnedBySession.get(sessionId)

    // Establish or reset baseline before node 0 is committed, across compaction/switch
    // epochs, or when the routed model persona changes (which starts a new cache prefix).
    if (
      existing === undefined
      || !committed
      || existing.epoch !== epoch
      || existing.personaPrefix !== personaPrefix
    ) {
      pinnedBySession.set(sessionId, captureBaseline(epoch, assembled))
      return assembled
    }

    let sectionsChanged = false
    const deferredContexts = []
    const seenVolatile = new Set()
    const nextSections = []

    for (const section of assembled.sections) {
      if (!section || typeof section.name !== 'string') {
        nextSections.push(section)
        continue
      }
      const name = section.name
      if (!isPinnablePromptSection(section)) {
        // Core/security sections or newly templated sections pass through directly;
        // retire any stale pinned entry under the same name so it is never re-inserted.
        seenVolatile.add(name)
        existing.volatileSections.delete(name)
        existing.missedCounts.delete(name)
        nextSections.push(section)
        continue
      }
      seenVolatile.add(name)
      existing.missedCounts.delete(name)
      const currentText = String(section.text ?? '')
      const baseline = existing.volatileSections.get(name)
      if (baseline === undefined) {
        // Brand-new literal volatile section appearing mid-session: keep it out of node 0
        // and deliver its non-empty text via trailing runtime-context.
        sectionsChanged = true
        if (currentText.trim() !== '') {
          deferredContexts.push(deferredContextFor(section, currentText))
        }
        continue
      }
      const baseText = String(baseline.text ?? '')
      if (currentText === baseText) {
        nextSections.push(section)
        continue
      }
      // Explicit clear (owner remained mounted and returned empty text, e.g. feature
      // disabled): never preserve stale non-empty prose in node 0.
      if (currentText.trim() === '' && baseText.trim() !== '') {
        existing.volatileSections.delete(name)
        existing.missedCounts.delete(name)
        nextSections.push(section)
        continue
      }
      // Literal volatile section mutated mid-session (e.g. lazy plugin rule activation):
      // preserve node-0 text byte-for-byte and route non-empty updates to contexts.
      sectionsChanged = true
      nextSections.push(baseline)
      if (currentText.trim() !== '') {
        deferredContexts.push(deferredContextFor(section, currentText))
      }
    }

    // Re-insert baseline literal sections that transiently vanished mid-session
    // (e.g. brief MCP reconnect), preserving exact baseline relative order.
    // Permanent removals (absent past the grace window, or once the KV prefix is
    // already cold) are retired from baseline so deleted connectors/plugins never
    // haunt the rest of the epoch.
    const hasUsage = lastSessionUsage(session) !== undefined
    const warm = !hasUsage || prefixTracker.isSessionPrefixWarm(session, { now: now() })
    for (const entry of existing.volatileOrder) {
      const { name, baselineIndex } = entry
      if (seenVolatile.has(name)) continue
      const baseline = existing.volatileSections.get(name)
      if (baseline === undefined || String(baseline.text ?? '').trim() === '') continue
      const misses = (existing.missedCounts.get(name) ?? 0) + 1
      if (!warm || misses > maxTransientAbsenceSteps) {
        existing.volatileSections.delete(name)
        existing.missedCounts.delete(name)
        continue
      }
      existing.missedCounts.set(name, misses)
      sectionsChanged = true
      let anchor = -1
      for (let prevIdx = baselineIndex - 1; prevIdx >= 0; prevIdx -= 1) {
        const prevName = existing.baselineOrder[prevIdx]
        const found = nextSections.findIndex(s => s?.name === prevName)
        if (found >= 0) {
          anchor = found
          break
        }
      }
      if (anchor >= 0) nextSections.splice(anchor + 1, 0, baseline)
      else nextSections.unshift(baseline)
    }

    if (!sectionsChanged && deferredContexts.length === 0) return assembled
    const baseContexts = Array.isArray(assembled.contexts) ? assembled.contexts : []
    const existingNames = new Set(baseContexts.map(c => c?.name))
    const appended = deferredContexts.filter(c => !existingNames.has(c.name))
    return {
      ...assembled,
      ...(sectionsChanged ? { sections: nextSections } : {}),
      ...(appended.length > 0 ? { contexts: [...baseContexts, ...appended] } : {}),
    }
  }

  return {
    stabilize,
    forget(sessionId) { pinnedBySession.delete(sessionId) },
    clear() { pinnedBySession.clear() },
  }
}
