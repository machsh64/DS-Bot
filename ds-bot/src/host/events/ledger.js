// Monthly sharded event ledger built on top of `rt.ledger`.
// - Shared events live in `events-YYYY-MM`
// - Private Bot events stay isolated in `events-priv-<botId>-YYYY-MM`
// - Atomic in-flight deduplication prevents concurrent identical pushes/polls from
//   double-persisting or double-waking targets.
import { randomBytes } from 'node:crypto'
import { normalizeCausalChain, normalizeSourceScope, normalizeTrust } from './envelope.js'

const DEDUPE_CACHE_MAX = 4_000
const COMPLETED_DELIVERY_CACHE_MAX = 8_000
const DEFAULT_LIST_LIMIT = 50
const MAX_LIST_LIMIT = 200
export const MAX_EVENT_PAYLOAD_BYTES = 200_000
const MAX_TRUNCATED_PAYLOAD_PREVIEW_BYTES = 4_000

export function sliceUtf8(str, maxBytes) {
  const s = String(str ?? '')
  if (maxBytes <= 0 || s === '') return ''
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s
  let lo = 0
  let hi = Math.min(s.length, maxBytes)
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= maxBytes) lo = mid
    else hi = mid - 1
  }
  if (lo > 0) {
    const code = s.charCodeAt(lo - 1)
    if (code >= 0xD800 && code <= 0xDBFF) lo -= 1
  }
  return s.slice(0, lo)
}

export function normalizeEventPayload(rawPayload, { maxBytes = MAX_EVENT_PAYLOAD_BYTES } = {}) {
  if (rawPayload === undefined) {
    return { hasPayload: false, payload: undefined, serialized: '', truncated: false, originalBytes: 0 }
  }
  const jsonSerialized = JSON.stringify(rawPayload)
  if (typeof jsonSerialized !== 'string') {
    return { hasPayload: false, payload: undefined, serialized: '', truncated: false, originalBytes: 0 }
  }
  const bodySource = typeof rawPayload === 'string' ? rawPayload : jsonSerialized
  const boundedBody = sliceUtf8(bodySource, maxBytes)
  const originalBytes = Buffer.byteLength(jsonSerialized, 'utf8')
  if (originalBytes <= maxBytes) {
    return { hasPayload: true, payload: rawPayload, serialized: boundedBody, truncated: false, originalBytes }
  }
  const preview = sliceUtf8(bodySource, Math.min(maxBytes, MAX_TRUNCATED_PAYLOAD_PREVIEW_BYTES))
  return {
    hasPayload: true,
    payload: {
      truncated: true,
      originalBytes,
      maxBytes,
      preview,
    },
    serialized: boundedBody,
    truncated: true,
    originalBytes,
  }
}

export const TERMINAL_DECISION_OUTCOMES = new Set([
  'delivered',
  'context_queued',
  'notified',
  'coalesced_into',
  'failed_dlq',
  'paused_rate_limit',
  'paused_context_queue_full',
  'dropped_quiet_hours',
  'denied_source_scope',
  'skipped_stale_watch',
  'blocked_causal_loop',
  'filtered_only',
  'dry_run',
  'no_match',
])

export function monthKey(ms = Date.now()) {
  const d = new Date(ms)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

export function prevMonthKey(ms = Date.now()) {
  const d = new Date(ms)
  return monthKey(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 15))
}

export function eventBookName({ privateBotId, nowMs = Date.now() } = {}) {
  const m = monthKey(nowMs)
  return privateBotId ? `events-priv-${privateBotId}-${m}` : `events-${m}`
}

export function booksToScan({ privateBotId, nowMs = Date.now() } = {}) {
  const cur = monthKey(nowMs)
  const prev = prevMonthKey(nowMs)
  const prefix = privateBotId ? `events-priv-${privateBotId}-` : 'events-'
  return prev === cur ? [`${prefix}${cur}`] : [`${prefix}${cur}`, `${prefix}${prev}`]
}

const newEventId = () => `ev_${randomBytes(6).toString('hex')}`

export function createEventLedger(rt) {
  const dedupeCache = new Map()
  // Keyed weakly by the live `records` array owned by `rt.ledger` so evicting or
  // replacing a monthly book immediately releases both its event payloads and index.
  let bookDedupeIndexes = new WeakMap()
  const inFlightDedupe = new Map()
  const completedDeliveryCache = new Set()

  const rememberDedupe = (cacheKey, eventId) => {
    dedupeCache.delete(cacheKey)
    dedupeCache.set(cacheKey, eventId)
    while (dedupeCache.size > DEDUPE_CACHE_MAX) {
      dedupeCache.delete(dedupeCache.keys().next().value)
    }
  }

  const indexDedupeRecord = (map, rec) => {
    if (rec?.recordKind === 'event' && rec.dryRun !== true && typeof rec.dedupeKey === 'string' && rec.dedupeKey !== '') {
      map.set(rec.dedupeKey, rec.id)
    }
  }

  const getBookDedupeIndex = (book, records) => {
    if (!Array.isArray(records)) return new Map()
    const gen = rt.ledger?.persistedGen?.(book) ?? 0
    const len = records.length
    const cached = bookDedupeIndexes.get(records)
    const canReuse = cached !== undefined
      && cached.book === book
      && len >= cached.len
      && gen >= cached.persistedGen
      && (cached.len === 0 || (records[0] === cached.first && records[cached.len - 1] === cached.last))
    if (canReuse) {
      if (len > cached.len) {
        let lastRec = cached.last
        for (let i = cached.len; i < len; i += 1) {
          const rec = records[i]
          if (i === 0) cached.first = rec
          indexDedupeRecord(cached.map, rec)
          lastRec = rec
        }
        cached.len = len
        cached.last = lastRec
      }
      cached.persistedGen = gen
      return cached.map
    }
    const map = new Map()
    let firstRec
    let lastRec
    for (let i = 0; i < len; i += 1) {
      const rec = records[i]
      if (i === 0) firstRec = rec
      indexDedupeRecord(map, rec)
      lastRec = rec
    }
    bookDedupeIndexes.set(records, {
      book,
      len,
      first: firstRec,
      last: lastRec,
      persistedGen: gen,
      map,
    })
    return map
  }

  const rememberCompletedDelivery = (key) => {
    if (typeof key !== 'string' || key === '') return
    completedDeliveryCache.delete(key)
    completedDeliveryCache.add(key)
    while (completedDeliveryCache.size > COMPLETED_DELIVERY_CACHE_MAX) {
      completedDeliveryCache.delete(completedDeliveryCache.values().next().value)
    }
  }

  const resetCaches = () => {
    dedupeCache.clear()
    bookDedupeIndexes = new WeakMap()
    completedDeliveryCache.clear()
  }

  function findDedupeEventId(dedupeKey, { privateBotId, nowMs = Date.now() } = {}) {
    if (typeof dedupeKey !== 'string' || dedupeKey === '') return undefined
    const cacheKey = `${privateBotId ?? 'shared'}\u0000${dedupeKey}`
    const cached = dedupeCache.get(cacheKey)
    if (cached !== undefined) return cached
    for (const book of booksToScan({ privateBotId, nowMs })) {
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) {
        continue
      }
      const records = rt.ledger.records(book)
      const map = getBookDedupeIndex(book, records)
      if (map.has(dedupeKey)) {
        const id = map.get(dedupeKey)
        if (id !== undefined) rememberDedupe(cacheKey, id)
        return id
      }
    }
    return undefined
  }

  async function withDedupeGuard(dedupeKey, { privateBotId, nowMs = Date.now() } = {}, fn) {
    if (typeof dedupeKey !== 'string' || dedupeKey === '') {
      return await fn()
    }
    const cacheKey = `${privateBotId ?? 'shared'}\u0000${dedupeKey}`
    // Check in-flight first so concurrent callers wait for the winner's full
    // record + route + decision cycle rather than peeking at `dedupeCache` mid-flight.
    const pending = inFlightDedupe.get(cacheKey)
    if (pending !== undefined) {
      const winner = await pending
      if (winner?.eventId) return { deduplicated: true, inFlightDeduplicated: true, eventId: winner.eventId }
      return await withDedupeGuard(dedupeKey, { privateBotId, nowMs }, fn)
    }
    const existing = findDedupeEventId(dedupeKey, { privateBotId, nowMs })
    if (existing !== undefined) {
      return { deduplicated: true, inFlightDeduplicated: false, eventId: existing }
    }
    let resolvePending
    const promise = new Promise((resolve) => { resolvePending = resolve })
    inFlightDedupe.set(cacheKey, promise)
    try {
      const result = await fn()
      if (result?.eventId) rememberDedupe(cacheKey, result.eventId)
      resolvePending(result)
      return result
    } catch (error) {
      resolvePending(null)
      throw error
    } finally {
      if (inFlightDedupe.get(cacheKey) === promise) inFlightDedupe.delete(cacheKey)
    }
  }

  async function recordEvent(input, { privateBotId, nowMs = Date.now() } = {}) {
    const book = eventBookName({ privateBotId, nowMs })
    const id = input.id || newEventId()
    const seq = rt.ledger.lastSeq(book) + 1
    const sourceKind = String(input.source?.kind ?? 'external')
    const trust = normalizeTrust(input.trust, sourceKind)
    const title = String(input.title ?? input.summary ?? input.eventType ?? 'event').slice(0, 240)
    const summary = String(input.summary ?? title).slice(0, 500)
    const sourceScope = normalizeSourceScope(input.sourceScope)
    const causalChain = normalizeCausalChain(input.causalChain)
    let normalizedPayload = { hasPayload: false, payload: undefined }
    if (input.payload !== undefined) {
      try {
        normalizedPayload = normalizeEventPayload(input.payload)
      } catch {
        const fallback = sliceUtf8(String(input.payload), MAX_TRUNCATED_PAYLOAD_PREVIEW_BYTES)
        normalizedPayload = {
          hasPayload: true,
          payload: {
            truncated: true,
            originalBytes: Buffer.byteLength(String(input.payload), 'utf8'),
            maxBytes: MAX_EVENT_PAYLOAD_BYTES,
            preview: fallback,
          },
        }
      }
    }
    const record = {
      recordKind: 'event',
      seq,
      id,
      createdAt: nowMs,
      time: nowMs,
      watchId: input.watchId ? String(input.watchId) : null,
      source: {
        kind: sourceKind,
        id: String(input.source?.id ?? ''),
        name: String(input.source?.name ?? input.source?.id ?? sourceKind),
        actor: input.source?.actor ? String(input.source.actor) : '',
        actorTrusted: Boolean(input.source?.actorTrusted),
      },
      trust,
      eventType: String(input.eventType ?? 'event'),
      threadKey: String(input.threadKey ?? ''),
      entityKey: String(input.entityKey ?? input.threadKey ?? id),
      title,
      summary,
      body: sliceUtf8(String(input.body ?? ''), MAX_EVENT_PAYLOAD_BYTES),
      target: input.target ?? null,
      ...(sourceScope ? { sourceScope } : {}),
      ...(causalChain ? { causalChain } : {}),
      ...(typeof input.dedupeKey === 'string' && input.dedupeKey !== '' ? { dedupeKey: input.dedupeKey } : {}),
      ...(Array.isArray(input.deliveryPlan) ? { deliveryPlan: input.deliveryPlan } : {}),
      ...(input.meta !== undefined ? { meta: input.meta } : {}),
      ...(normalizedPayload.hasPayload ? { payload: normalizedPayload.payload } : {}),
      ...(privateBotId ? { privateBotId } : {}),
      ...(input.dryRun === true ? { dryRun: true } : {}),
      ...(input.auditOnly === true ? { auditOnly: true } : {}),
    }
    rt.ledger.append(book, record)
    await rt.ledger.written?.(book)
    if (record.dedupeKey && record.dryRun !== true) {
      rememberDedupe(`${privateBotId ?? 'shared'}\u0000${record.dedupeKey}`, id)
    }
    return record
  }

  async function recordDecision(decision, { privateBotId, nowMs = Date.now() } = {}) {
    const book = eventBookName({ privateBotId, nowMs })
    const deliveryKey = typeof decision.deliveryKey === 'string' && decision.deliveryKey !== ''
      ? decision.deliveryKey
      : undefined
    const foldedDeliveryKeys = Array.isArray(decision.foldedDeliveryKeys)
      ? [...new Set(decision.foldedDeliveryKeys.filter(k => typeof k === 'string' && k !== ''))]
      : []
    const record = {
      recordKind: 'decision',
      seq: rt.ledger.lastSeq(book) + 1,
      time: nowMs,
      eventId: String(decision.eventId),
      ...(deliveryKey ? { deliveryKey } : {}),
      ...(decision.watchId ? { watchId: String(decision.watchId) } : {}),
      ...(decision.subId ? { subId: String(decision.subId) } : {}),
      outcome: String(decision.outcome),
      ...(decision.reason ? { reason: String(decision.reason) } : {}),
      ...(decision.target !== undefined ? { target: decision.target } : {}),
      ...(decision.sessionId ? { sessionId: String(decision.sessionId) } : {}),
      ...(Number.isInteger(decision.coalescedCount) ? { coalescedCount: decision.coalescedCount } : {}),
      ...(foldedDeliveryKeys.length > 0 ? { foldedDeliveryKeys } : {}),
      ...(decision.deduplicated === true ? { deduplicated: true } : {}),
    }
    rt.ledger.append(book, record)
    await rt.ledger.written?.(book)
    if (TERMINAL_DECISION_OUTCOMES.has(record.outcome)) {
      if (deliveryKey) {
        rememberCompletedDelivery(`${privateBotId ?? 'shared'}\u0000${deliveryKey}`)
      }
      for (const fk of foldedDeliveryKeys) {
        rememberCompletedDelivery(`${privateBotId ?? 'shared'}\u0000${fk}`)
      }
    }
    return record
  }

  function decisionTargetKey(target) {
    if (!target || typeof target !== 'object') return 'user'
    return target.kind === 'room' ? `room:${target.roomId}` : `bot:${target.botId}`
  }

  function findMatchingDecision(deliveryKey, { outcomes, eventId, watchId, targetKey, privateBotId, nowMs = Date.now(), includeFolded = false } = {}) {
    const hasKey = typeof deliveryKey === 'string' && deliveryKey !== ''
    const hasFallback = Boolean(eventId && watchId)
    if (!hasKey && !hasFallback) return undefined
    const books = []
    if (privateBotId) books.push(...booksToScan({ privateBotId, nowMs }))
    books.push(...booksToScan({ nowMs }))
    const seenBooks = new Set()
    for (const book of books) {
      if (seenBooks.has(book)) continue
      seenBooks.add(book)
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
      const records = rt.ledger.records(book)
      for (let i = records.length - 1; i >= 0; i -= 1) {
        const rec = records[i]
        if (rec?.recordKind !== 'decision') continue
        if (outcomes && !outcomes.has(rec.outcome)) continue
        if (hasKey && rec.deliveryKey === deliveryKey) {
          return rec
        }
        if (includeFolded && hasKey && Array.isArray(rec.foldedDeliveryKeys) && rec.foldedDeliveryKeys.includes(deliveryKey)) {
          return rec
        }
        if (hasFallback && rec.eventId === eventId) {
          const recWatchId = rec.watchId ?? rec.subId ?? null
          const recTargetKey = decisionTargetKey(rec.target)
          if (recWatchId === watchId && (!targetKey || recTargetKey === targetKey)) {
            return rec
          }
        }
      }
    }
    return undefined
  }

  function hasTerminalDecision(deliveryKey, { eventId, watchId, targetKey, privateBotId, nowMs = Date.now(), includeFolded = true } = {}) {
    const cacheKey = deliveryKey ? `${privateBotId ?? 'shared'}\u0000${deliveryKey}` : ''
    if (includeFolded && cacheKey && completedDeliveryCache.has(cacheKey)) return true
    const rec = findMatchingDecision(deliveryKey, {
      outcomes: TERMINAL_DECISION_OUTCOMES,
      eventId,
      watchId,
      targetKey,
      privateBotId,
      nowMs,
      includeFolded,
    })
    if (rec) {
      if (cacheKey) rememberCompletedDelivery(cacheKey)
      return true
    }
    return false
  }

  function findDecisionByDeliveryKey(deliveryKey, { outcomes, eventId, watchId, targetKey, privateBotId, nowMs = Date.now(), includeFolded = false } = {}) {
    return findMatchingDecision(deliveryKey, {
      outcomes,
      eventId,
      watchId,
      targetKey,
      privateBotId,
      nowMs,
      includeFolded,
    })
  }

  function hasAnyTerminalDecision(eventId, { privateBotId, nowMs = Date.now() } = {}) {
    if (typeof eventId !== 'string' || eventId === '') return false
    const books = []
    if (privateBotId) books.push(...booksToScan({ privateBotId, nowMs }))
    books.push(...booksToScan({ nowMs }))
    const seenBooks = new Set()
    for (const book of books) {
      if (seenBooks.has(book)) continue
      seenBooks.add(book)
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
      for (const rec of rt.ledger.records(book)) {
        if (rec?.recordKind === 'decision' && rec.eventId === eventId && TERMINAL_DECISION_OUTCOMES.has(rec.outcome)) {
          return true
        }
      }
    }
    return false
  }

  function eventHasAnyDecision(eventId, { privateBotId, nowMs = Date.now() } = {}) {
    if (typeof eventId !== 'string' || eventId === '') return false
    const books = []
    if (privateBotId) books.push(...booksToScan({ privateBotId, nowMs }))
    books.push(...booksToScan({ nowMs }))
    const seenBooks = new Set()
    for (const book of books) {
      if (seenBooks.has(book)) continue
      seenBooks.add(book)
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
      for (const rec of rt.ledger.records(book)) {
        if (rec?.recordKind === 'decision' && rec.eventId === eventId) return true
      }
    }
    return false
  }

  function collectIncompleteEventsFromRecords(allRecords, limit = 200, {
    excludeEventIds,
    excludeDeliveryKeys,
    excludeLegacyEventIds,
    skipUnrecoverableLegacy = true,
  } = {}) {
    const eventsById = new Map()
    const decidedEventIds = new Set()
    const terminalEventIds = new Set()
    const terminalDeliveryKeys = new Set()
    const terminalFallbackKeys = new Set()

    for (const rec of allRecords) {
      if (!rec || typeof rec !== 'object') continue
      if (rec.recordKind === 'event' && rec.id) {
        eventsById.set(rec.id, rec)
      } else if (rec.recordKind === 'decision' && rec.eventId) {
        decidedEventIds.add(rec.eventId)
        if (TERMINAL_DECISION_OUTCOMES.has(rec.outcome)) {
          terminalEventIds.add(rec.eventId)
          if (typeof rec.deliveryKey === 'string' && rec.deliveryKey !== '') {
            terminalDeliveryKeys.add(rec.deliveryKey)
          }
          if (Array.isArray(rec.foldedDeliveryKeys)) {
            for (const fk of rec.foldedDeliveryKeys) {
              if (typeof fk === 'string' && fk !== '') terminalDeliveryKeys.add(fk)
            }
          }
          const recWatchId = rec.watchId ?? rec.subId ?? null
          if (recWatchId) {
            terminalFallbackKeys.add(`${rec.eventId}\u0000${recWatchId}\u0000${decisionTargetKey(rec.target)}`)
          }
        }
      }
    }

    const isPlanEntryTerminal = (evId, entry) => {
      if (!entry || typeof entry !== 'object') return true
      if (typeof entry.deliveryKey === 'string' && entry.deliveryKey !== '' && terminalDeliveryKeys.has(entry.deliveryKey)) {
        return true
      }
      if (entry.watchId) {
        const tKey = entry.targetKey ?? decisionTargetKey(entry.target)
        if (terminalFallbackKeys.has(`${evId}\u0000${entry.watchId}\u0000${tKey}`)) return true
      }
      return false
    }

    const orphans = []
    for (const ev of eventsById.values()) {
      if (ev.dryRun === true || ev.auditOnly === true || ev.eventType === 'events.probe_paused') continue
      if (excludeEventIds?.has(ev.id)) continue
      if (Array.isArray(ev.deliveryPlan)) {
        if (ev.deliveryPlan.length === 0) {
          if (terminalEventIds.has(ev.id)) continue
          orphans.push(ev)
        } else {
          const remaining = ev.deliveryPlan.filter(entry => (
            !isPlanEntryTerminal(ev.id, entry)
            && !(entry?.deliveryKey && excludeDeliveryKeys?.has(entry.deliveryKey))
          ))
          if (remaining.length === 0) continue
          orphans.push(ev)
        }
      } else {
        if (decidedEventIds.has(ev.id)) continue
        if (excludeLegacyEventIds?.has(ev.id)) continue
        if (skipUnrecoverableLegacy && ev.meta?.principalScoped === true && !ev.watchId && !ev.target) continue
        orphans.push(ev)
      }
    }
    orphans.sort((a, b) => (a.createdAt ?? a.time ?? 0) - (b.createdAt ?? b.time ?? 0))
    return orphans.slice(0, limit)
  }

  async function findOrphanedEventsAsync({
    privateBotIds = [],
    nowMs = Date.now(),
    limit = 200,
    excludeEventIds,
    excludeDeliveryKeys,
    excludeLegacyEventIds,
    skipUnrecoverableLegacy = true,
  } = {}) {
    if (typeof rt.ledger?.openAsync !== 'function') {
      return findOrphanedEvents({
        privateBotIds,
        nowMs,
        limit,
        excludeEventIds,
        excludeDeliveryKeys,
        excludeLegacyEventIds,
        skipUnrecoverableLegacy,
      })
    }
    const books = [...booksToScan({ nowMs })]
    for (const bid of privateBotIds) {
      if (bid) books.push(...booksToScan({ privateBotId: bid, nowMs }))
    }
    const seenBooks = new Set()
    const allRecords = []
    for (const book of books) {
      if (seenBooks.has(book)) continue
      seenBooks.add(book)
      const entry = await rt.ledger.openAsync(book)
      for (const rec of entry?.records ?? []) {
        allRecords.push(rec)
      }
    }
    return collectIncompleteEventsFromRecords(allRecords, limit, {
      excludeEventIds,
      excludeDeliveryKeys,
      excludeLegacyEventIds,
      skipUnrecoverableLegacy,
    })
  }

  function findOrphanedEvents({
    privateBotIds = [],
    nowMs = Date.now(),
    limit = 200,
    excludeEventIds,
    excludeDeliveryKeys,
    excludeLegacyEventIds,
    skipUnrecoverableLegacy = true,
  } = {}) {
    const books = [...booksToScan({ nowMs })]
    for (const bid of privateBotIds) {
      if (bid) books.push(...booksToScan({ privateBotId: bid, nowMs }))
    }
    const seenBooks = new Set()
    const allRecords = []
    for (const book of books) {
      if (seenBooks.has(book)) continue
      seenBooks.add(book)
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
      for (const rec of rt.ledger.records(book)) {
        allRecords.push(rec)
      }
    }
    return collectIncompleteEventsFromRecords(allRecords, limit, {
      excludeEventIds,
      excludeDeliveryKeys,
      excludeLegacyEventIds,
      skipUnrecoverableLegacy,
    })
  }

  function normalizeEnvelopeView(ev, decisions = []) {
    const createdAt = ev.createdAt ?? ev.time ?? 0
    return {
      ...ev,
      createdAt,
      time: ev.time ?? createdAt,
      watchId: ev.watchId ?? null,
      source: {
        kind: ev.source?.kind ?? 'external',
        id: ev.source?.id ?? '',
        name: ev.source?.name ?? ev.source?.id ?? ev.source?.kind ?? 'external',
        actor: ev.source?.actor ?? '',
        actorTrusted: Boolean(ev.source?.actorTrusted),
      },
      trust: normalizeTrust(ev.trust, ev.source?.kind),
      title: ev.title ?? ev.summary ?? ev.eventType ?? 'event',
      summary: ev.summary ?? ev.title ?? '',
      body: ev.body ?? '',
      target: ev.target ?? null,
      decisions,
    }
  }

  function listEvents({
    limit = DEFAULT_LIST_LIMIT,
    kind,
    watchId,
    sourceId,
    threadKey,
    eventType,
    privateBotId,
    includeShared = true,
    nowMs = Date.now(),
  } = {}) {
    const cap = Math.max(1, Math.min(MAX_LIST_LIMIT, Number(limit) || DEFAULT_LIST_LIMIT))
    const books = []
    if (privateBotId) books.push(...booksToScan({ privateBotId, nowMs }))
    if (includeShared) books.push(...booksToScan({ nowMs }))

    const eventsById = new Map()
    const decisionsByEvent = new Map()
    const seenBooks = new Set()

    for (const book of books) {
      if (seenBooks.has(book)) continue
      seenBooks.add(book)
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
      for (const rec of rt.ledger.records(book)) {
        if (!rec || typeof rec !== 'object') continue
        if (rec.recordKind === 'event' && rec.id) {
          eventsById.set(rec.id, rec)
        } else if (rec.recordKind === 'decision' && rec.eventId) {
          const list = decisionsByEvent.get(rec.eventId) ?? []
          list.push(rec)
          decisionsByEvent.set(rec.eventId, list)
        }
      }
    }

    const out = []
    for (const ev of eventsById.values()) {
      if (kind && ev.source?.kind !== kind) continue
      if (watchId && ev.watchId !== watchId) continue
      if (sourceId && ev.source?.id !== sourceId) continue
      if (threadKey && ev.threadKey !== threadKey) continue
      if (eventType && ev.eventType !== eventType) continue
      out.push(normalizeEnvelopeView(ev, decisionsByEvent.get(ev.id) ?? []))
    }
    out.sort((a, b) => (b.createdAt - a.createdAt) || (b.seq - a.seq))
    return out.slice(0, cap)
  }

  function readEvent(eventId, { privateBotId, includeShared = true, nowMs = Date.now() } = {}) {
    if (typeof eventId !== 'string' || eventId === '') return undefined
    const books = []
    if (privateBotId) books.push(...booksToScan({ privateBotId, nowMs }))
    if (includeShared) books.push(...booksToScan({ nowMs }))
    const seenBooks = new Set()
    let found
    const decisions = []
    for (const book of books) {
      if (seenBooks.has(book)) continue
      seenBooks.add(book)
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
      for (const rec of rt.ledger.records(book)) {
        if (rec?.recordKind === 'event' && rec.id === eventId) found = rec
        else if (rec?.recordKind === 'decision' && rec.eventId === eventId) decisions.push(rec)
      }
    }
    if (found === undefined) return undefined
    return normalizeEnvelopeView(found, decisions)
  }

  return {
    newEventId,
    findDedupeEventId,
    withDedupeGuard,
    recordEvent,
    recordDecision,
    hasTerminalDecision,
    findDecisionByDeliveryKey,
    hasAnyTerminalDecision,
    eventHasAnyDecision,
    findOrphanedEvents,
    findOrphanedEventsAsync,
    resetCaches,
    listEvents,
    readEvent,
  }
}
