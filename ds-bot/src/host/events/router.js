// Unified Watch store + Event Router:
// - Persists all first-class Watch objects in `<home>/events/watches.json`
// - Supports `persistent` (default true) and `once: true` (auto-completes to `status: 'completed'`)
// - Delivery modes:
//     * `wake`    — immediately wakes target Bot DM (`rt.deliver`) or Group (`agent.followup`)
//     * `context` — silently buffers into `context-queue.json` for next-turn `agent/pre-step` injection
//     * `notify`  — notifies the user via Inbox source + optional opted-in proactive IM (0 model tokens)
// - Fast Path guardrails: entity coalescing, quiet hours, per-hour rate-limit circuit breaker
//   (pauses watch with `status: 'paused', pauseReason: 'rate_limit'` + writes DLQ, never silently drops),
//   dead-letter replay, and read-only host enforcement.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { replaceFileSync, syncDirSync, writeFileFlushedSync } from '../files.js'
import { within } from '../folders.js'
import {
  MAX_CAUSAL_HOPS,
  canWatchReceiveEvent,
  detectCausalLoop,
  eventSourceMeta,
  extendCausalChain,
  formatEventEnvelope,
} from './envelope.js'
import { TERMINAL_DECISION_OUTCOMES, monthKey, prevMonthKey } from './ledger.js'
import { ASIDE_KEPT, asideCount, asideLines, cleanAside, comesWith, getsThrough, putAside, sinceTold, toTell, withoutEvent, wordsOf } from './only.js'

const nativeRealpathSync = realpathSync.native ?? realpathSync

export function foldHostPath(p, platform = process.platform) {
  return platform === 'win32' ? String(p).toLowerCase() : String(p)
}

export function sameHostPath(a, b, platform = process.platform) {
  return foldHostPath(a, platform) === foldHostPath(b, platform)
}

export function resolveRealOrAncestor(p, realpathFn = nativeRealpathSync) {
  const abs = resolve(String(p))
  // Only genuine absence (ENOENT) or a non-directory ancestor segment (ENOTDIR)
  // justifies climbing toward an existing ancestor. Permission errors (EACCES/EPERM),
  // symlink loops (ELOOP), and every other failure must stop the climb immediately so
  // they surface as the unresolved input instead of being silently masked as "missing".
  const missing = err => err?.code === 'ENOENT' || err?.code === 'ENOTDIR'
  try { return realpathFn(abs) } catch (err) {
    if (!missing(err)) return abs
  }
  const tail = []
  for (let at = abs; ;) {
    const parent = dirname(at)
    if (parent === at) return abs
    tail.unshift(basename(at))
    at = parent
    try { return join(realpathFn(at), ...tail) } catch (err) {
      if (!missing(err)) return abs
    }
  }
}

export function realOrResolve(p) {
  return resolveRealOrAncestor(p, nativeRealpathSync)
}

export function pathsOverlap(a, b) {
  const ra = realOrResolve(a)
  const rb = realOrResolve(b)
  const aa = resolve(String(a))
  const ab = resolve(String(b))
  return within(ra, rb) || within(rb, ra) || within(aa, ab) || within(ab, aa)
}

export const WATCH_KINDS = Object.freeze([
  'session',
  'work',
  'room',
  'watchdog',
  'github',
  'http',
  'folder',
  'mail',
  'push',
])
export const WATCH_KIND_SET = new Set(WATCH_KINDS)
export const WATCH_MODES = new Set(['wake', 'context', 'notify'])
export const WATCH_STATUSES = new Set(['active', 'claimed', 'paused', 'error', 'disabled', 'completed'])

const DEFAULT_MAX_PER_HOUR = 20
const DEFAULT_COALESCE_MS = 0
const MAX_COALESCE_MS = 3_600_000
export const DEFAULT_MAX_COALESCE_PER_WATCH = 32
export const DEFAULT_MAX_COALESCE_GLOBAL = 256
export const DEFAULT_MAX_DEFERRED_PER_WATCH = 100
export const DEFAULT_MAX_DEFERRED_GLOBAL = 1_000
export const DEFAULT_MAX_WATCHES_PER_BOT = 32
export const DEFAULT_MAX_ACTIVE_WATCHES = 200
const PENDING_DELIVERIES_MAX = 2_000
const DEAD_LETTERS_LIST_MAX = 1_000
const CONTEXT_QUEUE_MAX_PER_TARGET = 50
const CONTEXT_QUEUE_TOTAL_MAX = 500
const NOTIFY_ALERTS_MAX = 40
const RECEIVED_KEYS_MAX = 4_000
const MAX_CANDIDATE_PART_SESSIONS = 4
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/
const QUIET_DRAIN_MS = 30_000
const COALESCE_STATUS_RETRY_BASE_MS = 1_000
const COALESCE_STATUS_RETRY_MAX_MS = 30_000

const newWatchId = () => `wch_${randomBytes(4).toString('hex')}`
const newDlqId = () => `dlq_${randomBytes(4).toString('hex')}`
const newCtxId = () => `ctx_${randomBytes(4).toString('hex')}`
const newCtxClaimId = () => `ctxclaim_${randomBytes(4).toString('hex')}`
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const forbidden = message => Object.assign(new Error(message), { code: 'bot/refused' })

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

export function redactUrlForBot(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return rawUrl
  try {
    const parsed = new URL(rawUrl)
    const hasUserInfo = parsed.username !== '' || parsed.password !== ''
    const hasSearch = parsed.search !== ''
    const hasHash = parsed.hash !== ''
    if (!hasUserInfo && !hasSearch && !hasHash) return rawUrl
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    const base = parsed.toString()
    return hasSearch ? `${base}?[redacted]` : base
  } catch {
    const stripped = rawUrl.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@?#]*@/, '$1')
    const qIdx = stripped.indexOf('?')
    const hIdx = stripped.indexOf('#')
    const cut = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : (qIdx >= 0 ? qIdx : hIdx)
    if (cut < 0) return stripped
    return qIdx >= 0 && (hIdx < 0 || qIdx < hIdx)
      ? `${stripped.slice(0, qIdx)}?[redacted]`
      : stripped.slice(0, hIdx)
  }
}

export function writeJsonAtomic(rt, path, data, { leaseFence, token } = {}) {
  const verifyLease = () => {
    const ro = rt.readOnly?.()
    if (ro !== undefined) throw Object.assign(new Error(ro), { code: 'bot/read-only' })
    if (leaseFence && token) {
      leaseFence.assertCurrent(token, `events:${path}`)
    }
    const lease = token?.lease ?? rt.teamWriteLease?.()
    if (typeof rt.assertTeamWriteLease === 'function') {
      rt.assertTeamWriteLease(lease, `events:${path}`)
    }
  }
  verifyLease()
  const parentDir = dirname(path)
  mkdirSync(parentDir, { recursive: true })
  const temp = `${path}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  try {
    writeFileFlushedSync(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    replaceFileSync(temp, path, verifyLease)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* best-effort */ }
    throw error
  }
  let durable = false
  try {
    durable = syncDirSync(parentDir) === true
  } catch (error) {
    // `replaceFileSync` already published the new state on disk; throwing a post-publish
    // directory-flush error would leave callers' in-memory state rolled back while disk
    // holds the new file, causing subsequent writes to clobber committed records. Mirror
    // `store.js`: warn explicitly about unproven durability and return normally.
    rt.warn?.('ds-bot: events file %s is saved but its directory %s could not be flushed, so a power loss before the next write may lose durability: %s', path, parentDir, error?.message ?? error)
  }
  return { published: true, durable }
}

function minutesInZone(ms, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(ms))
    const hour = Number(parts.find(p => p.type === 'hour')?.value ?? 0) % 24
    const minute = Number(parts.find(p => p.type === 'minute')?.value ?? 0)
    return hour * 60 + minute
  } catch {
    const d = new Date(ms)
    return d.getUTCHours() * 60 + d.getUTCMinutes()
  }
}

export function isQuietNow(quietHours, nowMs = Date.now()) {
  if (!quietHours || !HHMM.test(String(quietHours.start ?? '')) || !HHMM.test(String(quietHours.end ?? ''))) return false
  const [sh, sm] = quietHours.start.split(':').map(Number)
  const [eh, em] = quietHours.end.split(':').map(Number)
  const start = sh * 60 + sm
  const end = eh * 60 + em
  if (start === end) return false
  const cur = minutesInZone(nowMs, quietHours.tz)
  return start < end ? cur >= start && cur < end : cur >= start || cur < end
}

export function normalizeMode(raw, fallback = 'wake') {
  if (raw === undefined || raw === null || raw === '') return fallback
  if (raw === 'drive') return 'wake'
  if (WATCH_MODES.has(raw)) return raw
  throw invalid(`Unsupported watch mode "${String(raw)}". Use wake, context, or notify.`)
}

export function matchesPushFilter(match, event) {
  const m = match ?? {}
  if (m.sourceId && event.source?.id !== m.sourceId) return false
  if (m.sourceKind && event.source?.kind !== m.sourceKind) return false
  if (m.threadKey) {
    const key = String(event.threadKey ?? '')
    if (m.threadKey.endsWith('*')) {
      if (!key.startsWith(m.threadKey.slice(0, -1))) return false
    } else if (key !== m.threadKey) {
      return false
    }
  }
  if (Array.isArray(m.eventTypes) && m.eventTypes.length > 0 && !m.eventTypes.includes(event.eventType)) {
    return false
  }
  if (Array.isArray(m.actorsAllow) && m.actorsAllow.length > 0) {
    const actor = String(event.source?.actor ?? '').toLowerCase()
    const allowed = m.actorsAllow.map(item => String(item).toLowerCase())
    if (!allowed.includes(actor)) return false
  }
  if (Array.isArray(m.keywords) && m.keywords.length > 0) {
    const hay = `${event.title ?? ''}\n${event.summary ?? ''}\n${event.body ?? ''}`.toLowerCase()
    if (!m.keywords.some(word => word && hay.includes(String(word).toLowerCase()))) return false
  }
  return true
}

export function matchesSubscription(sub, event) {
  const match = sub?.match ?? sub?.config?.match ?? sub?.config ?? {}
  return matchesPushFilter(match, event)
}

// The Bot that set it for what it takes care of by itself: it stops when that does (initiative.js),
// also once it is the user's because they gave it a secret, but not once it wakes somebody else.
const dutyOf = (duty, target) => (typeof duty === 'string' && duty !== '' && target?.kind === 'bot' && target.botId === duty ? { duty } : {})

function finiteNumberOr(raw, fallback) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : fallback
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw)
    return Number.isFinite(n) ? n : fallback
  }
  return fallback
}

function normalizeWatchRecord(raw) {
  if (!raw || typeof raw !== 'object') return null
  const kind = WATCH_KIND_SET.has(raw.kind) ? raw.kind : 'push'
  const enabled = Boolean(raw.enabled)
  const persistent = raw.persistent !== false
  const mode = raw.mode === 'context' || raw.mode === 'notify' ? raw.mode : 'wake'
  const claimedDeliveryKey = typeof raw.claimedDeliveryKey === 'string' && raw.claimedDeliveryKey !== ''
    ? raw.claimedDeliveryKey
    : null
  let status = WATCH_STATUSES.has(raw.status) ? raw.status : (enabled ? 'active' : 'disabled')
  if (status === 'claimed' && (enabled || persistent || !claimedDeliveryKey)) {
    status = enabled ? 'active' : 'disabled'
  }
  if (enabled && status !== 'active') status = 'active'
  if (!enabled && status === 'active') status = raw.pauseReason ? 'paused' : 'disabled'
  const only = wordsOf(raw.only)
  const aside = cleanAside(raw.aside)
  const pauseReason = typeof raw.pauseReason === 'string' && raw.pauseReason !== '' ? raw.pauseReason : null
  const circuitBreakFromVersion = status === 'paused'
    && Number.isInteger(raw.circuitBreakFromVersion)
    && raw.circuitBreakFromVersion >= 1
    ? raw.circuitBreakFromVersion
    : null
  const parsedInterval = finiteNumberOr(raw.intervalSec, null)
  const intervalSec = parsedInterval !== null && parsedInterval >= 1 ? Math.round(parsedInterval) : null
  return {
    id: String(raw.id || newWatchId()),
    name: String(raw.name ?? '').trim().slice(0, 100) || `${kind} watch`,
    kind,
    enabled,
    persistent,
    mode,
    target: raw.target ?? null,
    config: raw.config && typeof raw.config === 'object' ? raw.config : {},
    intervalSec,
    createdBy: String(raw.createdBy ?? 'user'),
    ...dutyOf(raw.duty, raw.target),
    ...(only.length > 0 ? { only } : {}),
    ...(aside === undefined ? {} : { aside }),
    status,
    ...(status === 'claimed' && claimedDeliveryKey ? { claimedDeliveryKey } : {}),
    pauseReason,
    ...(circuitBreakFromVersion !== null ? { circuitBreakFromVersion } : {}),
    lastCheckedAt: finiteNumberOr(raw.lastCheckedAt, null),
    lastEventAt: finiteNumberOr(raw.lastEventAt, null),
    lastError: typeof raw.lastError === 'string' && raw.lastError !== '' ? raw.lastError : null,
    hitCount: Number.isInteger(raw.hitCount) && raw.hitCount >= 0 ? raw.hitCount : 0,
    version: Number.isInteger(raw.version) && raw.version >= 1 ? raw.version : 1,
    createdAt: finiteNumberOr(raw.createdAt, Date.now()),
    updatedAt: finiteNumberOr(raw.updatedAt, Date.now()),
  }
}

function migrateLegacySub(sub) {
  if (!sub || typeof sub !== 'object') return null
  const mode = sub.mode === 'context' ? 'context' : (sub.mode === 'notify' ? 'notify' : 'wake')
  const enabled = Boolean(sub.enabled)
  const pauseReason = typeof sub.pausedReason === 'string' && sub.pausedReason !== '' ? sub.pausedReason : null
  return normalizeWatchRecord({
    id: sub.id,
    name: sub.name,
    kind: 'push',
    enabled,
    persistent: true,
    mode,
    target: sub.target ?? null,
    config: {
      match: sub.match ?? {},
      fastPath: sub.fastPath ?? { maxPerHour: DEFAULT_MAX_PER_HOUR, coalesceMs: DEFAULT_COALESCE_MS },
      mandate: sub.mandate ?? { scope: '', createdBy: 'user' },
      speculative: Boolean(sub.speculative),
    },
    intervalSec: null,
    createdBy: sub.mandate?.createdBy ?? 'user',
    status: enabled ? 'active' : (pauseReason ? 'paused' : 'disabled'),
    pauseReason,
    lastCheckedAt: null,
    lastEventAt: null,
    lastError: null,
    hitCount: 0,
    createdAt: sub.createdAt ?? Date.now(),
    updatedAt: sub.updatedAt ?? Date.now(),
  })
}

/**
 * Normalize one or more alert dismissal targets (`ref` string or `{ ref, at? }`)
 * into a `Map<string, number | null>`, where `null` means unconditional dismissal
 * of all items with that `ref`, and a finite number `maxAt` dismisses only items
 * with `item.at <= maxAt`.
 */
export function normalizeAlertTargets(input) {
  const list = Array.isArray(input) ? input : [input]
  const targets = new Map()
  for (const entry of list) {
    const ref = typeof entry === 'string'
      ? entry.trim()
      : typeof entry?.ref === 'string'
        ? entry.ref.trim()
        : ''
    if (ref === '') continue
    const at = typeof entry === 'object' && entry !== null && typeof entry.at === 'number' && Number.isFinite(entry.at)
      ? entry.at
      : null
    if (!targets.has(ref)) {
      targets.set(ref, at)
    } else {
      const prev = targets.get(ref)
      targets.set(ref, prev === null || at === null ? null : Math.max(prev, at))
    }
  }
  return targets
}

export function shouldDismissAlertItem(item, targets) {
  if (!item || !targets.has(item.ref)) return false
  const maxAt = targets.get(item.ref)
  if (maxAt === null) return true
  return !(Number.isFinite(item.at) && item.at > maxAt)
}

export function createEventRouter(rt, eventLedger, {
  leaseFence,
  onCircuitBreak,
  onWatchChanged,
  onWatchResume,
  verifyWatchEnable,
  onRecoveryNeeded,
  onRecoverySettled,
} = {}) {
  const dir = join(rt.home, 'events')
  const watchesPath = join(dir, 'watches.json')
  const legacySubsPath = join(dir, 'subscriptions.json')
  const dlqPath = join(dir, 'dead-letters.json')
  const contextQueuePath = join(dir, 'context-queue.json')
  const notifyAlertsPath = join(dir, 'notify-alerts.json')
  const pendingPath = join(dir, 'pending-deliveries.json')
  const rateHitsPath = join(dir, 'rate-hits.json')

  function rememberBoundedKey(set, key) {
    if (typeof key !== 'string' || key === '') return
    set.delete(key)
    set.add(key)
    while (set.size > RECEIVED_KEYS_MAX) {
      set.delete(set.values().next().value)
    }
  }

  function loadKeyedQueue(path) {
    const raw = readJson(path, [])
    if (Array.isArray(raw)) {
      const keys = new Set()
      for (const item of raw) {
        if (typeof item?.deliveryKey === 'string' && item.deliveryKey !== '') rememberBoundedKey(keys, item.deliveryKey)
      }
      return { items: raw, receivedKeys: keys }
    }
    if (raw && typeof raw === 'object') {
      const items = Array.isArray(raw.items) ? raw.items : []
      const keys = new Set()
      if (Array.isArray(raw.receivedKeys)) {
        for (const k of raw.receivedKeys) rememberBoundedKey(keys, k)
      }
      for (const item of items) {
        if (typeof item?.deliveryKey === 'string' && item.deliveryKey !== '') rememberBoundedKey(keys, item.deliveryKey)
      }
      return { items, receivedKeys: keys }
    }
    return { items: [], receivedKeys: new Set() }
  }

  function loadContextQueue(path) {
    const raw = readJson(path, [])
    if (Array.isArray(raw)) {
      return { items: raw, consumedKeys: new Set() }
    }
    if (raw && typeof raw === 'object') {
      const items = Array.isArray(raw.items) ? raw.items : []
      const consumedKeys = new Set()
      if (Array.isArray(raw.consumedKeys)) {
        for (const k of raw.consumedKeys) rememberBoundedKey(consumedKeys, k)
      } else if (Array.isArray(raw.receivedKeys)) {
        // Legacy v2 migration: keys no longer in `items` were previously consumed.
        const activeKeys = new Set(items.map(item => item?.deliveryKey).filter(Boolean))
        for (const k of raw.receivedKeys) {
          if (!activeKeys.has(k)) rememberBoundedKey(consumedKeys, k)
        }
      }
      return { items, consumedKeys }
    }
    return { items: [], consumedKeys: new Set() }
  }

  function loadInitialWatches() {
    if (existsSync(watchesPath)) {
      const raw = readJson(watchesPath, [])
      return Array.isArray(raw) ? raw.map(normalizeWatchRecord).filter(Boolean) : []
    }
    const legacy = readJson(legacySubsPath, [])
    const items = Array.isArray(legacy) ? legacy : (Array.isArray(legacy?.subscriptions) ? legacy.subscriptions : [])
    return items.map(migrateLegacySub).filter(Boolean)
  }

  function loadPendingDeliveries() {
    const raw = readJson(pendingPath, [])
    if (!Array.isArray(raw)) return []
    return raw.filter(item => item && typeof item === 'object' && typeof item.deliveryKey === 'string' && item.event && typeof item.event === 'object')
  }

  let watches = loadInitialWatches()
  let deadLetters = readJson(dlqPath, [])
  if (!Array.isArray(deadLetters)) deadLetters = []
  else deadLetters = deadLetters.filter((item) => {
    const ts = Number(item?.time)
    return !Number.isFinite(ts) || ts <= 0 || monthKey(ts) >= prevMonthKey(Date.now())
  })
  const initialContext = loadContextQueue(contextQueuePath)
  let contextQueue = initialContext.items
  let contextConsumedKeys = initialContext.consumedKeys
  const initialNotify = loadKeyedQueue(notifyAlertsPath)
  let notifyAlerts = initialNotify.items
  let notifyReceivedKeys = initialNotify.receivedKeys
  let pendingDeliveries = loadPendingDeliveries()

  const hourHits = new Map()
  const coalesceMap = new Map()
  const coalesceRetryMap = new Map()
  const deferredQueue = new Map()
  const claimedOneShot = new Map()
  const inFlightDeliveries = new Map()
  const flushingCoalescedKeys = new Map()
  const rebuildFlushPromises = new Map()
  const inFlightDeadLetterReplays = new Set()
  const activeInFlightContextClaims = new Set()
  const handedOffContextFlightsBySession = new Map()
  const stagedContextFlightsByBatch = new Map()
  const reconcilingContextClaims = new Map()
  const pendingCircuitBreakFlushes = new Map()
  const incompleteCircuitBreakWatches = new Set()
  const CIRCUIT_BREAK_DLQ_REASONS = new Set(['rate_limit', 'context_queue_full'])
  const REPLAY_SUCCESS_OUTCOMES = new Set(['delivered', 'context_queued', 'notified'])
  const pauseOutcomeFor = (pauseReason) => (
    pauseReason === 'context_queue_full' ? 'paused_context_queue_full' : 'paused_rate_limit'
  )
  const circuitBreakPriorVersion = (watch) => {
    if (!watch || watch.status !== 'paused' || !CIRCUIT_BREAK_DLQ_REASONS.has(watch.pauseReason)) return null
    if (Number.isInteger(watch.circuitBreakFromVersion) && watch.circuitBreakFromVersion >= 1) {
      return watch.circuitBreakFromVersion
    }
    return Number.isInteger(watch.version) && watch.version > 1 ? watch.version - 1 : null
  }
  const hasBoundCircuitBreakDlq = (dKey) => Boolean(
    dKey && deadLetters.some(d => d.deliveryKey === dKey && CIRCUIT_BREAK_DLQ_REASONS.has(d.pauseReason)),
  )
  const matchesCircuitBreakSourceVersion = (pausedWatch, itemVersion, itemDeliveryKey) => {
    const priorVersion = circuitBreakPriorVersion(pausedWatch)
    if (itemVersion === undefined || itemVersion === null || priorVersion === null) return true
    if (itemVersion === priorVersion) return true
    return itemVersion <= priorVersion && hasBoundCircuitBreakDlq(itemDeliveryKey)
  }
  const isCoalesceWindowOwned = (p) => Boolean(
    p?.coalesceKey && coalesceMap.get(p.coalesceKey)?.deliveryKey === p.deliveryKey,
  )
  let quotaSeq = 0
  let quietTimer = null
  let disposed = false

  function loadRateHits(nowMs = Date.now()) {
    const raw = readJson(rateHitsPath, null)
    const source = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw.hits && typeof raw.hits === 'object' && !Array.isArray(raw.hits) ? raw.hits : raw)
      : {}
    hourHits.clear()
    let maxSeq = quotaSeq
    for (const [watchId, entries] of Object.entries(source)) {
      if (!watchId || watchId === 'version' || !Array.isArray(entries)) continue
      const cleaned = []
      const seenDeliveryKeys = new Set()
      for (const entry of entries) {
        const ts = Number(entry?.ts)
        if (!Number.isFinite(ts) || nowMs - ts >= 3_600_000) continue
        const deliveryKey = typeof entry?.deliveryKey === 'string' && entry.deliveryKey !== ''
          ? entry.deliveryKey
          : undefined
        if (deliveryKey && seenDeliveryKeys.has(deliveryKey)) continue
        if (deliveryKey) seenDeliveryKeys.add(deliveryKey)
        const rawSeq = Number(entry?.seq)
        const seq = Number.isInteger(rawSeq) && rawSeq > 0 ? rawSeq : ++maxSeq
        if (seq > maxSeq) maxSeq = seq
        cleaned.push(deliveryKey ? { ts, seq, deliveryKey } : { ts, seq })
      }
      if (cleaned.length > 0) hourHits.set(watchId, cleaned)
    }
    if (maxSeq > quotaSeq) quotaSeq = maxSeq
  }
  loadRateHits()

  function syncClaimedOneShotFromWatches() {
    claimedOneShot.clear()
    for (const w of watches) {
      if (w.persistent === false && w.status === 'claimed' && typeof w.claimedDeliveryKey === 'string' && w.claimedDeliveryKey !== '') {
        claimedOneShot.set(w.id, w.claimedDeliveryKey)
      }
    }
  }
  syncClaimedOneShotFromWatches()

  const clampBound = (raw, fallback, min, max) => {
    const n = Number(raw)
    if (!Number.isFinite(n)) return fallback
    return Math.max(min, Math.min(max, Math.round(n)))
  }
  const maxCoalescePerWatch = () => clampBound(rt.config?.events?.maxCoalescePerWatch, DEFAULT_MAX_COALESCE_PER_WATCH, 1, 256)
  const maxCoalesceGlobal = () => clampBound(rt.config?.events?.maxCoalesceGlobal, DEFAULT_MAX_COALESCE_GLOBAL, 1, 2048)
  const maxDeferredPerWatch = () => clampBound(rt.config?.events?.maxDeferredPerWatch, DEFAULT_MAX_DEFERRED_PER_WATCH, 1, 500)
  const maxDeferredGlobal = () => clampBound(rt.config?.events?.maxDeferredGlobal, DEFAULT_MAX_DEFERRED_GLOBAL, 1, 2000)
  const maxAsidePerWatch = () => clampBound(rt.config?.events?.maxAsidePerWatch, ASIDE_KEPT, 1, 1000)
  const maxContextPerTarget = () => clampBound(rt.config?.events?.maxContextQueuePerTarget, CONTEXT_QUEUE_MAX_PER_TARGET, 1, 500)
  const maxContextTotal = () => clampBound(rt.config?.events?.maxContextQueueTotal, CONTEXT_QUEUE_TOTAL_MAX, 1, 5000)
  const quietDrainMs = () => clampBound(rt.config?.events?.quietDrainMs, QUIET_DRAIN_MS, 10, 300_000)
  const statusRetryBaseMs = () => clampBound(rt.config?.events?.statusRetryMs, COALESCE_STATUS_RETRY_BASE_MS, 10, 60_000)

  const writes = () => rt.readOnly?.() === undefined
  const captureToken = (explicitToken) => {
    if (explicitToken) {
      leaseFence?.assertCurrent(explicitToken, 'router')
      if (!writes()) throw Object.assign(new Error(rt.readOnly?.() || 'Host is read-only'), { code: 'bot/read-only' })
      return explicitToken
    }
    if (leaseFence) return leaseFence.capture()
    if (!writes()) throw Object.assign(new Error(rt.readOnly?.() || 'Host is read-only'), { code: 'bot/read-only' })
    return null
  }
  const tryCaptureToken = (explicitToken) => {
    if (explicitToken) {
      return isTokenValid(explicitToken) ? explicitToken : null
    }
    if (leaseFence) return leaseFence.tryCapture()
    return writes() ? null : undefined
  }
  const isTokenValid = (token) => {
    if (disposed || !writes()) return false
    if (leaseFence) return token ? leaseFence.isCurrent(token) : leaseFence.isWritable()
    return true
  }
  const assertLeaseCurrent = (token, context = 'events') => {
    if (!isTokenValid(token)) {
      throw Object.assign(new Error(`ds-bot lost the state lock (${context})`), { code: 'ELOCKLOST' })
    }
    if (typeof rt.assertTeamWriteLease === 'function') {
      const lease = token?.lease ?? rt.teamWriteLease?.()
      rt.assertTeamWriteLease(lease, context)
    }
  }

  const writeFenced = (path, data, token) => {
    if (!isTokenValid(token)) {
      if (leaseFence && token) leaseFence.assertCurrent(token, path)
      return false
    }
    writeJsonAtomic(rt, path, data, { leaseFence, token })
    return true
  }
  const saveWatches = (token, list = watches) => writeFenced(watchesPath, list, token)
  const isDlqEntryReplayable = (entry, nowMs = Date.now()) => {
    const ts = Number(entry?.time)
    if (!Number.isFinite(ts) || ts <= 0) return true
    return monthKey(ts) >= prevMonthKey(nowMs)
  }
  const pruneExpiredDeadLetters = (list, nowMs = Date.now()) => {
    if (!Array.isArray(list) || list.length === 0) return { next: [], pruned: false }
    const next = list.filter(item => isDlqEntryReplayable(item, nowMs))
    return { next, pruned: next.length !== list.length }
  }
  // Transactionally stage, persist to disk, and only then publish deadLetters to memory
  // so a failed disk write never leaves an unsaved entry in memory that suppresses retries.
  const persistDeadLetters = (entriesToAdd, token, { nowMs = Date.now() } = {}) => {
    const { next, pruned } = pruneExpiredDeadLetters(deadLetters, nowMs)
    const results = []
    let insertedAny = false
    for (const dlqEntry of entriesToAdd) {
      if (typeof dlqEntry?.deliveryKey === 'string' && dlqEntry.deliveryKey !== '') {
        const existing = next.find(item => item?.deliveryKey === dlqEntry.deliveryKey)
        if (existing) {
          results.push({ entry: existing, inserted: false })
          continue
        }
      }
      next.unshift(dlqEntry)
      insertedAny = true
      results.push({ entry: dlqEntry, inserted: true })
    }
    if (insertedAny || pruned) {
      if (!writeFenced(dlqPath, next, token)) {
        return { results: [], insertedAny: false, pruned: false }
      }
      deadLetters = next
    }
    return { results, insertedAny, pruned }
  }
  const removeDeadLetterById = (dlqId, token, { nowMs = Date.now() } = {}) => {
    const { next: active, pruned } = pruneExpiredDeadLetters(deadLetters, nowMs)
    const filtered = active.filter(item => item?.id !== dlqId)
    const removed = filtered.length !== active.length
    if (removed || pruned) {
      if (!writeFenced(dlqPath, filtered, token)) return false
      deadLetters = filtered
    }
    return removed
  }
  const saveContextQueue = (token, { items = contextQueue, consumedKeys = contextConsumedKeys } = {}) => writeFenced(
    contextQueuePath,
    {
      version: 3,
      items,
      consumedKeys: [...consumedKeys],
    },
    token,
  )
  const saveNotifyAlerts = (token, { items = notifyAlerts, receivedKeys = notifyReceivedKeys } = {}) => writeFenced(
    notifyAlertsPath,
    {
      version: 2,
      items,
      receivedKeys: [...receivedKeys],
    },
    token,
  )
  const savePendingDeliveries = (token, list = pendingDeliveries) => writeFenced(pendingPath, list, token)
  const saveRateHits = (token, nowMs = Date.now()) => {
    const hits = {}
    for (const [watchId, entries] of Array.from(hourHits.entries())) {
      const pruned = Array.isArray(entries)
        ? entries.filter(e => e && Number.isFinite(e.ts) && nowMs - e.ts < 3_600_000)
        : []
      if (pruned.length > 0) {
        hourHits.set(watchId, pruned)
        hits[watchId] = pruned
      } else {
        hourHits.delete(watchId)
      }
    }
    writeFenced(rateHitsPath, { version: 1, hits }, token)
  }

  const reloadIfReadOnly = () => {
    if (!writes()) {
      watches = loadInitialWatches()
      const d = readJson(dlqPath, [])
      if (Array.isArray(d)) deadLetters = pruneExpiredDeadLetters(d).next
      const cq = loadContextQueue(contextQueuePath)
      contextQueue = cq.items
      contextConsumedKeys = cq.consumedKeys
      const na = loadKeyedQueue(notifyAlertsPath)
      notifyAlerts = na.items
      notifyReceivedKeys = na.receivedKeys
      pendingDeliveries = loadPendingDeliveries()
      loadRateHits()
    }
  }

  const targetKey = (target) => {
    if (!target || typeof target !== 'object') return 'user'
    return target.kind === 'room' ? `room:${target.roomId}` : `bot:${target.botId}`
  }
  const deliveryKeyOf = (eventId, watchId, tKey) => `${eventId}:${watchId}:${tKey}`

  function clearCoalesceRetry(deliveryKey) {
    if (!deliveryKey) return
    const retry = coalesceRetryMap.get(deliveryKey)
    if (retry) {
      clearTimeout(retry.timer)
      coalesceRetryMap.delete(deliveryKey)
    }
  }

  function clearRuntimeTimers() {
    if (quietTimer !== null) {
      clearInterval(quietTimer)
      quietTimer = null
    }
    for (const entry of coalesceMap.values()) clearTimeout(entry.timer)
    coalesceMap.clear()
    for (const entry of coalesceRetryMap.values()) clearTimeout(entry.timer)
    coalesceRetryMap.clear()
    deferredQueue.clear()
  }

  function rebuildPendingIndexes(token) {
    clearRuntimeTimers()
    const nowMs = Date.now()
    const deferredToPromote = []
    for (const item of pendingDeliveries) {
      if (item.kind === 'deferred') {
        const claimedWatch = watches.find(w => w.id === item.watchId)
        if (hasDeliveryAttemptOrReceipt(item) || (claimedWatch && isClaimedForDelivery(claimedWatch, item.deliveryKey))) {
          // Legacy/pre-upgrade deferred entry that already recorded a delivery attempt,
          // target receipt, or claimed one-shot lock: keep it out of `deferredQueue` and
          // promote to `immediate` so Phase 2 recovery reconciles/delivers it instead of
          // `drainDeferred` skipping it.
          deferredToPromote.push(item.deliveryKey)
          continue
        }
        const list = deferredQueue.get(item.watchId) ?? []
        list.push({
          deliveryKey: item.deliveryKey,
          event: item.event,
          privateBotId: item.privateBotId ?? undefined,
          at: item.createdAt ?? nowMs,
          watchVersion: item.watchVersion ?? null,
        })
        deferredQueue.set(item.watchId, list)
      } else if (item.kind === 'coalescing' && item.coalesceKey) {
        const createdAt = Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : nowMs
        const dueAt = Number.isFinite(Number(item.dueAt)) ? Number(item.dueAt) : nowMs
        const delayMs = Math.max(1, dueAt - nowMs)
        const key = item.coalesceKey
        const hasAttemptOrReceipt = hasDeliveryAttemptOrReceipt(item)
        const entry = {
          watchId: item.watchId,
          watchVersion: item.watchVersion ?? null,
          deliveryKey: item.deliveryKey,
          coalesceKey: key,
          latestEvent: item.event,
          privateBotId: item.privateBotId ?? undefined,
          count: Math.max(1, Number(item.coalescedCount) || 1),
          folded: Array.isArray(item.folded) ? item.folded.slice() : [],
          dueAt,
          createdAt,
          fromIndexRebuild: true,
          token,
          timer: null,
        }
        if (hasAttemptOrReceipt || coalesceMap.has(key)) {
          // Legacy pre-upgrade attempted/accepted coalescing item or duplicate coalesceKey:
          // isolate into coalesceRetryMap by deliveryKey so it never collides with an active window.
          clearCoalesceRetry(item.deliveryKey)
          entry.timer = setTimeout(() => {
            coalesceRetryMap.delete(item.deliveryKey)
            if (!isTokenValid(token)) return
            void flushCoalescedEntry(entry, { token }).catch(err => rt.warn?.('ds-bot: coalesce retry flush failed: %s', err))
          }, delayMs)
          entry.timer.unref?.()
          coalesceRetryMap.set(item.deliveryKey, entry)
        } else {
          entry.timer = setTimeout(() => {
            if (!isTokenValid(token)) return
            void flushCoalesced(key, { token }).catch(err => rt.warn?.('ds-bot: coalesce flush failed: %s', err))
          }, delayMs)
          entry.timer.unref?.()
          coalesceMap.set(key, entry)
        }
      }
    }
    if (deferredToPromote.length > 0 && isTokenValid(token)) {
      for (const dKey of deferredToPromote) {
        try {
          promotePendingToImmediate(dKey, { nowMs, token })
        } catch (err) {
          if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || !isTokenValid(token)) break
          rt.warn?.('ds-bot: failed to promote legacy attempted deferred entry %s during rebuild: %s', dKey, err?.message ?? err)
        }
      }
    }
    if (deferredQueue.size > 0) ensureQuietDrainTimer(token)
  }

  function reloadForLease(token) {
    clearRuntimeTimers()
    claimedOneShot.clear()
    inFlightDeliveries.clear()
    flushingCoalescedKeys.clear()
    rebuildFlushPromises.clear()
    inFlightDeadLetterReplays.clear()
    activeInFlightContextClaims.clear()
    handedOffContextFlightsBySession.clear()
    stagedContextFlightsByBatch.clear()
    reconcilingContextClaims.clear()
    pendingCircuitBreakFlushes.clear()
    incompleteCircuitBreakWatches.clear()
    watches = loadInitialWatches()
    syncClaimedOneShotFromWatches()
    const d = readJson(dlqPath, [])
    deadLetters = pruneExpiredDeadLetters(Array.isArray(d) ? d : []).next
    const cq = loadContextQueue(contextQueuePath)
    contextQueue = cq.items
    contextConsumedKeys = cq.consumedKeys
    const na = loadKeyedQueue(notifyAlertsPath)
    notifyAlerts = na.items
    notifyReceivedKeys = na.receivedKeys
    pendingDeliveries = loadPendingDeliveries()
    loadRateHits()
    eventLedger.resetCaches?.()
    if (!disposed && token) {
      rebuildPendingIndexes(token)
    }
  }

  function stopForLostLease() {
    clearRuntimeTimers()
    claimedOneShot.clear()
    inFlightDeliveries.clear()
    flushingCoalescedKeys.clear()
    rebuildFlushPromises.clear()
    inFlightDeadLetterReplays.clear()
    activeInFlightContextClaims.clear()
    handedOffContextFlightsBySession.clear()
    stagedContextFlightsByBatch.clear()
    reconcilingContextClaims.clear()
    pendingCircuitBreakFlushes.clear()
    incompleteCircuitBreakWatches.clear()
  }

  function matchingTargetAccepted(targetAccepted, deliveryKey) {
    if (!targetAccepted || typeof targetAccepted !== 'object' || !targetAccepted.outcome) return null
    if (targetAccepted.deliveryKey && targetAccepted.deliveryKey !== deliveryKey) return null
    return targetAccepted
  }

  function hasDeliveryAttemptOrReceipt(item) {
    const dKey = item?.deliveryKey
    if (!dKey) return false
    return Boolean(
      matchingTargetAccepted(item.targetAccepted, dKey)
      || (Array.isArray(item.attemptedSessionIds) && item.attemptedSessionIds.length > 0)
      || contextQueue.some(q => q.deliveryKey === dKey)
      || contextConsumedKeys.has(dKey)
      || notifyAlerts.some(a => a.deliveryKey === dKey)
      || notifyReceivedKeys.has(dKey),
    )
  }

  function mergePendingEntry(list, item) {
    const matches = []
    const kept = []
    const canReplaceByCoalesceKey = Boolean(
      item.kind === 'coalescing'
      && item.coalesceKey
      && typeof item.replacesDeliveryKey === 'string'
      && item.replacesDeliveryKey !== '',
    )
    for (const p of list) {
      const sameDelivery = p.deliveryKey === item.deliveryKey
      const sameOpenCoalesceWindow = Boolean(
        !sameDelivery
        && canReplaceByCoalesceKey
        && p.deliveryKey === item.replacesDeliveryKey
        && p.kind === 'coalescing'
        && p.coalesceKey === item.coalesceKey
        && !inFlightDeliveries.has(p.deliveryKey)
        && !flushingCoalescedKeys.has(p.deliveryKey)
        && !hasDeliveryAttemptOrReceipt(p),
      )
      if (sameDelivery || sameOpenCoalesceWindow) {
        matches.push(p)
      } else {
        kept.push(p)
      }
    }
    const prevSessions = []
    let prevAccepted = null
    for (const prev of matches) {
      // Never transfer attemptedSessionIds or targetAccepted across different deliveryKeys.
      if (prev.deliveryKey !== item.deliveryKey) continue
      if (Array.isArray(prev?.attemptedSessionIds)) prevSessions.push(...prev.attemptedSessionIds)
      if (!prevAccepted) {
        const matched = matchingTargetAccepted(prev?.targetAccepted, item.deliveryKey)
        if (matched) prevAccepted = matched
      }
    }
    const itemAccepted = matchingTargetAccepted(item.targetAccepted, item.deliveryKey)
    const nextSessions = Array.isArray(item.attemptedSessionIds) ? item.attemptedSessionIds : []
    const mergedSessions = [...new Set([...prevSessions, ...nextSessions].filter(Boolean))]
    const cleanItem = { ...item }
    delete cleanItem.replacesDeliveryKey
    if (cleanItem.targetAccepted && !itemAccepted) delete cleanItem.targetAccepted
    kept.push({
      ...cleanItem,
      ...(mergedSessions.length > 0 ? { attemptedSessionIds: mergedSessions } : {}),
      ...(prevAccepted && !itemAccepted ? { targetAccepted: prevAccepted } : {}),
    })
    return kept.length > PENDING_DELIVERIES_MAX
      ? kept.slice(kept.length - PENDING_DELIVERIES_MAX)
      : kept
  }

  function upsertPending(item, token) {
    const next = mergePendingEntry(pendingDeliveries, item)
    if (!savePendingDeliveries(token, next)) return false
    pendingDeliveries = next
    return true
  }

  function upsertPendingBatch(items, token) {
    if (!Array.isArray(items) || items.length === 0) return false
    let next = pendingDeliveries
    let any = false
    for (const item of items) {
      if (!item || typeof item.deliveryKey !== 'string' || item.deliveryKey === '') continue
      next = mergePendingEntry(next, item)
      any = true
    }
    if (!any) return false
    if (!savePendingDeliveries(token, next)) return false
    pendingDeliveries = next
    return true
  }

  function recordPendingAttemptedSession(deliveryKey, sessionId, token) {
    if (!deliveryKey || typeof sessionId !== 'string' || sessionId === '') return false
    const idx = pendingDeliveries.findIndex(p => p.deliveryKey === deliveryKey)
    if (idx === -1) return false
    const item = pendingDeliveries[idx]
    const list = Array.isArray(item.attemptedSessionIds) ? item.attemptedSessionIds : []
    if (list.includes(sessionId)) return false
    const next = pendingDeliveries.slice()
    next[idx] = { ...item, attemptedSessionIds: [...list, sessionId], updatedAt: Date.now() }
    if (!savePendingDeliveries(token, next)) return false
    pendingDeliveries = next
    return true
  }

  function markPendingTargetAccepted(deliveryKey, receipt, token) {
    if (!deliveryKey || !receipt) return false
    const idx = pendingDeliveries.findIndex(p => p.deliveryKey === deliveryKey)
    if (idx === -1) return false
    const item = pendingDeliveries[idx]
    const next = pendingDeliveries.slice()
    next[idx] = {
      ...item,
      targetAccepted: {
        deliveryKey,
        outcome: receipt.outcome,
        ...(receipt.sessionId ? { sessionId: receipt.sessionId } : {}),
        at: receipt.at ?? Date.now(),
      },
      updatedAt: Date.now(),
    }
    if (!savePendingDeliveries(token, next)) return false
    pendingDeliveries = next
    return true
  }

  function removePending(deliveryKey, token) {
    if (!deliveryKey || !isTokenValid(token)) return false
    const next = pendingDeliveries.filter(p => p.deliveryKey !== deliveryKey)
    if (next.length !== pendingDeliveries.length) {
      if (!savePendingDeliveries(token, next)) return false
      pendingDeliveries = next
      clearCoalesceRetry(deliveryKey)
      return true
    }
    clearCoalesceRetry(deliveryKey)
    return false
  }

  function removePendingKeys(keys, token) {
    const keySet = keys instanceof Set
      ? keys
      : (Array.isArray(keys) ? new Set(keys.filter(Boolean)) : null)
    if (!keySet || keySet.size === 0 || !isTokenValid(token)) return false
    const next = pendingDeliveries.filter(p => !keySet.has(p.deliveryKey))
    if (next.length !== pendingDeliveries.length) {
      if (!savePendingDeliveries(token, next)) return false
      pendingDeliveries = next
      for (const key of keySet) clearCoalesceRetry(key)
      return true
    }
    for (const key of keySet) clearCoalesceRetry(key)
    return false
  }

  function listPendingDeliveries() {
    reloadIfReadOnly()
    return pendingDeliveries.map(item => ({ ...item }))
  }

  function isWatchCurrent(id, expectedVersion) {
    const live = watches.find(w => w.id === id)
    if (!live || !live.enabled || live.status !== 'active') return false
    if (expectedVersion !== undefined && expectedVersion !== null && live.version !== expectedVersion) return false
    if (claimedOneShot.has(live.id)) return false
    return true
  }

  const isTargetPrivate = target => target?.kind === 'bot' && rt.botOf(target.botId)?.private === true

  function validateTarget(target, { required = true, isUser = true, callerBotId } = {}) {
    if (target === null || target === undefined) {
      if (required) throw invalid('Watch target is required for wake and context modes')
      return null
    }
    if (typeof target !== 'object' || Array.isArray(target)) throw invalid('Watch target must be an object')
    if (target.kind === 'bot') {
      const rawRef = String(target.botId ?? target.id ?? '').trim()
      const bot = rt.botOf(rawRef) ?? rt.findBot?.(rawRef)
      if (!isUser && callerBotId) {
        if (!bot || bot.id !== callerBotId) {
          // Uniform error prevents Bot callers from probing whether another/private Bot exists.
          throw forbidden('Bots can only create watches targeting themselves or a group chat they belong to')
        }
        return { kind: 'bot', botId: bot.id }
      }
      if (!bot) throw invalid(`Unknown Bot ${rawRef}`)
      return { kind: 'bot', botId: bot.id }
    }
    if (target.kind === 'room' || target.kind === 'group') {
      const rawRef = String(target.roomId ?? target.groupId ?? target.id ?? '').trim()
      const room = rt.roomOf(rawRef) ?? rt.findRooms?.(rawRef)?.[0]
      if (!room) throw invalid(`Unknown group chat ${rawRef}`)
      return { kind: 'room', roomId: room.id }
    }
    throw invalid(`Unsupported watch target: ${target.kind}`)
  }

  function validateQuietHours(qh) {
    if (qh === undefined || qh === null) return null
    if (typeof qh !== 'object' || Array.isArray(qh)) throw invalid('quietHours must be an object')
    const start = String(qh.start ?? '').trim()
    const end = String(qh.end ?? '').trim()
    if (!HHMM.test(start) || !HHMM.test(end)) throw invalid('quietHours requires start and end in HH:MM format')
    const action = qh.action === 'drop' ? 'drop' : 'defer'
    const tz = typeof qh.tz === 'string' && qh.tz.trim() !== '' ? qh.tz.trim().slice(0, 64) : 'UTC'
    return { start, end, tz, action }
  }

  function normalizeFastPath(fpIn, fallback = {}) {
    const rawMax = Number(fpIn?.maxPerHour ?? fallback?.maxPerHour ?? DEFAULT_MAX_PER_HOUR)
    const maxPerHour = Math.max(1, Math.min(1000, Number.isFinite(rawMax) ? Math.round(rawMax) : DEFAULT_MAX_PER_HOUR))
    const rawCoalesce = Number(fpIn?.coalesceMs ?? fallback?.coalesceMs ?? DEFAULT_COALESCE_MS)
    const coalesceMs = Math.max(0, Math.min(MAX_COALESCE_MS, Number.isFinite(rawCoalesce) ? Math.round(rawCoalesce) : DEFAULT_COALESCE_MS))
    const quietHours = fpIn?.quietHours !== undefined
      ? validateQuietHours(fpIn.quietHours)
      : (fallback?.quietHours ?? null)
    return {
      maxPerHour,
      coalesceMs,
      ...(quietHours ? { quietHours } : {}),
    }
  }

  function normalizePushMatch(matchIn = {}) {
    const srcId = matchIn.sourceId ?? matchIn.source_id
    const srcKind = matchIn.sourceKind ?? matchIn.source_kind
    const tKey = matchIn.threadKey ?? matchIn.thread_key
    const evTypes = matchIn.eventTypes ?? matchIn.event_types
    const actors = matchIn.actorsAllow ?? matchIn.actors_allow
    const kws = matchIn.keywords
    return {
      ...(typeof srcId === 'string' && srcId.trim() !== '' ? { sourceId: srcId.trim() } : {}),
      ...(typeof srcKind === 'string' && srcKind.trim() !== '' ? { sourceKind: srcKind.trim() } : {}),
      ...(typeof tKey === 'string' && tKey.trim() !== '' ? { threadKey: tKey.trim() } : {}),
      ...(Array.isArray(evTypes) && evTypes.length > 0 ? { eventTypes: evTypes.map(String) } : {}),
      ...(Array.isArray(actors) && actors.length > 0 ? { actorsAllow: actors.map(String) } : {}),
      ...(Array.isArray(kws) && kws.length > 0 ? { keywords: kws.map(String) } : {}),
    }
  }

  function fastPathOf(watch) {
    return watch?.config?.fastPath ?? watch?.fastPath ?? { maxPerHour: DEFAULT_MAX_PER_HOUR, coalesceMs: DEFAULT_COALESCE_MS }
  }

  function unwrapWorkRecord(raw, fallbackId) {
    if (!raw || typeof raw !== 'object') return null
    const inner = raw.dbWork ?? raw.work ?? raw
    const compat = raw.work ?? {}
    const innerMeta = inner.meta && typeof inner.meta === 'object' ? inner.meta : null
    const compatMeta = compat.meta && typeof compat.meta === 'object' ? compat.meta : null
    const rawMeta = raw.meta && typeof raw.meta === 'object' ? raw.meta : null
    const callerBotId = innerMeta?.callerBotId
      ?? compatMeta?.callerBotId
      ?? rawMeta?.callerBotId
      ?? inner.callerBotId
      ?? compat.callerBotId
      ?? raw.callerBotId
      ?? innerMeta?.fromId
      ?? compatMeta?.fromId
      ?? rawMeta?.fromId
      ?? inner.fromId
      ?? compat.fromId
      ?? raw.fromId
      ?? null
    const fromId = innerMeta?.fromId
      ?? compatMeta?.fromId
      ?? rawMeta?.fromId
      ?? inner.fromId
      ?? compat.fromId
      ?? raw.fromId
      ?? null
    return {
      workId: inner.workId ?? raw.workId ?? raw.id ?? fallbackId,
      botId: inner.botId ?? inner.toId ?? compat.botId ?? compat.toId ?? raw.botId ?? raw.toId ?? null,
      visibility: inner.visibility ?? compat.visibility ?? raw.visibility ?? 'team',
      privacyScoped: Boolean(inner.privacyScoped || compat.privacyScoped || raw.privacyScoped),
      meta: {
        ...rawMeta,
        ...compatMeta,
        ...innerMeta,
        ...(callerBotId ? { callerBotId } : {}),
        ...(fromId ? { fromId } : {}),
      },
    }
  }

  function isWorkPrivateForWatch(watch, callerBotId) {
    const workId = watch?.config?.workId ? String(watch.config.workId).trim() : ''
    const rawRef = watch?.config?.workRef ? String(watch.config.workRef).trim().replace(/^#/, '').toUpperCase() : ''
    const workRef = /^W\d+$/.test(rawRef) ? rawRef : ''
    if (!workId && !workRef) return false
    const ref = workRef || workId
    let work = null
    if (rt.coordDb) {
      if (workId) work = unwrapWorkRecord(rt.coordDb.getWork?.(workId), workId)
      if (!work && workRef) work = unwrapWorkRecord(rt.coordDb.getWorkByRef?.(workRef) ?? rt.coordDb.getWork?.(workRef), workRef)
    }
    if (!work && typeof rt.resolveWork === 'function') {
      work = unwrapWorkRecord(rt.resolveWork(ref), ref)
    }
    if (!work && typeof rt.closedWorkOf === 'function') {
      work = unwrapWorkRecord(rt.closedWorkOf(ref), ref)
    }
    if (!work) return false
    const isPriv = work.privacyScoped === true
      || work.visibility === 'private'
      || (Boolean(work.botId) && rt.botOf?.(work.botId)?.private === true)
    if (!isPriv) return false
    if (work.botId === callerBotId) return false
    if (work.meta?.callerBotId === callerBotId || work.meta?.fromId === callerBotId) return false
    const call = rt.coordDb?.getIncomingCallForChildWork?.(work.workId)
    if (call?.callerBotId === callerBotId) return false
    return true
  }

  function isFolderPrivateForWatch(watch, callerBotId) {
    if (watch?.kind !== 'folder') return false
    const folderPath = typeof watch?.config?.path === 'string' ? watch.config.path.trim() : ''
    if (!folderPath) return false
    const bots = Array.isArray(rt.state?.bots)
      ? rt.state.bots
      : (rt.state?.bots && typeof rt.state.bots === 'object' ? Object.values(rt.state.bots) : [])
    for (const b of bots) {
      if (!b?.private || b.id === callerBotId) continue
      const privDirs = [b.workDir, ...(Array.isArray(b.extraDirs) ? b.extraDirs : [])].filter(Boolean)
      for (const dirPath of privDirs) {
        if (pathsOverlap(folderPath, dirPath)) return true
      }
    }
    return false
  }

  function isFolderPermittedForBot(watch, callerBotId) {
    if (watch?.kind !== 'folder') return true
    if (callerBotId && watch.createdBy === callerBotId) return true
    const folderPath = typeof watch?.config?.path === 'string' ? watch.config.path.trim() : ''
    if (!folderPath || !callerBotId) return false
    const bot = rt.botOf?.(callerBotId)
    const teamRaw = rt.teamFolder?.() ?? rt.defaultTeamFolder?.() ?? rt.workDirOf?.()
    const rawAllowed = [
      rt.workDirOf?.({ botId: callerBotId }) ?? bot?.workDir ?? teamRaw,
      ...(Array.isArray(bot?.extraDirs) ? bot.extraDirs : []),
    ]
    if (watch.target?.kind === 'room' && watch.target.roomId) {
      const room = rt.roomOf?.(watch.target.roomId)
      if (room && Array.isArray(room.members) && room.members.includes(callerBotId)) {
        const roomDir = rt.workDirOf?.({ botId: callerBotId, roomId: room.id })
        if (roomDir) rawAllowed.push(roomDir)
      }
    }
    const allowed = rawAllowed.filter(Boolean).map(dir => realOrResolve(dir))
    if (allowed.length === 0) return false
    const candidateReal = realOrResolve(folderPath)
    return allowed.some(root => within(candidateReal, root))
  }

  function snapshotWatchMatch(watch) {
    const rawMatch = watch?.config?.match ?? watch?.match
    if (!rawMatch || typeof rawMatch !== 'object' || Array.isArray(rawMatch)) return null
    const normalized = normalizePushMatch(rawMatch)
    return Object.keys(normalized).length > 0 ? normalized : null
  }

  // What a watch set aside, as far as whom it wakes may have it now: mail can be switched off for a
  // Bot, a teammate become private, or a member leave the group since it came in.
  const asideFor = watch => toTell(watch?.aside, from => canWatchReceiveEvent(rt, watch, from).allowed)

  function sanitizeWatchForCaller(watch, { isUser = true } = {}) {
    if (isUser) return { ...watch }
    const clone = { ...watch }
    // Titles others wrote come in the frame that says so, with what wakes the Bot.
    if (watch.aside !== undefined) clone.aside = asideCount(asideFor(watch))
    if (watch.config && typeof watch.config === 'object' && !Array.isArray(watch.config)) {
      const cfg = { ...watch.config }
      if (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)) {
        const redactedHeaders = {}
        for (const key of Object.keys(cfg.headers)) {
          redactedHeaders[key] = '[redacted]'
        }
        cfg.headers = redactedHeaders
      }
      if (typeof cfg.url === 'string') {
        cfg.url = redactUrlForBot(cfg.url)
      }
      if (typeof cfg.apiBase === 'string') {
        cfg.apiBase = redactUrlForBot(cfg.apiBase)
      }
      clone.config = cfg
    }
    return clone
  }

  function watchVisibleTo(watch, { isUser = true, callerBotId } = {}) {
    if (isUser) return true
    if (watch.target == null && (watch.createdBy === 'user' || watch.createdBy !== callerBotId)) return false
    if (watch.kind === 'mail') {
      const offFor = Array.isArray(rt.state?.connectors?.mail?.offFor) ? rt.state.connectors.mail.offFor : []
      if (!callerBotId || offFor.includes(callerBotId)) return false
    }
    if (isTargetPrivate(watch.target) && watch.target.botId !== callerBotId) return false
    if (watch.createdBy !== 'user' && rt.botOf(watch.createdBy)?.private === true && watch.createdBy !== callerBotId) return false
    if (watch.kind === 'session' || watch.kind === 'watchdog') {
      const watchedBotId = watch.config?.botId
      if (watchedBotId && rt.botOf(watchedBotId)?.private === true && watchedBotId !== callerBotId) return false
    }
    if (watch.kind === 'work' || watch.kind === 'watchdog') {
      if (isWorkPrivateForWatch(watch, callerBotId)) return false
    }
    if (watch.kind === 'folder') {
      if (isFolderPrivateForWatch(watch, callerBotId)) return false
      if (!isFolderPermittedForBot(watch, callerBotId)) return false
    }
    if (watch.target?.kind === 'room') {
      const room = rt.roomOf(watch.target.roomId)
      if (!rt.isMain?.(callerBotId) && (!room || !room.members.includes(callerBotId))) return false
    }
    if (watch.kind === 'room' && watch.config?.roomId) {
      const room = rt.roomOf(watch.config.roomId)
      if (!rt.isMain?.(callerBotId) && (!room || !room.members.includes(callerBotId))) return false
    }
    return true
  }

  function listWatches({ isUser = true, callerBotId, kind, status, targetKey: filterTargetKey } = {}) {
    reloadIfReadOnly()
    return watches
      .filter((w) => {
        if (!watchVisibleTo(w, { isUser, callerBotId })) return false
        if (kind && w.kind !== kind) return false
        if (status && w.status !== status) return false
        if (filterTargetKey && targetKey(w.target) !== filterTargetKey) return false
        return true
      })
      .map(w => sanitizeWatchForCaller(w, { isUser }))
  }

  function summarizeWatches(list) {
    let active = 0
    let paused = 0
    let error = 0
    const byTarget = {}
    for (const w of list) {
      if (w.status === 'active') active += 1
      else if (w.status === 'paused') paused += 1
      else if (w.status === 'error') error += 1
      const key = targetKey(w.target)
      if (!byTarget[key]) byTarget[key] = { active: 0, paused: 0, lastEventAt: null }
      if (w.status === 'active') byTarget[key].active += 1
      if (w.status === 'paused') byTarget[key].paused += 1
      if (typeof w.lastEventAt === 'number' && (byTarget[key].lastEventAt === null || w.lastEventAt > byTarget[key].lastEventAt)) {
        byTarget[key].lastEventAt = w.lastEventAt
      }
    }
    return {
      total: list.length,
      active,
      paused,
      error,
      byTarget,
    }
  }

  function getWatch(id) {
    reloadIfReadOnly()
    const found = watches.find(w => w.id === id)
    return found ? { ...found } : undefined
  }

  function resolveWatchLimit(raw, fallback) {
    if (raw === Infinity || raw === false) return Infinity
    if (raw === undefined || raw === null) return fallback
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 1) return fallback
    return Math.floor(n)
  }

  function assertWatchLimits({ watchId = null, createdBy, willBeActive = true, isNew = false, isUser = true } = {}) {
    const others = watchId ? watches.filter(w => w.id !== watchId) : watches
    const maxActive = resolveWatchLimit(rt.config?.events?.maxActiveWatches, DEFAULT_MAX_ACTIVE_WATCHES)
    const maxPerBot = resolveWatchLimit(rt.config?.events?.maxWatchesPerBot, DEFAULT_MAX_WATCHES_PER_BOT)
    if (willBeActive) {
      const activeCount = others.filter(w => w.enabled && w.status === 'active').length
      if (activeCount >= maxActive) {
        throw forbidden(
          `Active watch limit reached (${activeCount}/${maxActive}). Disable or remove an existing watch, or raise config.events.maxActiveWatches.`,
        )
      }
      if (createdBy && createdBy !== 'user') {
        const botActiveCount = others.filter(w => w.createdBy === createdBy && w.enabled && w.status === 'active').length
        if (botActiveCount >= maxPerBot) {
          throw forbidden(
            `Bot "${createdBy}" active watch limit reached (${botActiveCount}/${maxPerBot}). Disable or remove an existing watch, or raise config.events.maxWatchesPerBot.`,
          )
        }
      }
    }
    if (isNew && !isUser && createdBy && createdBy !== 'user' && Number.isFinite(maxPerBot)) {
      const maxTotalPerBot = resolveWatchLimit(rt.config?.events?.maxWatchesPerBotTotal, maxPerBot * 2)
      const botTotalCount = others.filter(w => w.createdBy === createdBy).length
      if (botTotalCount >= maxTotalPerBot) {
        throw forbidden(
          `Bot "${createdBy}" total watch limit reached (${botTotalCount}/${maxTotalPerBot}). Remove an existing watch, or raise config.events.maxWatchesPerBot.`,
        )
      }
    }
  }

  // One that is off only because what its Bot takes care of is waits for that in `pace.resting`
  // (`dutyWatches` in index.js). Switched by the user, on by anyone, or waking somebody else, it
  // no longer belongs to that.
  const restsWithDuty = watch => watch?.duty !== undefined && rt.botOf(watch.duty)?.pace?.resting?.includes(watch.id) === true
  const restsNoMore = ({ id, duty }) => {
    const { pace } = rt.botOf(duty)
    const others = pace.resting.filter(other => other !== id)
    if (others.length > 0) pace.resting = others
    else delete pace.resting
    void rt.save().catch(() => {})
  }

  function saveWatch(input, { isUser = true, callerBotId, validateConfig, token: explicitToken } = {}) {
    const token = captureToken(explicitToken)
    if (!input || typeof input !== 'object') throw invalid('Watch payload must be an object')
    const existingIdx = input.id ? watches.findIndex(w => w.id === input.id) : -1
    const existing = existingIdx >= 0 ? watches[existingIdx] : null
    if (existing && !isUser && existing.createdBy !== callerBotId) {
      throw forbidden('You can only modify watches that you created')
    }

    const kind = String(input.kind ?? existing?.kind ?? '').trim()
    if (!WATCH_KIND_SET.has(kind)) {
      throw invalid(`Unsupported watch kind "${kind}". Expected one of: ${WATCH_KINDS.join(', ')}`)
    }
    if (existing && existing.kind !== kind) {
      throw invalid('Cannot change the kind of an existing watch')
    }

    const mode = normalizeMode(input.mode, existing?.mode ?? 'wake')
    const rawTarget = input.target !== undefined ? input.target : existing?.target
    const target = validateTarget(rawTarget, { required: mode !== 'notify', isUser, callerBotId })

    if (!isUser) {
      if (target?.kind === 'bot' && callerBotId && target.botId !== callerBotId) {
        throw forbidden('Bots can only create watches targeting themselves or a group chat they belong to')
      }
      if (target?.kind === 'room' && callerBotId) {
        const room = rt.roomOf(target.roomId)
        if (!room || !room.members.includes(callerBotId)) {
          throw forbidden('Only members of a group chat can attach a watch to it')
        }
      }
    }

    const persistent = input.once === true
      ? false
      : (input.persistent !== undefined ? Boolean(input.persistent) : (existing?.persistent ?? true))

    const rawConfig = input.config !== undefined ? input.config : (existing?.config ?? {})
    let config = (rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)) ? { ...rawConfig } : {}

    if (kind === 'push') {
      const matchSource = input.match !== undefined
        ? input.match
        : (config.match !== undefined ? config.match : config)
      const match = normalizePushMatch(matchSource)
      const fastPath = normalizeFastPath(input.fastPath ?? config.fastPath, existing?.config?.fastPath)
      const mandateScope = String(input.mandate?.scope ?? config.mandate?.scope ?? existing?.config?.mandate?.scope ?? '').trim().slice(0, 300)
      config = {
        match,
        fastPath,
        mandate: {
          scope: mandateScope,
          createdBy: existing?.createdBy ?? (isUser ? 'user' : callerBotId ?? 'system'),
        },
        speculative: Boolean(input.speculative ?? config.speculative ?? existing?.config?.speculative ?? false),
      }
    } else {
      if (input.fastPath !== undefined || config.fastPath !== undefined || existing?.config?.fastPath !== undefined) {
        config.fastPath = normalizeFastPath(input.fastPath ?? config.fastPath, existing?.config?.fastPath)
      }
      const rawMandateScope = input.mandate?.scope ?? config.mandate?.scope ?? existing?.config?.mandate?.scope
      if (typeof rawMandateScope === 'string' && rawMandateScope.trim() !== '') {
        config.mandate = {
          scope: rawMandateScope.trim().slice(0, 300),
          createdBy: existing?.createdBy ?? (isUser ? 'user' : callerBotId ?? 'system'),
        }
      }
    }

    let intervalSec = existing?.intervalSec ?? null
    const rawInterval = input.intervalSec ?? input.interval_sec
    if (rawInterval !== undefined && rawInterval !== null) {
      const n = Number(rawInterval)
      if (!Number.isFinite(n) || n < 1) throw invalid('intervalSec must be a positive number')
      intervalSec = Math.round(n)
    }

    if (typeof validateConfig === 'function') {
      const validated = validateConfig(kind, config, { isUser, callerBotId, target, intervalSec, existing })
      if (validated && typeof validated === 'object') {
        if (validated.config !== undefined) config = validated.config
        if (validated.intervalSec !== undefined) intervalSec = validated.intervalSec
      }
    }

    const now = Date.now()
    const isCircuitPaused = Boolean(
      existing
      && existing.status === 'paused'
      && (
        existing.pauseReason === 'rate_limit'
        || existing.pauseReason === 'causal_loop'
        || existing.pauseReason === 'context_queue_full'
      ),
    )
    const ofDuty = dutyOf(existing?.duty ?? (!isUser && input.duty === true ? callerBotId : undefined), target)
    const rests = restsWithDuty(existing)
    const goesOn = rests && ofDuty.duty === undefined
    const enabled = isCircuitPaused
      ? false
      : (input.enabled !== undefined ? Boolean(input.enabled) : goesOn || (existing?.enabled ?? true))
    const released = rests && (enabled || goesOn)
    let status = existing?.status ?? (enabled ? 'active' : 'disabled')
    let pauseReason = existing?.pauseReason ?? null
    let lastError = existing?.lastError ?? null
    if (isCircuitPaused) {
      // Circuit-broken watches (rate_limit / causal_loop / context_queue_full) stay paused
      // across edits and require an explicit resumeWatch() or toggleWatch(id, true) transition.
      status = 'paused'
      pauseReason = existing.pauseReason
    } else if (enabled) {
      status = 'active'
      pauseReason = null
      if (existing && !existing.enabled) lastError = null
    } else if (input.enabled === false || status === 'claimed') {
      if (!existing || existing.enabled || existing.status === 'disabled' || existing.status === 'claimed') {
        status = 'disabled'
        pauseReason = null
      }
    }

    // When the user attaches/approves a user-level secret onto an existing Bot-created
    // Watch, transfer ownership to `'user'` so runtime secret verification succeeds and
    // the Bot can no longer mutate or exfiltrate a Watch carrying user secrets.
    const transferredToUser = Boolean(
      isUser
      && existing
      && existing.createdBy !== 'user'
      && config?.secretApprovedBy === 'user',
    )
    const createdBy = transferredToUser
      ? 'user'
      : (existing?.createdBy ?? (isUser ? 'user' : (callerBotId ?? 'system')))

    const name = String(input.name ?? existing?.name ?? '').trim().slice(0, 100) || `${kind} watch (${targetKey(target)})`
    const only = wordsOf(input.only ?? existing?.only)
    const preservedCbFromVersion = (
      status === 'paused'
      && CIRCUIT_BREAK_DLQ_REASONS.has(pauseReason)
      && existing
      && targetKey(existing.target) === targetKey(target)
    )
      ? (Number.isInteger(existing.circuitBreakFromVersion) && existing.circuitBreakFromVersion >= 1
        ? existing.circuitBreakFromVersion
        : (Number.isInteger(existing.version) && existing.version > 1 ? existing.version - 1 : null))
      : null
    const record = {
      id: existing?.id ?? (typeof input.id === 'string' && input.id.trim() !== '' ? input.id.trim() : newWatchId()),
      name,
      kind,
      enabled,
      persistent,
      mode,
      target,
      config,
      intervalSec,
      createdBy,
      ...(released ? {} : ofDuty),
      ...(only.length > 0 ? { only } : {}),
      // The titles were for whom it woke then, and may be nobody else's business.
      ...(existing?.aside === undefined || targetKey(existing.target) !== targetKey(target) ? {} : { aside: existing.aside }),
      status,
      pauseReason,
      ...(preservedCbFromVersion !== null ? { circuitBreakFromVersion: preservedCbFromVersion } : {}),
      lastCheckedAt: existing?.lastCheckedAt ?? null,
      lastEventAt: existing?.lastEventAt ?? null,
      lastError,
      hitCount: existing?.hitCount ?? 0,
      version: existing ? (existing.version ?? 1) + 1 : 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }

    assertWatchLimits({
      watchId: existing?.id ?? null,
      createdBy: record.createdBy,
      willBeActive: Boolean(record.enabled && record.status === 'active'),
      isNew: existingIdx < 0,
      isUser,
    })

    let keepAfterCircuitBreak = null
    if (existing && existing.status === 'paused' && CIRCUIT_BREAK_DLQ_REASONS.has(existing.pauseReason)) {
      keepAfterCircuitBreak = preservePendingBeforeCircuitBreakTransition(existing, {
        nowMs: now,
        token,
        staysCircuitPaused: record.status === 'paused'
          && CIRCUIT_BREAK_DLQ_REASONS.has(record.pauseReason)
          && targetKey(existing.target) === targetKey(record.target),
      })
    }

    const nextWatches = watches.slice()
    if (existingIdx >= 0) nextWatches[existingIdx] = record
    else nextWatches.push(record)
    if (!saveWatches(token, nextWatches)) {
      throw Object.assign(new Error('ds-bot lost the state lock (events:saveWatch)'), { code: 'ELOCKLOST' })
    }
    watches = nextWatches

    if (record.enabled) {
      claimedOneShot.delete(record.id)
      if (existing && !existing.enabled && hourHits.delete(record.id)) {
        try { saveRateHits(token) } catch (err) { rt.warn?.('ds-bot: failed to save rate hits after saveWatch: %s', err) }
      }
    } else {
      claimedOneShot.delete(record.id)
      const keepKeys = new Set(keepAfterCircuitBreak ?? [])
      for (const p of pendingDeliveries) {
        if (p.watchId === record.id && (inFlightDeliveries.has(p.deliveryKey) || flushingCoalescedKeys.has(p.deliveryKey))) {
          keepKeys.add(p.deliveryKey)
        }
      }
      try {
        clearPendingForWatch(record.id, {
          ...(keepKeys.size > 0 ? { keepDeliveryKeys: keepKeys } : {}),
          token,
        })
      } catch (err) {
        rt.warn?.('ds-bot: failed to clear pending after saveWatch: %s', err)
      }
    }
    if (released) restsNoMore(existing)
    onWatchChanged?.(record, existing ? 'updated' : 'created')
    return { ...record }
  }

  // `release`: the user does it, so one that rests with its duty is theirs from now on.
  function toggleWatch(id, enabled, { isUser = true, callerBotId, release = false, token: explicitToken } = {}) {
    const token = captureToken(explicitToken)
    const idx = watches.findIndex(w => w.id === id)
    if (idx === -1) throw invalid(`Unknown watch "${id}"`)
    const watch = watches[idx]
    if (!isUser && watch.createdBy !== callerBotId) {
      throw forbidden('You can only toggle watches that you created')
    }
    const nextEnabled = Boolean(enabled)
    if (nextEnabled) {
      assertWatchLimits({
        watchId: watch.id,
        createdBy: watch.createdBy,
        willBeActive: true,
        isNew: false,
        isUser,
      })
      if (typeof verifyWatchEnable === 'function') {
        verifyWatchEnable(watch, { isUser, callerBotId })
      }
    }
    const released = release && restsWithDuty(watch) ? { id, duty: watch.duty } : undefined
    const wasEnabled = watch.enabled
    const nowMs = Date.now()
    let keepAfterCircuitBreak = null
    if (watch.status === 'paused' && CIRCUIT_BREAK_DLQ_REASONS.has(watch.pauseReason)) {
      keepAfterCircuitBreak = preservePendingBeforeCircuitBreakTransition(watch, { nowMs, token })
    }
    const nextWatch = {
      ...watch,
      enabled: nextEnabled,
      version: (watch.version ?? 1) + 1,
      updatedAt: nowMs,
      status: nextEnabled ? 'active' : 'disabled',
      pauseReason: null,
      ...(nextEnabled ? { lastError: null } : {}),
    }
    delete nextWatch.claimedDeliveryKey
    delete nextWatch.circuitBreakFromVersion
    if (released) delete nextWatch.duty
    const nextWatches = watches.slice()
    nextWatches[idx] = nextWatch
    if (!saveWatches(token, nextWatches)) {
      throw Object.assign(new Error('ds-bot lost the state lock (events:toggleWatch)'), { code: 'ELOCKLOST' })
    }
    watches = nextWatches
    claimedOneShot.delete(nextWatch.id)
    if (nextEnabled) {
      if (!wasEnabled && hourHits.delete(nextWatch.id)) {
        try { saveRateHits(token) } catch (err) { rt.warn?.('ds-bot: failed to save rate hits after toggleWatch: %s', err) }
      }
    } else {
      const keepKeys = new Set(keepAfterCircuitBreak ?? [])
      for (const p of pendingDeliveries) {
        if (p.watchId === nextWatch.id && (inFlightDeliveries.has(p.deliveryKey) || flushingCoalescedKeys.has(p.deliveryKey))) {
          keepKeys.add(p.deliveryKey)
        }
      }
      try {
        clearPendingForWatch(nextWatch.id, {
          ...(keepKeys.size > 0 ? { keepDeliveryKeys: keepKeys } : {}),
          token,
        })
      } catch (err) {
        rt.warn?.('ds-bot: failed to clear pending after toggleWatch: %s', err)
      }
    }
    if (released) restsNoMore(released)
    if (!wasEnabled && nextEnabled) onWatchResume?.(nextWatch)
    onWatchChanged?.(nextWatch, 'toggled')
    return { ...nextWatch }
  }

  function resumeWatch(id, { isUser = true, callerBotId, token: explicitToken } = {}) {
    const token = captureToken(explicitToken)
    const idx = watches.findIndex(w => w.id === id)
    if (idx === -1) throw invalid(`Unknown watch "${id}"`)
    const watch = watches[idx]
    if (!isUser && watch.createdBy !== callerBotId) {
      throw forbidden('You can only resume watches that you created')
    }
    assertWatchLimits({
      watchId: watch.id,
      createdBy: watch.createdBy,
      willBeActive: true,
      isNew: false,
      isUser,
    })
    if (typeof verifyWatchEnable === 'function') {
      verifyWatchEnable(watch, { isUser, callerBotId })
    }
    const released = restsWithDuty(watch) ? { id, duty: watch.duty } : undefined
    const nowMs = Date.now()
    if (watch.status === 'paused' && CIRCUIT_BREAK_DLQ_REASONS.has(watch.pauseReason)) {
      preservePendingBeforeCircuitBreakTransition(watch, { nowMs, token })
    }
    const nextWatch = {
      ...watch,
      enabled: true,
      status: 'active',
      pauseReason: null,
      lastError: null,
      version: (watch.version ?? 1) + 1,
      updatedAt: nowMs,
    }
    delete nextWatch.claimedDeliveryKey
    delete nextWatch.circuitBreakFromVersion
    if (released) delete nextWatch.duty
    const nextWatches = watches.slice()
    nextWatches[idx] = nextWatch
    if (!saveWatches(token, nextWatches)) {
      throw Object.assign(new Error('ds-bot lost the state lock (events:resumeWatch)'), { code: 'ELOCKLOST' })
    }
    watches = nextWatches
    if (hourHits.delete(nextWatch.id)) {
      try { saveRateHits(token) } catch (err) { rt.warn?.('ds-bot: failed to save rate hits after resumeWatch: %s', err) }
    }
    claimedOneShot.delete(nextWatch.id)
    if (released) restsNoMore(released)
    onWatchResume?.(nextWatch)
    onWatchChanged?.(nextWatch, 'resumed')
    return { ...nextWatch }
  }

  function coalesceEntryKeys(entry) {
    const keys = new Set()
    if (entry?.deliveryKey) keys.add(entry.deliveryKey)
    for (const prevItem of entry?.folded ?? []) {
      if (prevItem?.deliveryKey) keys.add(prevItem.deliveryKey)
    }
    return keys
  }

  function coalesceFoldedCandidates(entry) {
    const out = []
    for (const prevItem of entry?.folded ?? []) {
      if (!prevItem?.eventId) continue
      out.push({
        eventId: prevItem.eventId,
        deliveryKey: prevItem.deliveryKey,
        privateBotId: prevItem.privateBotId ?? undefined,
        ...(Object.prototype.hasOwnProperty.call(prevItem, 'eventPrivateBotId')
          ? { eventPrivateBotId: prevItem.eventPrivateBotId }
          : {}),
        fallbackSummary: entry?.latestEvent?.summary ?? '',
      })
    }
    return out
  }

  function coalesceEntryCandidates(entry) {
    if (!entry) return []
    const out = coalesceFoldedCandidates(entry)
    if (entry.latestEvent?.id) {
      out.push({
        event: entry.latestEvent,
        eventId: entry.latestEvent.id,
        deliveryKey: entry.deliveryKey,
        privateBotId: entry.privateBotId ?? undefined,
        eventPrivateBotId: entry.latestEvent.privateBotId ?? null,
      })
    }
    return out
  }

  function getNonCircuitBreakTerminalDecision(deliveryKey, { eventId, watchId, targetKey: tKey, privateBotId, nowMs = Date.now(), includeFolded = true } = {}) {
    if (!deliveryKey) return null
    const isTerminal = Boolean(eventLedger.hasTerminalDecision?.(deliveryKey, {
      eventId,
      watchId,
      targetKey: tKey,
      privateBotId,
      nowMs,
      includeFolded,
    }))
    if (!isTerminal) return null
    const decision = eventLedger.findDecisionByDeliveryKey?.(deliveryKey, {
      outcomes: TERMINAL_DECISION_OUTCOMES,
      eventId,
      watchId,
      targetKey: tKey,
      privateBotId,
      nowMs,
      includeFolded,
    })
    if (
      decision
      && decision.outcome !== 'paused_rate_limit'
      && decision.outcome !== 'paused_context_queue_full'
    ) {
      return decision
    }
    return null
  }

  function preserveEventsOnCircuitBreak(watch, candidates, { pauseReason, reason, nowMs = Date.now(), token } = {}) {
    if (!watch || !Array.isArray(candidates) || candidates.length === 0) {
      return Promise.resolve(0)
    }
    if (!isTokenValid(token)) {
      throw Object.assign(new Error('ds-bot lost the state lock (events:circuit-break-dlq)'), { code: 'ELOCKLOST' })
    }
    const outcome = pauseOutcomeFor(pauseReason)
    const detail = String(reason || watch.lastError || `Watch paused (${pauseReason})`).slice(0, 300)
    const targetPrivate = isTargetPrivate(watch.target)
    const tKey = targetKey(watch.target)
    const seenKeys = new Set()
    const deniedDecisionJobs = []
    const dlqStage = []

    for (const cand of candidates) {
      if (!cand) continue
      const evId = cand.event?.id ?? cand.eventId
      if (!evId) continue
      const dKey = cand.deliveryKey || deliveryKeyOf(evId, watch.id, tKey)
      if (dKey && seenKeys.has(dKey)) continue
      if (dKey) seenKeys.add(dKey)

      const hasExplicitShard = Object.prototype.hasOwnProperty.call(cand, 'eventPrivateBotId')
      let ev = cand.event
      if (!ev) {
        const shardBotId = hasExplicitShard ? (cand.eventPrivateBotId ?? undefined) : (cand.privateBotId ?? undefined)
        ev = eventLedger.readEvent(evId, {
          privateBotId: shardBotId,
          includeShared: shardBotId == null,
        })
        if (!ev && !hasExplicitShard && cand.privateBotId != null) {
          ev = eventLedger.readEvent(evId, { includeShared: true })
        }
      }
      const eventShardBotId = ev
        ? (ev.privateBotId ?? null)
        : (hasExplicitShard ? (cand.eventPrivateBotId ?? null) : null)
      const decisionPrivateBotId = cand.privateBotId ?? (targetPrivate ? watch.target.botId : undefined)
      // Never write an already-settled non-circuit-break delivery (e.g. delivered,
      // blocked_causal_loop, dropped_quiet_hours, denied_source_scope) into dead-letters.json
      // or record a conflicting paused_* ledger decision.
      if (getNonCircuitBreakTerminalDecision(dKey, {
        eventId: evId,
        watchId: watch.id,
        targetKey: targetKey(watch.target),
        privateBotId: decisionPrivateBotId,
        nowMs,
        includeFolded: false,
      })) {
        continue
      }
      const recoveryAccess = ev ? createRecoveryAccessChecker(ev) : undefined
      if (typeof recoveryAccess === 'function' && !recoveryAccess(watch.target)) {
        deniedDecisionJobs.push({
          decision: {
            eventId: evId,
            deliveryKey: dKey,
            watchId: watch.id,
            subId: watch.id,
            outcome: 'denied_source_scope',
            reason: 'Principal is no longer authorized to deliver to this target',
            target: watch.target,
          },
          privateBotId: decisionPrivateBotId,
        })
        continue
      }
      if (ev) {
        const access = canWatchReceiveEvent(rt, watch, ev)
        if (!access.allowed) {
          deniedDecisionJobs.push({
            decision: {
              eventId: evId,
              deliveryKey: dKey,
              watchId: watch.id,
              subId: watch.id,
              outcome: 'denied_source_scope',
              reason: access.reason,
              target: watch.target,
            },
            privateBotId: decisionPrivateBotId,
          })
          continue
        }
      }

      const matchSnap = snapshotWatchMatch(watch)
      dlqStage.push({
        dlqEntry: {
          id: newDlqId(),
          deliveryKey: dKey,
          eventId: evId,
          watchId: watch.id,
          watchKind: watch.kind,
          createdBy: watch.createdBy ?? 'user',
          subId: watch.id,
          subName: watch.name || '',
          watchName: watch.name || '',
          target: watch.target,
          mode: watch.mode,
          privateBotId: decisionPrivateBotId ?? null,
          eventPrivateBotId: eventShardBotId,
          ...(matchSnap ? { match: matchSnap } : {}),
          ...(watch?.config?.mandate && typeof watch.config.mandate === 'object'
            ? { mandate: { ...watch.config.mandate } }
            : {}),
          ...(watch?.config?.speculative === true || watch?.speculative === true
            ? { speculative: true }
            : {}),
          summary: String(ev?.summary ?? cand.fallbackSummary ?? ''),
          reason: detail,
          pauseReason,
          time: nowMs,
        },
        evId,
        dKey,
        decisionPrivateBotId,
      })
    }

    const persisted = dlqStage.length > 0
      ? persistDeadLetters(dlqStage.map(item => item.dlqEntry), token, { nowMs })
      : { results: [] }

    if (!isTokenValid(token)) {
      throw Object.assign(new Error('ds-bot lost the state lock (events:circuit-break-dlq)'), { code: 'ELOCKLOST' })
    }
    if (dlqStage.length > 0 && persisted.results.length === 0) {
      throw new Error('Failed to persist circuit-break dead letters')
    }

    const decisionPromises = []
    for (const job of deniedDecisionJobs) {
      decisionPromises.push(eventLedger.recordDecision(job.decision, { privateBotId: job.privateBotId, nowMs }))
    }
    for (let i = 0; i < dlqStage.length; i += 1) {
      const { evId, dKey, decisionPrivateBotId } = dlqStage[i]
      const inserted = persisted.results[i]?.inserted === true
      if (inserted || !eventLedger.hasTerminalDecision?.(dKey, {
        eventId: evId,
        watchId: watch.id,
        targetKey: tKey,
        privateBotId: decisionPrivateBotId,
        nowMs,
        includeFolded: false,
      })) {
        decisionPromises.push(eventLedger.recordDecision({
          eventId: evId,
          deliveryKey: dKey,
          watchId: watch.id,
          subId: watch.id,
          outcome,
          reason: detail,
          target: watch.target,
        }, { privateBotId: decisionPrivateBotId, nowMs }))
      }
    }
    return Promise.all(decisionPromises).then(() => seenKeys.size)
  }

  function trackCircuitBreakFlush(watchId, promise) {
    if (!promise) return
    const prev = pendingCircuitBreakFlushes.get(watchId)
    const chained = (prev ? prev.then(() => promise, () => promise) : promise)
      .catch(err => rt.warn?.('ds-bot: circuit-break ledger flush failed: %s', err))
    pendingCircuitBreakFlushes.set(watchId, chained)
    void chained.finally(() => {
      if (pendingCircuitBreakFlushes.get(watchId) === chained) {
        pendingCircuitBreakFlushes.delete(watchId)
      }
    })
  }

  async function flushCircuitBreakDecisions(watchId) {
    const pending = pendingCircuitBreakFlushes.get(watchId)
    if (pending) await pending
    return !incompleteCircuitBreakWatches.has(watchId)
  }

  function preservePendingBeforeCircuitBreakTransition(pausedWatch, { nowMs = Date.now(), token, staysCircuitPaused = false } = {}) {
    if (!pausedWatch || pausedWatch.status !== 'paused' || !CIRCUIT_BREAK_DLQ_REASONS.has(pausedWatch.pauseReason)) return new Set()
    const effectiveKeepKeys = new Set()
    const keepPendingKeys = new Set()
    let keptOnlyFiltered = false
    for (const item of pendingDeliveries) {
      if (item.watchId !== pausedWatch.id) continue
      if (
        hasDeliveryAttemptOrReceipt(item)
        || inFlightDeliveries.has(item.deliveryKey)
        || flushingCoalescedKeys.has(item.deliveryKey)
        || item.onlyFiltered === true
      ) {
        effectiveKeepKeys.add(item.deliveryKey)
        if (staysCircuitPaused && item.onlyFiltered === true) {
          keepPendingKeys.add(item.deliveryKey)
          keptOnlyFiltered = true
        }
      }
    }
    for (const [dKey, entry] of coalesceRetryMap.entries()) {
      if (entry.watchId !== pausedWatch.id) continue
      if (hasDeliveryAttemptOrReceipt({ deliveryKey: dKey })) {
        effectiveKeepKeys.add(dKey)
      }
    }
    const isExcluded = dKey => Boolean(dKey && effectiveKeepKeys.has(dKey))
    const matchesPriorVersion = (ver, dKey) => matchesCircuitBreakSourceVersion(pausedWatch, ver, dKey)

    const unpreservedCandidates = []
    const removeAfterFlushKeys = new Set()
    let keptNonPauseFoldedLeader = false
    const pausedTargetKey = targetKey(pausedWatch.target)
    const queuedDeferred = deferredQueue.get(pausedWatch.id)
    const remainingDeferred = []
    let deferredTouched = false
    if (Array.isArray(queuedDeferred) && queuedDeferred.length > 0) {
      for (const item of queuedDeferred) {
        if (!item?.event?.id) continue
        if (isExcluded(item.deliveryKey) || !matchesPriorVersion(item.watchVersion, item.deliveryKey)) {
          remainingDeferred.push(item)
          continue
        }
        deferredTouched = true
        if (getNonCircuitBreakTerminalDecision(item.deliveryKey, {
          eventId: item.event.id,
          watchId: pausedWatch.id,
          targetKey: pausedTargetKey,
          privateBotId: item.privateBotId ?? undefined,
          nowMs,
        })) {
          if (item.deliveryKey) keepPendingKeys.add(item.deliveryKey)
          keptNonPauseFoldedLeader = true
          continue
        }
        unpreservedCandidates.push({
          event: item.event,
          eventId: item.event.id,
          deliveryKey: item.deliveryKey,
          privateBotId: item.privateBotId ?? undefined,
        })
      }
    }
    const matchingCoalesceKeys = []
    for (const [key, entry] of coalesceMap.entries()) {
      if (entry.watchId !== pausedWatch.id) continue
      const entryMatches = matchesPriorVersion(entry.watchVersion, entry.deliveryKey)
        || (Array.isArray(entry.folded) && entry.folded.some(f => matchesPriorVersion(entry.watchVersion, f?.deliveryKey)))
      if (isExcluded(entry.deliveryKey) || !entryMatches) continue
      matchingCoalesceKeys.push([key, entry])
      if (getNonCircuitBreakTerminalDecision(entry.deliveryKey, {
        eventId: entry.latestEvent?.id,
        watchId: pausedWatch.id,
        targetKey: pausedTargetKey,
        privateBotId: entry.privateBotId ?? undefined,
        nowMs,
      })) {
        if (entry.deliveryKey) keepPendingKeys.add(entry.deliveryKey)
        keptNonPauseFoldedLeader = true
        continue
      }
      for (const cand of coalesceEntryCandidates(entry)) {
        if (!isExcluded(cand.deliveryKey)) unpreservedCandidates.push(cand)
      }
    }
    const matchingCoalesceRetryKeys = []
    for (const [dKey, entry] of coalesceRetryMap.entries()) {
      if (entry.watchId !== pausedWatch.id) continue
      const entryMatches = matchesPriorVersion(entry.watchVersion, dKey)
        || (Array.isArray(entry.folded) && entry.folded.some(f => matchesPriorVersion(entry.watchVersion, f?.deliveryKey)))
      if (isExcluded(dKey) || !entryMatches) continue
      matchingCoalesceRetryKeys.push([dKey, entry])
      if (getNonCircuitBreakTerminalDecision(dKey, {
        eventId: entry.latestEvent?.id,
        watchId: pausedWatch.id,
        targetKey: pausedTargetKey,
        privateBotId: entry.privateBotId ?? undefined,
        nowMs,
      })) {
        keepPendingKeys.add(dKey)
        keptNonPauseFoldedLeader = true
        continue
      }
      for (const cand of coalesceEntryCandidates(entry)) {
        if (!isExcluded(cand.deliveryKey)) unpreservedCandidates.push(cand)
      }
    }
    for (const item of pendingDeliveries) {
      if (item.watchId !== pausedWatch.id) continue
      const itemMatches = matchesPriorVersion(item.watchVersion, item.deliveryKey)
        || (Array.isArray(item.folded) && item.folded.some(f => matchesPriorVersion(item.watchVersion, f?.deliveryKey)))
      if (isExcluded(item.deliveryKey) || !itemMatches) continue
      if (getNonCircuitBreakTerminalDecision(item.deliveryKey, {
        eventId: item.eventId,
        watchId: pausedWatch.id,
        targetKey: item.targetKey,
        privateBotId: item.privateBotId ?? undefined,
        nowMs,
      })) {
        // Leader already settled with a non-circuit-break terminal outcome (e.g. `delivered`):
        // keep pending for recovery to seal its folded items via `leaderDecision` instead of
        // writing them into `dead-letters.json` or removing `item.deliveryKey` after sibling flushes.
        keepPendingKeys.add(item.deliveryKey)
        keptNonPauseFoldedLeader = true
        continue
      }
      const leaderTerminal = Boolean(eventLedger.hasTerminalDecision?.(item.deliveryKey, {
        eventId: item.eventId,
        watchId: pausedWatch.id,
        targetKey: item.targetKey,
        privateBotId: item.privateBotId ?? undefined,
        nowMs,
      }))
      if (!leaderTerminal && item.event?.id) {
        keepPendingKeys.add(item.deliveryKey)
        removeAfterFlushKeys.add(item.deliveryKey)
        unpreservedCandidates.push({
          event: item.event,
          eventId: item.event.id,
          deliveryKey: item.deliveryKey,
          privateBotId: item.privateBotId ?? undefined,
          target: item.target ?? null,
        })
      }
      for (const prevItem of item.folded ?? []) {
        if (!prevItem?.eventId || !prevItem?.deliveryKey || isExcluded(prevItem.deliveryKey)) continue
        if (eventLedger.hasTerminalDecision?.(prevItem.deliveryKey, {
          eventId: prevItem.eventId,
          watchId: pausedWatch.id,
          targetKey: item.targetKey,
          privateBotId: prevItem.privateBotId ?? undefined,
          nowMs,
          includeFolded: false,
        })) {
          continue
        }
        keepPendingKeys.add(item.deliveryKey)
        keepPendingKeys.add(prevItem.deliveryKey)
        removeAfterFlushKeys.add(item.deliveryKey)
        removeAfterFlushKeys.add(prevItem.deliveryKey)
        const hasExplicitEventPriv = Object.prototype.hasOwnProperty.call(prevItem, 'eventPrivateBotId')
        unpreservedCandidates.push({
          eventId: prevItem.eventId,
          deliveryKey: prevItem.deliveryKey,
          privateBotId: prevItem.privateBotId ?? undefined,
          ...(hasExplicitEventPriv ? { eventPrivateBotId: prevItem.eventPrivateBotId ?? undefined } : {}),
          target: item.target ?? null,
        })
      }
    }
    if ((keptNonPauseFoldedLeader || keptOnlyFiltered) && isTokenValid(token)) {
      onRecoveryNeeded?.(token)
    }
    if (unpreservedCandidates.length === 0) {
      if (deferredTouched) {
        if (remainingDeferred.length > 0) deferredQueue.set(pausedWatch.id, remainingDeferred)
        else deferredQueue.delete(pausedWatch.id)
      }
      for (const [key, entry] of matchingCoalesceKeys) {
        clearTimeout(entry.timer)
        coalesceMap.delete(key)
      }
      for (const [dKey, entry] of matchingCoalesceRetryKeys) {
        clearTimeout(entry.timer)
        coalesceRetryMap.delete(dKey)
      }
      incompleteCircuitBreakWatches.delete(pausedWatch.id)
      return keepPendingKeys
    }
    for (const cand of unpreservedCandidates) {
      if (cand?.deliveryKey) {
        keepPendingKeys.add(cand.deliveryKey)
        removeAfterFlushKeys.add(cand.deliveryKey)
      }
    }
    // Fail closed: if `persistDeadLetters` throws here, propagate so `resumeWatch` / `toggleWatch`
    // does NOT bump the watch to `active` and orphan these prior-version events as `skipped_stale_watch`.
    const flushPromise = preserveEventsOnCircuitBreak(pausedWatch, unpreservedCandidates, {
      pauseReason: pausedWatch.pauseReason,
      reason: pausedWatch.lastError || `Watch paused (${pausedWatch.pauseReason})`,
      nowMs,
      token,
    })
    if (deferredTouched) {
      if (remainingDeferred.length > 0) deferredQueue.set(pausedWatch.id, remainingDeferred)
      else deferredQueue.delete(pausedWatch.id)
    }
    for (const [key, entry] of matchingCoalesceKeys) {
      clearTimeout(entry.timer)
      coalesceMap.delete(key)
    }
    for (const [dKey, entry] of matchingCoalesceRetryKeys) {
      clearTimeout(entry.timer)
      coalesceRetryMap.delete(dKey)
    }
    const settlePromise = flushPromise.then(() => {
      incompleteCircuitBreakWatches.delete(pausedWatch.id)
      if (isTokenValid(token) && removeAfterFlushKeys.size > 0) {
        try {
          removePendingKeys(removeAfterFlushKeys, token)
        } catch (err) {
          if (err?.code !== 'ELOCKLOST' && err?.code !== 'bot/read-only' && isTokenValid(token)) {
            rt.warn?.('ds-bot: failed to remove pending keys after pre-resume DLQ flush for %s: %s', pausedWatch.id, err?.message ?? err)
          }
        }
      }
    }, (err) => {
      if (err?.code !== 'ELOCKLOST' && err?.code !== 'bot/read-only' && isTokenValid(token)) {
        incompleteCircuitBreakWatches.add(pausedWatch.id)
        for (const dKey of removeAfterFlushKeys) {
          try {
            promotePendingToImmediate(dKey, { nowMs: Date.now(), token, mode: pausedWatch.mode, target: pausedWatch.target })
          } catch { /* Phase 2 also reconciles detached coalescing/deferred entries */ }
        }
        rt.warn?.('ds-bot: pre-resume circuit-break ledger flush failed for %s: %s', pausedWatch.id, err?.message ?? err)
        onRecoveryNeeded?.(token)
      }
    })
    trackCircuitBreakFlush(pausedWatch.id, settlePromise)
    return keepPendingKeys
  }

  function pendingWatchMeta(watch) {
    if (!watch || typeof watch !== 'object') return {}
    const matchSnap = snapshotWatchMatch(watch)
    return {
      ...(watch.kind ? { watchKind: watch.kind } : {}),
      ...(watch.createdBy ? { watchCreatedBy: watch.createdBy } : {}),
      ...(watch.name ? { watchName: watch.name } : {}),
      ...(matchSnap ? { watchMatch: matchSnap } : {}),
      ...(watch?.config?.mandate && typeof watch.config.mandate === 'object'
        ? { watchMandate: { ...watch.config.mandate } }
        : {}),
      ...(watch?.config?.speculative === true || watch?.speculative === true
        ? { watchSpeculative: true }
        : {}),
    }
  }

  function buildSyntheticPausedWatchFromDlq(item, dlq, fallbackTarget) {
    const kind = dlq?.watchKind ?? item?.watchKind ?? null
    const createdBy = dlq?.createdBy ?? item?.watchCreatedBy ?? null
    if (!kind || !createdBy) return null
    const match = dlq?.match ?? item?.watchMatch ?? null
    const mandate = dlq?.mandate && typeof dlq.mandate === 'object'
      ? { ...dlq.mandate }
      : (item?.watchMandate && typeof item.watchMandate === 'object' ? { ...item.watchMandate } : null)
    const speculative = dlq?.speculative === true || item?.watchSpeculative === true
    const cfg = {}
    if (match) cfg.match = match
    if (mandate) cfg.mandate = mandate
    if (speculative) cfg.speculative = true
    return {
      id: item.watchId,
      name: dlq?.watchName || item?.watchName || '',
      kind,
      mode: dlq?.mode ?? item?.mode ?? 'wake',
      target: dlq?.target ?? fallbackTarget,
      createdBy,
      ...(speculative ? { speculative: true } : {}),
      ...(Object.keys(cfg).length > 0 ? { config: cfg } : {}),
    }
  }

  function pauseWatch(id, pauseReason, { status = 'paused', lastError, nowMs = Date.now(), excludeDeliveryKey, keepDeliveryKeys, token: explicitToken } = {}) {
    const token = tryCaptureToken(explicitToken)
    if (token === undefined || (leaseFence && !token)) return undefined
    const idx = watches.findIndex(w => w.id === id)
    if (idx === -1) return undefined
    const watch = watches[idx]
    const nextStatus = status === 'error' ? 'error' : 'paused'
    const nextPauseReason = String(pauseReason || 'paused').slice(0, 120)
    const cbFromVersion = nextStatus === 'paused' && CIRCUIT_BREAK_DLQ_REASONS.has(nextPauseReason)
      ? (Number.isInteger(watch.circuitBreakFromVersion) && watch.circuitBreakFromVersion >= 1
        ? watch.circuitBreakFromVersion
        : (watch.version ?? 1))
      : null
    const nextWatch = {
      ...watch,
      enabled: false,
      status: nextStatus,
      pauseReason: nextPauseReason,
      ...(cbFromVersion !== null ? { circuitBreakFromVersion: cbFromVersion } : {}),
      ...(lastError !== undefined ? { lastError: lastError ? String(lastError).slice(0, 300) : null } : {}),
      version: (watch.version ?? 1) + 1,
      updatedAt: nowMs,
    }
    if (cbFromVersion === null) delete nextWatch.circuitBreakFromVersion
    delete nextWatch.claimedDeliveryKey
    const nextWatches = watches.slice()
    nextWatches[idx] = nextWatch

    const effectiveKeepKeys = new Set()
    if (excludeDeliveryKey) effectiveKeepKeys.add(excludeDeliveryKey)
    if (keepDeliveryKeys) {
      for (const k of keepDeliveryKeys) {
        if (k) effectiveKeepKeys.add(k)
      }
    }
    for (const item of pendingDeliveries) {
      if (item.watchId !== nextWatch.id) continue
      if (
        hasDeliveryAttemptOrReceipt(item)
        || inFlightDeliveries.has(item.deliveryKey)
        || flushingCoalescedKeys.has(item.deliveryKey)
        || item.onlyFiltered === true
      ) {
        effectiveKeepKeys.add(item.deliveryKey)
      }
    }
    for (const [dKey, entry] of coalesceRetryMap.entries()) {
      if (entry.watchId !== nextWatch.id) continue
      if (hasDeliveryAttemptOrReceipt({ deliveryKey: dKey })) {
        effectiveKeepKeys.add(dKey)
      }
    }
    const isExcluded = dKey => Boolean(dKey && effectiveKeepKeys.has(dKey))

    // Persist paused watch state BEFORE DLQ / ledger / memory / pending cleanup so a failed
    // `watches.json` write never emits phantom DLQ/terminal decisions for a still-active watch.
    if (!saveWatches(token, nextWatches)) return undefined
    watches = nextWatches
    claimedOneShot.delete(nextWatch.id)

    if (CIRCUIT_BREAK_DLQ_REASONS.has(nextWatch.pauseReason)) {
      const bufferedCandidates = []
      const staleCandidates = []
      const snapshotPendingKeysToRemove = new Set()
      let keptNonPauseFoldedLeader = false
      const nextWatchTargetKey = targetKey(nextWatch.target)
      const queuedDeferred = deferredQueue.get(nextWatch.id)
      const remainingDeferred = []
      if (Array.isArray(queuedDeferred) && queuedDeferred.length > 0) {
        for (const item of queuedDeferred) {
          if (!item?.event?.id) continue
          if (isExcluded(item.deliveryKey)) {
            remainingDeferred.push(item)
            continue
          }
          if (getNonCircuitBreakTerminalDecision(item.deliveryKey, {
            eventId: item.event.id,
            watchId: nextWatch.id,
            targetKey: nextWatchTargetKey,
            privateBotId: item.privateBotId ?? undefined,
            nowMs,
          })) {
            keptNonPauseFoldedLeader = true
            continue
          }
          const cand = {
            event: item.event,
            eventId: item.event.id,
            deliveryKey: item.deliveryKey,
            privateBotId: item.privateBotId ?? undefined,
          }
          if (item.watchVersion != null && item.watchVersion !== watch.version) {
            staleCandidates.push(cand)
            continue
          }
          bufferedCandidates.push(cand)
        }
      }
      const matchingCoalesceKeys = []
      for (const [key, entry] of coalesceMap.entries()) {
        if (entry.watchId !== nextWatch.id) continue
        if (isExcluded(entry.deliveryKey)) continue
        matchingCoalesceKeys.push([key, entry])
        if (getNonCircuitBreakTerminalDecision(entry.deliveryKey, {
          eventId: entry.latestEvent?.id,
          watchId: nextWatch.id,
          targetKey: nextWatchTargetKey,
          privateBotId: entry.privateBotId ?? undefined,
          nowMs,
        })) {
          keptNonPauseFoldedLeader = true
          continue
        }
        const isStaleVersion = entry.watchVersion != null && entry.watchVersion !== watch.version
        for (const cand of coalesceEntryCandidates(entry)) {
          if (isExcluded(cand.deliveryKey)) continue
          if (isStaleVersion) staleCandidates.push(cand)
          else bufferedCandidates.push(cand)
        }
      }
      const matchingCoalesceRetryKeys = []
      for (const [dKey, entry] of coalesceRetryMap.entries()) {
        if (entry.watchId !== nextWatch.id) continue
        if (isExcluded(dKey)) continue
        matchingCoalesceRetryKeys.push([dKey, entry])
        if (getNonCircuitBreakTerminalDecision(dKey, {
          eventId: entry.latestEvent?.id,
          watchId: nextWatch.id,
          targetKey: nextWatchTargetKey,
          privateBotId: entry.privateBotId ?? undefined,
          nowMs,
        })) {
          keptNonPauseFoldedLeader = true
          continue
        }
        const isStaleVersion = entry.watchVersion != null && entry.watchVersion !== watch.version
        for (const cand of coalesceEntryCandidates(entry)) {
          if (isExcluded(cand.deliveryKey)) continue
          if (isStaleVersion) staleCandidates.push(cand)
          else bufferedCandidates.push(cand)
        }
      }
      // Also capture non-excluded, non-accepted, non-in-flight `immediate`/`planned`/orphan
      // pending entries for this watch (plus their folded items) so circuit breaking never
      // discards them without DLQ preservation, while fencing stale-version entries out of
      // `nextWatch`'s DLQ (recording `skipped_stale_watch` instead).
      // Track the exact pre-pause `pendingDeliveries` keys to remove on flush settlement so
      // an async flush finishing after `resumeWatch` can never delete newly arrived events.
      for (const item of pendingDeliveries) {
        if (item.watchId !== nextWatch.id) continue
        if (isExcluded(item.deliveryKey)) continue
        if (getNonCircuitBreakTerminalDecision(item.deliveryKey, {
          eventId: item.eventId,
          watchId: nextWatch.id,
          targetKey: item.targetKey,
          privateBotId: item.privateBotId ?? undefined,
          nowMs,
        })) {
          // Leader already settled with a non-circuit-break terminal outcome (e.g. `delivered`):
          // do NOT write its folded items into `dead-letters.json` or strip `item.deliveryKey`;
          // leave it for `recoverPendingDeliveries` to seal folded items via `leaderDecision`.
          keptNonPauseFoldedLeader = true
          continue
        }
        const leaderTerminal = Boolean(eventLedger.hasTerminalDecision?.(item.deliveryKey, {
          eventId: item.eventId,
          watchId: nextWatch.id,
          targetKey: item.targetKey,
          privateBotId: item.privateBotId ?? undefined,
          nowMs,
        }))
        snapshotPendingKeysToRemove.add(item.deliveryKey)
        const isStaleVersion = item.watchVersion != null && item.watchVersion !== watch.version
        const dest = isStaleVersion ? staleCandidates : bufferedCandidates
        if (!leaderTerminal && item.event?.id) {
          dest.push({
            event: item.event,
            eventId: item.event.id,
            deliveryKey: item.deliveryKey,
            privateBotId: item.privateBotId ?? undefined,
            target: item.target ?? null,
          })
        }
        for (const prevItem of item.folded ?? []) {
          if (!prevItem?.eventId || !prevItem?.deliveryKey) continue
          if (isExcluded(prevItem.deliveryKey)) continue
          snapshotPendingKeysToRemove.add(prevItem.deliveryKey)
          if (eventLedger.hasTerminalDecision?.(prevItem.deliveryKey, {
            eventId: prevItem.eventId,
            watchId: nextWatch.id,
            targetKey: item.targetKey,
            privateBotId: prevItem.privateBotId ?? undefined,
            nowMs,
            includeFolded: false,
          })) {
            continue
          }
          const hasExplicitEventPriv = Object.prototype.hasOwnProperty.call(prevItem, 'eventPrivateBotId')
          dest.push({
            eventId: prevItem.eventId,
            deliveryKey: prevItem.deliveryKey,
            privateBotId: prevItem.privateBotId ?? undefined,
            ...(hasExplicitEventPriv ? { eventPrivateBotId: prevItem.eventPrivateBotId ?? undefined } : {}),
            target: item.target ?? null,
          })
        }
      }
      for (const cand of bufferedCandidates) {
        if (cand?.deliveryKey && !isExcluded(cand.deliveryKey)) snapshotPendingKeysToRemove.add(cand.deliveryKey)
      }
      for (const cand of staleCandidates) {
        if (cand?.deliveryKey && !isExcluded(cand.deliveryKey)) snapshotPendingKeysToRemove.add(cand.deliveryKey)
      }
      let dlqPreserved = true
      let cbDecisionFlush = null
      if (bufferedCandidates.length > 0) {
        try {
          cbDecisionFlush = preserveEventsOnCircuitBreak(nextWatch, bufferedCandidates, {
            pauseReason: nextWatch.pauseReason,
            reason: nextWatch.lastError,
            nowMs,
            token,
          })
        } catch (err) {
          dlqPreserved = false
          if (err?.code !== 'ELOCKLOST' && err?.code !== 'bot/read-only' && isTokenValid(token)) {
            incompleteCircuitBreakWatches.add(nextWatch.id)
            rt.warn?.('ds-bot: failed to preserve circuit-broken buffered events to DLQ for %s: %s', nextWatch.id, err?.message ?? err)
            onRecoveryNeeded?.(token)
          }
        }
      }
      if (keptNonPauseFoldedLeader && isTokenValid(token)) {
        onRecoveryNeeded?.(token)
      }
      if (dlqPreserved) {
        const decisionFlushes = []
        if (cbDecisionFlush) decisionFlushes.push(cbDecisionFlush)
        if (staleCandidates.length > 0 && isTokenValid(token)) {
          const seenStaleKeys = new Set()
          const stalePromises = []
          for (const cand of staleCandidates) {
            const eventId = cand?.event?.id ?? cand?.eventId
            const dKey = cand?.deliveryKey
            if (!eventId || !dKey || seenStaleKeys.has(dKey)) continue
            seenStaleKeys.add(dKey)
            const priv = cand.privateBotId ?? undefined
            if (eventLedger.hasTerminalDecision?.(dKey, {
              eventId,
              watchId: nextWatch.id,
              privateBotId: priv,
              nowMs,
              includeFolded: false,
            })) {
              continue
            }
            stalePromises.push(
              eventLedger.recordDecision({
                eventId,
                deliveryKey: dKey,
                watchId: nextWatch.id,
                subId: nextWatch.id,
                outcome: 'skipped_stale_watch',
                reason: 'Watch was modified before circuit-break pause',
                target: cand.target ?? null,
              }, { privateBotId: priv, nowMs }),
            )
          }
          if (stalePromises.length > 0) {
            decisionFlushes.push(Promise.all(stalePromises))
          }
        }
        if (remainingDeferred.length > 0) deferredQueue.set(nextWatch.id, remainingDeferred)
        else deferredQueue.delete(nextWatch.id)
        for (const [key, entry] of matchingCoalesceKeys) {
          clearTimeout(entry.timer)
          coalesceMap.delete(key)
        }
        for (const [dKey, entry] of matchingCoalesceRetryKeys) {
          clearTimeout(entry.timer)
          coalesceRetryMap.delete(dKey)
        }
        if (decisionFlushes.length > 0) {
          // Defer removing the exact pre-pause `pendingDeliveries` snapshot keys until all
          // async ledger decisions commit, so a transient ledger failure or mid-flush crash
          // retains pending for recovery retry while never touching newly arrived events if
          // the watch is resumed before the ledger flush finishes.
          const settlePromise = Promise.all(decisionFlushes).then(() => {
            incompleteCircuitBreakWatches.delete(nextWatch.id)
            if (isTokenValid(token) && snapshotPendingKeysToRemove.size > 0) {
              try {
                removePendingKeys(snapshotPendingKeysToRemove, token)
              } catch (err) {
                if (err?.code !== 'ELOCKLOST' && err?.code !== 'bot/read-only' && isTokenValid(token)) {
                  rt.warn?.('ds-bot: failed to remove pending keys after pauseWatch: %s', err)
                }
              }
            }
          }, (err) => {
            if (err?.code !== 'ELOCKLOST' && err?.code !== 'bot/read-only' && isTokenValid(token)) {
              incompleteCircuitBreakWatches.add(nextWatch.id)
              for (const dKey of snapshotPendingKeysToRemove) {
                if (isExcluded(dKey)) continue
                try {
                  promotePendingToImmediate(dKey, { nowMs: Date.now(), token, mode: nextWatch.mode, target: nextWatch.target })
                } catch { /* Phase 2 also reconciles detached coalescing/deferred entries */ }
              }
              rt.warn?.('ds-bot: circuit-break ledger flush failed for %s: %s', nextWatch.id, err?.message ?? err)
              onRecoveryNeeded?.(token)
            }
          })
          trackCircuitBreakFlush(nextWatch.id, settlePromise)
        } else {
          incompleteCircuitBreakWatches.delete(nextWatch.id)
          if (snapshotPendingKeysToRemove.size > 0) {
            try {
              removePendingKeys(snapshotPendingKeysToRemove, token)
            } catch (err) {
              rt.warn?.('ds-bot: failed to remove pending keys after pauseWatch: %s', err)
            }
          }
        }
      }
    } else {
      try {
        clearPendingForWatch(nextWatch.id, { keepDeliveryKeys: effectiveKeepKeys, token })
      } catch (err) {
        rt.warn?.('ds-bot: failed to clear pending after pauseWatch: %s', err)
      }
    }
    onWatchChanged?.(nextWatch, 'paused')
    return { ...nextWatch }
  }

  function isClaimedForDelivery(watch, deliveryKey) {
    return Boolean(
      watch
      && watch.persistent === false
      && watch.status === 'claimed'
      && typeof deliveryKey === 'string'
      && deliveryKey !== ''
      && watch.claimedDeliveryKey === deliveryKey,
    )
  }

  function promotePendingToImmediate(deliveryKey, {
    nowMs = Date.now(),
    token,
    mode,
    target,
    folded,
    foldedDeliveryKeys,
    coalescedCount,
    removeKeys,
    fallbackEntry,
  } = {}) {
    if (!deliveryKey || !isTokenValid(token)) return false
    const idx = pendingDeliveries.findIndex(p => p.deliveryKey === deliveryKey)
    const keysToDrop = removeKeys && removeKeys.size > 0
      ? new Set([...removeKeys].filter(k => k && k !== deliveryKey))
      : null
    if (idx === -1) {
      if (!fallbackEntry) return false
      const base = keysToDrop
        ? pendingDeliveries.filter(p => !keysToDrop.has(p.deliveryKey))
        : pendingDeliveries
      const reupserted = {
        ...fallbackEntry,
        deliveryKey,
        kind: 'immediate',
        ...(fallbackEntry.mode === undefined && mode !== undefined ? { mode } : {}),
        ...(fallbackEntry.target === undefined && target !== undefined ? { target } : {}),
        ...(Array.isArray(folded) ? { folded: folded.slice() } : {}),
        ...(Array.isArray(foldedDeliveryKeys) ? { foldedDeliveryKeys: foldedDeliveryKeys.slice() } : {}),
        ...(Number.isInteger(coalescedCount) && coalescedCount >= 1 ? { coalescedCount } : {}),
        dueAt: nowMs,
        updatedAt: nowMs,
      }
      delete reupserted.coalesceKey
      const next = mergePendingEntry(base, reupserted)
      if (!savePendingDeliveries(token, next)) return false
      pendingDeliveries = next
      return true
    }
    const cur = pendingDeliveries[idx]
    if (
      cur.kind === 'immediate'
      && (!keysToDrop || keysToDrop.size === 0)
      && folded === undefined
      && foldedDeliveryKeys === undefined
      && coalescedCount === undefined
    ) {
      return false
    }
    const promoted = {
      ...cur,
      kind: 'immediate',
      ...(cur.mode === undefined && mode !== undefined ? { mode } : {}),
      ...(cur.target === undefined && target !== undefined ? { target } : {}),
      ...(Array.isArray(folded) ? { folded: folded.slice() } : {}),
      ...(Array.isArray(foldedDeliveryKeys) ? { foldedDeliveryKeys: foldedDeliveryKeys.slice() } : {}),
      ...(Number.isInteger(coalescedCount) && coalescedCount >= 1 ? { coalescedCount } : {}),
      dueAt: nowMs,
      updatedAt: nowMs,
    }
    delete promoted.coalesceKey
    const next = []
    for (let i = 0; i < pendingDeliveries.length; i += 1) {
      const p = pendingDeliveries[i]
      if (i === idx) {
        next.push(promoted)
      } else if (!keysToDrop || !keysToDrop.has(p.deliveryKey)) {
        next.push(p)
      }
    }
    if (!savePendingDeliveries(token, next)) return false
    pendingDeliveries = next
    return true
  }

  function claimOneShotWatch(id, deliveryKey, { nowMs = Date.now(), token: explicitToken } = {}) {
    const token = tryCaptureToken(explicitToken)
    if (token === undefined || (leaseFence && !token)) return undefined
    const idx = watches.findIndex(w => w.id === id)
    if (idx === -1) return undefined
    const watch = watches[idx]
    assertLeaseCurrent(token, 'events:claim-one-shot')
    const nextWatch = {
      ...watch,
      enabled: false,
      status: 'claimed',
      claimedDeliveryKey: deliveryKey,
      pauseReason: null,
      updatedAt: nowMs,
    }
    delete nextWatch.circuitBreakFromVersion
    const nextWatches = watches.slice()
    nextWatches[idx] = nextWatch
    // Promote ONLY the claimed deliveryKey to `immediate` before persisting `watches.json`
    // so crash recovery can always resume `deliveryKey` while a failed `saveWatches` NEVER
    // deletes competing pending/deferred/coalesced entries for this watch. Fail closed if
    // a non-immediate pending entry cannot be persisted as `immediate`.
    const claimPendingEntry = pendingDeliveries.find(p => p.deliveryKey === deliveryKey)
    if (claimPendingEntry && claimPendingEntry.kind !== 'immediate') {
      if (!promotePendingToImmediate(deliveryKey, { nowMs, token })) return undefined
    }
    if (!saveWatches(token, nextWatches)) return undefined
    watches = nextWatches
    claimedOneShot.set(nextWatch.id, deliveryKey)
    try {
      clearPendingForWatch(nextWatch.id, { keepDeliveryKey: deliveryKey, promoteKeptToImmediate: true, nowMs, token })
    } catch (err) {
      if (err?.code !== 'ELOCKLOST' && err?.code !== 'bot/read-only' && isTokenValid(token)) {
        rt.warn?.('ds-bot: failed to prune competing pending entries after claimOneShotWatch: %s', err)
      }
    }
    onWatchChanged?.(nextWatch, 'claimed')
    return { ...nextWatch }
  }

  function completeWatch(id, { nowMs = Date.now(), keepDeliveryKey, token: explicitToken } = {}) {
    const token = tryCaptureToken(explicitToken)
    if (token === undefined || (leaseFence && !token)) return undefined
    const idx = watches.findIndex(w => w.id === id)
    if (idx === -1) return undefined
    const watch = watches[idx]
    const nextWatch = {
      ...watch,
      enabled: false,
      status: 'completed',
      pauseReason: null,
      version: (watch.version ?? 1) + 1,
      updatedAt: nowMs,
    }
    delete nextWatch.claimedDeliveryKey
    delete nextWatch.circuitBreakFromVersion
    const nextWatches = watches.slice()
    nextWatches[idx] = nextWatch
    // Persist terminal watch state BEFORE mutating memory or pruning pending so a crash or
    // write error never leaves a claimed watch diverged from disk or without pending recovery.
    if (!saveWatches(token, nextWatches)) return undefined
    watches = nextWatches
    claimedOneShot.delete(nextWatch.id)
    try {
      clearPendingForWatch(nextWatch.id, { keepDeliveryKey, token })
    } catch (err) {
      rt.warn?.('ds-bot: failed to clear pending after completeWatch: %s', err)
    }
    onWatchChanged?.(nextWatch, 'completed')
    return { ...nextWatch }
  }

  function finalizeClaimedOneShotIfMatches(watchId, deliveryKey, { nowMs = Date.now(), keepDeliveryKey, token } = {}) {
    const live = watches.find(w => w.id === watchId)
    if (isClaimedForDelivery(live, deliveryKey)) {
      completeWatch(live.id, { nowMs, keepDeliveryKey, token })
    }
  }

  function recordWatchCheck(id, { nowMs = Date.now(), lastError, expectedVersion, token: explicitToken } = {}) {
    const token = tryCaptureToken(explicitToken)
    if (token === undefined || (leaseFence && !token)) return undefined
    const idx = watches.findIndex(w => w.id === id)
    if (idx === -1) return undefined
    const watch = watches[idx]
    if (expectedVersion !== undefined && expectedVersion !== null && watch.version !== expectedVersion) return undefined
    const nextWatch = {
      ...watch,
      lastCheckedAt: nowMs,
      ...(lastError !== undefined ? { lastError: lastError ? String(lastError).slice(0, 300) : null } : {}),
      updatedAt: nowMs,
    }
    const nextWatches = watches.slice()
    nextWatches[idx] = nextWatch
    if (!saveWatches(token, nextWatches)) return undefined
    watches = nextWatches
    return { ...nextWatch }
  }

  function recordWatchHit(id, { nowMs = Date.now(), token: explicitToken } = {}) {
    const token = tryCaptureToken(explicitToken)
    if (token === undefined || (leaseFence && !token)) return undefined
    const idx = watches.findIndex(w => w.id === id)
    if (idx === -1) return undefined
    const watch = watches[idx]
    const nextWatch = {
      ...watch,
      hitCount: (watch.hitCount ?? 0) + 1,
      lastEventAt: nowMs,
      lastError: null,
      updatedAt: nowMs,
    }
    const nextWatches = watches.slice()
    nextWatches[idx] = nextWatch
    if (!saveWatches(token, nextWatches)) return undefined
    watches = nextWatches
    return { ...nextWatch }
  }

  function changeAsides(change, { token: explicitToken } = {}) {
    const token = tryCaptureToken(explicitToken)
    if (token === undefined || (leaseFence && !token)) return false
    let changed = false
    const nextWatches = watches.map((watch) => {
      const aside = change(watch)
      if (aside === watch.aside) return watch
      changed = true
      if (aside === undefined) {
        const next = { ...watch }
        delete next.aside
        return next
      }
      return { ...watch, aside }
    })
    if (!changed) return true
    if (!saveWatches(token, nextWatches)) return false
    watches = nextWatches
    return true
  }

  // Which watches hold back the event of a plan. They list it once the event is in the ledger. What
  // they list about something that reaches the same target in another way goes when it is there
  // (`asideTold`).
  const quietFor = new WeakMap()
  function setAside(event, plan, { token } = {}) {
    const quiet = quietFor.get(plan)
    if (quiet === undefined) return
    quietFor.delete(plan)
    const reached = new Set(plan.filter(entry => entry.mode !== 'notify').map(entry => entry.targetKey))
    try {
      changeAsides((watch) => {
        if (quiet.has(watch.id)) return putAside(watch.aside, event, maxAsidePerWatch())
        return reached.has(targetKey(watch.target)) ? comesWith(watch.aside, event) : watch.aside
      }, { token })
    } catch (error) {
      rt.warn?.('ds-bot: what the watches of %s set aside was not saved: %s', event.source?.name || event.source?.id, error?.message ?? error)
    }
  }

  function recordAside(watchId, event, { token, throwOnError = false } = {}) {
    if (!watchId || !event) return false
    const run = () => changeAsides((watch) => {
      if (watch.id !== watchId) return watch.aside
      if (!canWatchReceiveEvent(rt, watch, event).allowed) return watch.aside
      return putAside(watch.aside, event, maxAsidePerWatch())
    }, { token })
    if (throwOnError) {
      if (!isTokenValid(token)) {
        throw Object.assign(new Error('ds-bot lost the state lock (events:recordAside)'), { code: 'ELOCKLOST' })
      }
      const ok = run()
      if (!ok) {
        throw Object.assign(new Error('ds-bot lost the state lock (events:recordAside)'), { code: 'ELOCKLOST' })
      }
      return true
    }
    try {
      return run()
    } catch (error) {
      rt.warn?.('ds-bot: what the watch %s set aside was not saved: %s', watchId, error?.message ?? error)
      return false
    }
  }

  // `shown`: what the watch had set aside when the message that told of it was written. `event`: what
  // that message was about, and `key` whom it went to. It is out by now, so a failure here is no
  // failure of it: at worst the titles are told once more.
  function asideTold(id, shown, { event, key, token } = {}) {
    try {
      changeAsides((watch) => {
        const aside = watch.id === id && shown !== undefined ? sinceTold(watch.aside, shown) : watch.aside
        return event !== undefined && targetKey(watch.target) === key ? withoutEvent(aside, event) : aside
      }, { token })
    } catch (error) {
      rt.warn?.('ds-bot: what the watch %s set aside was told, but that was not saved: %s', id, error?.message ?? error)
    }
  }

  function clearPendingForWatch(id, {
    keepDeliveryKey,
    keepDeliveryKeys,
    promoteKeptToImmediate = false,
    preserveAccepted = true,
    nowMs = Date.now(),
    token,
  } = {}) {
    if (!isTokenValid(token)) return false
    const isKeptKey = (dKey) => Boolean(
      dKey && (
        (keepDeliveryKey && dKey === keepDeliveryKey)
        || (keepDeliveryKeys && keepDeliveryKeys.has(dKey))
        || inFlightDeliveries.has(dKey)
        || flushingCoalescedKeys.has(dKey)
      ),
    )
    const keptAcceptedKeys = new Set()
    let changed = false
    const next = []
    for (const item of pendingDeliveries) {
      if (item.watchId !== id) {
        next.push(item)
        continue
      }
      const hasAccepted = preserveAccepted && hasDeliveryAttemptOrReceipt(item)
      const hasUnsettledCbDlq = preserveAccepted && (
        (hasBoundCircuitBreakDlq(item.deliveryKey) && !eventLedger.hasTerminalDecision?.(item.deliveryKey, {
          eventId: item.eventId,
          watchId: item.watchId,
          targetKey: item.targetKey,
          privateBotId: item.privateBotId ?? undefined,
          nowMs,
        }))
        || (Array.isArray(item.folded) && item.folded.some(prevItem => (
          prevItem?.eventId
          && prevItem?.deliveryKey
          && hasBoundCircuitBreakDlq(prevItem.deliveryKey)
          && !eventLedger.hasTerminalDecision?.(prevItem.deliveryKey, {
            eventId: prevItem.eventId,
            watchId: item.watchId,
            targetKey: item.targetKey,
            privateBotId: prevItem.privateBotId ?? undefined,
            nowMs,
            includeFolded: false,
          })
        )))
      )
      if (isKeptKey(item.deliveryKey) || hasAccepted || hasUnsettledCbDlq) {
        if (hasAccepted || hasUnsettledCbDlq) keptAcceptedKeys.add(item.deliveryKey)
        if ((promoteKeptToImmediate || hasAccepted || hasUnsettledCbDlq) && item.kind !== 'immediate') {
          const promoted = { ...item, kind: 'immediate', dueAt: nowMs, updatedAt: nowMs }
          delete promoted.coalesceKey
          next.push(promoted)
          changed = true
        } else {
          next.push(item)
        }
      } else {
        changed = true
      }
    }
    if (changed) {
      if (!savePendingDeliveries(token, next)) return false
      pendingDeliveries = next
    }
    const existingDeferred = deferredQueue.get(id)
    if (Array.isArray(existingDeferred) && existingDeferred.length > 0) {
      const keptDeferred = existingDeferred.filter(item => isKeptKey(item?.deliveryKey) && !keptAcceptedKeys.has(item?.deliveryKey))
      if (keptDeferred.length > 0 && !promoteKeptToImmediate) deferredQueue.set(id, keptDeferred)
      else deferredQueue.delete(id)
    } else {
      deferredQueue.delete(id)
    }
    for (const [key, entry] of coalesceMap.entries()) {
      if (entry.watchId === id && (promoteKeptToImmediate || keptAcceptedKeys.has(entry.deliveryKey) || !isKeptKey(entry.deliveryKey))) {
        clearTimeout(entry.timer)
        coalesceMap.delete(key)
      }
    }
    for (const [dKey, entry] of coalesceRetryMap.entries()) {
      if (entry.watchId === id && !keptAcceptedKeys.has(dKey) && (promoteKeptToImmediate || !isKeptKey(dKey))) {
        clearTimeout(entry.timer)
        coalesceRetryMap.delete(dKey)
      }
    }
    return true
  }

  function deleteWatch(id, { isUser = true, callerBotId, token: explicitToken } = {}) {
    const token = captureToken(explicitToken)
    const idx = watches.findIndex(w => w.id === id)
    if (idx === -1) throw invalid(`Unknown watch "${id}"`)
    const watch = watches[idx]
    if (!isUser && watch.createdBy !== callerBotId) {
      throw forbidden('You can only remove watches that you created')
    }
    const nextWatches = watches.filter((_, i) => i !== idx)
    if (!saveWatches(token, nextWatches)) {
      throw Object.assign(new Error('ds-bot lost the state lock (events:deleteWatch)'), { code: 'ELOCKLOST' })
    }
    watches = nextWatches
    if (hourHits.delete(id)) {
      try { saveRateHits(token) } catch (err) { rt.warn?.('ds-bot: failed to save rate hits after deleteWatch: %s', err) }
    }
    claimedOneShot.delete(id)
    try { clearPendingForWatch(id, { token }) } catch (err) { rt.warn?.('ds-bot: failed to clear pending after deleteWatch: %s', err) }
    onWatchChanged?.(watch, 'deleted')
    return { ok: true, id }
  }

  function handleTargetRemoved(kind, id, { token: explicitToken } = {}) {
    const token = tryCaptureToken(explicitToken)
    if (token === undefined || (leaseFence && !token)) return
    let changed = false
    const disabledIds = []
    const now = Date.now()
    const nextWatches = watches.map((w) => {
      const targetGone = (kind === 'bot' && w.target?.kind === 'bot' && w.target.botId === id)
        || (kind === 'room' && w.target?.kind === 'room' && w.target.roomId === id)
      const sourceGone = (kind === 'bot' && (w.kind === 'session' || w.kind === 'watchdog') && w.config?.botId === id)
        || (kind === 'room' && w.kind === 'room' && w.config?.roomId === id)
      const creatorGone = kind === 'bot' && w.createdBy === id
      if ((targetGone || sourceGone || creatorGone) && (w.enabled || w.status === 'claimed')) {
        changed = true
        disabledIds.push(w.id)
        const next = {
          ...w,
          enabled: false,
          status: 'disabled',
          pauseReason: `${kind}_deleted`,
          version: (w.version ?? 1) + 1,
          updatedAt: now,
        }
        delete next.claimedDeliveryKey
        delete next.circuitBreakFromVersion
        return next
      }
      return w
    })
    if (changed) {
      if (!saveWatches(token, nextWatches)) return
      watches = nextWatches
      for (const wid of disabledIds) {
        claimedOneShot.delete(wid)
        try { clearPendingForWatch(wid, { token }) } catch (err) { rt.warn?.('ds-bot: failed to clear pending after handleTargetRemoved: %s', err) }
      }
      onWatchChanged?.(null, 'pruned')
    }
    if ((kind === 'bot' || kind === 'room') && contextQueue.length > 0) {
      const removedKey = `${kind}:${id}`
      const nextQueue = []
      const removedItems = []
      for (const item of contextQueue) {
        if (item?.targetKey === removedKey) removedItems.push(item)
        else nextQueue.push(item)
      }
      if (removedItems.length > 0) {
        try {
          if (saveContextQueue(token, { items: nextQueue, consumedKeys: contextConsumedKeys })) {
            contextQueue = nextQueue
            for (const item of removedItems) {
              const claims = item?.claims && typeof item.claims === 'object' ? Object.entries(item.claims) : []
              for (const [sid, claim] of claims) {
                untrackContextFlight(sid, contextClaimFlightKey(item.id, sid, claim?.claimId))
              }
            }
          }
        } catch (err) {
          rt.warn?.('ds-bot: failed to purge context queue for removed %s %s: %s', kind, id, err)
        }
      }
    }
    let alertsChanged = false
    const nextAlerts = notifyAlerts.filter((item) => {
      const gone = (kind === 'bot' && item.botId === id && item.roomId === undefined)
        || (kind === 'room' && item.roomId === id)
      if (gone) alertsChanged = true
      return !gone
    })
    if (alertsChanged && saveNotifyAlerts(token, { items: nextAlerts, receivedKeys: notifyReceivedKeys })) {
      notifyAlerts = nextAlerts
      rt.inboxChanged?.()
    }
  }

  // Legacy subscription wrappers for full backward compatibility (e.g. external-api.test.js)
  function watchToLegacySub(w) {
    return {
      id: w.id,
      name: w.name,
      enabled: w.enabled,
      target: w.target,
      mode: w.mode === 'wake' ? 'drive' : w.mode,
      speculative: Boolean(w.config?.speculative),
      match: w.config?.match ?? {},
      fastPath: fastPathOf(w),
      mandate: w.config?.mandate ?? { scope: '', createdBy: w.createdBy },
      status: w.status,
      pauseReason: w.pauseReason,
      pausedReason: w.pauseReason,
      lastError: w.lastError,
      createdAt: w.createdAt,
      updatedAt: w.updatedAt,
    }
  }

  function listSubscriptions({ callerBotId, isUser = true } = {}) {
    return listWatches({ isUser, callerBotId, kind: 'push' }).map(watchToLegacySub)
  }

  function saveSubscription(input, opts = {}) {
    const saved = saveWatch({
      ...input,
      kind: 'push',
      mode: input?.mode === 'drive' ? 'wake' : (input?.mode ?? 'wake'),
    }, opts)
    return watchToLegacySub(saved)
  }

  function deleteSubscription(id, opts = {}) {
    deleteWatch(id, opts)
    return true
  }

  function resetRateLimit(watchId, { token: explicitToken } = {}) {
    if (!hourHits.delete(watchId)) return
    const token = tryCaptureToken(explicitToken)
    if (token !== undefined && (!leaseFence || token) && isTokenValid(token)) {
      saveRateHits(token)
    }
  }

  function listDeadLetters({ limit = 50, offset = 0, nowMs = Date.now() } = {}) {
    reloadIfReadOnly()
    const { next } = pruneExpiredDeadLetters(deadLetters, nowMs)
    const start = Math.max(0, Math.floor(Number(offset) || 0))
    const cap = Math.max(1, Math.min(DEAD_LETTERS_LIST_MAX, Number(limit) || 50))
    return next.slice(start, start + cap)
  }

  // --- Silent context queue (`mode: 'context'` -> injected on `agent/pre-step`) ---
  const contextIdempotencyKey = (item, sessionId) =>
    `ctx:${(typeof item?.deliveryKey === 'string' && item.deliveryKey !== '') ? item.deliveryKey : (item?.id ?? 'item')}:${sessionId}`

  const contextClaimFlightKey = (itemId, sessionId, claimId) => `${itemId}\u0000${sessionId}\u0000${claimId ?? ''}`

  function trackHandedOffContextFlight(sessionId, flightKey) {
    if (!sessionId || !flightKey) return
    activeInFlightContextClaims.add(flightKey)
    let set = handedOffContextFlightsBySession.get(sessionId)
    if (!set) {
      set = new Set()
      handedOffContextFlightsBySession.set(sessionId, set)
    }
    set.add(flightKey)
  }

  function untrackContextFlight(sessionId, flightKey) {
    if (!flightKey) return
    activeInFlightContextClaims.delete(flightKey)
    if (sessionId) {
      const set = handedOffContextFlightsBySession.get(sessionId)
      if (set) {
        set.delete(flightKey)
        if (set.size === 0) handedOffContextFlightsBySession.delete(sessionId)
      }
    }
  }

  // Clears handed-off in-flight guards for `sessionId` (and, when `sessionId` is a Bot's
  // live session, for any retired prior part sessions of the same Bot) so uncommitted
  // claims from an aborted pre-step become immediately reconcilable while concurrent live
  // pre-steps on other sessions remain shielded from background reconciliation.
  function clearHandedOffContextFlightsForSession(sessionId) {
    if (!sessionId) return 0
    const sidsToClear = [sessionId]
    const { tKey } = resolveSessionContextTarget(sessionId)
    if (typeof tKey === 'string' && tKey.startsWith('bot:')) {
      const botId = tKey.slice(4)
      const liveChatSid = rt.chatOf?.(botId)
      if (!liveChatSid || liveChatSid === sessionId) {
        for (const sid of handedOffContextFlightsBySession.keys()) {
          if (sid === sessionId) continue
          if (rt.chatOwners?.get?.(sid) === botId) continue
          const hasBotItemClaim = contextQueue.some(item => item?.targetKey === tKey && item?.claims?.[sid] !== undefined)
          if (hasBotItemClaim) sidsToClear.push(sid)
        }
      }
    }
    let cleared = 0
    for (const sid of sidsToClear) {
      const set = handedOffContextFlightsBySession.get(sid)
      if (!set) continue
      handedOffContextFlightsBySession.delete(sid)
      for (const fk of set) {
        if (activeInFlightContextClaims.delete(fk)) cleared += 1
      }
    }
    return cleared
  }

  function liveRoomMemberSessions(room) {
    if (!room || typeof room !== 'object') return []
    const sessions = room.sessions && typeof room.sessions === 'object' ? room.sessions : {}
    if (Array.isArray(room.members)) {
      return [...new Set(room.members.map(bid => sessions[bid]).filter(Boolean))]
    }
    return [...new Set(Object.values(sessions).filter(Boolean))]
  }

  function resolveSessionContextTarget(sessionId) {
    if (!sessionId) return { tKey: null, isRoomSession: false }
    const chatOwnerBotId = rt.chatOwners?.get(sessionId)
    if (chatOwnerBotId !== undefined) return { tKey: `bot:${chatOwnerBotId}`, isRoomSession: false }
    const groupOwner = rt.groupOwners?.get(sessionId)
    if (groupOwner !== undefined) {
      const room = rt.roomOf?.(groupOwner.roomId)
      if (!room) return { tKey: null, isRoomSession: false }
      if (Array.isArray(room.members) && !room.members.includes(groupOwner.botId)) {
        return { tKey: null, isRoomSession: false }
      }
      if (room.sessions && typeof room.sessions === 'object' && room.sessions[groupOwner.botId] && room.sessions[groupOwner.botId] !== sessionId) {
        return { tKey: null, isRoomSession: false }
      }
      return { tKey: `room:${groupOwner.roomId}`, isRoomSession: false }
    }
    // Never claim `room:<id>` context items on the synthetic room coordinator session
    // (`rt.roomOf(sessionId)`): it only runs `group_relay`, not a member LLM turn, and
    // claiming there would both leak into the group transcript and drop context before
    // member Bot sessions (`rt.groupOwners`) consume it silently.
    return { tKey: null, isRoomSession: false }
  }

  function isRoomContextComplete(tKey, seenList, { isRoomSession = false, openClaimsCount = 0 } = {}) {
    if (openClaimsCount > 0) return false
    if (isRoomSession) return true
    const targetRoom = rt.roomOf?.(tKey.slice(5))
    const memberSessions = liveRoomMemberSessions(targetRoom)
    return memberSessions.length > 0 && memberSessions.every(sid => seenList.includes(sid))
  }

  function isContextItemPendingForTarget(item) {
    if (!item || typeof item !== 'object') return false
    const claims = item.claims && typeof item.claims === 'object' ? item.claims : {}
    if (typeof item.targetKey === 'string' && item.targetKey.startsWith('bot:')) {
      return !Object.values(claims).some(c => c && c.state === 'handed_off')
    }
    if (typeof item.targetKey === 'string' && item.targetKey.startsWith('room:')) {
      const seen = new Set(Array.isArray(item.consumedBy) ? item.consumedBy : [])
      for (const [sid, claim] of Object.entries(claims)) {
        if (claim?.state === 'handed_off') seen.add(sid)
      }
      const targetRoom = rt.roomOf?.(item.targetKey.slice(5))
      const memberSessions = liveRoomMemberSessions(targetRoom)
      if (memberSessions.length > 0 && memberSessions.every(sid => seen.has(sid))) return false
      return true
    }
    return true
  }

  // Reconcile room context entries against live room membership: if the room was deleted or
  // every remaining live member has already consumed an entry (and no claims are open),
  // prune it and remember its deliveryKey as consumed so stale room entries never block capacity.
  function pruneCompletedRoomContextEntries({ token, targetKeyFilter } = {}) {
    if (contextQueue.length === 0) return 0
    const nextQueue = []
    const nextConsumedKeys = new Set(contextConsumedKeys)
    let pruned = 0
    for (const item of contextQueue) {
      if (!item || typeof item.targetKey !== 'string' || !item.targetKey.startsWith('room:')) {
        nextQueue.push(item)
        continue
      }
      if (targetKeyFilter && item.targetKey !== targetKeyFilter) {
        nextQueue.push(item)
        continue
      }
      const claims = item.claims && typeof item.claims === 'object' && !Array.isArray(item.claims) ? item.claims : {}
      if (Object.keys(claims).length > 0) {
        nextQueue.push(item)
        continue
      }
      const targetRoom = rt.roomOf?.(item.targetKey.slice(5))
      const seen = Array.isArray(item.consumedBy) ? item.consumedBy : []
      const memberSessions = liveRoomMemberSessions(targetRoom)
      const done = !targetRoom || (memberSessions.length > 0 && memberSessions.every(sid => seen.includes(sid)))
      if (done) {
        if (item.deliveryKey) rememberBoundedKey(nextConsumedKeys, item.deliveryKey)
        pruned += 1
      } else {
        nextQueue.push(item)
      }
    }
    if (pruned > 0) {
      if (token === undefined || (leaseFence && !token) || !isTokenValid(token)) return 0
      if (!saveContextQueue(token, { items: nextQueue, consumedKeys: nextConsumedKeys })) return 0
      contextQueue = nextQueue
      contextConsumedKeys = nextConsumedKeys
    }
    return pruned
  }

  function enqueueContext(event, watch, envelope, sourceMeta, { privateBotId, nowMs = Date.now(), deliveryKey, token } = {}) {
    pruneCompletedRoomContextEntries({ token })
    if (deliveryKey) {
      const existingEntry = contextQueue.find(item => item.deliveryKey === deliveryKey)
      if (existingEntry || contextConsumedKeys.has(deliveryKey)) {
        return {
          entry: existingEntry ?? null,
          deduplicated: true,
          overflow: false,
        }
      }
    }
    const tKey = targetKey(watch.target)
    const perTargetCap = maxContextPerTarget()
    const totalCap = maxContextTotal()
    const sameTargetCount = contextQueue.reduce((n, item) => n + (item.targetKey === tKey ? 1 : 0), 0)
    // Fail closed at capacity instead of silently evicting unconsumed context items:
    // caller pauses the Watch, writes DLQ, and surfaces an alert so no event is ever silently lost.
    if (sameTargetCount >= perTargetCap) {
      return {
        entry: null,
        deduplicated: false,
        overflow: true,
        reason: `Context queue for ${tKey} is full (${sameTargetCount}/${perTargetCap} pending items); event saved to dead-letter queue`,
      }
    }
    if (contextQueue.length >= totalCap) {
      return {
        entry: null,
        deduplicated: false,
        overflow: true,
        reason: `Global context queue is full (${contextQueue.length}/${totalCap} pending items); event saved to dead-letter queue`,
      }
    }
    const entry = {
      id: newCtxId(),
      ...(deliveryKey ? { deliveryKey } : {}),
      targetKey: tKey,
      watchId: watch.id,
      eventId: event.id,
      trust: sourceMeta.trust,
      text: envelope.text,
      files: envelope.files ?? [],
      sourceMeta: { ...sourceMeta, silent: true },
      privateBotId: privateBotId ?? null,
      consumedBy: [],
      claims: {},
      createdAt: nowMs,
    }
    // Transactionally stage, persist to disk, and only then publish contextQueue to memory
    // so a transient disk write failure never poisons in-memory dedupe (`checkTargetAlreadyAccepted`).
    const nextQueue = [...contextQueue, entry]
    if (!saveContextQueue(token, { items: nextQueue, consumedKeys: contextConsumedKeys })) {
      throw Object.assign(new Error(rt.readOnly?.() || 'Context queue write rejected (host not writable)'), {
        code: rt.readOnly?.() !== undefined ? 'bot/read-only' : 'ELOCKLOST',
      })
    }
    contextQueue = nextQueue
    return { entry, deduplicated: false, overflow: false }
  }

  function recordDeadLetter(event, watch, { privateBotId, deliveryKey, reason, pauseReason, nowMs = Date.now(), token: explicitToken } = {}) {
    const token = captureToken(explicitToken)
    const targetPrivate = isTargetPrivate(watch?.target)
    const decisionPrivateBotId = privateBotId ?? (targetPrivate ? watch.target.botId : undefined)
    const dKey = deliveryKey || deliveryKeyOf(event.id, watch.id, targetKey(watch.target))
    const matchSnap = snapshotWatchMatch(watch)
    const dlqEntry = {
      id: newDlqId(),
      deliveryKey: dKey,
      eventId: event.id,
      watchId: watch.id,
      watchKind: watch.kind,
      createdBy: watch.createdBy ?? 'user',
      subId: watch.id,
      subName: watch.name || '',
      watchName: watch.name || '',
      target: watch.target,
      mode: watch.mode,
      privateBotId: decisionPrivateBotId ?? null,
      eventPrivateBotId: event?.privateBotId ?? null,
      ...(matchSnap ? { match: matchSnap } : {}),
      ...(watch?.config?.mandate && typeof watch.config.mandate === 'object'
        ? { mandate: { ...watch.config.mandate } }
        : {}),
      ...(watch?.config?.speculative === true || watch?.speculative === true
        ? { speculative: true }
        : {}),
      summary: event.summary,
      reason: String(reason ?? pauseReason ?? 'paused').slice(0, 300),
      ...(pauseReason ? { pauseReason } : {}),
      time: nowMs,
    }
    const { results } = persistDeadLetters([dlqEntry], token, { nowMs })
    return results[0]?.entry ?? dlqEntry
  }

  // Phase 1 of two-phase context injection (before `await next()` in `agent/pre-step`):
  // durably records a per-session staged claim WITHOUT deleting the item or mutating `consumedBy`.
  // A crash during `await next()` leaves the item intact on disk for restart recovery.
  // Transactionally stages a next queue snapshot and publishes to memory ONLY after
  // `saveContextQueue` succeeds so a disk error or lease loss never leaves a phantom claim.
  function claimContextForSession(sessionId, { nowMs = Date.now(), token: explicitToken } = {}) {
    if (!sessionId || contextQueue.length === 0) {
      return { claimId: null, sessionId: sessionId ?? null, items: [] }
    }
    reloadIfReadOnly()
    const token = tryCaptureToken(explicitToken)
    const { tKey } = resolveSessionContextTarget(sessionId)
    if (!tKey) return { claimId: null, sessionId, items: [] }

    const batchClaimId = newCtxClaimId()
    const nextQueue = []
    const staged = []
    const addedFlightEntries = []
    let mutated = false

    for (const item of contextQueue) {
      if (item.targetKey !== tKey) {
        nextQueue.push(item)
        continue
      }
      const claims = (item.claims && typeof item.claims === 'object' && !Array.isArray(item.claims))
        ? { ...item.claims }
        : {}
      if (tKey.startsWith('bot:')) {
        if (Object.keys(claims).length > 0) {
          nextQueue.push(item)
          continue
        }
      } else {
        const seen = Array.isArray(item.consumedBy) ? item.consumedBy : []
        if (seen.includes(sessionId) || claims[sessionId] !== undefined) {
          nextQueue.push(item)
          continue
        }
      }
      const itemClaimId = newCtxClaimId()
      const idempotencyKey = contextIdempotencyKey(item, sessionId)
      claims[sessionId] = { claimId: itemClaimId, batchClaimId, state: 'staged', idempotencyKey, at: nowMs }
      const nextItem = { ...item, claims }
      nextQueue.push(nextItem)
      addedFlightEntries.push({ itemId: item.id, flightKey: contextClaimFlightKey(item.id, sessionId, itemClaimId) })
      staged.push({ ...nextItem, claimId: itemClaimId, batchClaimId, idempotencyKey })
      mutated = true
    }

    if (!mutated || token === undefined || (leaseFence && !token)) {
      return { claimId: null, sessionId, items: [] }
    }
    const saved = saveContextQueue(token, { items: nextQueue, consumedKeys: contextConsumedKeys })
    if (saved !== true) {
      return { claimId: null, sessionId, items: [] }
    }
    contextQueue = nextQueue
    const batchMap = new Map()
    for (const { itemId, flightKey } of addedFlightEntries) {
      activeInFlightContextClaims.add(flightKey)
      batchMap.set(itemId, flightKey)
    }
    if (batchMap.size > 0) stagedContextFlightsByBatch.set(batchClaimId, batchMap)
    return { claimId: batchClaimId, sessionId, items: staged }
  }

  // Phase 2a (after `await next()` succeeds in `agent/pre-step`, before returning injected
  // messages to DSH): transitions this session's claim to `handed_off` on disk while still
  // retaining the item until DSH confirms persistence via `session/event` or restart log check.
  function markContextHandedOff(sessionId, claimId, itemIds, { nowMs = Date.now(), token: explicitToken, confirmedIds } = {}) {
    if (!sessionId || !claimId || !Array.isArray(itemIds) || itemIds.length === 0) return false
    const token = tryCaptureToken(explicitToken)
    if (token === undefined || (leaseFence && !token)) return false
    const idSet = new Set(itemIds.filter(id => typeof id === 'string' && id !== ''))
    if (idSet.size === 0) return false
    const stagedBatch = stagedContextFlightsByBatch.get(claimId)
    const pendingBatchDeletes = []
    const nextQueue = []
    const unmatchedFlightKeys = []
    const matchedFlightKeys = []
    const matchedIds = []
    const seenIds = new Set()
    let mutated = false
    for (const item of contextQueue) {
      if (!idSet.has(item.id)) {
        nextQueue.push(item)
        continue
      }
      seenIds.add(item.id)
      const existing = item.claims?.[sessionId]
      const claimMatches = Boolean(existing && (existing.claimId === claimId || existing.batchClaimId === claimId))
      if (claimMatches && (existing.state === 'staged' || existing.state === 'handed_off')) {
        matchedIds.push(item.id)
        if (existing.state === 'staged') {
          nextQueue.push({
            ...item,
            claims: {
              ...item.claims,
              [sessionId]: { ...existing, state: 'handed_off', handedOffAt: nowMs },
            },
          })
          mutated = true
        } else {
          nextQueue.push(item)
        }
        if (stagedBatch?.has(item.id)) pendingBatchDeletes.push(item.id)
        matchedFlightKeys.push(contextClaimFlightKey(item.id, sessionId, existing.claimId))
      } else {
        nextQueue.push(item)
        // NEVER untrack `existing.claimId` when `!claimMatches`: it belongs to a different
        // active claim on this session. Only untrack this caller's own staged/direct claimId key.
        const ownBatchFk = stagedBatch?.get(item.id) ?? null
        if (ownBatchFk) {
          unmatchedFlightKeys.push(ownBatchFk)
          pendingBatchDeletes.push(item.id)
        }
        unmatchedFlightKeys.push(contextClaimFlightKey(item.id, sessionId, claimId))
      }
    }
    for (const id of idSet) {
      if (seenIds.has(id)) continue
      const ownBatchFk = stagedBatch?.get(id) ?? null
      if (ownBatchFk) {
        unmatchedFlightKeys.push(ownBatchFk)
        pendingBatchDeletes.push(id)
      }
      unmatchedFlightKeys.push(contextClaimFlightKey(id, sessionId, claimId))
    }
    const flushBatchDeletes = () => {
      if (!stagedBatch) return
      for (const id of pendingBatchDeletes) stagedBatch.delete(id)
      if (stagedBatch.size === 0) stagedContextFlightsByBatch.delete(claimId)
    }
    if (matchedIds.length === 0) {
      flushBatchDeletes()
      for (const fk of unmatchedFlightKeys) untrackContextFlight(sessionId, fk)
      return false
    }
    if (mutated) {
      let saved = false
      try {
        saved = saveContextQueue(token, { items: nextQueue, consumedKeys: contextConsumedKeys }) === true
      } catch {
        return false
      }
      if (!saved) return false
      contextQueue = nextQueue
    }
    flushBatchDeletes()
    for (const fk of unmatchedFlightKeys) untrackContextFlight(sessionId, fk)
    // Keep matched handed-off claims tracked in `activeInFlightContextClaims` until DSH
    // commits `user/message` (`confirmContextDelivery`), rolls back (`releaseContextClaim`),
    // or a session-scoped terminal/next-pre-step hook clears this session's handed-off flights.
    for (const fk of matchedFlightKeys) trackHandedOffContextFlight(sessionId, fk)
    if (confirmedIds instanceof Set) {
      for (const id of matchedIds) confirmedIds.add(id)
    } else if (Array.isArray(confirmedIds)) {
      confirmedIds.push(...matchedIds)
    }
    return true
  }

  // Per-session rollback on `agent/pre-step` reject / abort / error or cold-restart release:
  // removes ONLY `sessionId`'s claim (preserving other room members' claims and `consumedBy`).
  function releaseContextClaim(sessionId, claimId, itemIds, { token: explicitToken } = {}) {
    if (!sessionId) return false
    const token = tryCaptureToken(explicitToken)
    const idSet = Array.isArray(itemIds) && itemIds.length > 0 ? new Set(itemIds) : null
    const nextQueue = []
    const flightKeysToDelete = []
    let mutated = false
    for (const item of contextQueue) {
      if (idSet && !idSet.has(item.id)) {
        nextQueue.push(item)
        continue
      }
      const existing = item.claims?.[sessionId]
      if (!existing) {
        nextQueue.push(item)
        continue
      }
      if (claimId && existing.claimId !== claimId && existing.batchClaimId !== claimId) {
        nextQueue.push(item)
        continue
      }
      const nextClaims = { ...item.claims }
      delete nextClaims[sessionId]
      nextQueue.push({ ...item, claims: nextClaims })
      if (existing.batchClaimId) {
        const batchMap = stagedContextFlightsByBatch.get(existing.batchClaimId)
        if (batchMap) {
          batchMap.delete(item.id)
          if (batchMap.size === 0) stagedContextFlightsByBatch.delete(existing.batchClaimId)
        }
      }
      flightKeysToDelete.push(contextClaimFlightKey(item.id, sessionId, existing.claimId))
      mutated = true
    }
    if (!mutated) {
      if (claimId) {
        const batchMap = stagedContextFlightsByBatch.get(claimId)
        if (batchMap) {
          for (const [id, fk] of batchMap.entries()) {
            if (!idSet || idSet.has(id)) {
              untrackContextFlight(sessionId, fk)
              batchMap.delete(id)
            }
          }
          if (batchMap.size === 0) stagedContextFlightsByBatch.delete(claimId)
        }
      }
      return false
    }
    // Clear in-flight tracking before disk write so a transient rollback write error
    // does not shield the still-persisted claim from later reconciliation recovery.
    for (const fk of flightKeysToDelete) untrackContextFlight(sessionId, fk)
    if (token === undefined || (leaseFence && !token)) return false
    const saved = saveContextQueue(token, { items: nextQueue, consumedKeys: contextConsumedKeys })
    if (saved !== true) return false
    contextQueue = nextQueue
    return true
  }

  // Phase 2b (on DSH `session/event` `user/message` commit, or cold-restart session-log verification):
  // finalizes removal for Bot items, or moves `sessionId` from `claims` into `consumedBy` for Room items.
  function confirmContextDelivery(sessionId, { contextId, claimId, deliveryKey, idempotencyKey } = {}, { token: explicitToken } = {}) {
    if (!sessionId || contextQueue.length === 0) return false
    const token = tryCaptureToken(explicitToken)
    if (token === undefined || (leaseFence && !token)) return false
    const { tKey, isRoomSession } = resolveSessionContextTarget(sessionId)
    const hasItemKey = Boolean(contextId || idempotencyKey || deliveryKey)
    const remaining = []
    const nextConsumedKeys = new Set(contextConsumedKeys)
    const flightKeysToDelete = []
    let mutated = false

    for (const item of contextQueue) {
      const claim = item.claims?.[sessionId]
      let matches = false
      if (hasItemKey) {
        const idMatched = Boolean(contextId && item.id === contextId)
        const idemMatched = Boolean(idempotencyKey && (claim?.idempotencyKey === idempotencyKey || contextIdempotencyKey(item, sessionId) === idempotencyKey))
        const dKeyMatched = Boolean(deliveryKey && item.deliveryKey === deliveryKey && (claim !== undefined || item.targetKey === tKey))
        const claimOk = !claimId || !claim?.claimId || claim.claimId === claimId || claim.batchClaimId === claimId
        matches = (idMatched || idemMatched || dKeyMatched) && claimOk
      } else if (claimId) {
        matches = claim?.claimId === claimId
      }
      if (!matches) {
        remaining.push(item)
        continue
      }
      mutated = true
      if (claim) {
        if (claim.batchClaimId) {
          const batchMap = stagedContextFlightsByBatch.get(claim.batchClaimId)
          if (batchMap) {
            batchMap.delete(item.id)
            if (batchMap.size === 0) stagedContextFlightsByBatch.delete(claim.batchClaimId)
          }
        }
        flightKeysToDelete.push(contextClaimFlightKey(item.id, sessionId, claim.claimId))
      }
      const nextClaims = item.claims && typeof item.claims === 'object' ? { ...item.claims } : {}
      delete nextClaims[sessionId]
      if (typeof item.targetKey === 'string' && item.targetKey.startsWith('bot:')) {
        // Bot DM context item is durably committed to the session log -> mark consumed & remove from queue.
        if (item.deliveryKey) rememberBoundedKey(nextConsumedKeys, item.deliveryKey)
        continue
      }
      // Room context item: mark this session as consumed; keep until room session or all active members consumed.
      const seen = Array.isArray(item.consumedBy) ? item.consumedBy : []
      const nextSeen = seen.includes(sessionId) ? seen : [...seen, sessionId]
      const roomDone = isRoomContextComplete(item.targetKey, nextSeen, {
        isRoomSession,
        openClaimsCount: Object.keys(nextClaims).length,
      })
      if (!roomDone) {
        remaining.push({ ...item, consumedBy: nextSeen, claims: nextClaims })
      } else if (item.deliveryKey) {
        rememberBoundedKey(nextConsumedKeys, item.deliveryKey)
      }
    }

    if (!mutated) return false
    for (const fk of flightKeysToDelete) untrackContextFlight(sessionId, fk)
    const saved = saveContextQueue(token, { items: remaining, consumedKeys: nextConsumedKeys })
    if (saved !== true) return false
    contextQueue = remaining
    contextConsumedKeys = nextConsumedKeys
    return true
  }

  function eventsContainContextMessage(events, { idempotencyKey, contextId, claimId }) {
    if (!Array.isArray(events)) return false
    const hasItemKey = Boolean(idempotencyKey || contextId)
    for (const ev of events) {
      if (ev?.type !== 'user/message') continue
      const src = ev.data?.source
      if (!src || typeof src !== 'object') continue
      if (hasItemKey) {
        const idemMatched = Boolean(idempotencyKey && (src.idempotencyKey === idempotencyKey || src.rpcId === idempotencyKey))
        const idMatched = Boolean(contextId && src.contextId === contextId && src.silent === true)
        const claimOk = !claimId || !src.contextClaimId || src.contextClaimId === claimId
        if ((idemMatched || idMatched) && claimOk) return true
      } else if (claimId && src.contextClaimId === claimId) {
        return true
      }
    }
    return false
  }

  async function checkContextDeliveredInSession(sessionId, item, claim) {
    const ctxIdemKey = claim?.idempotencyKey || contextIdempotencyKey(item, sessionId)
    const candidates = [sessionId]
    if (typeof item?.targetKey === 'string' && item.targetKey.startsWith('bot:')) {
      for (const sid of candidateSessionsForTarget({ kind: 'bot', botId: item.targetKey.slice(4) }, [sessionId])) {
        if (!candidates.includes(sid)) candidates.push(sid)
      }
    } else if (typeof item?.targetKey === 'string' && item.targetKey.startsWith('room:')) {
      const roomId = item.targetKey.slice(5)
      const room = rt.roomOf?.(roomId)
      const groupOwner = rt.groupOwners?.get(sessionId)
      if (room && groupOwner?.botId && Array.isArray(room.segments?.[groupOwner.botId])) {
        for (const seg of room.segments[groupOwner.botId].slice(-MAX_CANDIDATE_PART_SESSIONS)) {
          if (seg?.sessionId && !candidates.includes(seg.sessionId)) candidates.push(seg.sessionId)
        }
      }
    }

    if (typeof rt.queryDeliveryStatus === 'function') {
      let sawUncertain = false
      for (const sid of candidates) {
        let res
        try {
          res = await rt.queryDeliveryStatus(sid, { idempotencyKey: ctxIdemKey })
        } catch (err) {
          rt.warn?.('ds-bot: unable to verify context claim %s on session %s: %s', ctxIdemKey, sid, err?.message ?? err)
          return null
        }
        const verdict = classifyDeliveryStatus(res)
        if (verdict === 'accepted') return true
        if (verdict === 'uncertain') sawUncertain = true
      }
      // Also check live in-memory session events if present (handles mocks without deliveryStatus indexing)
      for (const sid of candidates) {
        const liveAgent = rt.ctx?.get?.('agents')?.get?.(sid)
        if (typeof liveAgent?.session?.snapshotEvents === 'function') {
          if (eventsContainContextMessage(liveAgent.session.snapshotEvents(), {
            idempotencyKey: ctxIdemKey,
            contextId: item?.id,
            claimId: claim?.claimId,
          })) return true
        }
      }
      return sawUncertain ? null : false
    }

    for (const sid of candidates) {
      const liveAgent = rt.ctx?.get?.('agents')?.get?.(sid)
      if (typeof liveAgent?.session?.snapshotEvents === 'function') {
        if (eventsContainContextMessage(liveAgent.session.snapshotEvents(), {
          idempotencyKey: ctxIdemKey,
          contextId: item?.id,
          claimId: claim?.claimId,
        })) return true
      }
      const sc = rt.ctx?.sessionController
      const readPage = typeof sc?.events === 'function'
        ? (req, sig) => sc.events(req, sig)
        : (typeof sc?.page === 'function' ? (req, sig) => sc.page(req, sig) : undefined)
      if (readPage !== undefined) {
        try {
          let beforeSeq
          for (let p = 0; p < 10; p += 1) {
            const page = await readPage({
              address: { kind: 'session', sessionId: sid },
              ...(beforeSeq !== undefined ? { beforeSeq } : {}),
              maxMessages: 200,
            }, AbortSignal.timeout(10000))
            const evs = Array.isArray(page?.records)
              ? page.records.map(r => r?.event).filter(Boolean)
              : (Array.isArray(page?.events) ? page.events : [])
            if (eventsContainContextMessage(evs, {
              idempotencyKey: ctxIdemKey,
              contextId: item?.id,
              claimId: claim?.claimId,
            })) return true
            if (!page?.hasMore || evs.length === 0) break
            const firstSeq = evs[0]?.seq
            if (!Number.isInteger(firstSeq) || firstSeq === beforeSeq) break
            beforeSeq = firstSeq
          }
        } catch (err) {
          rt.warn?.('ds-bot: unable to page session %s for context claim %s: %s', sid, ctxIdemKey, err?.message ?? err)
          return null
        }
      }
    }
    return false
  }

  function isContextClaimInScopeForSession(item, claimSid, sessionId, resolvedTargetKey, liveRoomSids) {
    if (!sessionId) return true
    if (claimSid === sessionId) return true
    if (resolvedTargetKey && item?.targetKey === resolvedTargetKey) {
      if (resolvedTargetKey.startsWith('bot:')) return true
      if (resolvedTargetKey.startsWith('room:')) {
        return liveRoomSids ? !liveRoomSids.has(claimSid) : false
      }
    }
    return false
  }

  function hasReconcilableContextClaims(sessionId) {
    if (!sessionId || contextQueue.length === 0) return false
    const { tKey: resolvedTargetKey } = resolveSessionContextTarget(sessionId)
    const liveRoomSids = resolvedTargetKey && resolvedTargetKey.startsWith('room:')
      ? new Set(liveRoomMemberSessions(rt.roomOf?.(resolvedTargetKey.slice(5))))
      : null
    for (const item of contextQueue) {
      const claims = item?.claims && typeof item.claims === 'object' ? Object.entries(item.claims) : []
      if (claims.length === 0) continue
      for (const [sid, claim] of claims) {
        if (!claim) continue
        if (!isContextClaimInScopeForSession(item, sid, sessionId, resolvedTargetKey, liveRoomSids)) continue
        const flightKey = contextClaimFlightKey(item.id, sid, claim?.claimId)
        if (activeInFlightContextClaims.has(flightKey) || reconcilingContextClaims.has(flightKey)) continue
        return true
      }
    }
    return false
  }

  async function reconcileContextClaims({ token: explicitToken, sessionId, targetKey: targetKeyFilter } = {}) {
    const activeToken = tryCaptureToken(explicitToken)
    if (activeToken === undefined || (leaseFence && !activeToken)) return { confirmed: 0, released: 0 }
    const resolvedTargetKey = sessionId ? resolveSessionContextTarget(sessionId).tKey : null
    const liveRoomSids = resolvedTargetKey && resolvedTargetKey.startsWith('room:')
      ? new Set(liveRoomMemberSessions(rt.roomOf?.(resolvedTargetKey.slice(5))))
      : null
    let confirmed = 0
    let released = 0
    let uncertain = 0

    for (const item of contextQueue.slice()) {
      if (!isTokenValid(activeToken)) break
      if (targetKeyFilter && item?.targetKey !== targetKeyFilter) continue
      const claims = item?.claims && typeof item.claims === 'object' ? Object.entries(item.claims) : []
      if (claims.length === 0) continue
      for (const [sid, claim] of claims) {
        if (!isTokenValid(activeToken)) break
        if (!isContextClaimInScopeForSession(item, sid, sessionId, resolvedTargetKey, liveRoomSids)) continue
        const flightKey = contextClaimFlightKey(item.id, sid, claim?.claimId)
        if (activeInFlightContextClaims.has(flightKey) || reconcilingContextClaims.has(flightKey)) continue
        const reconcileToken = Symbol('reconcile-claim')
        reconcilingContextClaims.set(flightKey, reconcileToken)
        let delivered
        try {
          delivered = await checkContextDeliveredInSession(sid, item, claim)
        } finally {
          if (reconcilingContextClaims.get(flightKey) === reconcileToken) {
            reconcilingContextClaims.delete(flightKey)
          }
        }
        if (!isTokenValid(activeToken)) break
        if (delivered === true) {
          if (confirmContextDelivery(sid, {
            contextId: item.id,
            claimId: claim?.claimId,
            deliveryKey: item.deliveryKey,
            idempotencyKey: claim?.idempotencyKey,
          }, { token: activeToken })) {
            confirmed += 1
          }
        } else if (delivered === false) {
          if (releaseContextClaim(sid, claim?.claimId, [item.id], { token: activeToken })) {
            released += 1
          }
        } else {
          uncertain += 1
        }
      }
    }
    pruneCompletedRoomContextEntries({ token: activeToken, targetKeyFilter: targetKeyFilter ?? (resolvedTargetKey?.startsWith('room:') ? resolvedTargetKey : undefined) })
    return { confirmed, released, uncertain }
  }

  // Legacy single-step consume helper kept for direct callers/tests.
  function consumeContextForSession(sessionId) {
    if (!sessionId || contextQueue.length === 0) return []
    reloadIfReadOnly()
    const token = tryCaptureToken()
    const { tKey, isRoomSession } = resolveSessionContextTarget(sessionId)
    if (!tKey) return []

    const matched = []
    const remaining = []
    const nextConsumedKeys = new Set(contextConsumedKeys)
    let mutated = false

    for (const item of contextQueue) {
      if (item.targetKey !== tKey) {
        remaining.push(item)
        continue
      }
      if (tKey.startsWith('bot:')) {
        matched.push(item)
        if (item.deliveryKey) rememberBoundedKey(nextConsumedKeys, item.deliveryKey)
        mutated = true
      } else {
        // Room context: each member session sees it once; remove once room session or all active members saw it.
        const seen = Array.isArray(item.consumedBy) ? item.consumedBy : []
        if (!seen.includes(sessionId)) {
          matched.push(item)
          const nextSeen = [...seen, sessionId]
          const nextClaims = item.claims && typeof item.claims === 'object' ? { ...item.claims } : {}
          delete nextClaims[sessionId]
          const roomDone = isRoomContextComplete(tKey, nextSeen, {
            isRoomSession,
            openClaimsCount: Object.keys(nextClaims).length,
          })
          if (!roomDone) remaining.push({ ...item, consumedBy: nextSeen, claims: nextClaims })
          else if (item.deliveryKey) rememberBoundedKey(nextConsumedKeys, item.deliveryKey)
          mutated = true
        } else {
          remaining.push(item)
        }
      }
    }

    if (mutated) {
      if (token === undefined || (leaseFence && !token) || !isTokenValid(token)) return []
      if (!saveContextQueue(token, { items: remaining, consumedKeys: nextConsumedKeys })) return []
      contextQueue = remaining
      contextConsumedKeys = nextConsumedKeys
    }
    return matched
  }

  // Re-queue entries whose step was rejected/aborted downstream (part switch / room
  // hand-over). When `sessionId` is supplied, rolls back ONLY that session's claim or
  // `consumedBy` entry — even when the room copy still exists in `contextQueue` — so
  // other room members' confirmed consumption is strictly preserved (P2-1).
  function restoreContext(items, { sessionId, claimId } = {}) {
    if (!Array.isArray(items) || items.length === 0) return
    const token = tryCaptureToken()
    if (token === undefined || (leaseFence && !token) || !isTokenValid(token)) return
    const nextQueue = contextQueue.map(entry => ({
      ...entry,
      ...(Array.isArray(entry.consumedBy) ? { consumedBy: entry.consumedBy.slice() } : {}),
      ...(entry.claims && typeof entry.claims === 'object' ? { claims: { ...entry.claims } } : {}),
    }))
    const nextConsumedKeys = new Set(contextConsumedKeys)
    const clearedFlightKeys = []
    const byId = new Map(nextQueue.map(item => [item.id, item]))
    let mutated = false
    for (const item of items) {
      if (!item || !item.id) continue
      const existing = byId.get(item.id)
      if (existing) {
        if (sessionId) {
          if (Array.isArray(existing.consumedBy) && existing.consumedBy.includes(sessionId)) {
            existing.consumedBy = existing.consumedBy.filter(sid => sid !== sessionId)
            mutated = true
          }
          if (existing.claims?.[sessionId] && (!claimId || existing.claims[sessionId].claimId === claimId || existing.claims[sessionId].batchClaimId === claimId)) {
            const oldClaimId = existing.claims[sessionId]?.claimId
            delete existing.claims[sessionId]
            clearedFlightKeys.push(contextClaimFlightKey(existing.id, sessionId, oldClaimId))
            mutated = true
          }
        }
      } else {
        const restored = { ...item }
        if (sessionId) {
          if (Array.isArray(restored.consumedBy)) {
            restored.consumedBy = restored.consumedBy.filter(sid => sid !== sessionId)
          }
          if (restored.claims && typeof restored.claims === 'object') {
            const nextClaims = { ...restored.claims }
            const oldClaimId = nextClaims[sessionId]?.claimId
            delete nextClaims[sessionId]
            restored.claims = nextClaims
            clearedFlightKeys.push(contextClaimFlightKey(restored.id, sessionId, oldClaimId))
          }
        }
        if (restored.deliveryKey) nextConsumedKeys.delete(restored.deliveryKey)
        nextQueue.push(restored)
        byId.set(restored.id, restored)
        mutated = true
      }
    }
    if (mutated) {
      if (!saveContextQueue(token, { items: nextQueue, consumedKeys: nextConsumedKeys })) return
      contextQueue = nextQueue
      contextConsumedKeys = nextConsumedKeys
      for (const flightKey of clearedFlightKeys) activeInFlightContextClaims.delete(flightKey)
    }
  }

  function listPendingContext(tKey, { includeHandedOff = false } = {}) {
    reloadIfReadOnly()
    const base = tKey ? contextQueue.filter(item => item.targetKey === tKey) : [...contextQueue]
    return includeHandedOff ? base : base.filter(isContextItemPendingForTarget)
  }

  // --- Notify alerts (`mode: 'notify'` -> Inbox source + optional proactive IM) ---
  function pushNotifyAlert(event, watch, { nowMs = Date.now(), deliveryKey, token } = {}) {
    if (deliveryKey && (notifyReceivedKeys.has(deliveryKey) || notifyAlerts.some(a => a.deliveryKey === deliveryKey))) {
      return {
        item: notifyAlerts.find(a => a.deliveryKey === deliveryKey) ?? null,
        deduplicated: true,
      }
    }
    const botId = watch.target?.kind === 'bot' ? watch.target.botId : undefined
    const roomId = watch.target?.kind === 'room' ? watch.target.roomId : undefined
    const headline = event.title && event.summary && event.title !== event.summary
      ? `${event.title} — ${event.summary}`
      : (event.summary || event.title || event.eventType)
    const text = `[${watch.name || watch.kind}] ${headline}`.slice(0, 300)
    const item = {
      kind: 'event-alert',
      group: event.source?.kind === 'watchdog' ? 'fix' : 'suggest',
      ref: event.id,
      ...(deliveryKey ? { deliveryKey } : {}),
      at: nowMs,
      ...(botId ? { botId, sessionId: rt.chatOf?.(botId) } : {}),
      ...(roomId ? { roomId, sessionId: rt.roomOf?.(roomId) ? rt.sessionOfRoom?.(rt.roomOf(roomId)) : undefined } : {}),
      text,
    }
    // Transactionally stage, persist to disk, and only then publish notifyAlerts /
    // notifyReceivedKeys to memory so a transient disk write error never poisons
    // in-memory dedupe or triggers external proactive IM before durable receipt.
    const nextAlerts = [item, ...notifyAlerts]
    if (nextAlerts.length > NOTIFY_ALERTS_MAX) nextAlerts.length = NOTIFY_ALERTS_MAX
    const nextReceivedKeys = new Set(notifyReceivedKeys)
    if (deliveryKey) rememberBoundedKey(nextReceivedKeys, deliveryKey)
    if (!saveNotifyAlerts(token, { items: nextAlerts, receivedKeys: nextReceivedKeys })) {
      throw Object.assign(new Error(rt.readOnly?.() || 'Notify alerts write rejected (host not writable)'), {
        code: rt.readOnly?.() !== undefined ? 'bot/read-only' : 'ELOCKLOST',
      })
    }
    notifyAlerts = nextAlerts
    notifyReceivedKeys = nextReceivedKeys
    rt.inboxChanged?.()

    if (watch.target && typeof rt.imDeliverProactiveNotify === 'function') {
      const binding = targetKey(watch.target)
      const sourceRoomId = typeof event?.sourceScope?.roomId === 'string' && event.sourceScope.roomId !== ''
        ? event.sourceScope.roomId
        : (typeof event?.meta?.roomId === 'string' && event.meta.roomId !== '' ? event.meta.roomId : undefined)
      rt.imDeliverProactiveNotify(binding, text, {
        dedupeScope: deliveryKey ? `notify:${deliveryKey}` : `notify:${watch.id}:${event.id}`,
        ...(deliveryKey ? { deliveryKey } : {}),
        ...(sourceRoomId ? { sourceRoomId } : {}),
      })
    }
    return { item, deduplicated: false }
  }

  function inboxItems() {
    reloadIfReadOnly()
    return notifyAlerts.map(item => ({ ...item }))
  }

  function dismissAlerts(input, { token: explicitToken } = {}) {
    const token = captureToken(explicitToken)
    const targets = normalizeAlertTargets(input)
    if (targets.size === 0) return { dismissed: [] }
    const dismissedSet = new Set()
    const nextAlerts = []
    for (const item of notifyAlerts) {
      if (shouldDismissAlertItem(item, targets)) {
        dismissedSet.add(item.ref)
      } else {
        nextAlerts.push(item)
      }
    }
    if (dismissedSet.size === 0) return { dismissed: [] }
    // Persist before mutating memory, preserving `notifyReceivedKeys` so dismissed
    // alerts are never re-emitted by pending recovery or duplicate replays.
    if (!saveNotifyAlerts(token, { items: nextAlerts, receivedKeys: notifyReceivedKeys })) {
      throw Object.assign(new Error(rt.readOnly?.() || 'Notify alerts write rejected (host not writable)'), {
        code: rt.readOnly?.() !== undefined ? 'bot/read-only' : 'ELOCKLOST',
      })
    }
    notifyAlerts = nextAlerts
    rt.inboxChanged?.()
    return { dismissed: [...dismissedSet] }
  }

  function dismissAlert(ref, opts) {
    return dismissAlerts(ref, opts)
  }

  function liveSessionIdForTarget(target) {
    if (!target || typeof target !== 'object') return undefined
    if (target.kind === 'room') {
      const room = rt.roomOf?.(target.roomId)
      return room ? rt.sessionOfRoom?.(room) : undefined
    }
    if (target.kind === 'bot') {
      return rt.botOf?.(target.botId) ? rt.chatOf?.(target.botId) : undefined
    }
    return undefined
  }

  function candidateSessionsForTarget(target, attemptedSessionIds = []) {
    const out = []
    const add = (sid) => {
      if (typeof sid === 'string' && sid !== '' && !out.includes(sid)) out.push(sid)
    }
    add(liveSessionIdForTarget(target))
    if (Array.isArray(attemptedSessionIds)) {
      for (const sid of attemptedSessionIds) add(sid)
    }
    if (target?.kind === 'bot') {
      const bot = rt.botOf?.(target.botId)
      const segments = Array.isArray(bot?.segments) ? bot.segments.slice(-MAX_CANDIDATE_PART_SESSIONS).reverse() : []
      for (const seg of segments) add(seg?.sessionId)
    } else if (target?.kind === 'room') {
      const room = rt.roomOf?.(target.roomId)
      const parts = Array.isArray(room?.parts) ? room.parts.slice(-MAX_CANDIDATE_PART_SESSIONS).reverse() : []
      for (const part of parts) add(part?.sessionId)
    }
    return out
  }

  // Aligns with the host delivery-status contract (`secrets.js`): only
  // `consumed === true` or a durable active/completed status proves the target
  // durably owns the delivery. `aborted` / `failed` with `consumed !== true`
  // never proves acceptance, and `claimed` without consumption stays uncertain
  // so recovery defers rather than double-delivering or falsely closing.
  const DURABLE_ACCEPTED_DELIVERY_STATUSES = new Set(['queued', 'running', 'completed', 'yielded', 'delivered'])
  function classifyDeliveryStatus(res) {
    if (!res || typeof res !== 'object') return 'not_accepted'
    if (res.consumed === true) return 'accepted'
    const status = typeof res.status === 'string' ? res.status : ''
    if (DURABLE_ACCEPTED_DELIVERY_STATUSES.has(status)) return 'accepted'
    if (status === 'claimed') return 'uncertain'
    return 'not_accepted'
  }

  // Target-boundary idempotency verification: proves whether the target already durably
  // accepted `deliveryKey` even when the previous host crashed BEFORE appending the
  // terminal ledger decision.
  async function checkTargetAlreadyAccepted(watch, deliveryKey, { attemptedSessionIds = [], targetAccepted } = {}) {
    if (typeof deliveryKey !== 'string' || deliveryKey === '') return null
    const matchedAccepted = matchingTargetAccepted(targetAccepted, deliveryKey)
    const mode = watch?.mode === 'drive' ? 'wake' : (watch?.mode ?? 'wake')

    if (mode === 'context') {
      if (contextQueue.some(item => item.deliveryKey === deliveryKey) || contextConsumedKeys.has(deliveryKey)) {
        return { outcome: 'context_queued', sessionId: liveSessionIdForTarget(watch?.target) }
      }
      if (matchedAccepted) {
        return { outcome: matchedAccepted.outcome, sessionId: matchedAccepted.sessionId }
      }
      return null
    }

    if (mode === 'notify') {
      if (notifyReceivedKeys.has(deliveryKey) || notifyAlerts.some(item => item.deliveryKey === deliveryKey)) {
        return { outcome: 'notified', sessionId: undefined }
      }
      if (matchedAccepted) {
        return { outcome: matchedAccepted.outcome, sessionId: matchedAccepted.sessionId }
      }
      return null
    }

    // mode === 'wake': inspect target DSH session(s) directly via cold-read-safe queryDeliveryStatus
    let uncertainMatch = null
    let sawUnconsumedAbort = false
    if (typeof rt.queryDeliveryStatus === 'function' && watch?.target) {
      const candidates = candidateSessionsForTarget(watch.target, attemptedSessionIds)
      for (const sid of candidates) {
        const res = await rt.queryDeliveryStatus(sid, { idempotencyKey: deliveryKey })
        const verdict = classifyDeliveryStatus(res)
        if (verdict === 'accepted') {
          return { outcome: 'delivered', sessionId: sid }
        }
        if (verdict === 'uncertain' && !uncertainMatch) {
          uncertainMatch = { uncertain: true, status: res?.status || 'claimed', sessionId: sid }
        } else if (res?.status === 'aborted' && res?.consumed !== true) {
          sawUnconsumedAbort = true
        }
      }
    }

    if (uncertainMatch) return uncertainMatch

    if (!sawUnconsumedAbort && matchedAccepted) {
      return {
        outcome: matchedAccepted.outcome,
        sessionId: matchedAccepted.sessionId,
      }
    }
    return null
  }

  async function deliverToTarget(event, watch, {
    coalescedCount = 0,
    privateBotId,
    nowMs = Date.now(),
    causalChain,
    deliveryKey,
    token,
  } = {}) {
    const tKey = targetKey(watch.target)
    const idemKey = (typeof deliveryKey === 'string' && deliveryKey !== '')
      ? deliveryKey
      : deliveryKeyOf(event.id, watch.id, tKey)
    const aside = asideFor(watches.find(w => w.id === watch.id))
    const also = withoutEvent(aside, event)
    const told = () => asideTold(watch.id, aside, { event, key: tKey, token })
    const envelope = await formatEventEnvelope(rt, event, watch, { coalescedCount, ...(also === undefined ? {} : { also: asideLines(also) }) })
    assertLeaseCurrent(token, 'events:deliverToTarget')
    const sourceMeta = eventSourceMeta(event, watch, { causalChain, deliveryKey: idemKey })
    const mode = watch.mode === 'drive' ? 'wake' : (watch.mode ?? 'wake')

    if (mode === 'notify') {
      const { deduplicated } = pushNotifyAlert(event, watch, { nowMs, deliveryKey: idemKey, token })
      return { outcome: 'notified', sessionId: undefined, deduplicated }
    }

    if (mode === 'context') {
      const enq = enqueueContext(event, watch, envelope, sourceMeta, {
        privateBotId,
        nowMs,
        deliveryKey: idemKey,
        token,
      })
      if (!enq.overflow && !enq.deduplicated) told()
      if (enq.overflow) {
        return {
          outcome: 'paused_context_queue_full',
          overflow: true,
          reason: enq.reason,
          pauseReason: 'context_queue_full',
          sessionId: undefined,
          deduplicated: false,
        }
      }
      const sessionId = liveSessionIdForTarget(watch.target)
      return { outcome: 'context_queued', sessionId, deduplicated: enq.deduplicated }
    }

    // mode === 'wake'
    if (watch.target.kind === 'room') {
      const room = rt.roomOf(watch.target.roomId)
      if (!room) throw new Error(`Group chat ${watch.target.roomId} no longer exists`)
      const sessionId = rt.sessionOfRoom(room)
      recordPendingAttemptedSession(idemKey, sessionId, token)
      const content = [
        { type: 'text', text: envelope.text },
        ...(envelope.files ?? []).map(attachment => ({ type: 'file', attachment })),
      ]
      const message = createUserMessage({
        content,
        source: {
          ...sourceMeta,
          roomId: room.id,
          idempotencyKey: idemKey,
          deliveryKey: idemKey,
        },
      })
      const agent = await rt.resolveAgent(sessionId)
      // Re-verify write lease synchronously right before enqueueing so a stale host
      // can never invoke `agent.followup` after losing ownership during async awaits.
      assertLeaseCurrent(token, 'events:room-followup')
      agent.followup(message, { idempotencyKey: idemKey })
      told()
      await rt.ctx.sessions.flush(agent.session)
      return { outcome: 'delivered', sessionId, deduplicated: false }
    }

    const bot = rt.botOf(watch.target.botId)
    if (!bot) throw new Error(`Bot ${watch.target.botId} no longer exists`)
    const sessionId = rt.chatOf(bot.id)
    recordPendingAttemptedSession(idemKey, sessionId, token)
    let leaseAbortedBeforeEnqueue = false
    await rt.deliver({
      toId: bot.id,
      sessionId,
      fromName: event.source?.name ?? event.source?.id ?? 'Event',
      text: envelope.text,
      files: envelope.files ?? [],
      ...(envelope.length !== undefined ? { length: envelope.length } : {}),
      role: 'event',
      audience: 'user',
      exchangeId: event.id,
      idempotencyKey: idemKey,
      recordExchange: false,
      wake: true,
      eventMeta: sourceMeta,
      ...(watch.duty === bot.id ? { duty: true, imOrigin: bot.pace?.imOrigin } : {}),
      shouldEnqueue: () => {
        try {
          assertLeaseCurrent(token, 'events:bot-enqueue')
          return true
        } catch {
          leaseAbortedBeforeEnqueue = true
          return false
        }
      },
    })
    if (leaseAbortedBeforeEnqueue) {
      throw Object.assign(new Error('ds-bot lost the state lock (events:bot-enqueue)'), { code: 'ELOCKLOST' })
    }
    told()
    return { outcome: 'delivered', sessionId, deduplicated: false }
  }

  function rollbackQuotaSlot(watchId, slot, { token, nowMs = Date.now() } = {}) {
    if (!slot) return
    const list = hourHits.get(watchId)
    if (!list) return
    const next = list.filter(item => (
      item.seq !== slot.seq
      && (!slot.deliveryKey || item.deliveryKey !== slot.deliveryKey)
    ))
    if (next.length === list.length) return
    if (next.length > 0) hourHits.set(watchId, next)
    else hourHits.delete(watchId)
    if (token !== undefined && isTokenValid(token)) {
      try { saveRateHits(token, nowMs) } catch { /* lease lost during rollback */ }
    }
  }

  function rollbackQuotaSlotByDeliveryKey(watchId, deliveryKey, { token, nowMs = Date.now() } = {}) {
    if (!watchId || typeof deliveryKey !== 'string' || deliveryKey === '') return
    const list = hourHits.get(watchId)
    if (!list) return
    const existing = list.find(item => item?.deliveryKey === deliveryKey)
    if (existing) rollbackQuotaSlot(watchId, existing, { token, nowMs })
  }

  async function deliverNow(event, watch, opts = {}) {
    const res = await deliverNowInner(event, watch, opts)
    if (res?.bookkeepingComplete === false || res?.outcome === 'deferred_status_unknown') {
      const retryToken = tryCaptureToken(opts?.token)
      if (retryToken !== undefined && (!leaseFence || retryToken)) {
        onRecoveryNeeded?.(retryToken)
      }
    }
    return res
  }

  async function deliverNowInner(event, watch, {
    privateBotId,
    isVirtual = false,
    expectedVersion,
    deliveryKey,
    attemptedSessionIds,
    targetAccepted,
    skipIdempotencyCheck = false,
    skipRateLimit = false,
    skipDlqOnError = false,
    keepPendingKeys,
    deferPendingRemoval = false,
    foldedDeliveryKeys,
    nowMs = Date.now(),
    coalescedCount = 0,
    token: explicitToken,
  } = {}) {
    const activeToken = captureToken(explicitToken)
    const tKey = targetKey(watch.target)
    const dKey = deliveryKey || deliveryKeyOf(event.id, watch.id, tKey)
    const targetPrivate = isTargetPrivate(watch.target)
    const decisionPrivateBotId = privateBotId ?? (targetPrivate ? watch.target.botId : undefined)
    const normalizedFoldedKeys = Array.isArray(foldedDeliveryKeys)
      ? [...new Set(foldedDeliveryKeys.filter(k => typeof k === 'string' && k !== '' && k !== dKey))]
      : []
    const foldedDecisionField = normalizedFoldedKeys.length > 0 ? { foldedDeliveryKeys: normalizedFoldedKeys } : {}
    const removeOwnPending = () => {
      if (!deferPendingRemoval) removePending(dKey, activeToken)
    }

    if (!skipIdempotencyCheck && eventLedger.hasTerminalDecision?.(dKey, {
      eventId: event.id,
      watchId: watch.id,
      targetKey: tKey,
      privateBotId: decisionPrivateBotId,
      nowMs,
    })) {
      if (!isVirtual) finalizeClaimedOneShotIfMatches(watch.id, dKey, { nowMs, token: activeToken })
      removeOwnPending()
      return { ok: true, outcome: 'already_delivered', skipped: true, deduplicated: true, targetKey: tKey, privateTarget: targetPrivate }
    }
    if (inFlightDeliveries.has(dKey)) {
      return { outcome: 'in_flight', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
    }
    const flightToken = Symbol('delivery')
    inFlightDeliveries.set(dKey, flightToken)

    let quotaSlot = null
    let resumedClaimedOneShot = false
    let liveWatch = watch

    try {
      // 0. Target-boundary idempotency check BEFORE watch-stale/quota/one-shot checks:
      // if a prior process already durably delivered `dKey` to the target and crashed
      // before appending the terminal ledger decision, reconcile the ledger and clear
      // pending WITHOUT re-enqueuing, re-waking, or re-notifying the target.
      if (!skipIdempotencyCheck) {
        const pendingEntry = pendingDeliveries.find(p => p.deliveryKey === dKey)
        const mergedSessions = [
          ...(Array.isArray(attemptedSessionIds) ? attemptedSessionIds : []),
          ...(Array.isArray(pendingEntry?.attemptedSessionIds) ? pendingEntry.attemptedSessionIds : []),
        ]
        const priorAccepted = matchingTargetAccepted(targetAccepted, dKey)
          ?? matchingTargetAccepted(pendingEntry?.targetAccepted, dKey)
        let alreadyAccepted = null
        try {
          alreadyAccepted = await checkTargetAlreadyAccepted(watch, dKey, {
            attemptedSessionIds: mergedSessions,
            targetAccepted: priorAccepted,
          })
        } catch (queryErr) {
          if (queryErr?.code === 'ELOCKLOST' || queryErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
            return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
          }
          // Fail closed: never blindly duplicate-deliver when target delivery status cannot be read.
          rt.warn?.('ds-bot: deferring delivery %s because target delivery status could not be verified: %s', dKey, queryErr?.message ?? queryErr)
          return { outcome: 'deferred_status_unknown', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
        }
        if (!isTokenValid(activeToken)) {
          return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
        }
        if (alreadyAccepted?.uncertain === true) {
          rt.warn?.('ds-bot: deferring delivery %s because target delivery status is unsettled (%s)', dKey, alreadyAccepted.status)
          return { outcome: 'deferred_status_unknown', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
        }
        if (alreadyAccepted) {
          let step0BookkeepingComplete = true
          try {
            await eventLedger.recordDecision({
              eventId: event.id,
              deliveryKey: dKey,
              watchId: watch.id,
              subId: watch.id,
              outcome: alreadyAccepted.outcome,
              deduplicated: true,
              target: watch.target,
              ...(alreadyAccepted.sessionId ? { sessionId: alreadyAccepted.sessionId } : {}),
              ...(coalescedCount > 1 ? { coalescedCount } : {}),
              ...foldedDecisionField,
            }, { privateBotId: decisionPrivateBotId, nowMs })
          } catch (err) {
            step0BookkeepingComplete = false
            if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
              return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
            }
            rt.warn?.('ds-bot: failed to record reconciled delivery decision for %s: %s', dKey, err?.message ?? err)
          }
          if (!isVirtual) {
            try {
              finalizeClaimedOneShotIfMatches(watch.id, dKey, {
                nowMs,
                keepDeliveryKey: step0BookkeepingComplete ? undefined : dKey,
                token: activeToken,
              })
            } catch (err) {
              step0BookkeepingComplete = false
              if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
                return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
              }
              rt.warn?.('ds-bot: failed to finalize claimed one-shot watch %s after reconciliation: %s', watch.id, err?.message ?? err)
            }
          }
          if (step0BookkeepingComplete) {
            try {
              removeOwnPending()
            } catch (err) {
              if (err?.code !== 'ELOCKLOST' && err?.code !== 'bot/read-only' && isTokenValid(activeToken)) {
                rt.warn?.('ds-bot: failed to remove pending entry %s after reconciliation: %s', dKey, err?.message ?? err)
              }
            }
          }
          return {
            ok: true,
            outcome: alreadyAccepted.outcome,
            sessionId: alreadyAccepted.sessionId,
            deduplicated: true,
            ...(step0BookkeepingComplete ? {} : { bookkeepingComplete: false }),
            targetKey: tKey,
            privateTarget: targetPrivate,
          }
        }
      }
      // 1. Live watch + monotonic version enforcement + recoverable one-shot claim match (P1-5)
      if (!isVirtual) {
        const live = watches.find(w => w.id === watch.id)
        const versionMismatch = expectedVersion !== undefined && expectedVersion !== null && live?.version !== expectedVersion
        const claimedForThisKey = isClaimedForDelivery(live, dKey)
        const claimedByOther = Boolean(live && (
          (claimedOneShot.has(live.id) && claimedOneShot.get(live.id) !== dKey)
          || (live.status === 'claimed' && !claimedForThisKey)
        ))
        const eligible = Boolean(live && !versionMismatch && !claimedByOther && (
          (live.enabled && live.status === 'active')
          || claimedForThisKey
        ))
        if (!eligible) {
          if (!skipRateLimit) rollbackQuotaSlotByDeliveryKey(watch.id, dKey, { token: activeToken, nowMs })
          const isCircuitBroken = Boolean(
            live
            && !claimedByOther
            && live.status === 'paused'
            && CIRCUIT_BREAK_DLQ_REASONS.has(live.pauseReason)
            && matchesCircuitBreakSourceVersion(live, expectedVersion, dKey),
          )
          if (isCircuitBroken) {
            const pauseReason = live.pauseReason
            const detail = live.lastError || `Watch paused (${pauseReason})`
            try {
              await preserveEventsOnCircuitBreak(
                live,
                [{
                  event,
                  eventId: event.id,
                  deliveryKey: dKey,
                  privateBotId: decisionPrivateBotId,
                }],
                { pauseReason, reason: detail, nowMs, token: activeToken },
              )
            } catch (cbErr) {
              if (cbErr?.code === 'ELOCKLOST' || cbErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
                return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
              }
              rt.warn?.('ds-bot: failed to preserve circuit-broken delivery %s to DLQ: %s', dKey, cbErr?.message ?? cbErr)
              return {
                outcome: pauseOutcomeFor(pauseReason),
                pauseReason,
                reason: detail,
                bookkeepingComplete: false,
                targetKey: tKey,
                privateTarget: targetPrivate,
              }
            }
            try {
              removeOwnPending()
            } catch (remErr) {
              if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(activeToken)) {
                rt.warn?.('ds-bot: failed to remove pending entry %s after circuit-break preservation: %s', dKey, remErr?.message ?? remErr)
              }
            }
            return {
              outcome: pauseOutcomeFor(pauseReason),
              pauseReason,
              reason: detail,
              targetKey: tKey,
              privateTarget: targetPrivate,
            }
          }
          const existingCbDlq = deadLetters.find(d => d.deliveryKey === dKey && CIRCUIT_BREAK_DLQ_REASONS.has(d.pauseReason))
          if (existingCbDlq) {
            const cbOutcome = pauseOutcomeFor(existingCbDlq.pauseReason)
            const cbReason = existingCbDlq.reason || `Watch paused (${existingCbDlq.pauseReason})`
            // Deliberately omit `...foldedDecisionField` (matching the live paused_rate_limit /
            // paused_context_queue_full branches): folded events have NOT yet been preserved to
            // DLQ and must be written/recorded independently by the caller.
            try {
              await eventLedger.recordDecision({
                eventId: event.id,
                deliveryKey: dKey,
                watchId: watch.id,
                subId: watch.id,
                outcome: cbOutcome,
                reason: cbReason,
                target: existingCbDlq.target ?? watch.target,
              }, { privateBotId: decisionPrivateBotId, nowMs })
            } catch (recErr) {
              if (recErr?.code === 'ELOCKLOST' || recErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
                return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
              }
              rt.warn?.('ds-bot: failed to record DLQ circuit-break decision for %s: %s', dKey, recErr?.message ?? recErr)
              return {
                outcome: cbOutcome,
                pauseReason: existingCbDlq.pauseReason,
                reason: cbReason,
                bookkeepingComplete: false,
                targetKey: tKey,
                privateTarget: targetPrivate,
              }
            }
            try {
              removeOwnPending()
            } catch (remErr) {
              if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(activeToken)) {
                rt.warn?.('ds-bot: failed to remove pending entry %s after DLQ circuit-break reconciliation: %s', dKey, remErr?.message ?? remErr)
              }
            }
            return {
              outcome: cbOutcome,
              pauseReason: existingCbDlq.pauseReason,
              reason: cbReason,
              targetKey: tKey,
              privateTarget: targetPrivate,
            }
          }
          const reason = !live
            ? 'Watch was deleted before delivery'
            : (versionMismatch ? 'Watch was modified before delivery' : `Watch is ${live.status} (not active)`)
          await eventLedger.recordDecision({
            eventId: event.id,
            deliveryKey: dKey,
            watchId: watch.id,
            subId: watch.id,
            outcome: 'skipped_stale_watch',
            reason,
            target: watch.target,
            ...foldedDecisionField,
          }, { privateBotId: decisionPrivateBotId, nowMs })
          try {
            removeOwnPending()
          } catch (remErr) {
            if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(activeToken)) {
              rt.warn?.('ds-bot: failed to remove pending entry %s after skipped_stale_watch: %s', dKey, remErr?.message ?? remErr)
            }
          }
          return { outcome: 'skipped_stale_watch', skipped: true, reason, targetKey: tKey, privateTarget: targetPrivate }
        }
        liveWatch = live
        resumedClaimedOneShot = claimedForThisKey
      }

      // 2. Live sourceScope permission re-verification (P1-2)
      const access = canWatchReceiveEvent(rt, liveWatch, event)
      if (!access.allowed) {
        if (!isVirtual && !skipRateLimit) rollbackQuotaSlotByDeliveryKey(liveWatch.id, dKey, { token: activeToken, nowMs })
        await eventLedger.recordDecision({
          eventId: event.id,
          deliveryKey: dKey,
          watchId: liveWatch.id,
          subId: liveWatch.id,
          outcome: 'denied_source_scope',
          reason: access.reason,
          target: liveWatch.target,
          ...foldedDecisionField,
        }, { privateBotId: decisionPrivateBotId, nowMs })
        if (resumedClaimedOneShot) {
          completeWatch(liveWatch.id, { nowMs, token: activeToken })
        }
        removeOwnPending()
        return { outcome: 'denied_source_scope', denied: true, reason: access.reason, targetKey: tKey, privateTarget: targetPrivate }
      }

      // 3. Cross-Bot / cross-watch causal chain loop & depth guard (P1-6A)
      const maxHops = rt.config?.events?.maxCausalHops ?? MAX_CAUSAL_HOPS
      const loop = detectCausalLoop(event.causalChain, liveWatch, event, { maxHops })
      if (loop !== null) {
        if (!isVirtual && !skipRateLimit) rollbackQuotaSlotByDeliveryKey(liveWatch.id, dKey, { token: activeToken, nowMs })
        if (!isVirtual) {
          pauseWatch(liveWatch.id, 'causal_loop', {
            status: 'paused',
            lastError: loop.detail,
            nowMs,
            token: activeToken,
          })
        }
        await eventLedger.recordDecision({
          eventId: event.id,
          deliveryKey: dKey,
          watchId: liveWatch.id,
          subId: liveWatch.id,
          outcome: 'blocked_causal_loop',
          reason: loop.detail,
          target: liveWatch.target,
          ...foldedDecisionField,
        }, { privateBotId: decisionPrivateBotId, nowMs })
        removeOwnPending()
        await onCircuitBreak?.(liveWatch, event, loop.detail)
        return {
          outcome: 'blocked_causal_loop',
          blocked: true,
          reason: loop.detail,
          pauseReason: 'causal_loop',
          targetKey: tKey,
          privateTarget: targetPrivate,
        }
      }

      // 4. Synchronous hourly quota pre-charge BEFORE any async delivery (P1-6B)
      // Idempotent by `deliveryKey`: if a prior crashed attempt already persisted a
      // non-expired slot for `dKey` in `rate-hits.json`, reuse it instead of charging
      // a second phantom slot or falsely tripping `paused_rate_limit` on recovery.
      if (!skipRateLimit) {
        const fp = fastPathOf(liveWatch)
        const limit = fp.maxPerHour ?? DEFAULT_MAX_PER_HOUR
        const hits = (hourHits.get(liveWatch.id) ?? []).filter(entry => nowMs - entry.ts < 3_600_000)
        const existingSlot = dKey ? hits.find(entry => entry.deliveryKey === dKey) : undefined
        if (existingSlot) {
          quotaSlot = existingSlot
          hourHits.set(liveWatch.id, hits)
        } else {
          if (hits.length >= limit) {
            const detail = `Rate limit exceeded (${limit}/hour)`
            let pausedOk = isVirtual
            let pauseCbPreserved = true
            if (!isVirtual) {
              try {
                const paused = pauseWatch(liveWatch.id, 'rate_limit', {
                  status: 'paused',
                  lastError: detail,
                  nowMs,
                  excludeDeliveryKey: dKey,
                  keepDeliveryKeys: keepPendingKeys,
                  token: activeToken,
                })
                if (!paused) {
                  return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
                }
                pausedOk = true
                pauseCbPreserved = await flushCircuitBreakDecisions(liveWatch.id)
              } catch (pauseErr) {
                if (pauseErr?.code === 'ELOCKLOST' || pauseErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
                  return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
                }
                rt.warn?.('ds-bot: failed to pause rate-limited watch %s: %s', liveWatch.id, pauseErr?.message ?? pauseErr)
              }
            }
            if (!pausedOk) {
              // Watch stayed active because `watches.json` failed to persist: do NOT emit
              // false pause alerts, DLQ entries, or terminal `paused_rate_limit` decisions.
              return {
                outcome: 'paused_rate_limit',
                reason: detail,
                pauseReason: 'rate_limit',
                bookkeepingComplete: false,
                privateTarget: targetPrivate,
              }
            }
            const matchSnap = snapshotWatchMatch(liveWatch)
            const dlqEntry = {
              id: newDlqId(),
              deliveryKey: dKey,
              eventId: event.id,
              watchId: liveWatch.id,
              watchKind: liveWatch.kind,
              createdBy: liveWatch.createdBy ?? 'user',
              subId: liveWatch.id,
              subName: liveWatch.name || '',
              watchName: liveWatch.name || '',
              target: liveWatch.target,
              mode: liveWatch.mode,
              privateBotId: decisionPrivateBotId ?? null,
              eventPrivateBotId: event?.privateBotId ?? null,
              ...(matchSnap ? { match: matchSnap } : {}),
              ...(liveWatch?.config?.mandate && typeof liveWatch.config.mandate === 'object'
                ? { mandate: { ...liveWatch.config.mandate } }
                : {}),
              ...(liveWatch?.config?.speculative === true || liveWatch?.speculative === true
                ? { speculative: true }
                : {}),
              summary: event.summary,
              reason: detail,
              pauseReason: 'rate_limit',
              time: nowMs,
            }
            let rateDlqPersisted = false
            try {
              const persisted = persistDeadLetters([dlqEntry], activeToken, { nowMs })
              rateDlqPersisted = isTokenValid(activeToken) && persisted.results.length > 0
            } catch (dlqErr) {
              if (dlqErr?.code === 'ELOCKLOST' || dlqErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
                return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
              }
              rt.warn?.('ds-bot: failed to persist rate-limit DLQ entry for %s: %s', dKey, dlqErr?.message ?? dlqErr)
            }
            if (!rateDlqPersisted) {
              if (!isTokenValid(activeToken)) {
                return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
              }
              return { outcome: 'paused_rate_limit', reason: detail, pauseReason: 'rate_limit', bookkeepingComplete: false, privateTarget: targetPrivate }
            }
            let rateBookkeepingComplete = true
            try {
              await eventLedger.recordDecision({
                eventId: event.id,
                deliveryKey: dKey,
                watchId: liveWatch.id,
                subId: liveWatch.id,
                outcome: 'paused_rate_limit',
                reason: detail,
                target: liveWatch.target,
              }, { privateBotId: decisionPrivateBotId, nowMs })
            } catch (decErr) {
              rateBookkeepingComplete = false
              if (decErr?.code === 'ELOCKLOST' || decErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
                return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
              }
              rt.warn?.('ds-bot: failed to record paused_rate_limit decision for %s: %s', dKey, decErr?.message ?? decErr)
            }
            if (rateBookkeepingComplete) {
              try {
                removeOwnPending()
              } catch (remErr) {
                if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(activeToken)) {
                  rt.warn?.('ds-bot: failed to remove pending entry %s after paused_rate_limit: %s', dKey, remErr?.message ?? remErr)
                }
              }
            }
            try {
              await onCircuitBreak?.(liveWatch, event, detail)
            } catch (cbNotifyErr) {
              rt.warn?.('ds-bot: onCircuitBreak callback failed for %s: %s', liveWatch.id, cbNotifyErr?.message ?? cbNotifyErr)
            }
            const allRateBookkeepingComplete = rateBookkeepingComplete && pauseCbPreserved
            return {
              outcome: 'paused_rate_limit',
              reason: detail,
              pauseReason: 'rate_limit',
              ...(allRateBookkeepingComplete ? {} : { bookkeepingComplete: false }),
              privateTarget: targetPrivate,
            }
          }
          quotaSlot = { ts: nowMs, seq: ++quotaSeq, ...(dKey ? { deliveryKey: dKey } : {}) }
          hits.push(quotaSlot)
          hourHits.set(liveWatch.id, hits)
          try {
            saveRateHits(activeToken, nowMs)
          } catch (rateErr) {
            if (rateErr?.code === 'ELOCKLOST' || rateErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
              rollbackQuotaSlot(liveWatch.id, quotaSlot)
              return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
            }
            rollbackQuotaSlot(liveWatch.id, quotaSlot)
            throw rateErr
          }
        }
      }

      // 5. Atomic synchronous durable one-shot claim BEFORE async delivery:
      // persist `status: 'claimed'` + `claimedDeliveryKey: dKey` (without marking completed
      // yet) so competing events are fenced out while crash/lease-loss recovery can still
      // finish delivering `dKey` and only mark `completed` once a terminal outcome commits.
      if (!isVirtual && liveWatch.persistent === false) {
        try {
          if (!isClaimedForDelivery(liveWatch, dKey)) {
            claimOneShotWatch(liveWatch.id, dKey, { nowMs, token: activeToken })
          } else {
            assertLeaseCurrent(activeToken, 'events:one-shot-resume')
            claimedOneShot.set(liveWatch.id, dKey)
          }
        } catch (claimErr) {
          if (claimErr?.code === 'ELOCKLOST' || claimErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
            rollbackQuotaSlot(liveWatch.id, quotaSlot, { token: activeToken, nowMs })
            return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
          }
          throw claimErr
        }
      }

      // 6. Final pre-dispatch lease verification
      if (!isTokenValid(activeToken)) {
        rollbackQuotaSlot(liveWatch.id, quotaSlot, { token: activeToken, nowMs })
        return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
      }

      const outgoingChain = extendCausalChain(event.causalChain, liveWatch, event)
      let delivery
      try {
        delivery = await deliverToTarget(event, liveWatch, {
          coalescedCount,
          privateBotId: decisionPrivateBotId,
          nowMs,
          causalChain: outgoingChain,
          deliveryKey: dKey,
          token: activeToken,
        })
      } catch (error) {
        if (error?.code === 'ELOCKLOST' || error?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
          rollbackQuotaSlot(liveWatch.id, quotaSlot, { token: activeToken, nowMs })
          return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
        }
        const reason = String(rt.redactSecrets?.(error?.message ?? String(error)) ?? error?.message ?? error).slice(0, 300)
        let dlqPersisted = skipDlqOnError
        if (!skipDlqOnError) {
          const matchSnap = snapshotWatchMatch(liveWatch)
          const dlqEntry = {
            id: newDlqId(),
            deliveryKey: dKey,
            eventId: event.id,
            watchId: liveWatch.id,
            watchKind: liveWatch.kind,
            createdBy: liveWatch.createdBy ?? 'user',
            subId: liveWatch.id,
            subName: liveWatch.name || '',
            watchName: liveWatch.name || '',
            target: liveWatch.target,
            mode: liveWatch.mode,
            privateBotId: decisionPrivateBotId ?? null,
            eventPrivateBotId: event?.privateBotId ?? null,
            ...(matchSnap ? { match: matchSnap } : {}),
            ...(liveWatch?.config?.mandate && typeof liveWatch.config.mandate === 'object'
              ? { mandate: { ...liveWatch.config.mandate } }
              : {}),
            ...(liveWatch?.config?.speculative === true || liveWatch?.speculative === true
              ? { speculative: true }
              : {}),
            summary: event.summary,
            reason,
            time: nowMs,
          }
          try {
            const persisted = persistDeadLetters([dlqEntry], activeToken, { nowMs })
            dlqPersisted = persisted.results.length > 0
          } catch (dlqErr) {
            if (dlqErr?.code === 'ELOCKLOST' || dlqErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
              return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
            }
            rt.warn?.('ds-bot: failed to persist DLQ entry for %s: %s', dKey, dlqErr?.message ?? dlqErr)
          }
        }
        if (!dlqPersisted) {
          // Do NOT write terminal `failed_dlq`, complete a one-shot watch, or remove pending
          // when DLQ durability failed — retain pending for retry/recovery so the event is not lost.
          return { outcome: 'failed_dlq', reason, bookkeepingComplete: false, privateTarget: targetPrivate }
        }
        let failedBookkeepingComplete = true
        try {
          await eventLedger.recordDecision({
            eventId: event.id,
            deliveryKey: dKey,
            watchId: liveWatch.id,
            subId: liveWatch.id,
            outcome: 'failed_dlq',
            reason,
            target: liveWatch.target,
            ...foldedDecisionField,
          }, { privateBotId: decisionPrivateBotId, nowMs })
        } catch (decErr) {
          failedBookkeepingComplete = false
          if (decErr?.code === 'ELOCKLOST' || decErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
            return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
          }
          rt.warn?.('ds-bot: failed to record failed_dlq decision for %s: %s', dKey, decErr?.message ?? decErr)
        }
        if (!isVirtual && liveWatch.persistent === false) {
          try {
            completeWatch(liveWatch.id, {
              nowMs,
              keepDeliveryKey: failedBookkeepingComplete ? undefined : dKey,
              token: activeToken,
            })
          } catch (cmpErr) {
            failedBookkeepingComplete = false
            if (cmpErr?.code === 'ELOCKLOST' || cmpErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
              return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
            }
            rt.warn?.('ds-bot: failed to complete one-shot watch %s after failed_dlq: %s', liveWatch.id, cmpErr?.message ?? cmpErr)
          }
        }
        if (failedBookkeepingComplete) {
          try {
            removeOwnPending()
          } catch (remErr) {
            if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(activeToken)) {
              rt.warn?.('ds-bot: failed to remove pending entry %s after failed_dlq: %s', dKey, remErr?.message ?? remErr)
            }
          }
        }
        return {
          outcome: 'failed_dlq',
          reason,
          ...(failedBookkeepingComplete ? {} : { bookkeepingComplete: false }),
          privateTarget: targetPrivate,
        }
      }

      if (!isTokenValid(activeToken)) {
        return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
      }
      if (delivery.overflow) {
        rollbackQuotaSlot(liveWatch.id, quotaSlot, { token: activeToken, nowMs })
        const detail = delivery.reason || 'Context queue limit reached'
        let overflowPausedOk = isVirtual
        let overflowCbPreserved = true
        let overflowDlqPersisted = isVirtual
        if (!isVirtual) {
          try {
            const paused = pauseWatch(liveWatch.id, 'context_queue_full', {
              status: 'paused',
              lastError: detail,
              nowMs,
              excludeDeliveryKey: dKey,
              keepDeliveryKeys: keepPendingKeys,
              token: activeToken,
            })
            if (!paused) {
              return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
            }
            overflowPausedOk = true
            overflowCbPreserved = await flushCircuitBreakDecisions(liveWatch.id)
          } catch (pauseErr) {
            if (pauseErr?.code === 'ELOCKLOST' || pauseErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
              return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
            }
            rt.warn?.('ds-bot: failed to pause overflowed watch %s: %s', liveWatch.id, pauseErr?.message ?? pauseErr)
          }
          if (!overflowPausedOk) {
            return {
              outcome: 'paused_context_queue_full',
              reason: detail,
              pauseReason: 'context_queue_full',
              overflow: true,
              bookkeepingComplete: false,
              privateTarget: targetPrivate,
            }
          }
          const matchSnap = snapshotWatchMatch(liveWatch)
          const overflowDlqEntry = {
            id: newDlqId(),
            deliveryKey: dKey,
            eventId: event.id,
            watchId: liveWatch.id,
            watchKind: liveWatch.kind,
            createdBy: liveWatch.createdBy ?? 'user',
            subId: liveWatch.id,
            subName: liveWatch.name || '',
            watchName: liveWatch.name || '',
            target: liveWatch.target,
            mode: liveWatch.mode,
            privateBotId: decisionPrivateBotId ?? null,
            eventPrivateBotId: event?.privateBotId ?? null,
            ...(matchSnap ? { match: matchSnap } : {}),
            ...(liveWatch?.config?.mandate && typeof liveWatch.config.mandate === 'object'
              ? { mandate: { ...liveWatch.config.mandate } }
              : {}),
            ...(liveWatch?.config?.speculative === true || liveWatch?.speculative === true
              ? { speculative: true }
              : {}),
            summary: event.summary,
            reason: detail,
            pauseReason: 'context_queue_full',
            time: nowMs,
          }
          try {
            const persisted = persistDeadLetters([overflowDlqEntry], activeToken, { nowMs })
            overflowDlqPersisted = isTokenValid(activeToken) && persisted.results.length > 0
          } catch (dlqErr) {
            if (dlqErr?.code === 'ELOCKLOST' || dlqErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
              return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
            }
            rt.warn?.('ds-bot: failed to persist context-overflow DLQ entry for %s: %s', dKey, dlqErr?.message ?? dlqErr)
          }
        }
        if (!overflowDlqPersisted) {
          if (!isTokenValid(activeToken)) {
            return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
          }
          return {
            outcome: 'paused_context_queue_full',
            reason: detail,
            pauseReason: 'context_queue_full',
            overflow: true,
            bookkeepingComplete: false,
            privateTarget: targetPrivate,
          }
        }
        let overflowBookkeepingComplete = true
        try {
          await eventLedger.recordDecision({
            eventId: event.id,
            deliveryKey: dKey,
            watchId: liveWatch.id,
            subId: liveWatch.id,
            outcome: 'paused_context_queue_full',
            reason: detail,
            target: liveWatch.target,
          }, { privateBotId: decisionPrivateBotId, nowMs })
        } catch (decErr) {
          overflowBookkeepingComplete = false
          if (decErr?.code === 'ELOCKLOST' || decErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
            return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
          }
          rt.warn?.('ds-bot: failed to record paused_context_queue_full decision for %s: %s', dKey, decErr?.message ?? decErr)
        }
        if (overflowBookkeepingComplete) {
          try {
            removeOwnPending()
          } catch (remErr) {
            if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(activeToken)) {
              rt.warn?.('ds-bot: failed to remove pending entry %s after paused_context_queue_full: %s', dKey, remErr?.message ?? remErr)
            }
          }
        }
        if (!isVirtual) {
          try {
            await onCircuitBreak?.(liveWatch, event, detail)
          } catch (cbNotifyErr) {
            rt.warn?.('ds-bot: onCircuitBreak callback failed for %s: %s', liveWatch.id, cbNotifyErr?.message ?? cbNotifyErr)
          }
        }
        const allOverflowBookkeepingComplete = overflowBookkeepingComplete && overflowCbPreserved
        return {
          outcome: 'paused_context_queue_full',
          reason: detail,
          pauseReason: 'context_queue_full',
          overflow: true,
          ...(allOverflowBookkeepingComplete ? {} : { bookkeepingComplete: false }),
          privateTarget: targetPrivate,
        }
      }

      // Delivery is confirmed accepted by the target. Post-delivery bookkeeping errors
      // must NEVER write `failed_dlq` or enqueue into DLQ (which would replay with a fresh
      // key and double-deliver). Retain `pendingDeliveries` when terminal bookkeeping fails
      // so idempotent recovery reconciles the target receipt without re-delivering.
      const { outcome, sessionId, deduplicated = false } = delivery
      let bookkeepingComplete = true
      try {
        markPendingTargetAccepted(dKey, { outcome, sessionId, at: nowMs }, activeToken)
      } catch (err) {
        if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
          return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
        }
        rt.warn?.('ds-bot: failed to mark pending targetAccepted for %s after confirmed delivery: %s', dKey, err?.message ?? err)
      }
      if (!isVirtual && !deduplicated) {
        try {
          recordWatchHit(liveWatch.id, { nowMs, token: activeToken })
        } catch (err) {
          if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
            return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
          }
          rt.warn?.('ds-bot: failed to record watch hit for %s after confirmed delivery: %s', liveWatch.id, err?.message ?? err)
        }
      }
      try {
        await eventLedger.recordDecision({
          eventId: event.id,
          deliveryKey: dKey,
          watchId: liveWatch.id,
          subId: liveWatch.id,
          outcome,
          target: liveWatch.target,
          ...(sessionId ? { sessionId } : {}),
          ...(coalescedCount > 1 ? { coalescedCount } : {}),
          ...foldedDecisionField,
          ...(deduplicated ? { deduplicated: true } : {}),
        }, { privateBotId: decisionPrivateBotId, nowMs })
      } catch (err) {
        bookkeepingComplete = false
        if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
          return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
        }
        rt.warn?.('ds-bot: failed to record delivery decision for %s after confirmed delivery: %s', dKey, err?.message ?? err)
      }
      if (!isVirtual && liveWatch.persistent === false) {
        try {
          completeWatch(liveWatch.id, {
            nowMs,
            keepDeliveryKey: bookkeepingComplete ? undefined : dKey,
            token: activeToken,
          })
        } catch (err) {
          bookkeepingComplete = false
          if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
            return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey, privateTarget: targetPrivate }
          }
          rt.warn?.('ds-bot: failed to complete one-shot watch %s after confirmed delivery: %s', liveWatch.id, err?.message ?? err)
        }
      }
      if (bookkeepingComplete) {
        try {
          removeOwnPending()
        } catch (err) {
          if (err?.code !== 'ELOCKLOST' && err?.code !== 'bot/read-only' && isTokenValid(activeToken)) {
            rt.warn?.('ds-bot: failed to remove pending entry %s after confirmed delivery: %s', dKey, err?.message ?? err)
          }
        }
      }
      return {
        ok: true,
        outcome,
        sessionId,
        ...(deduplicated ? { deduplicated: true } : {}),
        ...(bookkeepingComplete ? {} : { bookkeepingComplete: false }),
        targetKey: tKey,
        privateTarget: targetPrivate,
      }
    } finally {
      if (inFlightDeliveries.get(dKey) === flightToken) inFlightDeliveries.delete(dKey)
    }
  }

  function ensureQuietDrainTimer(token) {
    if (quietTimer !== null || disposed) return
    quietTimer = setInterval(() => {
      if (!isTokenValid(token)) return
      void drainDeferred(Date.now(), { token }).catch(err => rt.warn?.('ds-bot: quiet-hour drain failed: %s', err))
    }, quietDrainMs())
    quietTimer.unref?.()
  }

  // Re-verifies live API token authorization (existence, revocation, pause, expiry,
  // `event:ingest` scope, and current target whitelist / Bot privacy) during cold
  // restart recovery and deferred/coalesced delivery retries.
  function createRecoveryAccessChecker(ev) {
    if (ev?.meta?.principalScoped !== true) return undefined
    if (typeof rt.apiPrincipalByKeyId !== 'function') return undefined
    const keyId = typeof ev?.meta?.keyId === 'string' ? ev.meta.keyId.trim() : ''
    if (!keyId) return () => false
    return (target) => {
      const livePrincipal = rt.apiPrincipalByKeyId(keyId)
      if (!livePrincipal) return false
      if (typeof livePrincipal.hasScope === 'function' && !livePrincipal.hasScope('event:ingest')) {
        return false
      }
      if (!target) return true
      if (target.kind === 'bot') {
        return typeof livePrincipal.canAccessBot === 'function' ? livePrincipal.canAccessBot(target.botId) === true : false
      }
      if (target.kind === 'room') {
        if (typeof livePrincipal.canAccessRoom === 'function') return livePrincipal.canAccessRoom(target.roomId) === true
        if (typeof livePrincipal.canAccessGroup === 'function') return livePrincipal.canAccessGroup(target.roomId) === true
        return false
      }
      return true
    }
  }

  function eventPrincipalGroupSuffix(event) {
    if (event?.meta?.principalScoped !== true) return ''
    const keyId = typeof event?.meta?.keyId === 'string' ? event.meta.keyId.trim() : ''
    return `\u0000p:${keyId}`
  }

  async function drainDeferred(nowMs = Date.now(), { token: explicitToken } = {}) {
    const token = tryCaptureToken(explicitToken)
    if (token === undefined || (leaseFence && !token) || deferredQueue.size === 0) return 0
    let drained = 0
    try {
    for (const [watchId, queue] of Array.from(deferredQueue.entries())) {
      if (!isTokenValid(token)) break
      const watch = watches.find(w => w.id === watchId && w.enabled && w.status === 'active')
      if (!watch) {
        const liveWatch = watches.find(w => w.id === watchId)
        const isCircuitBroken = Boolean(
          liveWatch
          && liveWatch.status === 'paused'
          && CIRCUIT_BREAK_DLQ_REASONS.has(liveWatch.pauseReason),
        )
        const cbItems = []
        const staleItems = []
        for (const item of queue) {
          const dKey = item?.deliveryKey
          if (liveWatch && isClaimedForDelivery(liveWatch, dKey)) {
            if (dKey) {
              try {
                promotePendingToImmediate(dKey, { nowMs, token, mode: liveWatch?.mode, target: liveWatch?.target })
              } catch { /* Phase 2 recovery also reconciles claimed one-shot entries */ }
              onRecoveryNeeded?.(token)
            }
            continue
          }
          const pendingRec = dKey ? pendingDeliveries.find(p => p.deliveryKey === dKey) : null
          if (dKey && hasDeliveryAttemptOrReceipt(pendingRec)) {
            try {
              promotePendingToImmediate(dKey, { nowMs, token, mode: liveWatch?.mode, target: liveWatch?.target })
            } catch { /* Phase 2 recovery also reconciles deferred entries with attempts/receipts */ }
            onRecoveryNeeded?.(token)
            continue
          }
          if (
            isCircuitBroken
            && matchesCircuitBreakSourceVersion(liveWatch, item.watchVersion, dKey)
          ) {
            cbItems.push(item)
          } else {
            staleItems.push(item)
          }
        }
        let retainCbItems = false
        if (cbItems.length > 0) {
          const cbCandidates = cbItems
            .filter(item => item?.event?.id)
            .map(item => ({
              event: item.event,
              eventId: item.event.id,
              deliveryKey: item.deliveryKey,
              privateBotId: item.privateBotId ?? undefined,
            }))
          if (cbCandidates.length > 0) {
            try {
              await preserveEventsOnCircuitBreak(liveWatch, cbCandidates, {
                pauseReason: liveWatch.pauseReason,
                reason: liveWatch.lastError || `Watch paused (${liveWatch.pauseReason})`,
                nowMs,
                token,
              })
            } catch (err) {
              retainCbItems = true
              if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || !isTokenValid(token)) {
                break
              }
              rt.warn?.('ds-bot: failed to preserve circuit-broken deferred events to DLQ for %s: %s', watchId, err?.message ?? err)
            }
          }
          if (!retainCbItems) {
            const cbKeys = new Set(cbItems.map(item => item.deliveryKey).filter(Boolean))
            try {
              removePendingKeys(cbKeys, token)
            } catch (remErr) {
              if (remErr?.code === 'ELOCKLOST' || remErr?.code === 'bot/read-only' || !isTokenValid(token)) {
                break
              }
              rt.warn?.('ds-bot: failed to remove circuit-broken deferred pending keys for %s: %s', watchId, remErr?.message ?? remErr)
            }
            drained += cbItems.length
          }
        }
        const staleKeys = new Set()
        const retainedStaleItems = []
        let abortedOnStale = false
        for (const item of staleItems) {
          const dKey = item?.deliveryKey
          if (!dKey) continue
          if (item?.event?.id && !eventLedger.hasTerminalDecision?.(dKey, {
            eventId: item.event.id,
            watchId,
            privateBotId: item.privateBotId ?? undefined,
            nowMs,
            includeFolded: false,
          })) {
            try {
              await eventLedger.recordDecision({
                eventId: item.event.id,
                deliveryKey: dKey,
                watchId,
                subId: watchId,
                outcome: 'skipped_stale_watch',
                reason: 'Watch disabled, deleted, or modified before deferred drain',
                target: liveWatch?.target ?? null,
              }, { privateBotId: item.privateBotId ?? undefined, nowMs })
            } catch (err) {
              if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || !isTokenValid(token)) {
                abortedOnStale = true
                break
              }
              rt.warn?.('ds-bot: failed to record skipped_stale_watch for deferred %s: %s', dKey, err?.message ?? err)
              retainedStaleItems.push(item)
              continue
            }
          }
          staleKeys.add(dKey)
        }
        if (abortedOnStale) break
        if (staleKeys.size > 0) {
          try {
            removePendingKeys(staleKeys, token)
          } catch (remErr) {
            if (remErr?.code === 'ELOCKLOST' || remErr?.code === 'bot/read-only' || !isTokenValid(token)) {
              break
            }
            rt.warn?.('ds-bot: failed to remove stale deferred pending keys for %s: %s', watchId, remErr?.message ?? remErr)
          }
        }
        const retainedItems = [...(retainCbItems ? cbItems : []), ...retainedStaleItems]
        if (retainedItems.length > 0) {
          deferredQueue.set(watchId, retainedItems)
        } else {
          deferredQueue.delete(watchId)
        }
        continue
      }
      if (isQuietNow(fastPathOf(watch).quietHours, nowMs)) continue
      deferredQueue.delete(watchId)
      const byEntity = new Map()
      for (const item of queue) {
        const key = (item.event.entityKey || item.event.id) + eventPrincipalGroupSuffix(item.event)
        const prev = byEntity.get(key)
        const keys = prev ? prev.deliveryKeys : new Set()
        const folded = prev ? prev.folded : []
        if (prev?.event && prev?.deliveryKey && prev.deliveryKey !== item.deliveryKey) {
          folded.push({
            eventId: prev.event.id,
            deliveryKey: prev.deliveryKey,
            privateBotId: prev.privateBotId ?? undefined,
            eventPrivateBotId: prev.event.privateBotId ?? null,
          })
        }
        if (item.deliveryKey) keys.add(item.deliveryKey)
        byEntity.set(key, {
          event: item.event,
          privateBotId: item.privateBotId,
          watchVersion: item.watchVersion ?? watch.version,
          deliveryKey: item.deliveryKey,
          deliveryKeys: keys,
          folded,
          rawItems: [...(prev?.rawItems ?? []), item],
          count: (prev?.count ?? 0) + 1,
        })
      }
      const unresolvedRawItems = []
      const remainingDrainKeys = new Set()
      const entityItems = Array.from(byEntity.values())
      for (const item of entityItems) {
        for (const k of item.deliveryKeys ?? []) remainingDrainKeys.add(k)
      }
      let circuitBreak = null
      let entityIdx = 0
      let currentItemPromoted = false
      try {
      for (; entityIdx < entityItems.length; entityIdx += 1) {
        currentItemPromoted = false
        const item = entityItems[entityIdx]
        if (!isTokenValid(token)) break
        if (circuitBreak !== null) {
          const pausedWatch = watches.find(w => w.id === watch.id) ?? watch
          try {
            await preserveEventsOnCircuitBreak(
              pausedWatch,
              (item.rawItems ?? []).map(raw => ({
                event: raw.event,
                eventId: raw.event?.id,
                deliveryKey: raw.deliveryKey,
                privateBotId: raw.privateBotId ?? undefined,
              })),
              {
                pauseReason: circuitBreak.pauseReason,
                reason: circuitBreak.reason,
                nowMs,
                token,
              },
            )
            for (const k of item.deliveryKeys ?? []) remainingDrainKeys.delete(k)
            removePendingKeys(item.deliveryKeys, token)
            drained += 1
          } catch (err) {
            if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || !isTokenValid(token)) {
              break
            }
            rt.warn?.('ds-bot: failed to preserve circuit-broken deferred events to DLQ for %s: %s', watch.id, err?.message ?? err)
            unresolvedRawItems.push(...(item.rawItems ?? []))
          }
          continue
        }
        const rawList = Array.isArray(item.rawItems) && item.rawItems.length > 0
          ? item.rawItems
          : [{ event: item.event, deliveryKey: item.deliveryKey, privateBotId: item.privateBotId, watchVersion: item.watchVersion }]
        const deniedRaw = []
        const allowedRaw = []
        for (const raw of rawList) {
          const acc = createRecoveryAccessChecker(raw?.event)
          if (typeof acc === 'function' && !acc(watch.target)) deniedRaw.push(raw)
          else allowedRaw.push(raw)
        }
        if (deniedRaw.length > 0) {
          const deniedKeys = new Set()
          let abortedOnDenied = false
          let failedDenied = false
          for (const raw of deniedRaw) {
            if (raw?.event?.id && !eventLedger.hasTerminalDecision?.(raw.deliveryKey, {
              eventId: raw.event.id,
              watchId: watch.id,
              targetKey: targetKey(watch.target),
              privateBotId: raw.privateBotId,
              nowMs,
              includeFolded: false,
            })) {
              try {
                await eventLedger.recordDecision({
                  eventId: raw.event.id,
                  deliveryKey: raw.deliveryKey,
                  watchId: watch.id,
                  subId: watch.id,
                  outcome: 'denied_source_scope',
                  reason: 'Principal is no longer authorized to deliver to this target',
                  target: watch.target,
                }, { privateBotId: raw.privateBotId, nowMs })
              } catch (denErr) {
                if (denErr?.code === 'ELOCKLOST' || denErr?.code === 'bot/read-only' || !isTokenValid(token)) {
                  abortedOnDenied = true
                  break
                }
                rt.warn?.('ds-bot: failed to record denied_source_scope for deferred %s: %s', raw.deliveryKey, denErr?.message ?? denErr)
                unresolvedRawItems.push(raw)
                failedDenied = true
                continue
              }
            }
            if (raw?.deliveryKey) deniedKeys.add(raw.deliveryKey)
          }
          if (abortedOnDenied) break
          for (const k of deniedKeys) remainingDrainKeys.delete(k)
          if (deniedKeys.size > 0) {
            try {
              removePendingKeys(deniedKeys, token)
            } catch (remErr) {
              if (remErr?.code === 'ELOCKLOST' || remErr?.code === 'bot/read-only' || !isTokenValid(token)) {
                break
              }
              rt.warn?.('ds-bot: failed to remove denied deferred pending keys for %s: %s', watch.id, remErr?.message ?? remErr)
            }
          }
          if (allowedRaw.length === 0) continue
          if (failedDenied) {
            unresolvedRawItems.push(...allowedRaw)
            continue
          }
        }
        const effRaw = allowedRaw
        const effLeader = effRaw[effRaw.length - 1]
        const effFolded = effRaw.slice(0, -1)
          .filter(raw => raw?.event?.id && raw?.deliveryKey && raw.deliveryKey !== effLeader.deliveryKey)
          .map(raw => ({
            eventId: raw.event.id,
            deliveryKey: raw.deliveryKey,
            privateBotId: raw.privateBotId ?? undefined,
            eventPrivateBotId: raw.event.privateBotId ?? null,
          }))
        const effDeliveryKeys = new Set(effRaw.map(raw => raw?.deliveryKey).filter(Boolean))
        const effItem = deniedRaw.length > 0
          ? {
              event: effLeader.event,
              privateBotId: effLeader.privateBotId,
              watchVersion: effLeader.watchVersion ?? watch.version,
              deliveryKey: effLeader.deliveryKey,
              deliveryKeys: effDeliveryKeys,
              folded: effFolded,
              rawItems: effRaw,
              count: effRaw.length,
            }
          : item
        const itemFoldedKeys = (effItem.folded ?? []).map(f => f?.deliveryKey).filter(Boolean)
        const foldedKeysSet = itemFoldedKeys.length > 0 ? new Set(itemFoldedKeys) : undefined
        // Detach and promote the leader pending entry to `kind: 'immediate'` with its folded
        // batch BEFORE `deliverNow` can write `attemptedSessionIds`/`targetAccepted`, dropping
        // raw folded deferred duplicates atomically so neither crash-restart nor same-entity
        // follow-up arrivals can strand or re-fold this delivery.
        if (effItem.deliveryKey) {
          let promoted = false
          try {
            promoted = promotePendingToImmediate(effItem.deliveryKey, {
              nowMs,
              token,
              mode: watch.mode,
              target: watch.target,
              folded: effItem.folded,
              foldedDeliveryKeys: itemFoldedKeys,
              coalescedCount: effItem.count,
              removeKeys: foldedKeysSet,
              fallbackEntry: {
                eventId: effItem.event.id,
                event: effItem.event,
                watchId: watch.id,
                watchVersion: effItem.watchVersion,
                mode: watch.mode,
                target: watch.target,
                targetKey: targetKey(watch.target),
                privateBotId: effItem.privateBotId ?? null,
                createdAt: effItem.rawItems?.[0]?.at ?? nowMs,
              },
            })
          } catch (promErr) {
            if (promErr?.code === 'ELOCKLOST' || promErr?.code === 'bot/read-only' || !isTokenValid(token)) {
              break
            }
            rt.warn?.('ds-bot: failed to promote deferred pending entry %s before drain delivery: %s', effItem.deliveryKey, promErr?.message ?? promErr)
            unresolvedRawItems.push(...effItem.rawItems)
            continue
          }
          if (!isTokenValid(token)) break
          if (!promoted) {
            rt.warn?.('ds-bot: deferred pending entry %s was not promoted to immediate; keeping deferred for retry', effItem.deliveryKey)
            unresolvedRawItems.push(...effItem.rawItems)
            continue
          }
          currentItemPromoted = true
        }
        const retryEntryForItem = () => ({
          watchId: watch.id,
          watchVersion: effItem.watchVersion,
          deliveryKey: effItem.deliveryKey,
          coalesceKey: `${watch.id}\u0000${(effItem.event.entityKey || effItem.event.id) + eventPrincipalGroupSuffix(effItem.event)}`,
          latestEvent: effItem.event,
          privateBotId: effItem.privateBotId,
          count: effItem.count,
          folded: Array.isArray(effItem.folded) ? effItem.folded.slice() : [],
          dueAt: nowMs,
          createdAt: effItem.rawItems?.[0]?.at ?? nowMs,
          fromDeferred: true,
          token,
        })
        let res
        try {
          res = await deliverNow(effItem.event, watch, {
            privateBotId: effItem.privateBotId,
            expectedVersion: effItem.watchVersion,
            deliveryKey: effItem.deliveryKey,
            keepPendingKeys: remainingDrainKeys,
            deferPendingRemoval: true,
            foldedDeliveryKeys: itemFoldedKeys,
            nowMs,
            coalescedCount: effItem.count,
            token,
          })
        } catch (delErr) {
          if (delErr?.code === 'ELOCKLOST' || delErr?.code === 'bot/read-only' || !isTokenValid(token)) {
            break
          }
          rt.warn?.('ds-bot: deferred drain deliverNow failed for %s: %s', effItem.deliveryKey, delErr?.message ?? delErr)
          if (currentItemPromoted && pendingDeliveries.some(p => p.deliveryKey === effItem.deliveryKey)) {
            requeueCoalescedForStatusRetry(retryEntryForItem(), token)
            onRecoveryNeeded?.(token)
          } else if (!currentItemPromoted) {
            unresolvedRawItems.push(...(effItem.rawItems ?? []))
          }
          continue
        }
        if (res?.outcome === 'paused_rate_limit' || res?.outcome === 'paused_context_queue_full') {
          const pauseReason = res.pauseReason || (res.outcome === 'paused_context_queue_full' ? 'context_queue_full' : 'rate_limit')
          const pausedWatch = watches.find(w => w.id === watch.id)
          const actuallyPaused = Boolean(
            pausedWatch
            && pausedWatch.status === 'paused'
            && CIRCUIT_BREAK_DLQ_REASONS.has(pausedWatch.pauseReason),
          )
          if (actuallyPaused) {
            circuitBreak = {
              pauseReason: pausedWatch.pauseReason,
              reason: res.reason || pausedWatch.lastError || `Watch paused (${pausedWatch.pauseReason})`,
            }
          }
          if (res.bookkeepingComplete === false || !actuallyPaused) {
            if (pendingDeliveries.some(p => p.deliveryKey === effItem.deliveryKey)) {
              requeueCoalescedForStatusRetry(retryEntryForItem(), token)
              onRecoveryNeeded?.(token)
            }
            continue
          }
          const foldedRaw = (effItem.rawItems ?? []).filter(raw => raw?.deliveryKey !== effItem.deliveryKey)
          let foldedPreserved = true
          if (foldedRaw.length > 0) {
            try {
              await preserveEventsOnCircuitBreak(
                pausedWatch,
                foldedRaw.map(raw => ({
                  event: raw.event,
                  eventId: raw.event?.id,
                  deliveryKey: raw.deliveryKey,
                  privateBotId: raw.privateBotId ?? undefined,
                })),
                {
                  pauseReason: circuitBreak?.pauseReason ?? pauseReason,
                  reason: circuitBreak?.reason ?? (res.reason || `Watch paused (${pauseReason})`),
                  nowMs,
                  token,
                },
              )
            } catch (cbErr) {
              foldedPreserved = false
              if (cbErr?.code === 'ELOCKLOST' || cbErr?.code === 'bot/read-only' || !isTokenValid(token)) {
                break
              }
              rt.warn?.('ds-bot: failed to preserve folded circuit-broken deferred events for %s: %s', watch.id, cbErr?.message ?? cbErr)
            }
          }
          if (foldedPreserved) {
            for (const k of effItem.deliveryKeys ?? []) remainingDrainKeys.delete(k)
            try {
              removePendingKeys(effItem.deliveryKeys, token)
            } catch (remErr) {
              if (remErr?.code === 'ELOCKLOST' || remErr?.code === 'bot/read-only' || !isTokenValid(token)) {
                break
              }
              rt.warn?.('ds-bot: failed to remove circuit-broken deferred pending keys for %s: %s', watch.id, remErr?.message ?? remErr)
              onRecoveryNeeded?.(token)
            }
            drained += 1
          } else if (pendingDeliveries.some(p => p.deliveryKey === effItem.deliveryKey)) {
            requeueCoalescedForStatusRetry(retryEntryForItem(), token)
            onRecoveryNeeded?.(token)
          }
        } else if (res?.outcome === 'deferred_status_unknown' || res?.bookkeepingComplete === false) {
          // Entry was promoted to `kind: 'immediate'` before delivery: NEVER re-push into
          // `deferredQueue` (which could fold already-attempted/accepted E1 under a future E2).
          // Schedule in-process retry so recovery reconciles it cleanly.
          if (pendingDeliveries.some(p => p.deliveryKey === effItem.deliveryKey)) {
            requeueCoalescedForStatusRetry(retryEntryForItem(), token)
            onRecoveryNeeded?.(token)
          }
        } else if (res?.outcome !== 'aborted_lease_lost' && res?.outcome !== 'in_flight') {
          try {
            await recordFoldedTerminalOutcomes(effItem.folded, res, {
              watchId: watch.id,
              deliveryKey: effItem.deliveryKey,
              target: watch.target,
              nowMs,
            })
          } catch (foldErr) {
            if (foldErr?.code === 'ELOCKLOST' || foldErr?.code === 'bot/read-only' || !isTokenValid(token)) {
              break
            }
            rt.warn?.('ds-bot: deferred drain recordFoldedTerminalOutcomes failed for %s: %s', effItem.deliveryKey, foldErr?.message ?? foldErr)
            if (pendingDeliveries.some(p => p.deliveryKey === effItem.deliveryKey)) {
              requeueCoalescedForStatusRetry(retryEntryForItem(), token)
              onRecoveryNeeded?.(token)
            }
            continue
          }
          for (const k of effItem.deliveryKeys ?? []) remainingDrainKeys.delete(k)
          try {
            removePendingKeys(effItem.deliveryKeys, token)
          } catch (remErr) {
            if (remErr?.code === 'ELOCKLOST' || remErr?.code === 'bot/read-only' || !isTokenValid(token)) {
              break
            }
            rt.warn?.('ds-bot: failed to remove drained deferred pending keys for %s: %s', watch.id, remErr?.message ?? remErr)
            onRecoveryNeeded?.(token)
          }
          drained += 1
        }
      }
      } finally {
        if (isTokenValid(token)) {
          const unvisitedRaw = []
          const startUnvisited = currentItemPromoted ? entityIdx + 1 : entityIdx
          for (let u = startUnvisited; u < entityItems.length; u += 1) {
            unvisitedRaw.push(...(entityItems[u]?.rawItems ?? []))
          }
          const toRestore = [...unresolvedRawItems, ...unvisitedRaw]
          if (toRestore.length > 0) {
            const newlyQueued = deferredQueue.get(watchId) ?? []
            deferredQueue.set(watchId, [...toRestore, ...newlyQueued])
          }
        }
      }
    }
    } finally {
      if (deferredQueue.size > 0 && isTokenValid(token)) {
        ensureQuietDrainTimer(token)
      } else if (deferredQueue.size === 0 && quietTimer !== null) {
        clearInterval(quietTimer)
        quietTimer = null
      }
    }
    return drained
  }

  async function recordFoldedTerminalOutcomes(folded, res, { watchId, deliveryKey, target, nowMs = Date.now() } = {}) {
    if (!Array.isArray(folded) || folded.length === 0) return
    const isRejectedLeader = res?.outcome === 'skipped_stale_watch'
      || res?.outcome === 'denied_source_scope'
      || res?.outcome === 'blocked_causal_loop'
    const outcome = isRejectedLeader ? res.outcome : 'coalesced_into'
    const reason = isRejectedLeader
      ? (res.reason || 'Coalesced batch rejected before delivery')
      : deliveryKey
    const tKey = target ? targetKey(target) : undefined
    for (const prevItem of folded) {
      if (!prevItem?.eventId || !prevItem?.deliveryKey) continue
      if (!eventLedger.hasTerminalDecision?.(prevItem.deliveryKey, {
        eventId: prevItem.eventId,
        watchId,
        ...(tKey ? { targetKey: tKey } : {}),
        privateBotId: prevItem.privateBotId ?? undefined,
        nowMs,
        includeFolded: false,
      })) {
        await eventLedger.recordDecision({
          eventId: prevItem.eventId,
          deliveryKey: prevItem.deliveryKey,
          watchId,
          subId: watchId,
          outcome,
          reason,
          target: target ?? null,
        }, { privateBotId: prevItem.privateBotId ?? undefined, nowMs })
      }
    }
  }

  function requeueCoalescedForStatusRetry(entry, activeToken) {
    if (disposed || !isTokenValid(activeToken) || !entry?.deliveryKey) return
    const dKey = entry.deliveryKey
    clearCoalesceRetry(dKey)
    const attempt = Number.isInteger(entry.retryAttempt) ? entry.retryAttempt : 0
    const retryMs = Math.min(COALESCE_STATUS_RETRY_MAX_MS, statusRetryBaseMs() * (2 ** Math.min(attempt, 5)))
    const nextDueAt = Date.now() + retryMs
    const nextEntry = {
      ...entry,
      retryAttempt: attempt + 1,
      dueAt: nextDueAt,
      token: activeToken,
      timer: setTimeout(() => {
        coalesceRetryMap.delete(dKey)
        if (!isTokenValid(activeToken)) return
        void flushCoalescedEntry(nextEntry, { token: activeToken }).catch(err => rt.warn?.('ds-bot: coalesce retry flush failed: %s', err))
      }, retryMs),
    }
    nextEntry.timer.unref?.()
    coalesceRetryMap.set(dKey, nextEntry)
  }

  async function flushCoalescedEntry(entry, { token: explicitToken, nowMs = Date.now(), keepPendingKeys } = {}) {
    if (!entry) return null
    const token = tryCaptureToken(explicitToken ?? entry.token)
    if (token === undefined || (leaseFence && !token)) return null
    const dKey = entry.deliveryKey
    const runFlush = async () => {
      const flushToken = Symbol('coalesce-flush')
      let extraFlushingKey = null
      if (dKey) {
        clearCoalesceRetry(dKey)
        flushingCoalescedKeys.set(dKey, flushToken)
      }
      try {
      const existingPending = dKey ? pendingDeliveries.find(p => p.deliveryKey === dKey) : null
      const acceptedReceipt = dKey ? matchingTargetAccepted(existingPending?.targetAccepted, dKey) : null
      const hasPriorAttemptOrReceipt = Boolean(existingPending && hasDeliveryAttemptOrReceipt(existingPending))
      const liveWatch = watches.find(w => w.id === entry.watchId)

      const reconcileCoalescedIfAlreadyAccepted = async (targetWatch) => {
        if (!hasPriorAttemptOrReceipt) return null
        const fallbackTarget = targetWatch?.target
          ?? existingPending?.target
          ?? (existingPending?.targetKey?.startsWith('room:')
            ? { kind: 'room', roomId: existingPending.targetKey.slice(5) }
            : (existingPending?.targetKey?.startsWith('bot:') ? { kind: 'bot', botId: existingPending.targetKey.slice(4) } : null))
        let reconciled = acceptedReceipt
        if (!reconciled && (contextQueue.some(q => q.deliveryKey === dKey) || contextConsumedKeys.has(dKey))) {
          reconciled = { outcome: 'context_queued' }
        } else if (!reconciled && (notifyAlerts.some(a => a.deliveryKey === dKey) || notifyReceivedKeys.has(dKey))) {
          reconciled = { outcome: 'notified' }
        } else if (!reconciled && fallbackTarget) {
          try {
            reconciled = await checkTargetAlreadyAccepted(
              { id: entry.watchId, mode: existingPending?.mode ?? targetWatch?.mode ?? 'wake', target: fallbackTarget },
              dKey,
              { attemptedSessionIds: existingPending?.attemptedSessionIds },
            )
          } catch (queryErr) {
            if (queryErr?.code === 'ELOCKLOST' || queryErr?.code === 'bot/read-only' || !isTokenValid(token)) {
              return { outcome: 'aborted_lease_lost', skipped: true }
            }
            reconciled = { uncertain: true, status: 'query_error' }
          }
        }
        if (reconciled?.uncertain === true) {
          requeueCoalescedForStatusRetry(entry, token)
          return { outcome: 'deferred_status_unknown', skipped: true }
        }
        if (!reconciled) return null
        const reconciledRes = {
          outcome: reconciled.outcome,
          deduplicated: true,
          ...(reconciled.sessionId ? { sessionId: reconciled.sessionId } : {}),
        }
        const entryFoldedKeys = (entry.folded ?? []).map(f => f?.deliveryKey).filter(Boolean)
        try {
          await eventLedger.recordDecision({
            eventId: entry.latestEvent.id,
            deliveryKey: dKey,
            watchId: entry.watchId,
            subId: entry.watchId,
            outcome: reconciled.outcome,
            deduplicated: true,
            ...(fallbackTarget ? { target: fallbackTarget } : {}),
            ...(reconciled.sessionId ? { sessionId: reconciled.sessionId } : {}),
            ...(entryFoldedKeys.length > 0 ? { foldedDeliveryKeys: entryFoldedKeys } : {}),
          }, { privateBotId: entry.privateBotId, nowMs })
          await recordFoldedTerminalOutcomes(entry.folded, reconciledRes, {
            watchId: entry.watchId,
            deliveryKey: dKey,
            target: fallbackTarget,
            nowMs,
          })
          finalizeClaimedOneShotIfMatches(entry.watchId, dKey, { nowMs, token })
        } catch (err) {
          if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || !isTokenValid(token)) {
            return { outcome: 'aborted_lease_lost', skipped: true }
          }
          rt.warn?.('ds-bot: failed to reconcile accepted coalesced delivery %s: %s', dKey, err?.message ?? err)
          requeueCoalescedForStatusRetry(entry, token)
          return { ...reconciledRes, bookkeepingComplete: false }
        }
        try {
          removePendingKeys(coalesceEntryKeys(entry), token)
        } catch (remErr) {
          if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(token)) {
            rt.warn?.('ds-bot: failed to remove pending keys after coalesced reconciliation %s: %s', dKey, remErr?.message ?? remErr)
          }
        }
        return reconciledRes
      }

      const eligible = Boolean(liveWatch && (
        (liveWatch.enabled && liveWatch.status === 'active')
        || isClaimedForDelivery(liveWatch, dKey)
      ))
      if (!eligible || (entry.watchVersion != null && liveWatch.version !== entry.watchVersion)) {
        const reconciledRes = await reconcileCoalescedIfAlreadyAccepted(liveWatch)
        if (reconciledRes) return reconciledRes
        if (
          liveWatch
          && liveWatch.status === 'paused'
          && CIRCUIT_BREAK_DLQ_REASONS.has(liveWatch.pauseReason)
          && matchesCircuitBreakSourceVersion(liveWatch, entry.watchVersion, dKey)
        ) {
          const pauseReason = liveWatch.pauseReason
          const detail = liveWatch.lastError || `Watch paused (${pauseReason})`
          try {
            await preserveEventsOnCircuitBreak(liveWatch, coalesceEntryCandidates(entry), {
              pauseReason,
              reason: detail,
              nowMs,
              token,
            })
          } catch (cbErr) {
            if (cbErr?.code === 'ELOCKLOST' || cbErr?.code === 'bot/read-only' || !isTokenValid(token)) {
              return { outcome: 'aborted_lease_lost', skipped: true }
            }
            rt.warn?.('ds-bot: failed to preserve circuit-broken coalesced entry %s to DLQ: %s', dKey, cbErr?.message ?? cbErr)
            requeueCoalescedForStatusRetry(entry, token)
            return { outcome: pauseOutcomeFor(pauseReason), pauseReason, reason: detail, bookkeepingComplete: false }
          }
          removePendingKeys(coalesceEntryKeys(entry), token)
          return { outcome: pauseOutcomeFor(pauseReason), pauseReason, reason: detail }
        }
        const existingLeaderCbDlq = deadLetters.find(d => d.deliveryKey === dKey && CIRCUIT_BREAK_DLQ_REASONS.has(d.pauseReason))
        const foldedWithCbDlq = (entry.folded ?? []).map(prevItem => ({
          prevItem,
          cbDlq: prevItem?.deliveryKey
            ? deadLetters.find(d => d.deliveryKey === prevItem.deliveryKey && CIRCUIT_BREAK_DLQ_REASONS.has(d.pauseReason))
            : null,
        }))
        if (existingLeaderCbDlq || foldedWithCbDlq.some(item => item.cbDlq)) {
          const fallbackPauseReason = existingLeaderCbDlq?.pauseReason
            ?? foldedWithCbDlq.find(item => item.cbDlq)?.cbDlq?.pauseReason
            ?? 'rate_limit'
          const leaderCbOutcome = existingLeaderCbDlq ? pauseOutcomeFor(existingLeaderCbDlq.pauseReason) : 'skipped_stale_watch'
          const leaderCbReason = existingLeaderCbDlq
            ? (existingLeaderCbDlq.reason || `Watch paused (${existingLeaderCbDlq.pauseReason})`)
            : 'Watch disabled, deleted, or modified before coalesced flush'
          const sameOutcomeFoldedKeys = foldedWithCbDlq
            .filter(({ prevItem, cbDlq }) => {
              if (!prevItem?.deliveryKey) return false
              const itemOutcome = cbDlq ? pauseOutcomeFor(cbDlq.pauseReason) : 'skipped_stale_watch'
              return itemOutcome === leaderCbOutcome
            })
            .map(({ prevItem }) => prevItem.deliveryKey)
          try {
            // Record individual folded decisions FIRST so a partial ledger failure never
            // commits a terminal leader `skipped_stale_watch` ahead of DLQ-preserved folded items.
            for (const { prevItem, cbDlq } of foldedWithCbDlq) {
              if (!prevItem?.eventId || !prevItem?.deliveryKey) continue
              if (!eventLedger.hasTerminalDecision?.(prevItem.deliveryKey, {
                eventId: prevItem.eventId,
                watchId: entry.watchId,
                privateBotId: prevItem.privateBotId ?? undefined,
                nowMs,
                includeFolded: false,
              })) {
                await eventLedger.recordDecision({
                  eventId: prevItem.eventId,
                  deliveryKey: prevItem.deliveryKey,
                  watchId: entry.watchId,
                  subId: entry.watchId,
                  outcome: cbDlq ? pauseOutcomeFor(cbDlq.pauseReason) : 'skipped_stale_watch',
                  reason: cbDlq
                    ? (cbDlq.reason || `Watch paused (${cbDlq.pauseReason})`)
                    : 'Watch disabled, deleted, or modified before coalesced flush',
                  target: cbDlq?.target ?? liveWatch?.target ?? null,
                }, { privateBotId: prevItem.privateBotId ?? undefined, nowMs })
              }
            }
            if (!eventLedger.hasTerminalDecision?.(entry.deliveryKey, {
              eventId: entry.latestEvent.id,
              watchId: entry.watchId,
              privateBotId: entry.privateBotId ?? undefined,
              nowMs,
              includeFolded: false,
            })) {
              await eventLedger.recordDecision({
                eventId: entry.latestEvent.id,
                deliveryKey: entry.deliveryKey,
                watchId: entry.watchId,
                subId: entry.watchId,
                outcome: leaderCbOutcome,
                reason: leaderCbReason,
                target: existingLeaderCbDlq?.target ?? liveWatch?.target ?? null,
                ...(sameOutcomeFoldedKeys.length > 0 ? { foldedDeliveryKeys: sameOutcomeFoldedKeys } : {}),
              }, { privateBotId: entry.privateBotId, nowMs })
            }
          } catch (cbErr) {
            if (cbErr?.code === 'ELOCKLOST' || cbErr?.code === 'bot/read-only' || !isTokenValid(token)) {
              return { outcome: 'aborted_lease_lost', skipped: true }
            }
            rt.warn?.('ds-bot: failed to reconcile DLQ-preserved coalesced entry %s: %s', dKey, cbErr?.message ?? cbErr)
            requeueCoalescedForStatusRetry(entry, token)
            return { outcome: pauseOutcomeFor(fallbackPauseReason), pauseReason: fallbackPauseReason, bookkeepingComplete: false }
          }
          try {
            removePendingKeys(coalesceEntryKeys(entry), token)
          } catch (remErr) {
            if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(token)) {
              rt.warn?.('ds-bot: failed to remove pending entry %s after coalesced DLQ reconciliation: %s', entry.deliveryKey, remErr?.message ?? remErr)
            }
          }
          return {
            outcome: existingLeaderCbDlq ? leaderCbOutcome : pauseOutcomeFor(fallbackPauseReason),
            pauseReason: fallbackPauseReason,
            reason: leaderCbReason,
          }
        }
        const staleFoldedKeys = (entry.folded ?? []).map(f => f?.deliveryKey).filter(Boolean)
        await eventLedger.recordDecision({
          eventId: entry.latestEvent.id,
          deliveryKey: entry.deliveryKey,
          watchId: entry.watchId,
          subId: entry.watchId,
          outcome: 'skipped_stale_watch',
          reason: 'Watch disabled, deleted, or modified before coalesced flush',
          target: liveWatch?.target ?? null,
          ...(staleFoldedKeys.length > 0 ? { foldedDeliveryKeys: staleFoldedKeys } : {}),
        }, { privateBotId: entry.privateBotId, nowMs })
        for (const prevItem of entry.folded ?? []) {
          if (!eventLedger.hasTerminalDecision?.(prevItem.deliveryKey, {
            eventId: prevItem.eventId,
            watchId: entry.watchId,
            privateBotId: prevItem.privateBotId ?? undefined,
            nowMs,
            includeFolded: false,
          })) {
            await eventLedger.recordDecision({
              eventId: prevItem.eventId,
              deliveryKey: prevItem.deliveryKey,
              watchId: entry.watchId,
              subId: entry.watchId,
              outcome: 'skipped_stale_watch',
              reason: 'Watch disabled, deleted, or modified before coalesced flush',
              target: liveWatch?.target ?? null,
            }, { privateBotId: prevItem.privateBotId ?? undefined, nowMs })
          }
        }
        try {
          removePendingKeys(coalesceEntryKeys(entry), token)
        } catch (remErr) {
          if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(token)) {
            rt.warn?.('ds-bot: failed to remove pending entry %s after coalesced skipped_stale_watch: %s', entry.deliveryKey, remErr?.message ?? remErr)
          }
        }
        return { outcome: 'skipped_stale_watch', skipped: true }
      }
      const readFoldedEventForAccess = (prevItem) => {
        if (!prevItem?.eventId) return null
        const hasExplicitShard = Object.prototype.hasOwnProperty.call(prevItem, 'eventPrivateBotId')
        const shardBotId = hasExplicitShard ? (prevItem.eventPrivateBotId ?? undefined) : (prevItem.privateBotId ?? undefined)
        let ev = eventLedger.readEvent(prevItem.eventId, {
          privateBotId: shardBotId,
          includeShared: shardBotId == null,
        })
        if (!ev && !hasExplicitShard && prevItem.privateBotId != null) {
          ev = eventLedger.readEvent(prevItem.eventId, { includeShared: true })
        }
        return ev
      }
      const batchItems = []
      for (const prevItem of entry.folded ?? []) {
        if (!prevItem?.eventId || !prevItem?.deliveryKey) continue
        batchItems.push({
          isLeader: false,
          foldedMeta: prevItem,
          event: readFoldedEventForAccess(prevItem),
          eventId: prevItem.eventId,
          deliveryKey: prevItem.deliveryKey,
          privateBotId: prevItem.privateBotId ?? undefined,
        })
      }
      batchItems.push({
        isLeader: true,
        foldedMeta: null,
        event: entry.latestEvent,
        eventId: entry.latestEvent.id,
        deliveryKey: entry.deliveryKey,
        privateBotId: entry.privateBotId,
      })
      const deniedBatch = []
      const allowedBatch = []
      for (const item of batchItems) {
        const acc = item.event ? createRecoveryAccessChecker(item.event) : undefined
        if (typeof acc === 'function' && !acc(liveWatch.target)) deniedBatch.push(item)
        else allowedBatch.push(item)
      }
      if (deniedBatch.length > 0 && allowedBatch.length === 0) {
        const reconciledRes = await reconcileCoalescedIfAlreadyAccepted(liveWatch)
        if (reconciledRes) return reconciledRes
        const deniedFoldedKeys = (entry.folded ?? []).map(f => f?.deliveryKey).filter(Boolean)
        await eventLedger.recordDecision({
          eventId: entry.latestEvent.id,
          deliveryKey: entry.deliveryKey,
          watchId: entry.watchId,
          subId: entry.watchId,
          outcome: 'denied_source_scope',
          reason: 'Principal is no longer authorized to deliver to this target',
          target: liveWatch.target,
          ...(deniedFoldedKeys.length > 0 ? { foldedDeliveryKeys: deniedFoldedKeys } : {}),
        }, { privateBotId: entry.privateBotId, nowMs })
        for (const prevItem of entry.folded ?? []) {
          if (!eventLedger.hasTerminalDecision?.(prevItem.deliveryKey, {
            eventId: prevItem.eventId,
            watchId: entry.watchId,
            targetKey: targetKey(liveWatch.target),
            privateBotId: prevItem.privateBotId ?? undefined,
            nowMs,
            includeFolded: false,
          })) {
            await eventLedger.recordDecision({
              eventId: prevItem.eventId,
              deliveryKey: prevItem.deliveryKey,
              watchId: entry.watchId,
              subId: entry.watchId,
              outcome: 'denied_source_scope',
              reason: 'Principal is no longer authorized to deliver to this target',
              target: liveWatch.target,
            }, { privateBotId: prevItem.privateBotId ?? undefined, nowMs })
          }
        }
        finalizeClaimedOneShotIfMatches(entry.watchId, entry.deliveryKey, { nowMs, token })
        try {
          removePendingKeys(coalesceEntryKeys(entry), token)
        } catch (remErr) {
          if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(token)) {
            rt.warn?.('ds-bot: failed to remove pending entry %s after coalesced denied_source_scope: %s', entry.deliveryKey, remErr?.message ?? remErr)
          }
        }
        return { outcome: 'denied_source_scope', denied: true, targetKey: targetKey(liveWatch.target) }
      }

      let effectiveEntry = entry
      if (deniedBatch.length > 0) {
        const originalLeaderDenied = deniedBatch.some(item => item.isLeader)
        if (originalLeaderDenied) {
          const reconciledRes = await reconcileCoalescedIfAlreadyAccepted(liveWatch)
          if (reconciledRes) return reconciledRes
        }
        try {
          for (const item of deniedBatch) {
            if (!eventLedger.hasTerminalDecision?.(item.deliveryKey, {
              eventId: item.eventId,
              watchId: entry.watchId,
              targetKey: targetKey(liveWatch.target),
              privateBotId: item.privateBotId,
              nowMs,
              includeFolded: false,
            })) {
              await eventLedger.recordDecision({
                eventId: item.eventId,
                deliveryKey: item.deliveryKey,
                watchId: entry.watchId,
                subId: entry.watchId,
                outcome: 'denied_source_scope',
                reason: 'Principal is no longer authorized to deliver to this target',
                target: liveWatch.target,
              }, { privateBotId: item.privateBotId, nowMs })
            }
          }
        } catch (denErr) {
          if (denErr?.code === 'ELOCKLOST' || denErr?.code === 'bot/read-only' || !isTokenValid(token)) {
            return { outcome: 'aborted_lease_lost', skipped: true }
          }
          rt.warn?.('ds-bot: failed to record denied_source_scope for coalesced batch %s: %s', dKey, denErr?.message ?? denErr)
          requeueCoalescedForStatusRetry(entry, token)
          return { outcome: 'deferred_status_unknown', skipped: true }
        }
        const allowedWithEvents = allowedBatch.filter(item => item.event)
        const nextLeader = allowedWithEvents[allowedWithEvents.length - 1]
        if (!nextLeader) {
          try {
            for (const unreadable of allowedBatch) {
              if (!unreadable?.eventId || !unreadable?.deliveryKey) continue
              if (!eventLedger.hasTerminalDecision?.(unreadable.deliveryKey, {
                eventId: unreadable.eventId,
                watchId: entry.watchId,
                targetKey: targetKey(liveWatch.target),
                privateBotId: unreadable.privateBotId,
                nowMs,
                includeFolded: false,
              })) {
                await eventLedger.recordDecision({
                  eventId: unreadable.eventId,
                  deliveryKey: unreadable.deliveryKey,
                  watchId: entry.watchId,
                  subId: entry.watchId,
                  outcome: 'skipped_stale_watch',
                  reason: 'Folded event record is no longer readable in ledger',
                  target: liveWatch.target,
                }, { privateBotId: unreadable.privateBotId, nowMs })
              }
            }
          } catch (unrErr) {
            if (unrErr?.code === 'ELOCKLOST' || unrErr?.code === 'bot/read-only' || !isTokenValid(token)) {
              return { outcome: 'aborted_lease_lost', skipped: true }
            }
            rt.warn?.('ds-bot: failed to record fallback decision for unreadable folded batch %s: %s', dKey, unrErr?.message ?? unrErr)
            requeueCoalescedForStatusRetry(entry, token)
            return { outcome: 'deferred_status_unknown', skipped: true }
          }
          try {
            removePendingKeys(coalesceEntryKeys(entry), token)
          } catch (remErr) {
            if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(token)) {
              rt.warn?.('ds-bot: failed to remove pending keys after coalesced denied_source_scope %s: %s', dKey, remErr?.message ?? remErr)
            }
          }
          return { outcome: 'denied_source_scope', denied: true, targetKey: targetKey(liveWatch.target) }
        }
        const remainingFolded = allowedBatch
          .filter(item => item.deliveryKey !== nextLeader.deliveryKey)
          .map(item => item.foldedMeta ?? {
            eventId: item.eventId,
            deliveryKey: item.deliveryKey,
            privateBotId: item.privateBotId ?? null,
            eventPrivateBotId: item.event?.privateBotId ?? null,
          })
        effectiveEntry = {
          ...entry,
          latestEvent: nextLeader.event,
          deliveryKey: nextLeader.deliveryKey,
          privateBotId: nextLeader.privateBotId,
          folded: remainingFolded,
          count: Math.max(1, remainingFolded.length + 1),
        }
        try {
          if (nextLeader.deliveryKey !== entry.deliveryKey) {
            // Promote the newly elected authorized leader to durable `immediate` pending
            // BEFORE removing the revoked leader's pending key.
            const upserted = upsertPending({
              deliveryKey: nextLeader.deliveryKey,
              kind: 'immediate',
              eventId: nextLeader.eventId,
              event: nextLeader.event,
              watchId: entry.watchId,
              watchVersion: entry.watchVersion ?? liveWatch.version,
              mode: liveWatch.mode,
              target: liveWatch.target,
              isVirtual: false,
              targetKey: targetKey(liveWatch.target),
              privateBotId: nextLeader.privateBotId ?? null,
              coalescedCount: effectiveEntry.count,
              folded: remainingFolded.slice(),
              foldedDeliveryKeys: remainingFolded.map(f => f.deliveryKey).filter(Boolean),
              dueAt: nowMs,
              createdAt: entry.createdAt ?? nowMs,
              updatedAt: nowMs,
            }, token)
            if (!upserted) {
              return { outcome: 'aborted_lease_lost', skipped: true }
            }
            extraFlushingKey = nextLeader.deliveryKey
            flushingCoalescedKeys.set(extraFlushingKey, flushToken)
            try {
              removePendingKeys(new Set(deniedBatch.map(item => item.deliveryKey).filter(Boolean)), token)
            } catch (remErr) {
              if (remErr?.code === 'ELOCKLOST' || remErr?.code === 'bot/read-only' || !isTokenValid(token)) {
                return { outcome: 'aborted_lease_lost', skipped: true }
              }
              rt.warn?.('ds-bot: failed to remove revoked leader pending key after promoting %s: %s', nextLeader.deliveryKey, remErr?.message ?? remErr)
            }
          } else {
            // Original leader remains authorized; update its persisted folded list without revoked items.
            promotePendingToImmediate(entry.deliveryKey, {
              nowMs,
              token,
              mode: liveWatch.mode,
              target: liveWatch.target,
              folded: remainingFolded,
              foldedDeliveryKeys: remainingFolded.map(f => f.deliveryKey).filter(Boolean),
              coalescedCount: effectiveEntry.count,
              removeKeys: new Set(deniedBatch.map(item => item.deliveryKey).filter(Boolean)),
            })
          }
        } catch (promErr) {
          if (promErr?.code === 'ELOCKLOST' || promErr?.code === 'bot/read-only' || !isTokenValid(token)) {
            return { outcome: 'aborted_lease_lost', skipped: true }
          }
          rt.warn?.('ds-bot: failed to promote authorized coalesced subset %s: %s', effectiveEntry.deliveryKey, promErr?.message ?? promErr)
          requeueCoalescedForStatusRetry(entry, token)
          return { outcome: 'deferred_status_unknown', skipped: true }
        }
        if (!isTokenValid(token)) {
          return { outcome: 'aborted_lease_lost', skipped: true }
        }
      }
      // Detach this flushing batch from its coalesceKey by promoting its pending entry to
      // `immediate` before async delivery, so a new coalesce window for the same (watchId, entityKey)
      // can never collide with, evict, or inherit receipts from this in-flight batch.
      const effectiveDeliveryKey = effectiveEntry.deliveryKey
      if (effectiveDeliveryKey && deniedBatch.length === 0) {
        try {
          promotePendingToImmediate(effectiveDeliveryKey, { nowMs, token, mode: liveWatch.mode, target: liveWatch.target })
        } catch (err) {
          if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || !isTokenValid(token)) {
            return { outcome: 'aborted_lease_lost', skipped: true }
          }
          rt.warn?.('ds-bot: failed to promote coalesced pending entry %s before flush: %s', effectiveDeliveryKey, err?.message ?? err)
          requeueCoalescedForStatusRetry(effectiveEntry, token)
          return { outcome: 'deferred_status_unknown', skipped: true }
        }
        if (!isTokenValid(token)) {
          return { outcome: 'aborted_lease_lost', skipped: true }
        }
      }
      const entryFoldedKeys = (effectiveEntry.folded ?? []).map(f => f?.deliveryKey).filter(Boolean)
      const effectivePending = effectiveDeliveryKey
        ? pendingDeliveries.find(p => p.deliveryKey === effectiveDeliveryKey)
        : existingPending
      let res
      try {
        res = await deliverNow(effectiveEntry.latestEvent, liveWatch, {
          privateBotId: effectiveEntry.privateBotId,
          expectedVersion: effectiveEntry.watchVersion ?? liveWatch.version,
          deliveryKey: effectiveEntry.deliveryKey,
          attemptedSessionIds: effectivePending?.attemptedSessionIds,
          targetAccepted: effectivePending?.targetAccepted,
          keepPendingKeys,
          deferPendingRemoval: true,
          foldedDeliveryKeys: entryFoldedKeys,
          nowMs,
          coalescedCount: effectiveEntry.count,
          token,
        })
      } catch (delErr) {
        if (delErr?.code === 'ELOCKLOST' || delErr?.code === 'bot/read-only' || !isTokenValid(token)) {
          return { outcome: 'aborted_lease_lost', skipped: true }
        }
        rt.warn?.('ds-bot: coalesced flush deliverNow failed for %s: %s', effectiveDeliveryKey, delErr?.message ?? delErr)
        requeueCoalescedForStatusRetry(effectiveEntry, token)
        onRecoveryNeeded?.(token)
        return { outcome: 'deferred_status_unknown', bookkeepingComplete: false, skipped: true }
      }
      if (res?.outcome === 'paused_rate_limit' || res?.outcome === 'paused_context_queue_full') {
        const pauseReason = res.pauseReason || (res.outcome === 'paused_context_queue_full' ? 'context_queue_full' : 'rate_limit')
        const pausedWatch = watches.find(w => w.id === effectiveEntry.watchId) ?? liveWatch
        if (res.bookkeepingComplete === false) {
          requeueCoalescedForStatusRetry(effectiveEntry, token)
          return res
        }
        const foldedCands = coalesceFoldedCandidates(effectiveEntry)
        if (foldedCands.length > 0) {
          try {
            await preserveEventsOnCircuitBreak(pausedWatch, foldedCands, {
              pauseReason,
              reason: res.reason || pausedWatch?.lastError || `Watch paused (${pauseReason})`,
              nowMs,
              token,
            })
          } catch (cbErr) {
            if (cbErr?.code === 'ELOCKLOST' || cbErr?.code === 'bot/read-only' || !isTokenValid(token)) {
              return { outcome: 'aborted_lease_lost', skipped: true }
            }
            rt.warn?.('ds-bot: failed to preserve folded circuit-broken coalesced events for %s: %s', effectiveDeliveryKey, cbErr?.message ?? cbErr)
            requeueCoalescedForStatusRetry(effectiveEntry, token)
            return { ...res, bookkeepingComplete: false }
          }
        }
        try {
          removePendingKeys(coalesceEntryKeys(effectiveEntry), token)
        } catch (remErr) {
          if (remErr?.code === 'ELOCKLOST' || remErr?.code === 'bot/read-only' || !isTokenValid(token)) {
            return { outcome: 'aborted_lease_lost', skipped: true }
          }
          rt.warn?.('ds-bot: failed to remove pending keys after circuit-broken coalesced flush %s: %s', effectiveDeliveryKey, remErr?.message ?? remErr)
          onRecoveryNeeded?.(token)
        }
      } else if (
        res?.outcome === 'deferred_status_unknown'
        || res?.bookkeepingComplete === false
        || (res?.outcome === 'in_flight' && isTokenValid(token) && pendingDeliveries.some(p => p.deliveryKey === effectiveDeliveryKey))
      ) {
        // Keep detached `immediate` pending entry (`targetAccepted` / `attemptedSessionIds` / `folded`)
        // intact and retry independently by deliveryKey without touching coalesceMap.
        requeueCoalescedForStatusRetry(effectiveEntry, token)
      } else if (res?.outcome !== 'aborted_lease_lost' && res?.outcome !== 'in_flight') {
        try {
          await recordFoldedTerminalOutcomes(effectiveEntry.folded, res, {
            watchId: effectiveEntry.watchId,
            deliveryKey: effectiveEntry.deliveryKey,
            target: liveWatch.target,
            nowMs,
          })
        } catch (foldErr) {
          if (foldErr?.code === 'ELOCKLOST' || foldErr?.code === 'bot/read-only') {
            throw foldErr
          }
          if (!isTokenValid(token)) {
            return { outcome: 'aborted_lease_lost', skipped: true }
          }
          rt.warn?.('ds-bot: coalesced flush recordFoldedTerminalOutcomes failed for %s: %s', effectiveDeliveryKey, foldErr?.message ?? foldErr)
          requeueCoalescedForStatusRetry(effectiveEntry, token)
          onRecoveryNeeded?.(token)
          return { ...res, bookkeepingComplete: false }
        }
        try {
          removePendingKeys(coalesceEntryKeys(effectiveEntry), token)
        } catch (remErr) {
          if (remErr?.code === 'ELOCKLOST' || remErr?.code === 'bot/read-only' || !isTokenValid(token)) {
            return { outcome: 'aborted_lease_lost', skipped: true }
          }
          rt.warn?.('ds-bot: failed to remove pending keys after coalesced flush %s: %s', effectiveDeliveryKey, remErr?.message ?? remErr)
          onRecoveryNeeded?.(token)
        }
      }
      return res
      } finally {
        if (dKey && flushingCoalescedKeys.get(dKey) === flushToken) flushingCoalescedKeys.delete(dKey)
        if (extraFlushingKey && flushingCoalescedKeys.get(extraFlushingKey) === flushToken) flushingCoalescedKeys.delete(extraFlushingKey)
      }
    }
    if (entry.fromIndexRebuild && dKey) {
      const p = runFlush().finally(() => {
        if (rebuildFlushPromises.get(dKey) === p) rebuildFlushPromises.delete(dKey)
      })
      rebuildFlushPromises.set(dKey, p)
      return await p
    }
    return await runFlush()
  }

  async function flushCoalesced(key, { token } = {}) {
    const entry = coalesceMap.get(key)
    if (entry) {
      coalesceMap.delete(key)
      clearTimeout(entry.timer)
      return await flushCoalescedEntry(entry, { token })
    }
    const prefix = `${key}\u0000p:`
    const matched = []
    for (const [k, item] of coalesceMap.entries()) {
      if (k.startsWith(prefix)) matched.push([k, item])
    }
    if (matched.length === 0) return null
    let lastRes = null
    for (const [k, item] of matched) {
      coalesceMap.delete(k)
      clearTimeout(item.timer)
      lastRes = await flushCoalescedEntry(item, { token })
    }
    return lastRes
  }

  function evictOldestCoalesceFor(watchId) {
    for (const [k, entry] of coalesceMap.entries()) {
      if (watchId === null || entry.watchId === watchId) {
        coalesceMap.delete(k)
        clearTimeout(entry.timer)
        return entry
      }
    }
    return null
  }

  async function dispatchForWatch(event, watch, {
    privateBotId,
    nowMs = Date.now(),
    isVirtual = false,
    expectedVersion,
    token: explicitToken,
  } = {}) {
    const activeToken = captureToken(explicitToken)
    const fp = fastPathOf(watch)
    const tKey = targetKey(watch.target)
    const dKey = deliveryKeyOf(event.id, watch.id, tKey)
    const targetPrivate = isTargetPrivate(watch.target)
    const decisionPrivateBotId = privateBotId ?? (targetPrivate ? watch.target.botId : undefined)
    const versionToEnforce = isVirtual ? null : (expectedVersion ?? watch.version)

    // Pre-verify live sourceScope permission BEFORE queuing into defer/coalesce buffers (P1-2)
    const access = canWatchReceiveEvent(rt, watch, event)
    if (!access.allowed) {
      await eventLedger.recordDecision({
        eventId: event.id,
        deliveryKey: dKey,
        watchId: watch.id,
        subId: watch.id,
        outcome: 'denied_source_scope',
        reason: access.reason,
        target: watch.target,
      }, { privateBotId: decisionPrivateBotId, nowMs })
      removePending(dKey, activeToken)
      return { outcome: 'denied_source_scope', denied: true, reason: access.reason, targetKey: tKey }
    }

    if (fp.quietHours && isQuietNow(fp.quietHours, nowMs)) {
      if (fp.quietHours.action === 'drop') {
        await eventLedger.recordDecision({
          eventId: event.id,
          deliveryKey: dKey,
          watchId: watch.id,
          subId: watch.id,
          outcome: 'dropped_quiet_hours',
          target: watch.target,
        }, { privateBotId: decisionPrivateBotId, nowMs })
        removePending(dKey, activeToken)
        return { outcome: 'dropped_quiet_hours', targetKey: tKey }
      }
      const perWatchCap = maxDeferredPerWatch()
      const globalCap = maxDeferredGlobal()
      const queue = deferredQueue.get(watch.id) ?? []
      const evictedDeferred = []
      while (queue.length >= perWatchCap) {
        const evicted = queue.shift()
        if (evicted) evictedDeferred.push({ watchId: watch.id, target: watch.target, item: evicted })
      }
      let totalDeferred = 0
      for (const q of deferredQueue.values()) totalDeferred += q.length
      if (totalDeferred >= globalCap) {
        for (const [wid, q] of deferredQueue.entries()) {
          if (q.length > 0) {
            const evicted = q.shift()
            const evictedWatch = watches.find(w => w.id === wid)
            if (evicted) evictedDeferred.push({ watchId: wid, target: evictedWatch?.target ?? null, item: evicted })
            if (q.length === 0) deferredQueue.delete(wid)
            break
          }
        }
      }
      for (const evDef of evictedDeferred) {
        if (evDef.item?.event?.id && evDef.item?.deliveryKey) {
          await eventLedger.recordDecision({
            eventId: evDef.item.event.id,
            deliveryKey: evDef.item.deliveryKey,
            watchId: evDef.watchId,
            subId: evDef.watchId,
            outcome: 'dropped_quiet_hours',
            reason: 'Deferred quiet-hours queue cap exceeded',
            target: evDef.target,
          }, { privateBotId: evDef.item.privateBotId, nowMs })
          removePending(evDef.item.deliveryKey, activeToken)
        }
      }
      const deferredItem = { deliveryKey: dKey, event, privateBotId: decisionPrivateBotId, at: nowMs, watchVersion: versionToEnforce }
      if (!upsertPending({
        deliveryKey: dKey,
        kind: 'deferred',
        eventId: event.id,
        event,
        watchId: watch.id,
        watchVersion: versionToEnforce,
        ...pendingWatchMeta(watch),
        isVirtual: Boolean(isVirtual),
        targetKey: tKey,
        privateBotId: decisionPrivateBotId ?? null,
        coalescedCount: 1,
        createdAt: nowMs,
        updatedAt: nowMs,
      }, activeToken)) {
        return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey }
      }
      queue.push(deferredItem)
      deferredQueue.set(watch.id, queue)
      ensureQuietDrainTimer(activeToken)
      await eventLedger.recordDecision({
        eventId: event.id,
        deliveryKey: dKey,
        watchId: watch.id,
        subId: watch.id,
        outcome: 'deferred_quiet_hours',
        target: watch.target,
      }, { privateBotId: decisionPrivateBotId, nowMs })
      return { outcome: 'deferred_quiet_hours', targetKey: tKey }
    }

    const coalesceMs = fp.coalesceMs ?? DEFAULT_COALESCE_MS
    if (coalesceMs > 0 && !isVirtual) {
      const entityKey = (event.entityKey || event.threadKey || event.id) + eventPrincipalGroupSuffix(event)
      const key = `${watch.id}\u0000${entityKey}`
      const existing = coalesceMap.get(key)
      const prevPendingRec = existing?.deliveryKey
        ? pendingDeliveries.find(p => p.deliveryKey === existing.deliveryKey)
        : null
      const existingDetached = Boolean(
        existing?.deliveryKey
        && (
          inFlightDeliveries.has(existing.deliveryKey)
          || flushingCoalescedKeys.has(existing.deliveryKey)
          || (prevPendingRec && hasDeliveryAttemptOrReceipt(prevPendingRec))
        ),
      )
      if (existing && existingDetached) {
        // Prior coalesce window entry already has an attempt/receipt or is in-flight:
        // detach it from `coalesceMap` so the new arrival opens a fresh window without
        // folding or overwriting the prior entry.
        clearTimeout(existing.timer)
        coalesceMap.delete(key)
      } else if (existing) {
        const prevEvent = existing.latestEvent
        const prevDeliveryKey = existing.deliveryKey
        const prevPrivateBotId = existing.privateBotId
        const nextFolded = Array.isArray(existing.folded) ? existing.folded.slice() : []
        if (prevEvent?.id && prevDeliveryKey && prevDeliveryKey !== dKey) {
          nextFolded.push({
            eventId: prevEvent.id,
            deliveryKey: prevDeliveryKey,
            privateBotId: prevPrivateBotId ?? null,
            eventPrivateBotId: prevEvent.privateBotId ?? null,
          })
        }
        const nextCount = existing.count + 1
        const preservedCreatedAt = Number.isFinite(Number(existing.createdAt)) ? existing.createdAt : nowMs
        const preservedDueAt = Number.isFinite(Number(existing.dueAt)) ? existing.dueAt : (nowMs + coalesceMs)
        if (!upsertPending({
          deliveryKey: dKey,
          replacesDeliveryKey: prevDeliveryKey,
          kind: 'coalescing',
          coalesceKey: key,
          eventId: event.id,
          event,
          watchId: watch.id,
          watchVersion: existing.watchVersion,
          mode: watch.mode,
          target: watch.target,
          ...pendingWatchMeta(watch),
          isVirtual: false,
          targetKey: tKey,
          privateBotId: decisionPrivateBotId ?? null,
          coalescedCount: nextCount,
          folded: nextFolded.slice(),
          foldedDeliveryKeys: nextFolded.map(f => f.deliveryKey).filter(Boolean),
          dueAt: preservedDueAt,
          createdAt: preservedCreatedAt,
          updatedAt: nowMs,
        }, activeToken)) {
          return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey }
        }
        existing.folded = nextFolded
        existing.latestEvent = event
        existing.deliveryKey = dKey
        existing.count = nextCount
        existing.privateBotId = decisionPrivateBotId
        existing.createdAt = preservedCreatedAt
        existing.dueAt = preservedDueAt
        // Defer writing terminal `coalesced_into` for folded events until
        // `flushCoalescedEntry` settles the batch, so stale-watch / revoked-scope /
        // circuit-break flushes record the true terminal outcome for every folded event.
        await eventLedger.recordDecision({
          eventId: event.id,
          deliveryKey: dKey,
          watchId: watch.id,
          subId: watch.id,
          outcome: 'coalesced',
          target: watch.target,
          coalescedCount: existing.count,
        }, { privateBotId: decisionPrivateBotId, nowMs })
        return { outcome: 'coalesced', coalescedCount: existing.count, targetKey: tKey }
      }

      // Hard per-watch and global bounds on coalescing buffer & timers (P1-6C)
      const perWatchCap = maxCoalescePerWatch()
      const globalCap = maxCoalesceGlobal()
      const evictedEntries = []
      const countForWatch = () => {
        let n = 0
        for (const item of coalesceMap.values()) {
          if (item.watchId === watch.id) n += 1
        }
        return n
      }
      while (countForWatch() >= perWatchCap) {
        const evicted = evictOldestCoalesceFor(watch.id)
        if (!evicted) break
        evictedEntries.push(evicted)
      }
      while (coalesceMap.size >= globalCap) {
        const evicted = evictOldestCoalesceFor(null)
        if (!evicted) break
        evictedEntries.push(evicted)
      }
      const remainingEvictKeys = new Set([dKey])
      for (const ev of evictedEntries) {
        for (const k of coalesceEntryKeys(ev)) remainingEvictKeys.add(k)
      }
      let evictionCircuitBreak = null
      for (const evicted of evictedEntries) {
        if (evictionCircuitBreak !== null && evicted.watchId === watch.id) {
          const pausedWatch = watches.find(w => w.id === watch.id) ?? watch
          let preserved = true
          try {
            await preserveEventsOnCircuitBreak(pausedWatch, coalesceEntryCandidates(evicted), {
              pauseReason: evictionCircuitBreak.pauseReason,
              reason: evictionCircuitBreak.reason,
              nowMs,
              token: activeToken,
            })
          } catch (cbErr) {
            preserved = false
            if (cbErr?.code === 'ELOCKLOST' || cbErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
              return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey }
            }
            rt.warn?.('ds-bot: failed to preserve evicted circuit-broken coalesced entry %s to DLQ: %s', evicted.deliveryKey, cbErr?.message ?? cbErr)
            requeueCoalescedForStatusRetry(evicted, activeToken)
          }
          for (const k of coalesceEntryKeys(evicted)) remainingEvictKeys.delete(k)
          if (preserved) removePendingKeys(coalesceEntryKeys(evicted), activeToken)
          continue
        }
        const evRes = await flushCoalescedEntry(evicted, {
          token: activeToken,
          nowMs,
          keepPendingKeys: remainingEvictKeys,
        })
        for (const k of coalesceEntryKeys(evicted)) remainingEvictKeys.delete(k)
        if (
          evicted.watchId === watch.id
          && (evRes?.outcome === 'paused_rate_limit' || evRes?.outcome === 'paused_context_queue_full')
        ) {
          const liveAfterEvict = watches.find(w => w.id === watch.id)
          if (liveAfterEvict?.status === 'paused' && CIRCUIT_BREAK_DLQ_REASONS.has(liveAfterEvict.pauseReason)) {
            evictionCircuitBreak = {
              pauseReason: liveAfterEvict.pauseReason,
              reason: evRes.reason || liveAfterEvict.lastError || `Watch paused (${liveAfterEvict.pauseReason})`,
            }
          }
        }
      }

      // Re-verify watch is still active/current after eviction flushes (e.g. rate-limit or one-shot may have fired!)
      if (!isWatchCurrent(watch.id, versionToEnforce)) {
        const liveNow = watches.find(w => w.id === watch.id)
        if (
          evictionCircuitBreak !== null
          || (liveNow?.status === 'paused' && CIRCUIT_BREAK_DLQ_REASONS.has(liveNow.pauseReason))
        ) {
          const pauseReason = evictionCircuitBreak?.pauseReason ?? liveNow.pauseReason
          const detail = evictionCircuitBreak?.reason ?? liveNow?.lastError ?? `Watch paused (${pauseReason})`
          try {
            await preserveEventsOnCircuitBreak(
              liveNow ?? watch,
              [{ event, eventId: event.id, deliveryKey: dKey, privateBotId: decisionPrivateBotId }],
              { pauseReason, reason: detail, nowMs, token: activeToken },
            )
          } catch (cbErr) {
            if (cbErr?.code === 'ELOCKLOST' || cbErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
              return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey }
            }
            rt.warn?.('ds-bot: failed to preserve circuit-broken event %s after coalesce eviction: %s', dKey, cbErr?.message ?? cbErr)
            onRecoveryNeeded?.(activeToken)
            return { outcome: pauseOutcomeFor(pauseReason), reason: detail, pauseReason, bookkeepingComplete: false, targetKey: tKey, privateTarget: targetPrivate }
          }
          removePending(dKey, activeToken)
          return { outcome: pauseOutcomeFor(pauseReason), reason: detail, pauseReason, targetKey: tKey, privateTarget: targetPrivate }
        }
        await eventLedger.recordDecision({
          eventId: event.id,
          deliveryKey: dKey,
          watchId: watch.id,
          subId: watch.id,
          outcome: 'skipped_stale_watch',
          reason: liveNow ? `Watch is ${liveNow.status} after coalesce eviction flush` : 'Watch deleted during coalesce flush',
          target: watch.target,
        }, { privateBotId: decisionPrivateBotId, nowMs })
        removePending(dKey, activeToken)
        return { outcome: 'skipped_stale_watch', skipped: true, targetKey: tKey }
      }

      const dueAt = nowMs + coalesceMs
      if (!upsertPending({
        deliveryKey: dKey,
        kind: 'coalescing',
        coalesceKey: key,
        eventId: event.id,
        event,
        watchId: watch.id,
        watchVersion: versionToEnforce,
        mode: watch.mode,
        target: watch.target,
        ...pendingWatchMeta(watch),
        isVirtual: false,
        targetKey: tKey,
        privateBotId: decisionPrivateBotId ?? null,
        coalescedCount: 1,
        folded: [],
        foldedDeliveryKeys: [],
        dueAt,
        createdAt: nowMs,
        updatedAt: nowMs,
      }, activeToken)) {
        return { outcome: 'aborted_lease_lost', skipped: true, targetKey: tKey }
      }
      const entry = {
        watchId: watch.id,
        watchVersion: versionToEnforce,
        deliveryKey: dKey,
        coalesceKey: key,
        latestEvent: event,
        privateBotId: decisionPrivateBotId,
        count: 1,
        folded: [],
        dueAt,
        createdAt: nowMs,
        token: activeToken,
        timer: setTimeout(() => {
          if (!isTokenValid(activeToken)) return
          void flushCoalesced(key, { token: activeToken }).catch(err => rt.warn?.('ds-bot: coalesce flush failed: %s', err))
        }, coalesceMs),
      }
      entry.timer.unref?.()
      coalesceMap.set(key, entry)
      await eventLedger.recordDecision({
        eventId: event.id,
        deliveryKey: dKey,
        watchId: watch.id,
        subId: watch.id,
        outcome: 'coalescing',
        target: watch.target,
      }, { privateBotId: decisionPrivateBotId, nowMs })
      return { outcome: 'coalescing', targetKey: tKey }
    }

    // Immediate delivery: persist write-ahead pending record BEFORE async delivery (P1-4).
    // Do NOT pre-populate `attemptedSessionIds` here: `deliverToTarget` records the session
    // right before `agent.followup`/`rt.deliver`, and `candidateSessionsForTarget` already
    // probes the live session and recent segments/parts when `attemptedSessionIds` is empty.
    upsertPending({
      deliveryKey: dKey,
      kind: 'immediate',
      eventId: event.id,
      event,
      watchId: watch.id,
      watchVersion: versionToEnforce,
      mode: watch.mode,
      target: watch.target,
      isVirtual: Boolean(isVirtual),
      ...(isVirtual ? { virtualWatch: watch } : {}),
      targetKey: tKey,
      privateBotId: decisionPrivateBotId ?? null,
      coalescedCount: 1,
      dueAt: nowMs,
      createdAt: nowMs,
      updatedAt: nowMs,
    }, activeToken)
    return await deliverNow(event, watch, {
      privateBotId: decisionPrivateBotId,
      isVirtual,
      expectedVersion: versionToEnforce,
      deliveryKey: dKey,
      nowMs,
      token: activeToken,
    })
  }

  function buildDirectVirtualWatch(event, { watchId, target, mode } = {}) {
    const tKey = targetKey(target)
    const id = (typeof watchId === 'string' && watchId !== '')
      ? watchId
      : `direct:${event?.source?.id || 'api'}:${tKey}`
    return {
      id,
      name: event?.source?.name || 'Direct event',
      kind: 'push',
      enabled: true,
      persistent: true,
      mode: mode === 'context' || mode === 'notify' ? mode : 'wake',
      target,
      config: {
        fastPath: { maxPerHour: 60, coalesceMs: 0 },
        mandate: { scope: '', createdBy: 'api' },
      },
    }
  }

  // Synchronously resolve the complete authorized target delivery plan for an event
  // BEFORE appending to the ledger or dispatching Target A (fixes P1-1 & P1-2).
  // A watch that could get the event but has none of its `only` words in it holds it back.
  function planEventDeliveries(eventPreview, {
    watch,
    directTarget,
    canAccessTarget,
    privateBotId,
    expectedVersion,
    mode,
    excludeWatchId,
    excludeTargetKey,
    quietWatchId,
  } = {}) {
    const plan = []
    const quiet = new Set()
    const seenKeys = new Set()
    const primaryHandledTargets = new Set()
    const pushHandledTargets = new Set()

    if (typeof excludeTargetKey === 'string' && excludeTargetKey !== '') {
      primaryHandledTargets.add(excludeTargetKey)
    }
    if (typeof quietWatchId === 'string' && quietWatchId !== '') {
      const liveQuiet = watches.find(w => w.id === quietWatchId)
      if (liveQuiet && canWatchReceiveEvent(rt, liveQuiet, eventPreview).allowed) {
        quiet.add(liveQuiet.id)
      }
    }

    const pushEntry = (entry) => {
      if (!entry?.deliveryKey || seenKeys.has(entry.deliveryKey)) return
      seenKeys.add(entry.deliveryKey)
      plan.push(entry)
    }

    if (watch) {
      const tKey = targetKey(watch.target)
      const dKey = deliveryKeyOf(eventPreview.id, watch.id, tKey)
      const targetPrivate = isTargetPrivate(watch.target)
      const decPriv = privateBotId ?? (targetPrivate ? watch.target.botId : undefined)
      const versionToUse = expectedVersion ?? watch.version ?? null
      const live = watches.find(w => w.id === watch.id)
      const versionOk = versionToUse === null || live?.version === versionToUse
      const receives = Boolean(live
        && live.enabled
        && live.status === 'active'
        && versionOk
        && !claimedOneShot.has(live.id)
        && canWatchReceiveEvent(rt, live, eventPreview).allowed)
      if (receives && !getsThrough(live.only, eventPreview)) {
        quiet.add(live.id)
      } else {
        pushEntry({
          deliveryKey: dKey,
          watchId: watch.id,
          watchVersion: versionToUse,
          target: watch.target ?? null,
          targetKey: tKey,
          mode: watch.mode === 'context' || watch.mode === 'notify' ? watch.mode : 'wake',
          isVirtual: false,
          privateBotId: decPriv ?? null,
          isPrimaryWatch: true,
        })
        if (watch.target && receives) primaryHandledTargets.add(tKey)
      }
    }

    for (const w of watches.slice()) {
      if (!w.enabled || w.status !== 'active' || w.kind !== 'push') continue
      if (watch && w.id === watch.id) continue
      if (excludeWatchId && w.id === excludeWatchId) continue
      if (privateBotId && (!isTargetPrivate(w.target) || w.target.botId !== privateBotId)) continue
      const tKey = targetKey(w.target)
      if (w.target && primaryHandledTargets.has(tKey)) continue
      if (typeof canAccessTarget === 'function' && w.target && !canAccessTarget(w.target)) continue
      if (!matchesPushFilter(w.config?.match, eventPreview)) continue
      if (!canWatchReceiveEvent(rt, w, eventPreview).allowed) continue
      if (!getsThrough(w.only, eventPreview)) {
        quiet.add(w.id)
        continue
      }

      const dKey = deliveryKeyOf(eventPreview.id, w.id, tKey)
      const targetPrivate = isTargetPrivate(w.target)
      const decPriv = privateBotId ?? (targetPrivate ? w.target.botId : undefined)
      pushEntry({
        deliveryKey: dKey,
        watchId: w.id,
        watchVersion: w.version ?? null,
        target: w.target ?? null,
        targetKey: tKey,
        mode: w.mode === 'context' || w.mode === 'notify' ? w.mode : 'wake',
        isVirtual: false,
        privateBotId: decPriv ?? null,
        isPrimaryWatch: false,
      })
      if (w.target) pushHandledTargets.add(tKey)
    }

    if (!watch && directTarget) {
      const tKey = targetKey(directTarget)
      const alreadyHandled = primaryHandledTargets.has(tKey) || pushHandledTargets.has(tKey)
      const allowed = typeof canAccessTarget !== 'function' || canAccessTarget(directTarget)
      if (!alreadyHandled && allowed) {
        const vWatch = buildDirectVirtualWatch(eventPreview, { target: directTarget, mode })
        const dKey = deliveryKeyOf(eventPreview.id, vWatch.id, tKey)
        const targetPrivate = isTargetPrivate(directTarget)
        const decPriv = privateBotId ?? (targetPrivate ? directTarget.botId : undefined)
        pushEntry({
          deliveryKey: dKey,
          watchId: vWatch.id,
          watchVersion: null,
          target: directTarget,
          targetKey: tKey,
          mode: vWatch.mode,
          isVirtual: true,
          privateBotId: decPriv ?? null,
          isPrimaryWatch: false,
        })
      }
    }

    quietFor.set(plan, quiet)
    return plan
  }

  function stagePlannedDeliveries(event, plan, { nowMs = Date.now(), token } = {}) {
    if (!Array.isArray(plan) || plan.length === 0) return false
    const existingKeys = new Set()
    for (const p of pendingDeliveries) {
      if (p.deliveryKey) existingKeys.add(p.deliveryKey)
      if (Array.isArray(p.foldedDeliveryKeys)) {
        for (const fk of p.foldedDeliveryKeys) existingKeys.add(fk)
      }
    }
    const toStage = []
    for (const entry of plan) {
      if (!entry?.deliveryKey || existingKeys.has(entry.deliveryKey)) continue
      const priv = entry.privateBotId ?? event.privateBotId ?? undefined
      if (eventLedger.hasTerminalDecision?.(entry.deliveryKey, {
        eventId: event.id,
        watchId: entry.watchId,
        targetKey: entry.targetKey,
        privateBotId: priv,
        nowMs,
      })) continue
      toStage.push({
        deliveryKey: entry.deliveryKey,
        kind: 'planned',
        eventId: event.id,
        event,
        watchId: entry.watchId,
        watchVersion: entry.watchVersion ?? null,
        mode: entry.mode ?? 'wake',
        target: entry.target ?? null,
        isVirtual: Boolean(entry.isVirtual),
        ...(entry.isPrimaryWatch === true ? { isPrimaryWatch: true } : {}),
        ...(entry.onlyFiltered === true ? { onlyFiltered: true } : {}),
        ...(entry.pausedTrailing === true ? { pausedTrailing: true } : {}),
        ...(entry.pausedReason ? { pausedReason: entry.pausedReason } : {}),
        ...(entry.isVirtual ? { virtualWatch: buildDirectVirtualWatch(event, entry) } : {}),
        targetKey: entry.targetKey ?? targetKey(entry.target),
        privateBotId: priv ?? null,
        coalescedCount: 1,
        dueAt: nowMs,
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      existingKeys.add(entry.deliveryKey)
    }
    if (toStage.length === 0) return false
    return upsertPendingBatch(toStage, token)
  }

  async function reconcilePlanEntryIfAlreadyAccepted(event, entry, {
    dKey,
    tKey,
    priv,
    liveWatch,
    nowMs,
    activeToken,
  }) {
    if (inFlightDeliveries.has(dKey)) {
      return {
        watchId: entry.watchId,
        ...(entry.isPrimaryWatch ? {} : { subId: entry.watchId }),
        outcome: 'in_flight',
        skipped: true,
        targetKey: tKey,
      }
    }

    const fallbackTarget = entry.target ?? (tKey?.startsWith('room:')
      ? { kind: 'room', roomId: tKey.slice(5) }
      : (tKey?.startsWith('bot:') ? { kind: 'bot', botId: tKey.slice(4) } : liveWatch?.target ?? null))
    const probeWatch = {
      id: entry.watchId,
      mode: entry.mode ?? liveWatch?.mode ?? 'wake',
      target: fallbackTarget,
    }
    const pendingEntry = pendingDeliveries.find(p => p.deliveryKey === dKey)
    const mergedSessions = [
      ...(Array.isArray(entry.attemptedSessionIds) ? entry.attemptedSessionIds : []),
      ...(Array.isArray(pendingEntry?.attemptedSessionIds) ? pendingEntry.attemptedSessionIds : []),
    ]
    const priorAccepted = matchingTargetAccepted(entry.targetAccepted, dKey)
      ?? matchingTargetAccepted(pendingEntry?.targetAccepted, dKey)

    let alreadyAccepted = null
    try {
      if (contextQueue.some(item => item.deliveryKey === dKey) || contextConsumedKeys.has(dKey)) {
        alreadyAccepted = { outcome: 'context_queued', sessionId: liveSessionIdForTarget(fallbackTarget) }
      } else if (notifyReceivedKeys.has(dKey) || notifyAlerts.some(item => item.deliveryKey === dKey)) {
        alreadyAccepted = { outcome: 'notified', sessionId: undefined }
      } else {
        alreadyAccepted = await checkTargetAlreadyAccepted(probeWatch, dKey, {
          attemptedSessionIds: mergedSessions,
          targetAccepted: priorAccepted,
        })
      }
    } catch (queryErr) {
      if (queryErr?.code === 'ELOCKLOST' || queryErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
        return {
          watchId: entry.watchId,
          ...(entry.isPrimaryWatch ? {} : { subId: entry.watchId }),
          outcome: 'aborted_lease_lost',
          skipped: true,
          targetKey: tKey,
        }
      }
      // Fail closed: never misrecord skipped_stale_watch or denied_source_scope while
      // target delivery status cannot be verified.
      rt.warn?.('ds-bot: deferring delivery %s because target delivery status could not be verified: %s', dKey, queryErr?.message ?? queryErr)
      return {
        watchId: entry.watchId,
        ...(entry.isPrimaryWatch ? {} : { subId: entry.watchId }),
        outcome: 'deferred_status_unknown',
        skipped: true,
        targetKey: tKey,
      }
    }
    if (!isTokenValid(activeToken)) {
      return {
        watchId: entry.watchId,
        ...(entry.isPrimaryWatch ? {} : { subId: entry.watchId }),
        outcome: 'aborted_lease_lost',
        skipped: true,
        targetKey: tKey,
      }
    }
    if (alreadyAccepted?.uncertain === true) {
      rt.warn?.('ds-bot: deferring delivery %s because target delivery status is unsettled (%s)', dKey, alreadyAccepted.status)
      return {
        watchId: entry.watchId,
        ...(entry.isPrimaryWatch ? {} : { subId: entry.watchId }),
        outcome: 'deferred_status_unknown',
        skipped: true,
        targetKey: tKey,
      }
    }
    if (!alreadyAccepted) return null

    await eventLedger.recordDecision({
      eventId: event.id,
      deliveryKey: dKey,
      watchId: entry.watchId,
      subId: entry.watchId,
      outcome: alreadyAccepted.outcome,
      deduplicated: true,
      target: fallbackTarget,
      ...(alreadyAccepted.sessionId ? { sessionId: alreadyAccepted.sessionId } : {}),
    }, { privateBotId: priv, nowMs })
    if (!entry.isVirtual) {
      finalizeClaimedOneShotIfMatches(entry.watchId, dKey, { nowMs, token: activeToken })
    }
    removePending(dKey, activeToken)
    return {
      watchId: entry.watchId,
      ...(entry.isPrimaryWatch ? {} : { subId: entry.watchId }),
      ok: true,
      outcome: alreadyAccepted.outcome,
      sessionId: alreadyAccepted.sessionId,
      deduplicated: true,
      targetKey: tKey,
    }
  }

  async function dispatchPlanEntry(event, entry, opts = {}) {
    const res = await dispatchPlanEntryInner(event, entry, opts)
    if (res?.bookkeepingComplete === false || res?.outcome === 'deferred_status_unknown') {
      const retryToken = tryCaptureToken(opts?.token)
      if (retryToken !== undefined && (!leaseFence || retryToken)) {
        onRecoveryNeeded?.(retryToken)
      }
    }
    return res
  }

  async function dispatchPlanEntryInner(event, entry, { nowMs = Date.now(), token: explicitToken, canAccessTarget } = {}) {
    const activeToken = captureToken(explicitToken)
    const tKey = entry.targetKey ?? targetKey(entry.target)
    const dKey = entry.deliveryKey || deliveryKeyOf(event.id, entry.watchId, tKey)
    const priv = entry.privateBotId ?? event.privateBotId ?? (isTargetPrivate(entry.target) ? entry.target.botId : undefined)

    if (eventLedger.hasTerminalDecision?.(dKey, {
      eventId: event.id,
      watchId: entry.watchId,
      targetKey: tKey,
      privateBotId: priv,
      nowMs,
    })) {
      if (!entry.isVirtual) finalizeClaimedOneShotIfMatches(entry.watchId, dKey, { nowMs, token: activeToken })
      removePending(dKey, activeToken)
      return {
        watchId: entry.watchId,
        ...(entry.isPrimaryWatch ? {} : { subId: entry.watchId }),
        ok: true,
        outcome: 'already_delivered',
        skipped: true,
        deduplicated: true,
        targetKey: tKey,
      }
    }

    if (entry.isVirtual) {
      if (typeof canAccessTarget === 'function' && entry.target && !canAccessTarget(entry.target)) {
        const reconciled = await reconcilePlanEntryIfAlreadyAccepted(event, entry, {
          dKey,
          tKey,
          priv,
          liveWatch: null,
          nowMs,
          activeToken,
        })
        if (reconciled) return reconciled
        await eventLedger.recordDecision({
          eventId: event.id,
          deliveryKey: dKey,
          watchId: entry.watchId,
          subId: entry.watchId,
          outcome: 'denied_source_scope',
          reason: 'Principal is not authorized to deliver to this target',
          target: entry.target,
        }, { privateBotId: priv, nowMs })
        removePending(dKey, activeToken)
        return { watchId: entry.watchId, subId: entry.watchId, outcome: 'denied_source_scope', denied: true, targetKey: tKey }
      }
      const virtualWatch = entry.virtualWatch ?? buildDirectVirtualWatch(event, entry)
      const res = await dispatchForWatch(event, virtualWatch, {
        privateBotId: priv,
        nowMs,
        isVirtual: true,
        token: activeToken,
      })
      return { watchId: virtualWatch.id, subId: virtualWatch.id, ...res }
    }

    const liveWatch = watches.find(w => w.id === entry.watchId)
    const versionMismatch = entry.watchVersion !== undefined && entry.watchVersion !== null && liveWatch?.version !== entry.watchVersion
    const targetMismatch = Boolean(liveWatch && entry.targetKey && targetKey(liveWatch.target) !== entry.targetKey)
    const claimedForThisKey = isClaimedForDelivery(liveWatch, dKey)
    const claimedByOther = Boolean(liveWatch && (
      (claimedOneShot.has(liveWatch.id) && claimedOneShot.get(liveWatch.id) !== dKey)
      || (liveWatch.status === 'claimed' && !claimedForThisKey)
    ))

    if (liveWatch && typeof canAccessTarget === 'function' && liveWatch.target && !canAccessTarget(liveWatch.target)) {
      const reconciled = await reconcilePlanEntryIfAlreadyAccepted(event, entry, {
        dKey,
        tKey,
        priv,
        liveWatch,
        nowMs,
        activeToken,
      })
      if (reconciled) return reconciled
      await eventLedger.recordDecision({
        eventId: event.id,
        deliveryKey: dKey,
        watchId: entry.watchId,
        subId: entry.watchId,
        outcome: 'denied_source_scope',
        reason: 'Principal is not authorized to deliver to this target',
        target: liveWatch.target,
      }, { privateBotId: priv, nowMs })
      if (claimedForThisKey) {
        completeWatch(liveWatch.id, { nowMs, token: activeToken })
      }
      removePending(dKey, activeToken)
      return { watchId: entry.watchId, ...(entry.isPrimaryWatch ? {} : { subId: entry.watchId }), outcome: 'denied_source_scope', denied: true, targetKey: tKey }
    }

    // Recovery / post-resume handling for an unfinished primary trailing entry persisted by
    // `onPausedTrailingEvent` (both `onlyFiltered: true` and `pausedTrailing: true`):
    // re-evaluate `canWatchReceiveEvent` and `getsThrough(liveWatch.only, event)` whenever the
    // watch is still paused or resumed on the same target so a crash or write error between
    // `recordEvent` and `stagePlannedDeliveries`/`recordDeadLetter`/`recordAside` never drops
    // `watch.aside`, never degrades `causal_loop`/`denied_source_scope` into `skipped_stale_watch`,
    // and delivers normally if the watch was resumed before DLQ preservation ran.
    if (
      (entry.onlyFiltered === true || entry.pausedTrailing === true)
      && liveWatch
      && !targetMismatch
      && !claimedByOther
      && (liveWatch.status === 'paused' || (liveWatch.enabled && liveWatch.status === 'active'))
    ) {
      const reconciled = await reconcilePlanEntryIfAlreadyAccepted(event, entry, {
        dKey,
        tKey,
        priv,
        liveWatch,
        nowMs,
        activeToken,
      })
      if (reconciled) return reconciled
      const accessOnly = canWatchReceiveEvent(rt, liveWatch, event)
      if (!accessOnly.allowed) {
        await eventLedger.recordDecision({
          eventId: event.id,
          deliveryKey: dKey,
          watchId: liveWatch.id,
          subId: liveWatch.id,
          outcome: 'denied_source_scope',
          reason: accessOnly.reason,
          target: liveWatch.target,
        }, { privateBotId: priv, nowMs })
        removePending(dKey, activeToken)
        return {
          watchId: liveWatch.id,
          ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
          outcome: 'denied_source_scope',
          denied: true,
          reason: accessOnly.reason,
          targetKey: tKey,
        }
      }
      // If `onPausedTrailingEvent` ALREADY persisted this entry into `dead-letters.json`
      // before crash / `only` edit / resume, reconcile its circuit-break pause decision
      // BEFORE re-evaluating `liveWatch.only` so recovery never produces an inconsistent
      // dual state (`filtered_only` + `watch.aside` alongside a replayable DLQ entry).
      const existingTrailingCbDlq = deadLetters.find(d => d.deliveryKey === dKey && CIRCUIT_BREAK_DLQ_REASONS.has(d.pauseReason))
      if (existingTrailingCbDlq) {
        const cbOutcome = pauseOutcomeFor(existingTrailingCbDlq.pauseReason)
        const cbReason = existingTrailingCbDlq.reason || `Watch paused (${existingTrailingCbDlq.pauseReason})`
        try {
          await eventLedger.recordDecision({
            eventId: event.id,
            deliveryKey: dKey,
            watchId: liveWatch.id,
            subId: liveWatch.id,
            outcome: cbOutcome,
            reason: cbReason,
            target: existingTrailingCbDlq.target ?? liveWatch.target,
          }, { privateBotId: priv, nowMs })
        } catch (recErr) {
          if (recErr?.code === 'ELOCKLOST' || recErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
            return {
              watchId: liveWatch.id,
              ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
              outcome: 'aborted_lease_lost',
              skipped: true,
              targetKey: tKey,
            }
          }
          rt.warn?.('ds-bot: failed to record trailing DLQ decision for %s: %s', dKey, recErr?.message ?? recErr)
          return {
            watchId: liveWatch.id,
            ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
            outcome: cbOutcome,
            pauseReason: existingTrailingCbDlq.pauseReason,
            reason: cbReason,
            bookkeepingComplete: false,
            targetKey: tKey,
          }
        }
        try {
          removePending(dKey, activeToken)
        } catch (remErr) {
          if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(activeToken)) {
            rt.warn?.('ds-bot: failed to remove pending entry %s after trailing DLQ reconciliation: %s', dKey, remErr?.message ?? remErr)
          }
        }
        return {
          watchId: liveWatch.id,
          ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
          outcome: cbOutcome,
          pauseReason: existingTrailingCbDlq.pauseReason,
          reason: cbReason,
          targetKey: tKey,
        }
      }
      if (!getsThrough(liveWatch.only, event)) {
        try {
          recordAside(liveWatch.id, event, { token: activeToken, throwOnError: true })
        } catch (asideErr) {
          if (asideErr?.code === 'ELOCKLOST' || asideErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
            return {
              watchId: liveWatch.id,
              ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
              outcome: 'aborted_lease_lost',
              skipped: true,
              targetKey: tKey,
            }
          }
          rt.warn?.('ds-bot: failed to persist aside for only-filtered recovery entry %s: %s', dKey, asideErr?.message ?? asideErr)
          return {
            watchId: liveWatch.id,
            ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
            outcome: 'filtered_only',
            bookkeepingComplete: false,
            targetKey: tKey,
          }
        }
        try {
          await eventLedger.recordDecision({
            eventId: event.id,
            deliveryKey: dKey,
            watchId: liveWatch.id,
            subId: liveWatch.id,
            outcome: 'filtered_only',
            reason: 'Held back by watch only filter',
            target: liveWatch.target,
          }, { privateBotId: priv, nowMs })
        } catch (decErr) {
          if (decErr?.code === 'ELOCKLOST' || decErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
            return {
              watchId: liveWatch.id,
              ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
              outcome: 'aborted_lease_lost',
              skipped: true,
              targetKey: tKey,
            }
          }
          rt.warn?.('ds-bot: failed to record filtered_only decision for %s: %s', dKey, decErr?.message ?? decErr)
          return {
            watchId: liveWatch.id,
            ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
            outcome: 'filtered_only',
            bookkeepingComplete: false,
            targetKey: tKey,
          }
        }
        try {
          removePending(dKey, activeToken)
        } catch (remErr) {
          if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(activeToken)) {
            rt.warn?.('ds-bot: failed to remove pending entry %s after filtered_only recovery: %s', dKey, remErr?.message ?? remErr)
          }
        }
        return {
          watchId: liveWatch.id,
          ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
          outcome: 'filtered_only',
          targetKey: tKey,
        }
      }
      // Event passes `canWatchReceiveEvent` and `only`!
      if (liveWatch.enabled && liveWatch.status === 'active') {
        const res = await dispatchForWatch(event, liveWatch, {
          privateBotId: priv,
          nowMs,
          isVirtual: false,
          expectedVersion: liveWatch.version,
          token: activeToken,
        })
        return {
          watchId: liveWatch.id,
          ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
          ...res,
        }
      }
      if (liveWatch.status === 'paused' && liveWatch.pauseReason === 'causal_loop') {
        try {
          await eventLedger.recordDecision({
            eventId: event.id,
            deliveryKey: dKey,
            watchId: liveWatch.id,
            subId: liveWatch.id,
            outcome: 'blocked_causal_loop',
            reason: liveWatch.lastError || 'Watch paused (causal_loop)',
            target: liveWatch.target,
          }, { privateBotId: priv, nowMs })
        } catch (recErr) {
          if (recErr?.code === 'ELOCKLOST' || recErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
            return {
              watchId: liveWatch.id,
              ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
              outcome: 'aborted_lease_lost',
              skipped: true,
              targetKey: tKey,
            }
          }
          rt.warn?.('ds-bot: failed to record blocked_causal_loop decision for %s: %s', dKey, recErr?.message ?? recErr)
          return {
            watchId: liveWatch.id,
            ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
            outcome: 'blocked_causal_loop',
            pauseReason: 'causal_loop',
            bookkeepingComplete: false,
            targetKey: tKey,
          }
        }
        try {
          removePending(dKey, activeToken)
        } catch (remErr) {
          if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(activeToken)) {
            rt.warn?.('ds-bot: failed to remove pending entry %s after blocked_causal_loop recovery: %s', dKey, remErr?.message ?? remErr)
          }
        }
        return {
          watchId: liveWatch.id,
          ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
          outcome: 'blocked_causal_loop',
          pauseReason: 'causal_loop',
          targetKey: tKey,
        }
      }
      // If still circuit-paused (`rate_limit` / `context_queue_full`), fall through to `!eligible`
      // where `isCircuitBroken` preserves it cleanly into DLQ using `circuitBreakFromVersion`.
    }

    const eligible = Boolean(liveWatch && !versionMismatch && !targetMismatch && !claimedByOther && (
      (liveWatch.enabled && liveWatch.status === 'active')
      || claimedForThisKey
    ))
    if (!eligible) {
      // Target-boundary idempotency check BEFORE watch-stale rejection (matches deliverNow step 0):
      // if the target already durably accepted `dKey` before a crash and the watch was later
      // modified, disabled, or deleted, reconcile the ledger and finalize any claimed one-shot
      // watch instead of misrecording `skipped_stale_watch`.
      const reconciled = await reconcilePlanEntryIfAlreadyAccepted(event, entry, {
        dKey,
        tKey,
        priv,
        liveWatch,
        nowMs,
        activeToken,
      })
      if (reconciled) return reconciled
      rollbackQuotaSlotByDeliveryKey(entry.watchId, dKey, { token: activeToken, nowMs })
      const isCircuitBroken = Boolean(
        liveWatch
        && !targetMismatch
        && !claimedByOther
        && liveWatch.status === 'paused'
        && CIRCUIT_BREAK_DLQ_REASONS.has(liveWatch.pauseReason)
        && matchesCircuitBreakSourceVersion(liveWatch, entry.watchVersion, dKey),
      )
      if (isCircuitBroken) {
        const pauseReason = liveWatch.pauseReason
        const detail = liveWatch.lastError || `Watch paused (${pauseReason})`
        try {
          await preserveEventsOnCircuitBreak(
            liveWatch,
            [{
              event,
              eventId: event.id,
              deliveryKey: dKey,
              privateBotId: priv,
            }],
            { pauseReason, reason: detail, nowMs, token: activeToken },
          )
        } catch (cbErr) {
          if (cbErr?.code === 'ELOCKLOST' || cbErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
            return {
              watchId: entry.watchId,
              ...(entry.isPrimaryWatch ? {} : { subId: entry.watchId }),
              outcome: 'aborted_lease_lost',
              skipped: true,
              targetKey: tKey,
            }
          }
          rt.warn?.('ds-bot: failed to preserve circuit-broken planned delivery %s to DLQ: %s', dKey, cbErr?.message ?? cbErr)
          return {
            watchId: entry.watchId,
            ...(entry.isPrimaryWatch ? {} : { subId: entry.watchId }),
            outcome: pauseOutcomeFor(pauseReason),
            pauseReason,
            reason: detail,
            bookkeepingComplete: false,
            targetKey: tKey,
          }
        }
        removePending(dKey, activeToken)
        return {
          watchId: entry.watchId,
          ...(entry.isPrimaryWatch ? {} : { subId: entry.watchId }),
          outcome: pauseOutcomeFor(pauseReason),
          pauseReason,
          reason: detail,
          targetKey: tKey,
        }
      }
      const existingCbDlq = deadLetters.find(d => d.deliveryKey === dKey && CIRCUIT_BREAK_DLQ_REASONS.has(d.pauseReason))
      if (existingCbDlq) {
        const cbOutcome = pauseOutcomeFor(existingCbDlq.pauseReason)
        const cbReason = existingCbDlq.reason || `Watch paused (${existingCbDlq.pauseReason})`
        await eventLedger.recordDecision({
          eventId: event.id,
          deliveryKey: dKey,
          watchId: entry.watchId,
          subId: entry.watchId,
          outcome: cbOutcome,
          reason: cbReason,
          target: existingCbDlq.target ?? entry.target ?? liveWatch?.target ?? null,
        }, { privateBotId: priv, nowMs })
        try {
          removePending(dKey, activeToken)
        } catch (remErr) {
          if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && isTokenValid(activeToken)) {
            rt.warn?.('ds-bot: failed to remove pending entry %s after planned DLQ reconciliation: %s', dKey, remErr?.message ?? remErr)
          }
        }
        return {
          watchId: entry.watchId,
          ...(entry.isPrimaryWatch ? {} : { subId: entry.watchId }),
          outcome: cbOutcome,
          pauseReason: existingCbDlq.pauseReason,
          reason: cbReason,
          targetKey: tKey,
        }
      }
      const reason = !liveWatch
        ? 'Watch was deleted before delivery'
        : (versionMismatch ? 'Watch was modified before delivery'
          : (targetMismatch ? 'Watch target changed before delivery' : `Watch is ${liveWatch.status} (not active)`))
      await eventLedger.recordDecision({
        eventId: event.id,
        deliveryKey: dKey,
        watchId: entry.watchId,
        subId: entry.watchId,
        outcome: 'skipped_stale_watch',
        reason,
        target: entry.target ?? liveWatch?.target ?? null,
      }, { privateBotId: priv, nowMs })
      removePending(dKey, activeToken)
      return {
        watchId: entry.watchId,
        ...(entry.isPrimaryWatch ? {} : { subId: entry.watchId }),
        outcome: 'skipped_stale_watch',
        skipped: true,
        reason,
        targetKey: tKey,
      }
    }

    const access = canWatchReceiveEvent(rt, liveWatch, event)
    if (!access.allowed) {
      const reconciled = await reconcilePlanEntryIfAlreadyAccepted(event, entry, {
        dKey,
        tKey,
        priv,
        liveWatch,
        nowMs,
        activeToken,
      })
      if (reconciled) return reconciled
      await eventLedger.recordDecision({
        eventId: event.id,
        deliveryKey: dKey,
        watchId: liveWatch.id,
        subId: liveWatch.id,
        outcome: 'denied_source_scope',
        reason: access.reason,
        target: liveWatch.target,
      }, { privateBotId: priv, nowMs })
      if (claimedForThisKey) {
        completeWatch(liveWatch.id, { nowMs, token: activeToken })
      }
      removePending(dKey, activeToken)
      return {
        watchId: liveWatch.id,
        ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
        outcome: 'denied_source_scope',
        denied: true,
        reason: access.reason,
        targetKey: tKey,
      }
    }

    const res = await dispatchForWatch(event, liveWatch, {
      privateBotId: priv,
      nowMs,
      isVirtual: false,
      expectedVersion: entry.watchVersion ?? liveWatch.version,
      token: activeToken,
    })
    return {
      watchId: liveWatch.id,
      ...(entry.isPrimaryWatch ? {} : { subId: liveWatch.id }),
      ...res,
    }
  }

  async function executeDeliveryPlan(event, plan, {
    nowMs = Date.now(),
    token: explicitToken,
    canAccessTarget,
    privateBotId,
    recordNoMatchIfEmpty = true,
  } = {}) {
    const activeToken = captureToken(explicitToken)
    setAside(event, plan, { token: activeToken })
    const entries = Array.isArray(plan) ? plan : []
    if (entries.length === 0) {
      if (recordNoMatchIfEmpty && !eventLedger.hasAnyTerminalDecision?.(event.id, {
        privateBotId: privateBotId ?? event.privateBotId ?? undefined,
        nowMs,
      })) {
        await eventLedger.recordDecision({
          eventId: event.id,
          outcome: 'no_match',
        }, { privateBotId: privateBotId ?? event.privateBotId ?? undefined, nowMs })
      }
      return []
    }

    // Atomically persist ALL planned targets (including single-target plans) to
    // pending-deliveries.json BEFORE dispatching so `recordPendingAttemptedSession`,
    // one-shot `promotePendingToImmediate`, and `markPendingTargetAccepted` always
    // have a durable pending record for crash-recovery receipts.
    if (entries.length > 0) {
      stagePlannedDeliveries(event, entries, { nowMs, token: activeToken })
    }

    const decisions = []
    for (const entry of entries) {
      if (!isTokenValid(activeToken)) break
      const res = await dispatchPlanEntry(event, entry, {
        nowMs,
        token: activeToken,
        canAccessTarget,
      })
      decisions.push(res)
    }
    return decisions
  }

  async function routeEvent(event, { privateBotId, canAccessTarget, nowMs = Date.now(), token: explicitToken } = {}) {
    const activeToken = captureToken(explicitToken)
    const plan = planEventDeliveries(event, {
      privateBotId,
      canAccessTarget,
    })
    const results = await executeDeliveryPlan(event, plan, {
      nowMs,
      token: activeToken,
      canAccessTarget,
      privateBotId,
      recordNoMatchIfEmpty: false,
    })
    const handledTargets = new Set()
    for (const res of results) {
      if (res?.targetKey && res.targetKey !== 'user' && res.outcome !== 'denied_source_scope' && res.outcome !== 'skipped_stale_watch') {
        handledTargets.add(res.targetKey)
      }
    }
    return { results, handledTargets }
  }

  async function deliverToWatch(event, watch, { privateBotId, nowMs = Date.now(), expectedVersion, token: explicitToken } = {}) {
    const activeToken = captureToken(explicitToken)
    const liveWatch = watches.find(w => w.id === watch.id)
    const tKey = targetKey(watch.target)
    const dKey = deliveryKeyOf(event.id, watch.id, tKey)
    const versionMismatch = expectedVersion !== undefined && expectedVersion !== null && liveWatch?.version !== expectedVersion
    const claimedForThisKey = isClaimedForDelivery(liveWatch, dKey)
    const claimedByOther = Boolean(liveWatch && (
      (claimedOneShot.has(liveWatch.id) && claimedOneShot.get(liveWatch.id) !== dKey)
      || (liveWatch.status === 'claimed' && !claimedForThisKey)
    ))
    const eligible = Boolean(liveWatch && !versionMismatch && !claimedByOther && (
      (liveWatch.enabled && liveWatch.status === 'active')
      || claimedForThisKey
    ))
    if (!eligible) {
      const targetPrivate = isTargetPrivate(watch.target)
      const decisionPrivateBotId = privateBotId ?? (targetPrivate ? watch.target.botId : undefined)
      const reason = !liveWatch
        ? 'Watch was deleted before delivery'
        : (versionMismatch ? 'Watch was modified before delivery' : `Watch is ${liveWatch.status} (not active)`)
      await eventLedger.recordDecision({
        eventId: event.id,
        deliveryKey: dKey,
        watchId: watch.id,
        subId: watch.id,
        outcome: 'skipped_stale_watch',
        reason,
        target: watch.target,
      }, { privateBotId: decisionPrivateBotId, nowMs })
      removePending(dKey, activeToken)
      return { outcome: 'skipped_stale_watch', skipped: true, reason, targetKey: tKey }
    }
    return await dispatchForWatch(event, liveWatch, {
      privateBotId,
      nowMs,
      isVirtual: false,
      expectedVersion: expectedVersion ?? liveWatch.version,
      token: activeToken,
    })
  }

  async function deliverToVirtual(event, virtualWatch, { privateBotId, nowMs = Date.now(), token: explicitToken } = {}) {
    const activeToken = captureToken(explicitToken)
    return await dispatchForWatch(event, virtualWatch, {
      privateBotId,
      nowMs,
      isVirtual: true,
      token: activeToken,
    })
  }

  async function recoverPendingDeliveries({ nowMs = Date.now(), token: explicitToken } = {}) {
    const activeToken = tryCaptureToken(explicitToken)
    if (activeToken === undefined || (leaseFence && !activeToken)) return { recovered: 0, pruned: 0, deferred: 0, remaining: 0 }
    for (const p of Array.from(pendingCircuitBreakFlushes.values())) {
      await p.catch(() => null)
    }
    if (!isTokenValid(activeToken)) return { recovered: 0, pruned: 0, deferred: 0, remaining: 0 }
    let recovered = 0
    let pruned = 0
    let deferred = 0

    // Phase 0: Reconcile persisted context-queue claims against session logs (P1-3)
    const ctxRes = await reconcileContextClaims({ token: activeToken })
    deferred += ctxRes?.uncertain ?? 0
    if (!isTokenValid(activeToken)) return { recovered, pruned, deferred, remaining: 0 }

    const pendingCoveredKeys = new Set()
    const pendingEventIds = new Set()
    for (const p of pendingDeliveries) {
      if (p.deliveryKey) pendingCoveredKeys.add(p.deliveryKey)
      if (p.eventId) pendingEventIds.add(p.eventId)
      if (Array.isArray(p.foldedDeliveryKeys)) {
        for (const fk of p.foldedDeliveryKeys) pendingCoveredKeys.add(fk)
      }
      if (Array.isArray(p.folded)) {
        for (const f of p.folded) {
          if (f?.deliveryKey) pendingCoveredKeys.add(f.deliveryKey)
          if (f?.eventId) pendingEventIds.add(f.eventId)
        }
      }
    }

    // Phase 1: Recover incomplete/orphaned ledger events per-target (P1-1 & P1-2),
    // excluding already-covered pending keys and unrecoverable legacy principalScoped
    // records BEFORE batching and paginating across batches so older skipped entries
    // can never starve newer recoverable events.
    const privateBotIds = Object.values(rt.state?.bots ?? {})
      .filter(b => b?.private === true && b.id)
      .map(b => b.id)
    const ORPHAN_PAGE_LIMIT = 200
    const processedOrphanIds = new Set()
    while (isTokenValid(activeToken)) {
      const scanOpts = {
        privateBotIds,
        nowMs,
        limit: ORPHAN_PAGE_LIMIT,
        excludeEventIds: processedOrphanIds,
        excludeDeliveryKeys: pendingCoveredKeys,
        excludeLegacyEventIds: pendingEventIds,
        skipUnrecoverableLegacy: true,
      }
      const orphans = eventLedger.findOrphanedEventsAsync
        ? await eventLedger.findOrphanedEventsAsync(scanOpts)
        : (eventLedger.findOrphanedEvents?.(scanOpts) ?? [])
      if (!isTokenValid(activeToken) || orphans.length === 0) break

      for (const ev of orphans) {
        if (!isTokenValid(activeToken)) break
        processedOrphanIds.add(ev.id)
        const evPrivateBotId = ev.privateBotId ?? undefined
        const recoveryAccess = createRecoveryAccessChecker(ev)

        if (Array.isArray(ev.deliveryPlan)) {
          if (ev.deliveryPlan.length === 0) {
            if (!eventLedger.hasAnyTerminalDecision?.(ev.id, { privateBotId: evPrivateBotId, nowMs })) {
              await eventLedger.recordDecision({
                eventId: ev.id,
                outcome: 'no_match',
              }, { privateBotId: evPrivateBotId, nowMs })
            }
            continue
          }
          const remaining = ev.deliveryPlan.filter((entry) => {
            if (!entry?.deliveryKey) return false
            if (pendingCoveredKeys.has(entry.deliveryKey)) return false
            return !eventLedger.hasTerminalDecision?.(entry.deliveryKey, {
              eventId: ev.id,
              watchId: entry.watchId,
              targetKey: entry.targetKey,
              privateBotId: entry.privateBotId ?? evPrivateBotId,
              nowMs,
            })
          })
          if (remaining.length === 0) continue
          const results = await executeDeliveryPlan(ev, remaining, {
            nowMs,
            token: activeToken,
            canAccessTarget: recoveryAccess,
            privateBotId: evPrivateBotId,
            recordNoMatchIfEmpty: false,
          })
          for (const entry of remaining) pendingCoveredKeys.add(entry.deliveryKey)
          for (const res of results) {
            if (res?.outcome === 'deferred_status_unknown' || res?.outcome === 'in_flight' || res?.bookkeepingComplete === false) {
              deferred += 1
            } else if (res?.outcome && !res.skipped) {
              recovered += 1
            }
          }
          continue
        }

        // Legacy ledger event without a persisted deliveryPlan:
        if (pendingEventIds.has(ev.id) || pendingDeliveries.some(p => p.eventId === ev.id)) continue
        // Legacy `principalScoped` event without an authorized target snapshot and without an
        // explicit watchId/target: do NOT write a permanent `no_match` that blocks an authorized
        // producer's idempotent retry (P1-2).
        if (ev.meta?.principalScoped === true && !ev.watchId && !ev.target) {
          continue
        }

        const legacyWatch = ev.watchId ? watches.find(w => w.id === ev.watchId) : undefined
        const legacyEligibleWatch = legacyWatch && legacyWatch.enabled && legacyWatch.status === 'active'
          && canWatchReceiveEvent(rt, legacyWatch, ev).allowed
          ? legacyWatch
          : undefined
        const legacyAccessCheck = ev.meta?.principalScoped === true
          ? (t => Boolean(ev.target && targetKey(t) === targetKey(ev.target)) && (!recoveryAccess || recoveryAccess(t)))
          : recoveryAccess
        const legacyPlan = planEventDeliveries(ev, {
          watch: legacyEligibleWatch,
          directTarget: !ev.watchId && ev.target ? ev.target : null,
          canAccessTarget: legacyAccessCheck,
          privateBotId: evPrivateBotId,
          expectedVersion: legacyEligibleWatch?.version,
        })
        setAside(ev, legacyPlan, { token: activeToken })
        if (legacyPlan.length > 0) {
          const results = await executeDeliveryPlan(ev, legacyPlan, {
            nowMs,
            token: activeToken,
            canAccessTarget: legacyAccessCheck,
            privateBotId: evPrivateBotId,
            recordNoMatchIfEmpty: false,
          })
          for (const entry of legacyPlan) pendingCoveredKeys.add(entry.deliveryKey)
          for (const res of results) {
            if (res?.outcome === 'deferred_status_unknown' || res?.outcome === 'in_flight' || res?.bookkeepingComplete === false) {
              deferred += 1
            } else if (res?.outcome && !res.skipped) {
              recovered += 1
            }
          }
        } else {
          const deniedByPrincipal = Boolean(
            typeof recoveryAccess === 'function'
            && ev.target
            && !recoveryAccess(ev.target),
          )
          await eventLedger.recordDecision({
            eventId: ev.id,
            ...(ev.watchId ? { watchId: ev.watchId, subId: ev.watchId } : {}),
            outcome: deniedByPrincipal ? 'denied_source_scope' : 'no_match',
            ...(deniedByPrincipal ? { reason: 'Principal is no longer authorized to deliver to this target', target: ev.target } : {}),
          }, { privateBotId: evPrivateBotId, nowMs })
        }
      }
      if (orphans.length < ORPHAN_PAGE_LIMIT) break
    }
    if (!isTokenValid(activeToken)) return { recovered, pruned, deferred, remaining: 0 }

    // Phase 2: Replay or re-arm durable pending-deliveries entries
    for (const item of pendingDeliveries.slice()) {
      if (!isTokenValid(activeToken)) break
      if (!pendingDeliveries.some(p => p.deliveryKey === item.deliveryKey)) continue
      if (inFlightDeliveries.has(item.deliveryKey) || flushingCoalescedKeys.has(item.deliveryKey)) {
        const activeRebuildFlush = rebuildFlushPromises.get(item.deliveryKey)
        if (activeRebuildFlush) {
          await activeRebuildFlush.catch(() => null)
          if (!pendingDeliveries.some(p => p.deliveryKey === item.deliveryKey)) {
            recovered += 1
            continue
          }
        }
        deferred += 1
        continue
      }
      if (eventLedger.hasTerminalDecision?.(item.deliveryKey, {
        eventId: item.eventId,
        watchId: item.watchId,
        targetKey: item.targetKey,
        privateBotId: item.privateBotId ?? undefined,
        nowMs,
      })) {
        if (Array.isArray(item.folded) && item.folded.length > 0) {
          const leaderDecision = eventLedger.findDecisionByDeliveryKey?.(item.deliveryKey, {
            outcomes: TERMINAL_DECISION_OUTCOMES,
            eventId: item.eventId,
            watchId: item.watchId,
            targetKey: item.targetKey,
            privateBotId: item.privateBotId ?? undefined,
            nowMs,
            includeFolded: true,
          })
          const liveWatch = watches.find(w => w.id === item.watchId)
          const fallbackTarget = liveWatch?.target ?? item.target ?? (item.targetKey?.startsWith('room:')
            ? { kind: 'room', roomId: item.targetKey.slice(5) }
            : (item.targetKey?.startsWith('bot:') ? { kind: 'bot', botId: item.targetKey.slice(4) } : null))
          if (
            leaderDecision?.outcome === 'paused_rate_limit'
            || leaderDecision?.outcome === 'paused_context_queue_full'
          ) {
            const pauseReason = leaderDecision.outcome === 'paused_context_queue_full' ? 'context_queue_full' : 'rate_limit'
            const leaderDlq = liveWatch
              ? null
              : (deadLetters.find(d => d.deliveryKey === item.deliveryKey && CIRCUIT_BREAK_DLQ_REASONS.has(d.pauseReason))
                ?? deadLetters.find(d => d.deliveryKey === item.deliveryKey)
                ?? null)
            const pausedWatch = liveWatch ?? buildSyntheticPausedWatchFromDlq(item, leaderDlq, fallbackTarget)
            if (pausedWatch) {
              try {
                await preserveEventsOnCircuitBreak(pausedWatch, coalesceFoldedCandidates(item), {
                  pauseReason,
                  reason: leaderDecision.reason || pausedWatch.lastError || `Watch paused (${pauseReason})`,
                  nowMs,
                  token: activeToken,
                })
              } catch (cbErr) {
                if (cbErr?.code === 'ELOCKLOST' || cbErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) break
                rt.warn?.('ds-bot: failed to preserve folded circuit-broken events during recovery for %s: %s', item.deliveryKey, cbErr?.message ?? cbErr)
                deferred += 1
                continue
              }
            } else {
              // Watch was deleted and neither DLQ nor pending entry carries authentic
              // watchKind/createdBy metadata: fail closed instead of spoofing 'user'/'push'.
              let staleFail = false
              for (const prevItem of item.folded) {
                if (!prevItem?.eventId || !prevItem?.deliveryKey) continue
                if (eventLedger.hasTerminalDecision?.(prevItem.deliveryKey, {
                  eventId: prevItem.eventId,
                  watchId: item.watchId,
                  privateBotId: prevItem.privateBotId ?? undefined,
                  nowMs,
                  includeFolded: false,
                })) continue
                try {
                  await eventLedger.recordDecision({
                    eventId: prevItem.eventId,
                    deliveryKey: prevItem.deliveryKey,
                    watchId: item.watchId,
                    subId: item.watchId,
                    outcome: 'skipped_stale_watch',
                    reason: 'Watch deleted before folded circuit-break recovery (no creator metadata)',
                    target: fallbackTarget,
                  }, { privateBotId: prevItem.privateBotId ?? undefined, nowMs })
                } catch (staleErr) {
                  if (staleErr?.code === 'ELOCKLOST' || staleErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
                    staleFail = true
                    break
                  }
                  staleFail = true
                  deferred += 1
                  break
                }
              }
              if (staleFail) {
                if (!isTokenValid(activeToken)) break
                continue
              }
            }
          } else {
            await recordFoldedTerminalOutcomes(item.folded, leaderDecision ?? { outcome: 'delivered' }, {
              watchId: item.watchId,
              deliveryKey: item.deliveryKey,
              target: fallbackTarget,
              nowMs,
            })
          }
        }
        if (!item.isVirtual) {
          finalizeClaimedOneShotIfMatches(item.watchId, item.deliveryKey, { nowMs, token: activeToken })
        }
        removePending(item.deliveryKey, activeToken)
        pruned += 1
        continue
      }

      if (item.kind === 'planned') {
        const recoveryAccess = createRecoveryAccessChecker(item.event)
        const res = await dispatchPlanEntry(item.event, item, {
          nowMs,
          token: activeToken,
          canAccessTarget: recoveryAccess,
        })
        if (res?.outcome === 'deferred_status_unknown' || res?.outcome === 'in_flight' || res?.bookkeepingComplete === false) {
          deferred += 1
        } else if (res?.outcome && !res.skipped) {
          recovered += 1
        } else if (res?.skipped) {
          pruned += 1
        }
      } else if (item.kind === 'immediate' || (item.kind === 'deferred' && hasDeliveryAttemptOrReceipt(item))) {
        const targetWatch = item.isVirtual
          ? (item.virtualWatch ?? buildDirectVirtualWatch(item.event, item))
          : watches.find(w => w.id === item.watchId)
        if (!targetWatch) {
          // Even if the watch was deleted after target acceptance and before ledger decision,
          // reconcile the true terminal outcome rather than recording skipped_stale_watch.
          const fallbackTarget = item.target ?? (item.targetKey?.startsWith('room:')
            ? { kind: 'room', roomId: item.targetKey.slice(5) }
            : (item.targetKey?.startsWith('bot:') ? { kind: 'bot', botId: item.targetKey.slice(4) } : null))
          const syntheticWatch = { id: item.watchId, mode: item.mode ?? 'wake', target: fallbackTarget }
          let reconciled = matchingTargetAccepted(item.targetAccepted, item.deliveryKey)
          if (!reconciled && (contextQueue.some(q => q.deliveryKey === item.deliveryKey) || contextConsumedKeys.has(item.deliveryKey))) {
            reconciled = { outcome: 'context_queued' }
          } else if (!reconciled && (notifyAlerts.some(a => a.deliveryKey === item.deliveryKey) || notifyReceivedKeys.has(item.deliveryKey))) {
            reconciled = { outcome: 'notified' }
          } else if (!reconciled && fallbackTarget) {
            try {
              reconciled = await checkTargetAlreadyAccepted(syntheticWatch, item.deliveryKey, {
                attemptedSessionIds: item.attemptedSessionIds,
              })
            } catch (queryErr) {
              if (queryErr?.code === 'ELOCKLOST' || queryErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) break
              reconciled = { uncertain: true, status: 'query_error' }
            }
          }
          if (reconciled?.uncertain === true) {
            deferred += 1
            continue
          }
          if (!reconciled) {
            const existingLeaderCbDlq = deadLetters.find(
              d => d.deliveryKey === item.deliveryKey && CIRCUIT_BREAK_DLQ_REASONS.has(d.pauseReason),
            )
            const foldedWithCbDlq = (item.folded ?? []).map(prevItem => ({
              prevItem,
              cbDlq: prevItem?.deliveryKey
                ? deadLetters.find(d => d.deliveryKey === prevItem.deliveryKey && CIRCUIT_BREAK_DLQ_REASONS.has(d.pauseReason))
                : null,
            }))
            if (existingLeaderCbDlq || foldedWithCbDlq.some(x => x.cbDlq)) {
              const leaderCbOutcome = existingLeaderCbDlq
                ? pauseOutcomeFor(existingLeaderCbDlq.pauseReason)
                : 'skipped_stale_watch'
              const leaderCbReason = existingLeaderCbDlq
                ? (existingLeaderCbDlq.reason || `Watch paused (${existingLeaderCbDlq.pauseReason})`)
                : 'Watch deleted before pending delivery recovery'
              const leaderTarget = existingLeaderCbDlq?.target ?? fallbackTarget
              try {
                // If leader already hit circuit-break into DLQ before crash & watch deletion,
                // preserve any non-terminal folded events without a DLQ entry first.
                if (existingLeaderCbDlq) {
                  const missingFolded = foldedWithCbDlq
                    .filter(({ prevItem, cbDlq }) => prevItem?.eventId && prevItem?.deliveryKey && !cbDlq)
                    .map(({ prevItem }) => ({
                      eventId: prevItem.eventId,
                      deliveryKey: prevItem.deliveryKey,
                      privateBotId: prevItem.privateBotId ?? undefined,
                      ...(Object.prototype.hasOwnProperty.call(prevItem, 'eventPrivateBotId')
                        ? { eventPrivateBotId: prevItem.eventPrivateBotId ?? undefined }
                        : {}),
                    }))
                  if (missingFolded.length > 0) {
                    const syntheticPausedWatch = buildSyntheticPausedWatchFromDlq(item, existingLeaderCbDlq, leaderTarget)
                    if (syntheticPausedWatch) {
                      await preserveEventsOnCircuitBreak(syntheticPausedWatch, missingFolded, {
                        pauseReason: existingLeaderCbDlq.pauseReason,
                        reason: leaderCbReason,
                        nowMs,
                        token: activeToken,
                      })
                    }
                  }
                }
                for (const { prevItem } of foldedWithCbDlq) {
                  if (!prevItem?.eventId || !prevItem?.deliveryKey) continue
                  if (!eventLedger.hasTerminalDecision?.(prevItem.deliveryKey, {
                    eventId: prevItem.eventId,
                    watchId: item.watchId,
                    privateBotId: prevItem.privateBotId ?? undefined,
                    nowMs,
                    includeFolded: false,
                  })) {
                    const liveCbDlq = deadLetters.find(
                      d => d.deliveryKey === prevItem.deliveryKey && CIRCUIT_BREAK_DLQ_REASONS.has(d.pauseReason),
                    )
                    await eventLedger.recordDecision({
                      eventId: prevItem.eventId,
                      deliveryKey: prevItem.deliveryKey,
                      watchId: item.watchId,
                      subId: item.watchId,
                      outcome: liveCbDlq ? pauseOutcomeFor(liveCbDlq.pauseReason) : 'skipped_stale_watch',
                      reason: liveCbDlq
                        ? (liveCbDlq.reason || `Watch paused (${liveCbDlq.pauseReason})`)
                        : 'Watch deleted before pending delivery recovery',
                      ...(liveCbDlq?.target ?? leaderTarget ? { target: liveCbDlq?.target ?? leaderTarget } : {}),
                    }, { privateBotId: prevItem.privateBotId ?? undefined, nowMs })
                  }
                }
                if (!eventLedger.hasTerminalDecision?.(item.deliveryKey, {
                  eventId: item.eventId,
                  watchId: item.watchId,
                  privateBotId: item.privateBotId ?? undefined,
                  nowMs,
                  includeFolded: false,
                })) {
                  await eventLedger.recordDecision({
                    eventId: item.eventId,
                    deliveryKey: item.deliveryKey,
                    watchId: item.watchId,
                    subId: item.watchId,
                    outcome: leaderCbOutcome,
                    reason: leaderCbReason,
                    ...(leaderTarget ? { target: leaderTarget } : {}),
                  }, { privateBotId: item.privateBotId ?? undefined, nowMs })
                }
              } catch (cbErr) {
                if (cbErr?.code === 'ELOCKLOST' || cbErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) break
                rt.warn?.('ds-bot: failed to reconcile deleted-watch DLQ pending entry %s: %s', item.deliveryKey, cbErr?.message ?? cbErr)
                deferred += 1
                continue
              }
              removePending(item.deliveryKey, activeToken)
              recovered += 1
              continue
            }
          }
          await eventLedger.recordDecision({
            eventId: item.eventId,
            deliveryKey: item.deliveryKey,
            watchId: item.watchId,
            subId: item.watchId,
            outcome: reconciled?.outcome ?? 'skipped_stale_watch',
            ...(fallbackTarget ? { target: fallbackTarget } : {}),
            ...(reconciled ? { deduplicated: true, ...(reconciled.sessionId ? { sessionId: reconciled.sessionId } : {}) } : { reason: 'Watch deleted before pending delivery recovery' }),
          }, { privateBotId: item.privateBotId ?? undefined, nowMs })
          if (Array.isArray(item.folded) && item.folded.length > 0) {
            await recordFoldedTerminalOutcomes(
              item.folded,
              reconciled ?? { outcome: 'skipped_stale_watch', reason: 'Watch deleted before pending delivery recovery' },
              { watchId: item.watchId, deliveryKey: item.deliveryKey, target: fallbackTarget, nowMs },
            )
          }
          removePending(item.deliveryKey, activeToken)
          pruned += 1
          continue
        }
        const recoveryAccess = createRecoveryAccessChecker(item.event)
        if (typeof recoveryAccess === 'function' && !recoveryAccess(targetWatch.target)) {
          // If the target already accepted this delivery before the crash, reconcile
          // that terminal outcome without redelivering; otherwise deny retries now that
          // the API principal is revoked or narrowed.
          let reconciled = matchingTargetAccepted(item.targetAccepted, item.deliveryKey)
          if (!reconciled && (contextQueue.some(q => q.deliveryKey === item.deliveryKey) || contextConsumedKeys.has(item.deliveryKey))) {
            reconciled = { outcome: 'context_queued' }
          } else if (!reconciled && (notifyAlerts.some(a => a.deliveryKey === item.deliveryKey) || notifyReceivedKeys.has(item.deliveryKey))) {
            reconciled = { outcome: 'notified' }
          } else if (!reconciled) {
            try {
              reconciled = await checkTargetAlreadyAccepted(targetWatch, item.deliveryKey, {
                attemptedSessionIds: item.attemptedSessionIds,
              })
            } catch (queryErr) {
              if (queryErr?.code === 'ELOCKLOST' || queryErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) break
              reconciled = { uncertain: true, status: 'query_error' }
            }
          }
          if (reconciled?.uncertain === true) {
            deferred += 1
            continue
          }
          await eventLedger.recordDecision({
            eventId: item.eventId,
            deliveryKey: item.deliveryKey,
            watchId: item.watchId,
            subId: item.watchId,
            outcome: reconciled?.outcome ?? 'denied_source_scope',
            target: targetWatch.target,
            ...(reconciled
              ? { deduplicated: true, ...(reconciled.sessionId ? { sessionId: reconciled.sessionId } : {}) }
              : { reason: 'Principal is no longer authorized to deliver to this target' }),
          }, { privateBotId: item.privateBotId ?? undefined, nowMs })
          if (Array.isArray(item.folded) && item.folded.length > 0) {
            await recordFoldedTerminalOutcomes(
              item.folded,
              reconciled ?? { outcome: 'denied_source_scope', reason: 'Principal is no longer authorized to deliver to this target' },
              { watchId: item.watchId, deliveryKey: item.deliveryKey, target: targetWatch.target, nowMs },
            )
          }
          if (!item.isVirtual) {
            finalizeClaimedOneShotIfMatches(item.watchId, item.deliveryKey, { nowMs, token: activeToken })
          }
          removePending(item.deliveryKey, activeToken)
          pruned += 1
          continue
        }
        const hasFolded = Array.isArray(item.folded) && item.folded.length > 0
        const itemFoldedKeys = hasFolded ? item.folded.map(f => f?.deliveryKey).filter(Boolean) : undefined
        const res = await deliverNow(item.event, targetWatch, {
          privateBotId: item.privateBotId ?? undefined,
          isVirtual: Boolean(item.isVirtual),
          expectedVersion: item.isVirtual ? null : item.watchVersion,
          deliveryKey: item.deliveryKey,
          attemptedSessionIds: item.attemptedSessionIds,
          targetAccepted: item.targetAccepted,
          deferPendingRemoval: hasFolded,
          foldedDeliveryKeys: itemFoldedKeys,
          nowMs,
          coalescedCount: Math.max(1, Number(item.coalescedCount) || 1),
          token: activeToken,
        })
        const isUnsettled = res?.outcome === 'deferred_status_unknown'
          || res?.outcome === 'in_flight'
          || res?.bookkeepingComplete === false
        if (hasFolded) {
          if (res?.outcome === 'paused_rate_limit' || res?.outcome === 'paused_context_queue_full') {
            if (!isUnsettled) {
              const pauseReason = res.pauseReason || (res.outcome === 'paused_context_queue_full' ? 'context_queue_full' : 'rate_limit')
              const pausedWatch = watches.find(w => w.id === item.watchId) ?? targetWatch
              let foldedPreserved = true
              try {
                await preserveEventsOnCircuitBreak(pausedWatch, coalesceFoldedCandidates(item), {
                  pauseReason,
                  reason: res.reason || pausedWatch?.lastError || `Watch paused (${pauseReason})`,
                  nowMs,
                  token: activeToken,
                })
              } catch (cbErr) {
                foldedPreserved = false
                if (cbErr?.code === 'ELOCKLOST' || cbErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) break
                rt.warn?.('ds-bot: failed to preserve folded circuit-broken immediate recovery events for %s: %s', item.deliveryKey, cbErr?.message ?? cbErr)
              }
              if (foldedPreserved) {
                removePending(item.deliveryKey, activeToken)
                recovered += 1
              } else {
                deferred += 1
              }
            } else {
              deferred += 1
            }
            continue
          } else if (!isUnsettled && res?.outcome !== 'aborted_lease_lost') {
            await recordFoldedTerminalOutcomes(item.folded, res, {
              watchId: item.watchId,
              deliveryKey: item.deliveryKey,
              target: targetWatch.target,
              nowMs,
            })
            removePending(item.deliveryKey, activeToken)
          }
        }
        if (isUnsettled) deferred += 1
        else if (res?.outcome !== 'aborted_lease_lost') recovered += 1
      } else if (
        item.kind === 'coalescing'
        && item.coalesceKey
        && (
          (item.dueAt ?? 0) <= nowMs
          || hasDeliveryAttemptOrReceipt(item)
          || (!isCoalesceWindowOwned(item) && !coalesceRetryMap.has(item.deliveryKey))
          || deadLetters.some(d => d.deliveryKey === item.deliveryKey)
        )
      ) {
        let res = null
        if (isCoalesceWindowOwned(item)) {
          res = await flushCoalesced(item.coalesceKey, { token: activeToken })
        } else if (coalesceRetryMap.has(item.deliveryKey)) {
          const retryEntry = coalesceRetryMap.get(item.deliveryKey)
          clearCoalesceRetry(item.deliveryKey)
          res = await flushCoalescedEntry(retryEntry, { token: activeToken, nowMs })
        } else if (flushingCoalescedKeys.has(item.deliveryKey) || inFlightDeliveries.has(item.deliveryKey)) {
          res = null
        } else if (item.event?.id) {
          // Detached overdue coalescing entry whose `coalesceKey` either has no open window or
          // now belongs to a different newer window: flush this exact entry via `flushCoalescedEntry`
          // so we never prematurely flush an unrelated newer window sharing `coalesceKey`.
          res = await flushCoalescedEntry({
            watchId: item.watchId,
            watchVersion: item.watchVersion ?? null,
            deliveryKey: item.deliveryKey,
            coalesceKey: item.coalesceKey,
            latestEvent: item.event,
            privateBotId: item.privateBotId ?? undefined,
            count: Math.max(1, Number(item.coalescedCount) || 1),
            folded: Array.isArray(item.folded) ? item.folded.slice() : [],
            dueAt: item.dueAt ?? nowMs,
            createdAt: item.createdAt ?? nowMs,
            token: activeToken,
          }, { token: activeToken, nowMs })
        }
        if (
          res?.outcome === 'deferred_status_unknown'
          || res?.outcome === 'in_flight'
          || res?.bookkeepingComplete === false
          || (res === null && (
            flushingCoalescedKeys.has(item.deliveryKey)
            || inFlightDeliveries.has(item.deliveryKey)
            || coalesceRetryMap.has(item.deliveryKey)
            || pendingDeliveries.some(p => p.deliveryKey === item.deliveryKey)
          ))
        ) {
          deferred += 1
        } else if (res && res.outcome !== 'aborted_lease_lost') {
          recovered += 1
        }
      }
    }

    if (deferredQueue.size > 0 && isTokenValid(activeToken)) {
      recovered += await drainDeferred(nowMs, { token: activeToken })
    }

    // Reconcile any claimed one-shot watch whose terminal decision already landed in
    // the ledger even if its pending entry was already pruned before crash.
    for (const w of watches.slice()) {
      if (!isTokenValid(activeToken)) break
      if (w.persistent === false && w.status === 'claimed' && w.claimedDeliveryKey) {
        if (inFlightDeliveries.has(w.claimedDeliveryKey)) {
          deferred += 1
          continue
        }
        if (pendingDeliveries.some(p => p.deliveryKey === w.claimedDeliveryKey)) continue
        const tKey = targetKey(w.target)
        const privId = isTargetPrivate(w.target)
          ? w.target.botId
          : (w.createdBy && w.createdBy !== 'user' && rt.botOf?.(w.createdBy)?.private === true
            ? w.createdBy
            : (w.config?.botId && rt.botOf?.(w.config.botId)?.private === true ? w.config.botId : undefined))
        let hasTerminal = Boolean(eventLedger.hasTerminalDecision?.(w.claimedDeliveryKey, {
          watchId: w.id,
          targetKey: tKey,
          privateBotId: privId,
          nowMs,
        }))
        if (!hasTerminal && privId === undefined) {
          for (const bot of Object.values(rt.state?.bots ?? {})) {
            if (bot?.private !== true || !bot.id) continue
            if (eventLedger.hasTerminalDecision?.(w.claimedDeliveryKey, {
              watchId: w.id,
              targetKey: tKey,
              privateBotId: bot.id,
              nowMs,
            })) {
              hasTerminal = true
              break
            }
          }
        }
        if (hasTerminal) {
          try {
            completeWatch(w.id, { nowMs, token: activeToken })
            pruned += 1
          } catch (err) {
            if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || !isTokenValid(activeToken)) break
            deferred += 1
            rt.warn?.('ds-bot: failed to finalize claimed one-shot watch %s during recovery: %s', w.id, err?.message ?? err)
          }
        }
      }
    }

    if (coalesceRetryMap.size > 0) deferred += coalesceRetryMap.size
    const remaining = pendingDeliveries.filter(p => (
      p.kind === 'immediate'
      || p.kind === 'planned'
      || (p.kind === 'deferred' && hasDeliveryAttemptOrReceipt(p))
      || (p.kind === 'coalescing' && (!p.coalesceKey || (!isCoalesceWindowOwned(p) && !coalesceRetryMap.has(p.deliveryKey))))
    )).length
    if (deferred === 0 && remaining === 0 && isTokenValid(activeToken)) {
      onRecoverySettled?.(activeToken)
    }
    return { recovered, pruned, deferred, remaining }
  }

  async function replayDeadLetter(dlqId, { token: explicitToken, nowMs = Date.now() } = {}) {
    const activeToken = captureToken(explicitToken)
    const entry = deadLetters.find(item => item.id === dlqId)
    if (!entry) throw invalid('Unknown dead-letter entry')
    if (inFlightDeadLetterReplays.has(dlqId)) {
      return { outcome: 'in_flight', skipped: true }
    }
    if (!isDlqEntryReplayable(entry, nowMs)) {
      removeDeadLetterById(entry.id, activeToken, { nowMs })
      throw invalid('Original event no longer exists in ledger')
    }
    const hasExplicitEventShard = Object.prototype.hasOwnProperty.call(entry, 'eventPrivateBotId')
    const eventShardBotId = hasExplicitEventShard
      ? (entry.eventPrivateBotId ?? undefined)
      : (entry.privateBotId ?? undefined)
    let event = eventLedger.readEvent(entry.eventId, {
      privateBotId: eventShardBotId,
      includeShared: eventShardBotId == null,
      nowMs,
    })
    if (!event && !hasExplicitEventShard && entry.privateBotId != null) {
      event = eventLedger.readEvent(entry.eventId, { includeShared: true, nowMs })
    }
    if (!event) throw invalid('Original event no longer exists in ledger')
    inFlightDeadLetterReplays.add(dlqId)
    try {
      const liveWatch = watches.find(w => w.id === (entry.watchId || entry.subId))
      const createdBy = liveWatch?.createdBy ?? entry.createdBy ?? 'user'
      const srcMandate = (liveWatch?.config?.mandate && typeof liveWatch.config.mandate === 'object')
        ? liveWatch.config.mandate
        : ((entry.mandate && typeof entry.mandate === 'object') ? entry.mandate : null)
      const rawSrcMatch = liveWatch !== undefined
        ? (liveWatch.config?.match ?? null)
        : (entry.match ?? null)
      const srcMatch = (rawSrcMatch && typeof rawSrcMatch === 'object' && !Array.isArray(rawSrcMatch))
        ? normalizePushMatch(rawSrcMatch)
        : null
      const isSpeculative = liveWatch?.config?.speculative === true || liveWatch?.speculative === true || entry.speculative === true
      const replayWatch = {
        id: entry.watchId || entry.subId || 'replay',
        name: entry.watchName || entry.subName || 'Replay',
        kind: liveWatch?.kind ?? entry.watchKind ?? 'replay',
        enabled: true,
        persistent: true,
        createdBy,
        target: entry.target,
        mode: entry.mode === 'drive' ? 'wake' : (entry.mode || 'wake'),
        config: {
          ...(srcMatch && Object.keys(srcMatch).length > 0 ? { match: srcMatch } : {}),
          fastPath: { maxPerHour: 100, coalesceMs: 0 },
          mandate: {
            ...(srcMandate || {}),
            scope: typeof srcMandate?.scope === 'string' ? srcMandate.scope : '',
            createdBy: srcMandate?.createdBy ?? createdBy,
          },
          ...(isSpeculative ? { speculative: true } : {}),
        },
      }
      const replayKey = `replay:${entry.id}`
      const decisionPrivateBotId = entry.privateBotId ?? undefined
      const priorSuccess = eventLedger.findDecisionByDeliveryKey?.(replayKey, {
        outcomes: REPLAY_SUCCESS_OUTCOMES,
        privateBotId: decisionPrivateBotId,
        nowMs,
      })
      if (priorSuccess) {
        removeDeadLetterById(entry.id, activeToken, { nowMs })
        return {
          ok: true,
          outcome: priorSuccess.outcome,
          deduplicated: true,
          ...(priorSuccess.sessionId ? { sessionId: priorSuccess.sessionId } : {}),
        }
      }
      let alreadyAccepted = null
      try {
        alreadyAccepted = await checkTargetAlreadyAccepted(replayWatch, replayKey)
      } catch (queryErr) {
        if (queryErr?.code === 'ELOCKLOST' || queryErr?.code === 'bot/read-only' || !isTokenValid(activeToken)) {
          return { outcome: 'aborted_lease_lost', skipped: true }
        }
        return { outcome: 'deferred_status_unknown', skipped: true }
      }
      if (!isTokenValid(activeToken)) {
        return { outcome: 'aborted_lease_lost', skipped: true }
      }
      if (alreadyAccepted?.uncertain === true) {
        return { outcome: 'deferred_status_unknown', skipped: true }
      }
      if (alreadyAccepted) {
        await eventLedger.recordDecision({
          eventId: event.id,
          deliveryKey: replayKey,
          watchId: replayWatch.id,
          subId: replayWatch.id,
          outcome: alreadyAccepted.outcome,
          deduplicated: true,
          target: replayWatch.target,
          ...(alreadyAccepted.sessionId ? { sessionId: alreadyAccepted.sessionId } : {}),
        }, { privateBotId: decisionPrivateBotId, nowMs })
        removeDeadLetterById(entry.id, activeToken, { nowMs })
        return {
          ok: true,
          outcome: alreadyAccepted.outcome,
          deduplicated: true,
          ...(alreadyAccepted.sessionId ? { sessionId: alreadyAccepted.sessionId } : {}),
        }
      }
      const res = await deliverNow(event, replayWatch, {
        privateBotId: decisionPrivateBotId,
        isVirtual: true,
        deliveryKey: replayKey,
        skipIdempotencyCheck: true,
        skipRateLimit: true,
        skipDlqOnError: true,
        nowMs,
        token: activeToken,
      })
      if (!isTokenValid(activeToken)) {
        return { outcome: 'aborted_lease_lost', skipped: true }
      }
      if (REPLAY_SUCCESS_OUTCOMES.has(res.outcome) && res.bookkeepingComplete !== false) {
        removeDeadLetterById(entry.id, activeToken, { nowMs })
      }
      return res
    } finally {
      inFlightDeadLetterReplays.delete(dlqId)
    }
  }

  function dispose() {
    disposed = true
    clearRuntimeTimers()
    claimedOneShot.clear()
    inFlightDeliveries.clear()
    flushingCoalescedKeys.clear()
    rebuildFlushPromises.clear()
    inFlightDeadLetterReplays.clear()
    activeInFlightContextClaims.clear()
    handedOffContextFlightsBySession.clear()
    stagedContextFlightsByBatch.clear()
    reconcilingContextClaims.clear()
    pendingCircuitBreakFlushes.clear()
    incompleteCircuitBreakWatches.clear()
  }

  return {
    targetKey,
    validateTarget,
    deliveryKeyOf,
    listWatches,
    summarizeWatches,
    getWatch,
    isWatchCurrent,
    saveWatch,
    toggleWatch,
    resumeWatch,
    pauseWatch,
    completeWatch,
    recordWatchCheck,
    recordWatchHit,
    asideFor,
    asideTold,
    recordAside,
    deleteWatch,
    handleTargetRemoved,
    listSubscriptions,
    saveSubscription,
    deleteSubscription,
    resetRateLimit,
    listDeadLetters,
    recordDeadLetter,
    replayDeadLetter,
    claimContextForSession,
    markContextHandedOff,
    releaseContextClaim,
    confirmContextDelivery,
    clearHandedOffContextFlightsForSession,
    hasReconcilableContextClaims,
    reconcileContextClaims,
    consumeContextForSession,
    restoreContext,
    listPendingContext,
    listPendingDeliveries,
    isDeliveryInFlight: dKey => inFlightDeliveries.has(dKey),
    planEventDeliveries,
    stagePlannedDeliveries,
    removePendingKeys,
    executeDeliveryPlan,
    recoverPendingDeliveries,
    bufferStats: () => {
      let coalesceRetries = 0
      let deferredRetries = 0
      const deferredWatchIds = new Set(deferredQueue.keys())
      for (const entry of coalesceRetryMap.values()) {
        if (entry?.fromDeferred === true) {
          deferredRetries += 1
          if (entry.watchId) deferredWatchIds.add(entry.watchId)
        } else {
          coalesceRetries += 1
        }
      }
      return {
        coalesceSize: coalesceMap.size + coalesceRetries,
        deferredWatches: deferredWatchIds.size,
        deferredItems: Array.from(deferredQueue.values()).reduce((sum, list) => sum + list.length, 0) + deferredRetries,
        pendingSize: pendingDeliveries.length,
      }
    },
    reloadForLease,
    stopForLostLease,
    inboxItems,
    dismissAlert,
    dismissAlerts,
    routeEvent,
    deliverToWatch,
    deliverToVirtual,
    drainDeferred,
    flushCoalesced,
    coalesceBufferSize: () => coalesceMap.size + coalesceRetryMap.size,
    dispose,
  }
}
