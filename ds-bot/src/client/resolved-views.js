// On-demand, microtask-coalesced client cache for resolved show_view snapshots.
//
// Keeps historical `@turn:viewId` and `base_revision` view payloads out of every
// `/api/bot/state` broadcast: `WidgetCell` queries only the keys/prefixes visible in
// the mounted transcript window, coalesced per session into batched `resolved-views`
// RPCs and invalidated automatically by `roster.resolvedViewsRev` (`<epoch>:<seq>`).
import { useEffect, useState } from 'react'

const MAX_SESSIONS = 24
const MAX_ENTRIES_PER_SESSION = 256
const MAX_PREFIXES_PER_SESSION = 256
const MAX_TOKENS_PER_SESSION = 256
const MAX_RETIRED_EPOCHS = 8
const MAX_BATCH_KEYS = 64
const MAX_BATCH_PREFIXES = 32
const FAILED_RETRY_COOLDOWN_MS = 5_000
// Mirrors `ACTIVE_TASK_STATUSES` in `src/host/threads.js` so settled tasks
// (`completed`, `stopped`, `done`, `failed`, `cancelled`) align with host `activeSessionIds`.
const ACTIVE_TASK_STATUSES = new Set(['running', 'waiting_work', 'waiting_approval'])

/** @type {Map<string, any>} */
const sessions = new Map()

function parseRev(raw) {
  if (typeof raw === 'string') {
    const match = /^([^:]+):(\d+)$/.exec(raw)
    if (match !== null) return { epoch: match[1], seq: Number(match[2]) }
    return { epoch: '', seq: 0 }
  }
  if (Number.isInteger(raw) && raw > 0) return { epoch: '', seq: raw }
  return { epoch: '', seq: 0 }
}

function clearRetryTimer(bucket) {
  if (bucket.retryTimer !== null) {
    clearTimeout(bucket.retryTimer)
    bucket.retryTimer = null
  }
}

function getBucket(sessionId) {
  let bucket = sessions.get(sessionId)
  if (bucket !== undefined) {
    sessions.delete(sessionId)
    sessions.set(sessionId, bucket)
    return bucket
  }
  bucket = {
    epoch: null,                // string | null (current host boot epoch)
    retiredEpochs: new Set(),   // previous host epochs whose late responses/polls are ignored
    rev: 0,                     // highest seq seen within current epoch
    sawHostRev: false,          // true only once roster.resolvedViewsRev actually advertised this session
    entries: new Map(),         // key -> { value: object | null, rev: number }
    prefixes: new Map(),        // prefix -> { rev: number }
    pinnedKeys: new Map(),      // key -> mounted WidgetCell refcount (never evicted while > 0)
    pinnedPrefixes: new Map(),  // prefix -> mounted WidgetCell refcount (protects matched keys)
    pinnedDoneTokens: new Map(), // doneToken -> mounted WidgetCell refcount (never evicted while > 0)
    failed: new Map(),          // token -> { epoch: string, rev: number, retryAfter: number }
    retryTimer: null,           // coalesced timer to wake listeners once failure cooldown elapses
    retryGen: 0,                // bumped when retryTimer fires so effect always re-evaluates after cooldown
    inFlight: new Map(),        // token -> active batch count
    pending: null,              // { keys, prefixes, doneTokens, fetcher, hostEpoch, hostSeq }
    doneTokens: new Set(),
    listeners: new Set(),
    clearGen: 0,                // monotonic generation bumped on clearBucketData to fence stale in-flight RPCs
    gen: 0,
  }
  sessions.set(sessionId, bucket)
  if (sessions.size > MAX_SESSIONS) {
    for (const [key, item] of sessions) {
      if (sessions.size <= MAX_SESSIONS) break
      if (key === sessionId || item.listeners.size > 0 || item.inFlight.size > 0 || item.pending !== null) continue
      clearRetryTimer(item)
      sessions.delete(key)
    }
  }
  return bucket
}

function clearBucketData(bucket) {
  bucket.clearGen += 1
  bucket.rev = 0
  bucket.sawHostRev = false
  bucket.entries.clear()
  bucket.prefixes.clear()
  bucket.failed.clear()
  bucket.doneTokens.clear()
  bucket.pending = null
  clearRetryTimer(bucket)
}

function isPinnedEntry(bucket, candidate) {
  if ((bucket.pinnedKeys.get(candidate) ?? 0) > 0) return true
  if (bucket.pinnedPrefixes.size > 0 && !candidate.startsWith('@')) {
    for (const prefix of bucket.pinnedPrefixes.keys()) {
      if (candidate.startsWith(prefix)) return true
    }
  }
  return false
}

function evictColdEntries(bucket, protectKey = undefined) {
  if (bucket.entries.size <= MAX_ENTRIES_PER_SESSION) return
  for (const candidate of bucket.entries.keys()) {
    if (bucket.entries.size <= MAX_ENTRIES_PER_SESSION) break
    if (candidate === protectKey || isPinnedEntry(bucket, candidate)) continue
    bucket.entries.delete(candidate)
    if (!candidate.startsWith('@') && bucket.prefixes.size > 0) {
      for (const prefix of bucket.prefixes.keys()) {
        if (candidate.startsWith(prefix)) bucket.prefixes.delete(prefix)
      }
    }
  }
}

function evictColdPrefixes(bucket, protectPrefix = undefined) {
  if (bucket.prefixes.size <= MAX_PREFIXES_PER_SESSION) return
  for (const candidate of bucket.prefixes.keys()) {
    if (bucket.prefixes.size <= MAX_PREFIXES_PER_SESSION) break
    if (candidate === protectPrefix || (bucket.pinnedPrefixes.get(candidate) ?? 0) > 0) continue
    bucket.prefixes.delete(candidate)
  }
}

function epochTimestamp(ep) {
  if (typeof ep !== 'string') return null
  const match = /^(\d+)-/.exec(ep)
  return match === null ? null : Number(match[1])
}

function retireEpoch(bucket, ep) {
  if (typeof ep !== 'string' || ep === '') return
  bucket.retiredEpochs.add(ep)
  if (bucket.retiredEpochs.size > MAX_RETIRED_EPOCHS) {
    const oldest = bucket.retiredEpochs.values().next().value
    if (oldest !== undefined) bucket.retiredEpochs.delete(oldest)
  }
}

// Transitions a bucket to a new host boot epoch, retiring the old epoch so late
// in-flight responses or not-yet-polled state frames from the old boot cannot win.
// - Initial `null -> epoch` only binds the epoch without wiping entries or doneTokens.
// - Authoritative `/api/bot/state` polls (`authoritative: true`) and anchored RPCs
//   dispatched under the current epoch (`dispatchedEpoch === bucket.epoch`) always
//   transition cleanly — even across backward NTP wall-clock steps or same-ms restarts.
// - Unanchored RPCs (`dispatchedEpoch !== bucket.epoch`) only advance on strictly newer
//   boot timestamps; older timestamps are retired, while equal/opaque timestamps are
//   ignored without permanently retiring `nextEpoch`.
// - With `keepVisible: true`, existing entries remain readable at rev -1 so mounted cards
//   do not blank out or flash duplicates before fresh values arrive.
function switchEpoch(bucket, nextEpoch, { keepVisible = false, dispatchedEpoch = undefined, authoritative = false } = {}) {
  if (typeof nextEpoch !== 'string' || nextEpoch === '') return true
  if (bucket.epoch === nextEpoch) return true
  if (bucket.retiredEpochs.has(nextEpoch)) return false
  if (bucket.epoch === null) {
    bucket.epoch = nextEpoch
    return true
  }
  if (!authoritative && dispatchedEpoch !== bucket.epoch) {
    const curTs = epochTimestamp(bucket.epoch)
    const nextTs = epochTimestamp(nextEpoch)
    if (curTs !== null && nextTs !== null && nextTs < curTs) {
      retireEpoch(bucket, nextEpoch)
      return false
    }
    if (!(curTs !== null && nextTs !== null && nextTs > curTs)) {
      return false
    }
  }
  retireEpoch(bucket, bucket.epoch)
  bucket.epoch = nextEpoch
  if (keepVisible) {
    bucket.rev = 0
    for (const [key, record] of bucket.entries) bucket.entries.set(key, { value: record.value, rev: -1 })
    for (const prefix of bucket.prefixes.keys()) bucket.prefixes.set(prefix, { rev: -1 })
    bucket.failed.clear()
    bucket.doneTokens.clear()
    clearRetryTimer(bucket)
  } else {
    clearBucketData(bucket)
  }
  return true
}

function setEntry(bucket, key, value, rev) {
  const existing = bucket.entries.get(key)
  if (existing !== undefined && rev < existing.rev) return
  bucket.entries.delete(key)
  bucket.entries.set(key, { value, rev })
  evictColdEntries(bucket, key)
}

function setPrefix(bucket, prefix, rev) {
  const existing = bucket.prefixes.get(prefix)
  if (existing !== undefined && rev < existing.rev) return
  bucket.prefixes.delete(prefix)
  bucket.prefixes.set(prefix, { rev })
  evictColdPrefixes(bucket, prefix)
}

function evictColdDoneTokens(bucket, protectToken = undefined) {
  if (bucket.doneTokens.size <= MAX_TOKENS_PER_SESSION) return
  for (const candidate of bucket.doneTokens) {
    if (bucket.doneTokens.size <= MAX_TOKENS_PER_SESSION) break
    if (candidate === protectToken || (bucket.pinnedDoneTokens.get(candidate) ?? 0) > 0) continue
    bucket.doneTokens.delete(candidate)
  }
}

function noteDoneToken(bucket, token) {
  bucket.doneTokens.delete(token)
  bucket.doneTokens.add(token)
  evictColdDoneTokens(bucket, token)
}

function isFailedSuppressed(bucket, token, hostEpoch, hostSeq) {
  const record = bucket?.failed.get(token)
  if (record === undefined) return false
  if (record.epoch !== hostEpoch || record.rev !== hostSeq) return false
  if (Date.now() >= record.retryAfter) {
    bucket.failed.delete(token)
    return false
  }
  return true
}

function incInFlight(bucket, token) {
  bucket.inFlight.set(token, (bucket.inFlight.get(token) ?? 0) + 1)
}

function decInFlight(bucket, token) {
  const next = (bucket.inFlight.get(token) ?? 0) - 1
  if (next <= 0) bucket.inFlight.delete(token)
  else bucket.inFlight.set(token, next)
}

function notify(bucket) {
  bucket.gen += 1
  for (const listener of Array.from(bucket.listeners)) listener()
}

function scheduleRetryNotify(sessionId, bucket, delayMs) {
  if (bucket.retryTimer !== null || bucket.listeners.size === 0) return
  const wait = Math.max(1, delayMs)
  bucket.retryTimer = setTimeout(() => {
    bucket.retryTimer = null
    if (sessions.get(sessionId) !== bucket || bucket.listeners.size === 0) return
    const now = Date.now()
    let nextRemaining = Infinity
    for (const record of bucket.failed.values()) {
      if (record.retryAfter > now) {
        const remaining = record.retryAfter - now
        if (remaining < nextRemaining) nextRemaining = remaining
      }
    }
    bucket.retryGen += 1
    notify(bucket)
    // If any failed record has not yet reached retryAfter (e.g. timer fired ~1ms early,
    // wall-clock skewed, or a later batch extended retryAfter), reschedule for remaining ms.
    if (nextRemaining < Infinity && bucket.failed.size > 0 && bucket.listeners.size > 0) {
      scheduleRetryNotify(sessionId, bucket, nextRemaining)
    }
  }, wait)
  bucket.retryTimer.unref?.()
}

function scheduleFetch(sessionId, fetcher, { keys = [], prefixes = [], doneToken = '' }, { epoch: hostEpoch, seq: hostSeq }) {
  if (keys.length === 0 && prefixes.length === 0) return
  const bucket = getBucket(sessionId)
  if (bucket.pending === null) {
    bucket.pending = {
      keys: new Set(),
      prefixes: new Set(),
      doneTokens: new Map(), // doneToken -> { keys: Set<string>, prefixes: Set<string> }
      fetcher,
      hostEpoch,
      hostSeq,
    }
    const pending = bucket.pending
    const scheduledClearGen = bucket.clearGen
    queueMicrotask(() => {
      if (bucket.pending === pending) bucket.pending = null
      if (sessions.get(sessionId) !== bucket || bucket.listeners.size === 0) return
      if (bucket.clearGen !== scheduledClearGen) return
      const allKeys = [...pending.keys]
      const allPrefixes = [...pending.prefixes]
      if (allKeys.length === 0 && allPrefixes.length === 0) return
      const keyGroups = []
      for (let i = 0; i < allKeys.length; i += MAX_BATCH_KEYS) keyGroups.push(allKeys.slice(i, i + MAX_BATCH_KEYS))
      const prefixGroups = []
      for (let i = 0; i < allPrefixes.length; i += MAX_BATCH_PREFIXES) prefixGroups.push(allPrefixes.slice(i, i + MAX_BATCH_PREFIXES))
      const count = Math.max(keyGroups.length, prefixGroups.length)
      const batchTokens = Array.from({ length: count }, () => [])
      const tokenTrackers = new Map()
      // Associate each doneToken only with the specific split batches that carry its keys/prefixes,
      // so a failing batch's doneToken is never prematurely re-marked by an unrelated sibling batch.
      for (const [token, scope] of pending.doneTokens) {
        noteDoneToken(bucket, token)
        const tracker = { pendingBatches: 0, failed: false }
        for (let i = 0; i < count; i += 1) {
          const batchKeys = keyGroups[i] ?? []
          const batchPrefixes = prefixGroups[i] ?? []
          const touches = batchKeys.some(k => scope.keys.has(k)) || batchPrefixes.some(p => scope.prefixes.has(p))
          if (touches) {
            tracker.pendingBatches += 1
            batchTokens[i].push(token)
          }
        }
        tokenTrackers.set(token, tracker)
      }
      const dispatchedEpoch = pending.hostEpoch || bucket.epoch || ''
      const dispatchedClearGen = bucket.clearGen
      const runBatch = (batchKeys, batchPrefixes, ownedDoneTokens) => {
        const tokens = [...batchKeys, ...batchPrefixes.map(prefix => `p:${prefix}`)]
        for (const token of tokens) incInFlight(bucket, token)
        let request
        try {
          request = Promise.resolve(pending.fetcher(sessionId, { keys: batchKeys, prefixes: batchPrefixes }))
        } catch (error) {
          request = Promise.reject(error)
        }
        request
          .then((result) => {
            if (sessions.get(sessionId) !== bucket || bucket.clearGen !== dispatchedClearGen) return
            const serverEpoch = typeof result?.epoch === 'string' ? result.epoch : ''
            if (!switchEpoch(bucket, serverEpoch, { keepVisible: true, dispatchedEpoch })) {
              // Discard stale-epoch response; only release doneTokens whose keys are not yet
              // cached under the live epoch so we never undo a fresher batch's completion.
              if (batchKeys.some(key => !bucket.entries.has(key)) || batchPrefixes.some(prefix => !bucket.prefixes.has(prefix))) {
                for (const token of ownedDoneTokens) bucket.doneTokens.delete(token)
              }
              return
            }
            // Re-record only doneTokens whose entire split batch coverage succeeded without failure.
            for (const token of ownedDoneTokens) {
              const tracker = tokenTrackers.get(token)
              if (tracker === undefined) continue
              tracker.pendingBatches -= 1
              if (!tracker.failed && tracker.pendingBatches === 0) noteDoneToken(bucket, token)
            }
            const serverRev = Number.isInteger(result?.rev) && result.rev >= 0 ? result.rev : 0
            const records = result?.entries !== null && typeof result?.entries === 'object' && !Array.isArray(result.entries)
              ? result.entries
              : {}
            // If the session was just deleted on the host before the next `/api/bot/state` poll,
            // the host returns `{ epoch, rev: 0, entries: {} }` for the unknown session; stamp
            // negative cache entries at `pending.hostSeq` so the client does not re-fetch in a loop.
            const effectiveRev = (serverRev === 0 && serverEpoch !== '' && serverEpoch === pending.hostEpoch
              && pending.hostSeq > 0 && Object.keys(records).length === 0)
              ? pending.hostSeq
              : serverRev
            if (effectiveRev > bucket.rev) bucket.rev = effectiveRev
            const batchKeySet = new Set(batchKeys)
            for (const key of batchKeys) {
              bucket.failed.delete(key)
              const entry = Object.hasOwn(records, key) ? records[key] : null
              setEntry(bucket, key, entry, effectiveRev)
            }
            for (const prefix of batchPrefixes) {
              bucket.failed.delete(`p:${prefix}`)
              const existingPrefix = bucket.prefixes.get(prefix)
              if (existingPrefix !== undefined && effectiveRev < existingPrefix.rev) continue
              // Drop pre-restart placeholder entries and older server-trimmed entries under this prefix.
              for (const [entryKey, entryRecord] of bucket.entries) {
                if (!entryKey.startsWith('@') && entryKey.startsWith(prefix)
                  && (entryRecord.rev < 0 || (entryRecord.rev < effectiveRev && !Object.hasOwn(records, entryKey)))) {
                  bucket.entries.delete(entryKey)
                }
              }
              setPrefix(bucket, prefix, effectiveRev)
            }
            for (const key of Object.keys(records)) {
              if (batchKeySet.has(key)) continue
              if (!key.startsWith('@')) {
                let matchedPrefix = false
                let stalePrefix = false
                for (const prefix of batchPrefixes) {
                  if (!key.startsWith(prefix)) continue
                  matchedPrefix = true
                  const existingPrefix = bucket.prefixes.get(prefix)
                  if (existingPrefix !== undefined && existingPrefix.rev > effectiveRev) {
                    stalePrefix = true
                    break
                  }
                }
                if (!matchedPrefix || stalePrefix) continue
              }
              setEntry(bucket, key, records[key], effectiveRev)
            }
          })
          .catch(() => {
            if (sessions.get(sessionId) !== bucket || bucket.clearGen !== dispatchedClearGen) return
            const epochStale = dispatchedEpoch !== ''
              ? (bucket.retiredEpochs.has(dispatchedEpoch) || (bucket.epoch !== null && bucket.epoch !== dispatchedEpoch))
              : bucket.retiredEpochs.size > 0
            if (epochStale) return
            const retryAfter = Date.now() + FAILED_RETRY_COOLDOWN_MS
            for (const token of tokens) {
              bucket.failed.set(token, { epoch: pending.hostEpoch, rev: pending.hostSeq, retryAfter })
            }
            // Release only doneTokens touched by this failed batch so they retry once cooldown elapses.
            for (const token of ownedDoneTokens) {
              const tracker = tokenTrackers.get(token)
              if (tracker !== undefined) tracker.failed = true
              bucket.doneTokens.delete(token)
            }
            scheduleRetryNotify(sessionId, bucket, FAILED_RETRY_COOLDOWN_MS)
          })
          .finally(() => {
            for (const token of tokens) decInFlight(bucket, token)
            if (sessions.get(sessionId) === bucket) notify(bucket)
          })
      }
      for (let i = 0; i < count; i += 1) {
        runBatch(keyGroups[i] ?? [], prefixGroups[i] ?? [], batchTokens[i])
      }
    })
  } else {
    bucket.pending.fetcher = fetcher
    if (hostEpoch !== '' && hostEpoch !== bucket.pending.hostEpoch) {
      bucket.pending.hostEpoch = hostEpoch
      bucket.pending.hostSeq = hostSeq
    } else if (hostSeq > bucket.pending.hostSeq) {
      bucket.pending.hostSeq = hostSeq
    }
  }
  for (const key of keys) bucket.pending.keys.add(key)
  for (const prefix of prefixes) bucket.pending.prefixes.add(prefix)
  if (doneToken !== '') {
    let scope = bucket.pending.doneTokens.get(doneToken)
    if (scope === undefined) {
      scope = { keys: new Set(), prefixes: new Set() }
      bucket.pending.doneTokens.set(doneToken, scope)
    }
    for (const key of keys) scope.keys.add(key)
    for (const prefix of prefixes) scope.prefixes.add(prefix)
  }
}

// `indexRoster()` in `src/client/sources.js` indexes every Bot's `parts`, `tasks[].sessionId`,
// `tasks[].parts`, `sessionId`, and `id` into `roster.byId`, and every room's `ownParts`,
// `sessionId`, and `id` into `roster.roomsById`.
function isArchivedSession(roster, sessionId) {
  if (!roster || typeof roster !== 'object' || !sessionId) return false
  const bot = roster.byId?.[sessionId]
  if (bot !== undefined && bot.sessionId !== undefined && bot.sessionId !== sessionId) {
    const activeTask = Array.isArray(bot.tasks) && bot.tasks.some(task =>
      task?.sessionId === sessionId && ACTIVE_TASK_STATUSES.has(task.status)
    )
    return !activeTask
  }
  const room = roster.roomsById?.[sessionId]
  if (room !== undefined && room.sessionId !== undefined && room.sessionId !== sessionId) return true
  return false
}

function collectSavedFromBucket(bucket, query, inline) {
  let out
  const put = (key, value) => {
    if (value === undefined || value === null) return
    out ??= {}
    out[key] = value
  }
  if (bucket !== undefined) {
    for (const key of query.keys) {
      const record = bucket.entries.get(key)
      if (record !== undefined && record.value !== null) put(key, record.value)
    }
    if (query.prefixes.length > 0) {
      for (const [key, record] of bucket.entries) {
        if (record.value === null || key.startsWith('@')) continue
        if (query.prefixes.some(prefix => key.startsWith(prefix))) put(key, record.value)
      }
    }
  }
  if (inline !== undefined && inline !== null && typeof inline === 'object') {
    if (out === undefined) return inline
    return { ...out, ...inline }
  }
  return out
}

export function resetResolvedViewsCache() {
  for (const bucket of sessions.values()) clearRetryTimer(bucket)
  sessions.clear()
}

export function useResolvedViews({ sessionId, query, roster, actions, done, refreshKey = '' }) {
  const inline = sessionId !== undefined ? roster?.resolvedViews?.[sessionId] : undefined
  const fetcher = typeof actions?.resolvedViews === 'function' ? actions.resolvedViews : undefined
  const parsedRev = parseRev(roster?.resolvedViewsRev?.[sessionId])
  const archived = isArchivedSession(roster, sessionId)
  const [, setTick] = useState(0)

  const queryKeys = query?.keys ?? []
  const queryPrefixes = query?.prefixes ?? []
  const keysSig = queryKeys.join('\0')
  const prefixesSig = queryPrefixes.join('\0')
  const enabled = Boolean(sessionId) && fetcher !== undefined && (queryKeys.length > 0 || queryPrefixes.length > 0)
  const bucket = enabled ? sessions.get(sessionId) : undefined

  // Distinguish a genuinely new host boot epoch from a stale pre-poll `/api/bot/state`
  // frame still advertising a retired epoch after an RPC already observed the new boot.
  const hostRetired = parsedRev.epoch !== '' && bucket?.retiredEpochs.has(parsedRev.epoch) === true
  const epochChanged = parsedRev.epoch !== '' && !hostRetired && bucket !== undefined && bucket.epoch !== null && bucket.epoch !== parsedRev.epoch
  const hostEpoch = hostRetired ? (bucket?.epoch ?? '') : parsedRev.epoch
  const hostSeq = hostRetired ? 0 : parsedRev.seq
  // Only treat an empty resolvedViewsRev on an active session as a host-side clear if
  // `/api/bot/state` had previously advertised a non-empty rev for this session — never
  // when a live `needsDoneRefresh` RPC landed ahead of the first state poll.
  const activeSessionCleared = enabled && !archived && roster?.ready === true
    && parsedRev.epoch === '' && parsedRev.seq === 0
    && bucket?.sawHostRev === true
    && (bucket.rev > 0 || bucket.entries.size > 0 || bucket.prefixes.size > 0 || bucket.inFlight.size > 0 || bucket.pending !== null)

  const missingKeys = []
  const missingPrefixes = []
  let anyInFlight = false
  let hasNonNullExisting = false
  let allQueriesCached = enabled
  let anyFailedSuppressed = false
  let hasStaleEpochEntry = false

  if (enabled) {
    for (const key of queryKeys) {
      if (inline !== undefined && Object.hasOwn(inline, key)) {
        hasNonNullExisting = true
        continue
      }
      const record = bucket?.entries.get(key)
      if (record === undefined) allQueriesCached = false
      else if (record.value !== null && record.value !== undefined) hasNonNullExisting = true
      if (record !== undefined && record.rev < 0) hasStaleEpochEntry = true
      const inFlight = (bucket?.inFlight.get(key) ?? 0) > 0 || bucket?.pending?.keys.has(key) === true
      if (inFlight) anyInFlight = true
      const suppressed = !epochChanged && isFailedSuppressed(bucket, key, hostEpoch, hostSeq)
      if (suppressed) anyFailedSuppressed = true
      if (epochChanged || record === undefined || record.rev < 0 || record.rev < hostSeq) {
        if (!inFlight && !suppressed) missingKeys.push(key)
      }
    }
    for (const prefix of queryPrefixes) {
      const token = `p:${prefix}`
      const record = bucket?.prefixes.get(prefix)
      if (record === undefined) allQueriesCached = false
      if (record !== undefined && record.rev < 0) hasStaleEpochEntry = true
      const inFlight = (bucket?.inFlight.get(token) ?? 0) > 0 || bucket?.pending?.prefixes.has(prefix) === true
      if (inFlight) anyInFlight = true
      const suppressed = !epochChanged && isFailedSuppressed(bucket, token, hostEpoch, hostSeq)
      if (suppressed) anyFailedSuppressed = true
      if (epochChanged || record === undefined || record.rev < 0 || record.rev < hostSeq) {
        if (!inFlight && !suppressed) missingPrefixes.push(prefix)
      }
    }
  }
  // Treat the cell as already rendered if it has any resolved snapshot or all of its
  // query keys/prefixes have settled once — never just because an unrelated reused
  // short callId (e.g. `call_0`) already had a negative `{ value: null }` cache entry.
  const hasExisting = hasNonNullExisting || allQueriesCached

  const missingKeysSig = missingKeys.join('\0')
  const missingPrefixesSig = missingPrefixes.join('\0')

  // A settled named/patch call may arrive over the live session stream before the next
  // `/api/bot/state` poll delivers the bumped `resolvedViewsRev`. Trigger a single refresh
  // for this settled call identity so the original card updates in place immediately.
  const doneToken = enabled && done === true && refreshKey !== '' && (keysSig !== '' || prefixesSig !== '')
    ? `${keysSig}|${prefixesSig}::${refreshKey}`
    : ''
  const needsDoneRefresh = doneToken !== '' && !anyFailedSuppressed
    && (epochChanged || bucket?.doneTokens.has(doneToken) !== true)
    && (inline === undefined || queryPrefixes.length > 0 || !queryKeys.every(key => Object.hasOwn(inline, key)))
  const shouldFetch = enabled && (
    ((hostSeq > 0 || archived || done === true || epochChanged || hasStaleEpochEntry)
      && (missingKeys.length > 0 || missingPrefixes.length > 0))
    || needsDoneRefresh
  )

  useEffect(() => {
    if (!enabled) return undefined
    const target = getBucket(sessionId)
    const onUpdate = () => setTick(value => value + 1)
    target.listeners.add(onUpdate)
    // If a prior RPC failed while unmounted or listeners unmounted before retryTimer fired,
    // re-arm the retry timer immediately on remount so recovery never stalls after cooldown.
    if (target.retryTimer === null && target.failed.size > 0) {
      let earliest = Infinity
      for (const record of target.failed.values()) {
        if (record.retryAfter < earliest) earliest = record.retryAfter
      }
      if (earliest < Infinity) scheduleRetryNotify(sessionId, target, Math.max(1, earliest - Date.now()))
    }
    return () => {
      target.listeners.delete(onUpdate)
      if (target.listeners.size === 0) clearRetryTimer(target)
    }
  }, [enabled, sessionId])

  // Pin active query keys, prefixes, and doneTokens while this cell is mounted so LRU
  // eviction only drops cold off-screen entries and never causes a fetch/eviction loop on chats with >256 cards.
  useEffect(() => {
    if (!enabled || (keysSig === '' && prefixesSig === '' && doneToken === '')) return undefined
    const target = getBucket(sessionId)
    const keys = keysSig === '' ? [] : keysSig.split('\0')
    const prefixes = prefixesSig === '' ? [] : prefixesSig.split('\0')
    for (const key of keys) target.pinnedKeys.set(key, (target.pinnedKeys.get(key) ?? 0) + 1)
    for (const prefix of prefixes) target.pinnedPrefixes.set(prefix, (target.pinnedPrefixes.get(prefix) ?? 0) + 1)
    if (doneToken !== '') target.pinnedDoneTokens.set(doneToken, (target.pinnedDoneTokens.get(doneToken) ?? 0) + 1)
    return () => {
      for (const key of keys) {
        const next = (target.pinnedKeys.get(key) ?? 0) - 1
        if (next <= 0) target.pinnedKeys.delete(key)
        else target.pinnedKeys.set(key, next)
      }
      for (const prefix of prefixes) {
        const next = (target.pinnedPrefixes.get(prefix) ?? 0) - 1
        if (next <= 0) target.pinnedPrefixes.delete(prefix)
        else target.pinnedPrefixes.set(prefix, next)
      }
      if (doneToken !== '') {
        const next = (target.pinnedDoneTokens.get(doneToken) ?? 0) - 1
        if (next <= 0) target.pinnedDoneTokens.delete(doneToken)
        else target.pinnedDoneTokens.set(doneToken, next)
      }
      evictColdEntries(target)
      evictColdPrefixes(target)
      evictColdDoneTokens(target)
    }
  }, [enabled, sessionId, keysSig, prefixesSig, doneToken])

  const retryGen = bucket?.retryGen ?? 0

  useEffect(() => {
    if (!enabled) return
    const target = getBucket(sessionId)
    if (parsedRev.seq > 0 && !hostRetired) target.sawHostRev = true
    if (activeSessionCleared) {
      clearBucketData(target)
      notify(target)
      return
    }
    if (hostEpoch !== '' && !switchEpoch(target, hostEpoch, { keepVisible: true, authoritative: true })) return
    if (!shouldFetch) return
    const keysToFetch = needsDoneRefresh ? queryKeys : missingKeys
    const prefixesToFetch = needsDoneRefresh ? queryPrefixes : missingPrefixes
    if (keysToFetch.length === 0 && prefixesToFetch.length === 0) return
    scheduleFetch(
      sessionId,
      fetcher,
      { keys: keysToFetch, prefixes: prefixesToFetch, doneToken: needsDoneRefresh ? doneToken : '' },
      { epoch: hostEpoch, seq: hostSeq },
    )
  }, [
    enabled, activeSessionCleared, shouldFetch, sessionId, fetcher,
    keysSig, prefixesSig, missingKeysSig, missingPrefixesSig,
    hostEpoch, hostSeq, hostRetired, parsedRev.seq, doneToken, needsDoneRefresh, epochChanged, retryGen,
  ])

  if (!enabled) return { saved: inline, loading: false }

  const saved = collectSavedFromBucket(bucket, { keys: queryKeys, prefixes: queryPrefixes }, inline)
  // Suppress initial flash of duplicate cards while fetching known server records,
  // but never blank out an already-rendered card during an in-place refresh or host restart.
  const waitingForInitial = !hasExisting
    && (hostSeq > 0 || archived || anyInFlight)
    && (anyInFlight || missingKeys.length > 0 || missingPrefixes.length > 0)
  return { saved, loading: waitingForInitial }
}
