// Unified DSH execution adapter (D1–D4 dual-mode with 0.2.2-rc.5 fallback) and single
// coordination scheduler pump consuming `rt.coordDb` ready cards in strict priority order.
import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { DISPATCH_ACTIVATION_CANCEL_TIMEOUT_MS, DISPATCH_ACTIVATION_TIMEOUT_MS, DISPATCH_FLUSH_TIMEOUT_MS, HISTORY_TIMEOUT_MS, MESSAGE_INLINE_MAX, REPLY_KIND, SOURCE_KIND, TEXT_KEPT } from './constants.js'
import { boundedDispatchStage, dispatchStageTimeout, positiveTimeoutMs, safeDispatchErrorCode } from './dispatch-stage.js'
import { isTransientTurnFailure, TERMINAL_WORK_STATUSES } from './coordination-db.js'
import { isContextOnlySource } from './context-messages.js'
import { isSqliteBusyError, isWriteLeaseLossError, warnPersistenceError } from './errors.js'
import { sameImOrigin } from './im/origin.js'
import { isWorkerResultSource } from '../shared/worker-source.js'
import { headOf, textOf } from './text.js'
import { ensureSessionInboxFlushed, hasSessionEventsReader, markSessionInboxDirty, readSessionEventsPage, serviceOf, unwrapService } from './services.js'
import { isMissingSessionError, threadOfPart } from './threads.js'
import { providerRetryAfterMsOf } from './overload.js'
import { answerSender, BLOCKING_CODES, turnFailure } from './turns.js'
import { terminalWorkResultText } from './work-result.js'

const isWakingPreStepMessage = (msg) => {
  const src = msg?.source
  if (src === undefined) return true
  return !isContextOnlySource(src)
}

const matchesIdempotency = (source, key) => {
  if (!source || typeof key !== 'string' || key === '') return false
  return source.idempotencyKey === key || source.rpcId === key || source.exchangeId === key
}

const isNotFoundSessionError = (error) => (
  error?.code === 'session/not-found'
  || error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
  || error?.name === 'WorkspaceUnknownSessionError'
)

const INTERRUPTED_TOOL_ERROR_CODES = new Set(['TOOL_OUTCOME_UNKNOWN', 'TOOL_NOT_STARTED'])
const TRANSIENT_RETRY_MAX_ATTEMPTS = 3
const TRANSIENT_RETRY_INITIAL_DELAY_MS = 500
const TRANSIENT_RETRY_MAX_DELAY_MS = 10_000

// Pure D2 delivery status inspector over a session's event log (+ optional live inbox).
// Used when running on DSH 0.2.2-rc.5 without native `queryDeliveryStatus`, matching
// the real DSH event schema:
// - `agent/inbox/spliced`: `{ target: 'next-step' | 'next-turn' | 'note', start, removedCount, inserted, outcome }`
// - `session/end-seed`: `{ inherited: true }` clears inherited `note` queue across fork boundary
// - `tool/result`: `data.message.source.callId` and `data.error?.code` (`TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED`)
export function inspectDeliveryStatusFromEvents(events, query, options = {}) {
  const inheritedCount = Number.isInteger(options.inheritedEventCount) && options.inheritedEventCount > 0
    ? options.inheritedEventCount
    : 0
  const liveStatus = options.liveStatus
  const liveInbox = options.liveInbox
  const wantedKey = typeof query?.idempotencyKey === 'string' && query.idempotencyKey !== '' ? query.idempotencyKey : undefined
  const wantedTurn = Number.isInteger(query?.turn) ? query.turn : undefined
  const allEvents = Array.isArray(events) ? events : []

  const findInLiveInbox = () => {
    if (!wantedKey || !liveInbox) return undefined
    for (const bucket of [liveInbox.nextStep, liveInbox.nextTurn, liveInbox.notes, liveInbox.note]) {
      for (const msg of Array.isArray(bucket) ? bucket : []) {
        if (matchesIdempotency(msg?.source, wantedKey)) return msg
      }
    }
    return undefined
  }

  // Reconstruct the 3 inbox queues from seq 0 so `start` / `removedCount` splices are exact.
  const queues = {
    'next-step': [],
    'next-turn': [],
    note: [],
  }

  let matchedMessageId
  let state = 'not_found'
  let consumed = false
  let targetTurn = wantedTurn
  let currentTurn
  let currentTurnStartSeq
  let stepStarted = false
  let currentAssistantTexts = []
  let currentToolCalls = 0
  let openTools = new Map()
  let explicitInterruptedTools = []
  let boundTurnSummary

  const collectInterruptedTools = () => [...explicitInterruptedTools, ...openTools.values()]

  const finalizeBoundTurn = (reason, endSeq) => {
    const kind = reason?.kind
    const interruptedTools = collectInterruptedTools()
    const assistantText = currentAssistantTexts.join('\n\n').trim() || undefined
    if (kind === 'completed' || kind === 'yielded' || kind === 'max-tokens') {
      boundTurnSummary = {
        status: 'completed',
        consumed,
        ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
        ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
        turn: currentTurn,
        turnStartSeq: currentTurnStartSeq,
        turnEndSeq: endSeq,
        turnEndKind: kind,
        yielded: kind === 'yielded',
        ...(kind === 'yielded' && reason?.reason ? { yieldReason: reason.reason } : {}),
        ...(assistantText !== undefined ? { assistantText } : {}),
        toolCalls: currentToolCalls,
        interruptedTools,
      }
    } else if (kind === 'error' || kind === 'blocked') {
      boundTurnSummary = {
        status: 'failed',
        consumed,
        ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
        ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
        turn: currentTurn,
        turnStartSeq: currentTurnStartSeq,
        turnEndSeq: endSeq,
        turnEndKind: kind,
        ...(reason?.error !== undefined ? { error: reason.error } : {}),
        ...(assistantText !== undefined ? { assistantText } : {}),
        toolCalls: currentToolCalls,
        interruptedTools,
      }
    } else {
      boundTurnSummary = {
        status: 'aborted',
        consumed,
        ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
        ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
        turn: currentTurn,
        turnStartSeq: currentTurnStartSeq,
        turnEndSeq: endSeq,
        turnEndKind: kind,
        ...(reason?.reason?.kind ? { cancelCause: reason.reason.kind } : {}),
        ...(assistantText !== undefined ? { assistantText } : {}),
        toolCalls: currentToolCalls,
        interruptedTools,
      }
    }
  }

  for (let index = 0; index < allEvents.length; index += 1) {
    const event = allEvents[index]
    if (!event || typeof event !== 'object') continue
    const ownEvent = index >= inheritedCount

    if (event.type === 'session/end-seed' && event.data?.inherited === true) {
      queues.note.length = 0
      continue
    }

    if (event.type === 'agent/inbox/spliced' || event.type === 'agent/inbox/note-spliced') {
      const targetName = event.type === 'agent/inbox/note-spliced' ? 'note' : event.data?.target
      const queue = queues[targetName]
      const inserted = Array.isArray(event.data?.inserted) ? event.data.inserted : []
      let removed = []
      if (queue !== undefined) {
        const start = Number.isInteger(event.data?.start) && event.data.start >= 0 ? event.data.start : 0
        const removedCount = Number.isInteger(event.data?.removedCount) && event.data.removedCount >= 0 ? event.data.removedCount : 0
        removed = queue.splice(start, removedCount, ...inserted)
      }
      if (ownEvent && wantedKey !== undefined) {
        // Check `removed` before `inserted` so an in-place `inbox.replace` with the same key ends as `queued`.
        for (const msg of removed) {
          if (matchesIdempotency(msg?.source, wantedKey) || (matchedMessageId !== undefined && msg?.id === matchedMessageId)) {
            matchedMessageId ??= msg.id
            if (!consumed) {
              if (event.data?.outcome === 'canceled' || event.data?.outcome === 'cancelled') {
                state = 'aborted'
                targetTurn = wantedTurn
              } else if (currentTurn !== undefined) {
                // Claimed into the active turn before user/message is logged (B3/B4 crash window).
                targetTurn = currentTurn
                state = 'claimed'
              }
            }
          }
        }
        for (const msg of inserted) {
          if (matchesIdempotency(msg?.source, wantedKey) || (matchedMessageId !== undefined && msg?.id === matchedMessageId)) {
            if (msg?.id !== undefined) matchedMessageId = msg.id
            if (!consumed) {
              // Message was parked/re-queued back into the inbox before consumption
              // (e.g. step-1 `switchBeforeStep` / `takeOverStep`); clear any turn
              // binding from the prior claim so `turn/end` cannot fabricate a
              // completed/aborted turn for an unexecuted delivery.
              state = 'queued'
              targetTurn = wantedTurn
              boundTurnSummary = undefined
            }
          }
        }
      }
      continue
    }

    if (!ownEvent) continue

    if (event.type === 'turn/start') {
      currentTurn = event.data?.turn
      currentTurnStartSeq = event.seq
      stepStarted = false
      currentAssistantTexts = []
      currentToolCalls = 0
      openTools = new Map()
      explicitInterruptedTools = []
      if (wantedTurn !== undefined && currentTurn === wantedTurn) {
        state = 'running'
        consumed = true
      }
      continue
    }

    if (event.type === 'step/start') stepStarted = true
    if (event.type === 'user/message') {
      if (event.surfaceOp === 'replace' || event.surfaceOp?.op === 'replace') continue
      const src = event.data?.source
      if (wantedKey !== undefined && matchesIdempotency(src, wantedKey)) {
        consumed = true
        state = 'running'
        if (currentTurn !== undefined) targetTurn = currentTurn
      }
      continue
    }

    if (currentTurn !== undefined && (targetTurn === currentTurn || wantedTurn === currentTurn)) {
      if (event.type === 'tool/call') {
        currentToolCalls += 1
        const callId = event.data?.callId ?? `call_${currentToolCalls}`
        openTools.set(callId, String(event.data?.name ?? 'tool'))
      } else if (event.type === 'tool/result') {
        const callId = event.data?.message?.source?.callId ?? event.data?.callId
        const toolName = (callId !== undefined ? openTools.get(callId) : undefined)
          ?? event.data?.message?.source?.toolName
          ?? event.data?.name
          ?? 'tool'
        if (callId !== undefined) openTools.delete(callId)
        const errCode = event.data?.error?.code
        if (typeof errCode === 'string' && INTERRUPTED_TOOL_ERROR_CODES.has(errCode)) {
          explicitInterruptedTools.push(String(toolName))
        }
      } else if (event.type === 'assistant/message') {
        const text = textOf(event.data?.message?.content).trim()
        if (text !== '') currentAssistantTexts.push(text)
      }
    }

    if (event.type === 'turn/end') {
      if (targetTurn !== undefined && currentTurn === targetTurn) {
        finalizeBoundTurn(event.data?.reason, event.seq)
        if (state === 'claimed' && !stepStarted && !consumed && event.data?.reason?.kind === 'interrupted') {
          boundTurnSummary.restorableClaim = true
        }
      }
      currentTurn = undefined
    }
  }

  if (boundTurnSummary !== undefined) return boundTurnSummary

  if (currentTurn !== undefined && (targetTurn === currentTurn || wantedTurn === currentTurn)) {
    const assistantText = currentAssistantTexts.join('\n\n').trim() || undefined
    if (liveStatus !== 'running') {
      return {
        status: 'aborted',
        consumed,
        ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
        ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
        turn: currentTurn,
        turnStartSeq: currentTurnStartSeq,
        cancelCause: 'interrupted',
        ...(assistantText !== undefined ? { assistantText } : {}),
        toolCalls: currentToolCalls,
        interruptedTools: collectInterruptedTools(),
      }
    }
    return {
      status: 'running',
      consumed,
      ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
      ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
      turn: currentTurn,
      turnStartSeq: currentTurnStartSeq,
      ...(assistantText !== undefined ? { assistantText } : {}),
      toolCalls: currentToolCalls,
      interruptedTools: [],
    }
  }

  const liveMsg = findInLiveInbox()
  if (liveMsg !== undefined) {
    return {
      status: 'queued',
      consumed: false,
      messageId: liveMsg.id,
      ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
      toolCalls: 0,
      interruptedTools: [],
    }
  }

  if (state === 'queued' || state === 'aborted') {
    return {
      status: state,
      consumed: false,
      ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
      ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
      toolCalls: 0,
      interruptedTools: [],
    }
  }

  return {
    status: 'not_found',
    consumed: false,
    ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
    toolCalls: 0,
    interruptedTools: [],
  }
}

const PERSISTED_SESSION_PROBE_MAX_DEPTH = 3
const PERSISTED_SESSION_PROBE_MAX_IN_FLIGHT = 512

const matchesPersistedSessionFile = (name, sessionId) => (
  name === `${sessionId}.jsonl`
  || name.startsWith(`${sessionId}.jsonl.`)
  || name.endsWith(`-${sessionId}.jsonl`)
  || name.endsWith(`_${sessionId}.jsonl`)
  || name.includes(`-${sessionId}.jsonl.`)
  || name.includes(`_${sessionId}.jsonl.`)
)

const isPersistedJsonlFile = item => item.isFile() && (item.name.endsWith('.jsonl') || item.name.includes('.jsonl.'))

const readDirEntries = async (dir) => {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
}

const scanPersistedSessionDir = async (sessionId, dir, depth) => {
  if (depth > PERSISTED_SESSION_PROBE_MAX_DEPTH) return false
  const entries = await readDirEntries(dir)
  if (entries === undefined) return false
  for (const entry of entries) {
    if (entry.isFile() && matchesPersistedSessionFile(entry.name, sessionId)) return true
    if (entry.isDirectory()) {
      const full = join(dir, entry.name)
      // Real DSH JSONL layout: `<sessionsRoot>/<cwdKey>/<sessionId>/session.v4.jsonl[.zst]`
      if (entry.name === sessionId) {
        const children = await readDirEntries(full)
        if (children?.some(isPersistedJsonlFile) === true) return true
      }
      if (await scanPersistedSessionDir(sessionId, full, depth + 1)) return true
    }
  }
  return false
}

const scanPersistedSessionFileOnDisk = async (sessionId, roots) => {
  for (const root of roots) {
    if (await scanPersistedSessionDir(sessionId, root, 0)) return true
  }
  return false
}

export function createPersistedSessionFileProbe(resolveRoots, { scan = scanPersistedSessionFileOnDisk } = {}) {
  const inFlight = new Map()

  const startScan = (key, sessionId, roots, { replaceEntry } = {}) => {
    const canTrack = replaceEntry !== undefined || inFlight.size < PERSISTED_SESSION_PROBE_MAX_IN_FLIGHT
    const entry = {
      waiters: 0,
      followUp: null,
      promise: null,
    }
    let run
    try {
      run = Promise.resolve(scan(sessionId, roots))
    } catch (error) {
      run = Promise.reject(error)
    }
    if (!canTrack) {
      entry.promise = run
      return entry
    }
    if (replaceEntry === undefined || inFlight.get(key) === replaceEntry) {
      inFlight.set(key, entry)
    }
    entry.promise = run.then(
      (found) => {
        if (!found && entry.waiters > 0) {
          // Atomically replace this key's slot BEFORE releasing it so concurrent waiters
          // always coalesce onto ONE shared follow-up probe even at the 512-entry cap.
          const followUp = startScan(key, sessionId, roots, { replaceEntry: entry })
          followUp.promise.catch(() => {})
          entry.followUp = followUp
          return false
        }
        if (inFlight.get(key) === entry) inFlight.delete(key)
        return found
      },
      (error) => {
        if (inFlight.get(key) === entry) inFlight.delete(key)
        throw error
      },
    )
    return entry
  }

  return (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve(false)
    const roots = []
    for (const root of resolveRoots() ?? []) {
      if (typeof root === 'string' && root !== '' && !roots.includes(root)) roots.push(root)
    }
    const key = JSON.stringify([sessionId, roots])
    const existing = inFlight.get(key)
    if (existing === undefined) {
      return startScan(key, sessionId, roots).promise
    }
    existing.waiters += 1
    return existing.promise.then((found) => {
      if (found) return true
      return existing.followUp ? existing.followUp.promise : startScan(key, sessionId, roots).promise
    })
  }
}

export function install(rt) {
  const { ctx } = rt
  const claimedInputs = new WeakMap()

  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    const source = message?.source
    if (!agent?.session || !Number.isInteger(turn)) return
    const sid = agent.session.id
    const isCoordWork = source?.coordWorkId !== undefined
    const isBotOrRoom = typeof rt.isBotSession === 'function'
      ? (rt.isBotSession(sid) || rt.roomOf?.(sid) !== undefined)
      : (rt.roomOf?.(sid) !== undefined || rt.selfOf?.(sid) !== undefined)
    const isUserInput = source?.kind === 'user' && source.rpcId !== undefined && isBotOrRoom
    if (!isCoordWork && !isUserInput) return
    const batch = claimedInputs.get(agent.session)
    if (batch?.turn === turn) batch.messages.push(message)
    else claimedInputs.set(agent.session, { agent, turn, messages: [message] })
  })
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'step/start') {
      const batch = claimedInputs.get(session)
      if (batch !== undefined && batch.turn === event.data?.turn) claimedInputs.delete(session)
      return
    }
    if (event?.type !== 'turn/end') return
    const batch = claimedInputs.get(session)
    if (batch === undefined || batch.turn !== event.data?.turn) return
    claimedInputs.delete(session)
    const reason = event.data.reason
    if (reason?.kind !== 'error') return
    const failure = turnFailure(reason.error)
    // DSH returns unopened claims before publishing turn/end (only when step/start
    // never opened). Remove only non-transient returned inputs still pending, after
    // Session publication releases its append guard.
    queueMicrotask(() => {
      if (disposed || rt.readOnly?.() !== undefined) return
      for (const message of batch.messages) {
        const isCoordWork = message.source?.coordWorkId !== undefined
        const userInput = !isCoordWork && message.source?.kind === 'user'
        const active = activeClaims.get(session.id)
        if (!userInput && (!BLOCKING_CODES.has(failure.code) || !infoMatchesClaim(message.source, active)
          || !sourceClaimsDeliveryKey(message.source, active.deliveryKey))) continue
        if (userInput && isTransientTurnFailure(failure)) continue
        try {
          if (!batch.agent.inbox.remove(message.id)) continue
          markSessionInboxDirty(session)
        } catch (error) {
          rt.warn?.('ds-bot: failed to discard returned claim in %s: %s', session.id, error?.message ?? error)
          continue
        }
        if (userInput) continue
        notifyTurnLifecycle({
          type: 'turn/failed', sessionId: session.id, turn: batch.turn, reasonKind: 'error',
          failure, toolCount: 0, hadUserMessage: false, verifiedConsumed: false,
          verifiedDeliveryKey: active.deliveryKey, verifiedWorkId: active.workId, verifiedThroughSeq: active.throughSeq,
        })
      }
    })
  })

  /** @type {Set<(event: any) => void>} */
  const workSettledListeners = new Set()
  /** @type {Array<(payload: any) => Promise<any> | any>} */
  const promptGates = []
  /** @type {Map<string, {workId:string, claimToken:string, claimedRevision:number, claimedInboxSeq:number, deliveryKey:string, continuationToken?:string, transferredMessageId?:string, throughSeq:number, exactSeq?:number|null, consumesInbox?:boolean, logicalAddress:string}>} */
  const activeClaims = new Map()
  /** @type {Map<string, string>} workId -> sessionId */
  const activeWorkClaims = new Map()
  /** @type {Map<string, Map<string, {work:object, deliveryStatus:object, retryAfter?:number}>>} sessionId -> workId -> parked startup adoption waiting for the active turn */
  const heldAdoptions = new Map()
  /** @type {Map<string, {sessionId:string, claimToken:string, deliveryKey:string, inflight:number}>} workId -> recovery ownership retained across held-adoption backoff and retry handoff */
  const adoptionRecoveryClaims = new Map()
  /** @type {Map<string, ReturnType<typeof setTimeout>>} sessionId -> delayed adoption retry timer */
  const heldAdoptionRetryTimers = new Map()
  /** @type {Map<string, number>} workId -> pre-wake activation retry count */
  const adoptionActivationRetryAttempts = new Map()
  /** @type {Map<string, {gen:number, refs:number}>} per-session permanent-release generation for in-flight adoption/retry guards */
  const activeSessionGenerations = new Map()
  /** @type {Map<string, string>} sessions permanently released while a live Agent still owns a running or admitted/queued turn (`sessionId -> releaseReason`) */
  const deferredReleaseSessions = new Map()
  /** @type {Map<string, Set<object>>} sessions whose live Agent is currently unwinding an `abortWorkExecution` cancel before deferred release finalizes */
  const unwindingCancelledSessions = new Map()
  /** @type {Map<string, Set<object>>} active released-held-adoption sweeps holding deferred sibling teardown while inspecting/removing parked inbox entries on a live Agent */
  const pendingDeferredEvictionSweeps = new Map()

  const isUnarchivableReleaseReason = (reason) => (
    reason === undefined || reason === 'archived' || reason === 'task-archived'
  )
  const isPermanentNonArchiveReason = (reason) => (
    typeof reason === 'string'
    && reason !== ''
    && reason !== 'released'
    && reason !== 'idle-unload'
    && !isUnarchivableReleaseReason(reason)
  )

  const recordDeferredReleaseSession = (sessionId, releaseReason) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const prev = deferredReleaseSessions.get(sessionId)
    const next = typeof releaseReason === 'string' && releaseReason !== '' ? releaseReason : undefined
    if (isPermanentNonArchiveReason(prev)
      && (next === undefined || next === 'released' || next === 'idle-unload' || isUnarchivableReleaseReason(next))) {
      return
    }
    if ((prev === 'archived' || prev === 'task-archived')
      && (next === undefined || next === 'released' || next === 'idle-unload')) {
      return
    }
    deferredReleaseSessions.set(sessionId, next ?? prev ?? 'released')
  }
  /** @type {Map<string, Map<string, {work:object, deliveryStatus:object, releaseReason:string}>>} held adoptions evicted during a deferred release, reconciled if the session finalizes without unarchiving */
  const deferredEvictedHeldAdoptions = new Map()
  /** @type {Map<string, Set<{cancelled:boolean}>>} in-flight release-eviction reconciliations cancelled if the session unarchives */
  const pendingReleaseReconciles = new Map()
  /** @type {Map<string, Set<{released:boolean, releaseReason:string|undefined, unarchivedAfterRelease:boolean, parkedInLiveInbox:boolean, claimRecord:object}>>} pre-wake queued adoptions awaiting capabilities or hydration */
  const inFlightPreWakeAdoptions = new Map()
  /** @type {Map<string, {ref:WeakRef<object>, expiresAt:number}>} fallback unarchiving tracker when `rt.isSessionUnarchiving` is absent */
  const unarchivingSessions = new Map()
  const UNARCHIVING_GRACE_MS = 5_000
  /** @type {WeakMap<object, Set<string>>} per-Session removed delivery keys whose durable inbox flush has not yet completed */
  const unflushedRemovedInboxKeys = new WeakMap()
  /** @type {Map<string, {promise:Promise<string>, sessionGuard:object, rerunPromise:Promise<string>|undefined, rerunGuard:object|undefined}>} in-flight unarchived held-work recoveries keyed by workId */
  const inFlightUnarchivedHeldRecoveries = new Map()
  /** @type {{ queue: Array<{ heldSid: string, work: object, onDone: (value: any) => void }>, activeWorkers: number, limit: number } | null} */
  let activeHeldRecoveryScan = null
  /** @type {Map<string, {sessionId:string, attempts:number, nextRetryAt:number, timer:ReturnType<typeof setTimeout>|undefined, terminal?:boolean}>} bounded backoff state for unarchived held works whose recovery hit a transient error */
  const unarchivedHeldRetryState = new Map()

  const registryContainsArchived = (archived, sessionId) => {
    if (typeof archived?.has === 'function') return archived.has(sessionId)
    if (Array.isArray(archived)) return archived.includes(sessionId)
    if (typeof archived?.[Symbol.iterator] === 'function') {
      for (const item of archived) if (item === sessionId) return true
    }
    return false
  }

  const pruneStaleUnarchivingSessions = (archived = ctx.workspaceRegistry?.archivedSessionIds) => {
    if (unarchivingSessions.size === 0) return
    const now = Date.now()
    for (const [sid, entry] of unarchivingSessions.entries()) {
      const captured = entry?.ref?.deref?.()
      if (captured === undefined || captured !== archived || !registryContainsArchived(archived, sid) || now >= entry.expiresAt) {
        unarchivingSessions.delete(sid)
      }
    }
  }

  const isSessionKnownArchived = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    if (rt.isSessionUnarchiving?.(sessionId) === true) return false
    const deferredReason = deferredReleaseSessions.get(sessionId)
    if (deferredReason === 'archived' || deferredReason === 'task-archived') return true
    const archived = ctx.workspaceRegistry?.archivedSessionIds
    pruneStaleUnarchivingSessions(archived)
    if (!registryContainsArchived(archived, sessionId)) {
      unarchivingSessions.delete(sessionId)
      return false
    }
    const entry = unarchivingSessions.get(sessionId)
    if (entry !== undefined) {
      if (entry.ref.deref() === archived && Date.now() < entry.expiresAt) return false
      unarchivingSessions.delete(sessionId)
    }
    return true
  }

  const acquireSessionGeneration = (sessionId) => {
    let state = activeSessionGenerations.get(sessionId)
    if (state === undefined) {
      state = { gen: 0, refs: 0 }
      activeSessionGenerations.set(sessionId, state)
    }
    state.refs += 1
    const capturedGen = state.gen
    let released = false
    return {
      isValid: () => !disposed && activeSessionGenerations.get(sessionId) === state && state.gen === capturedGen,
      release: () => {
        if (released) return
        released = true
        state.refs -= 1
        if (state.refs <= 0 && activeSessionGenerations.get(sessionId) === state) {
          activeSessionGenerations.delete(sessionId)
        }
      },
    }
  }

  const invalidateSessionGeneration = (sessionId) => {
    const state = activeSessionGenerations.get(sessionId)
    if (state !== undefined) {
      state.gen += 1
      activeSessionGenerations.delete(sessionId)
    }
  }
  /** @type {Map<string, number>} works whose live claim is intentionally held while cancellation finishes */
  const stoppingWorkIds = new Map()
  /** @type {Map<string, {reason:string, at:number}>} fallback D4 yielded sessions */
  const fallbackYieldedSessions = new Map()
  /** @type {Map<string, number>} fallback D4 yield turn marker for non-activeClaims observers (e.g. groups.js) */
  const recentFallbackYieldTurns = new Map()
  const wasFallbackYielded = (sessionId, turn) => {
    if (fallbackYieldedSessions.has(sessionId)) return true
    return Number.isInteger(turn) && recentFallbackYieldTurns.get(sessionId) === turn
  }
  /** @type {Map<string, {workId:string, seqs:number[]}>} fallback D1 notes attached in pre-step awaiting user/message confirmation */
  const pendingFallbackNoteAcks = new Map()
  /** @type {Map<string, Map<number, Set<string>>>} sessionId -> turn -> committed delivery evidence keys */
  const turnDeliveryEvidence = new Map()
  /** @type {Map<string, Map<number, Set<string>>>} sessionId -> turn -> inbox delivery keys claimed by DSH ReactLoop before user/message commits */
  const claimedInboxEvidence = new Map()
  /** @type {Map<string, {turn:number, active:boolean}>} latest lifecycle turn observed on each session */
  const latestObservedTurn = new Map()
  const turnObservedUserMessages = new Map()
  // Direct continuations accepted by pre-step but not yet proven by `user/message`.
  // They stay durable in SQLite; this process-local bridge only prevents a duplicate
  // pre-step copy from entering the model during that short uncommitted window.
  const preStepAcceptedContinuations = new Set()
  const pendingContinuationFlushes = new Map()
  const pendingCommittedNoteFlushes = new Map()

  const deliveryEvidenceKeys = (source) => [
    source?.idempotencyKey,
    source?.rpcId,
    source?.exchangeId,
    source?.transferId,
  ].filter(key => typeof key === 'string' && key !== '')

  const sourceClaimsDeliveryKey = (source, deliveryKey) => (
    typeof deliveryKey === 'string' && deliveryKey !== '' && deliveryEvidenceKeys(source).includes(deliveryKey)
  )

  const releaseClaimRecord = (sessionId, claimRecord, { ignoreDeliveryKey, deferFinalize = false } = {}) => {
    if (claimRecord === undefined || activeClaims.get(sessionId) !== claimRecord) return false
    activeClaims.delete(sessionId)
    if (activeWorkClaims.get(claimRecord.workId) === sessionId) {
      activeWorkClaims.delete(claimRecord.workId)
    }
    if (deferredReleaseSessions.has(sessionId)) {
      if (!deferFinalize) maybeFinalizeDeferredSessionRelease(sessionId, { ignoreDeliveryKey })
      return true
    }
    retryHeldAdoptions(sessionId)
    return true
  }

  function clearAdoptionRecovery(workId) {
    if (typeof workId !== 'string' || workId === '') return
    adoptionRecoveryClaims.delete(workId)
    adoptionActivationRetryAttempts.delete(workId)
    for (const [sid, byWork] of heldAdoptions.entries()) {
      byWork.delete(workId)
      if (byWork.size === 0) heldAdoptions.delete(sid)
    }
  }

  function rememberHeldAdoption(sessionId, work, deliveryStatus, { retryAfter, sessionGuard } = {}) {
    if (disposed || sessionGuard?.isValid() === false) return false
    if (typeof sessionId !== 'string' || sessionId === '' || typeof work?.workId !== 'string' || work.workId === '') return false
    let byWork = heldAdoptions.get(sessionId)
    if (byWork === undefined) heldAdoptions.set(sessionId, byWork = new Map())
    const parkedInLiveInbox = isDeliveryQueuedInLiveInbox(sessionId, {
      workId: work.workId,
      claimToken: work.claimToken,
      deliveryKey: work.activeDeliveryKey,
    })
    byWork.set(work.workId, { work: { ...work }, deliveryStatus, retryAfter, parkedInLiveInbox })
    let owner = adoptionRecoveryClaims.get(work.workId)
    if (owner === undefined || owner.claimToken !== work.claimToken || owner.deliveryKey !== work.activeDeliveryKey) {
      owner = { inflight: 0 }
      adoptionRecoveryClaims.set(work.workId, owner)
    }
    owner.sessionId = sessionId
    owner.claimToken = work.claimToken
    owner.deliveryKey = work.activeDeliveryKey
    return true
  }

  const heldPartTargetsForWork = (work, ...extras) => {
    const resolvedSid = work?.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
    const roomSid = work?.roomId !== undefined && work?.botId !== undefined
      ? rt.roomOf?.(work.roomId)?.sessions?.[work.botId]
      : undefined
    return [...new Set([resolvedSid, roomSid, ...extras, work?.sessionId]
      .filter(s => typeof s === 'string' && s !== ''))]
  }

  const hasPendingHeldPartForTargets = (targets) => {
    if (!Array.isArray(targets) || targets.length === 0) return false
    if (typeof rt.hasHeldPartSwitchingSource === 'function') {
      return targets.some(target => rt.hasHeldPartSwitchingSource(target) === true)
    }
    const switching = rt.state?.switching
    if (!switching || typeof switching !== 'object') return false
    const targetSet = new Set(targets)
    for (const [sid, owner] of Object.entries(switching)) {
      if (owner == null || owner.missing || owner.contentBlocked || owner.archiveOnly === true || owner.orphanOnly === true) continue
      const dest = owner.roomId !== undefined && owner.botId !== undefined
        ? rt.roomOf?.(owner.roomId)?.sessions?.[owner.botId]
        : (owner.next ?? (owner.botId !== undefined ? rt.chatOf?.(owner.botId) : undefined))
      if (typeof dest === 'string' && dest !== '' && dest !== sid && targetSet.has(dest)) return true
    }
    return false
  }

  async function checkHeldPartDeliveryForWork(work, ...extras) {
    const targets = heldPartTargetsForWork(work, ...extras)
    if (typeof rt.hasHeldPartDelivery !== 'function') {
      return { status: 'missing_helper', target: targets[0] }
    }
    if (targets.length === 0) return { status: 'absent', target: undefined }
    let unknownTarget
    for (const target of targets) {
      let held = 'unknown'
      try {
        held = await rt.hasHeldPartDelivery(target, work) ?? 'unknown'
      } catch {
        held = 'unknown'
      }
      if (held === 'found') return { status: 'found', target }
      if (held === 'unknown' && unknownTarget === undefined) unknownTarget = target
    }
    if (unknownTarget !== undefined) return { status: 'unknown', target: unknownTarget }
    return { status: 'absent', target: targets[0] }
  }

  // Startup can prove that the successor has no copy while an earlier part is still
  // unreadable. That unknown state must own the delivery just as strongly as a held
  // adoption: otherwise the runtime sweeper treats a missing current-session D2 row as
  // permission to mint a second key before the earlier part can hand the original on.
  function noteHeldPartDeliveryRecovery(work, sessionId) {
    if (typeof work?.workId !== 'string' || work.workId === ''
      || typeof work.claimToken !== 'string' || work.claimToken === ''
      || typeof work.activeDeliveryKey !== 'string' || work.activeDeliveryKey === '') return false
    let owner = adoptionRecoveryClaims.get(work.workId)
    if (owner === undefined || owner.claimToken !== work.claimToken || owner.deliveryKey !== work.activeDeliveryKey) {
      owner = { inflight: 0 }
      adoptionRecoveryClaims.set(work.workId, owner)
    }
    owner.sessionId = typeof sessionId === 'string' && sessionId !== ''
      ? sessionId
      : (heldPartTargetsForWork(work)[0] ?? work.sessionId)
    owner.claimToken = work.claimToken
    owner.deliveryKey = work.activeDeliveryKey
    owner.heldPart = true
    return true
  }

  function verifyHeldPartDeliveryRecovery(workId, owner) {
    if ((owner?.inflight ?? 0) > 0) return
    const expectedClaimToken = owner.claimToken
    const expectedDeliveryKey = owner.deliveryKey
    owner.inflight += 1
    void (async () => {
      const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      const work = coordDb?.getWork?.(workId)
      if (work?.status !== 'running'
        || work.claimToken !== expectedClaimToken
        || work.activeDeliveryKey !== expectedDeliveryKey) {
        if (adoptionRecoveryClaims.get(workId) === owner) clearAdoptionRecovery(workId)
        return
      }
      if (activeWorkClaims.has(workId)) {
        if (adoptionRecoveryClaims.get(workId) === owner) clearAdoptionRecovery(workId)
        return
      }
      const held = await checkHeldPartDeliveryForWork(work, owner.sessionId)
      if (adoptionRecoveryClaims.get(workId) !== owner
        || owner.claimToken !== expectedClaimToken
        || owner.deliveryKey !== expectedDeliveryKey) return
      if (held.status === 'missing_helper') return
      if (disposed || rt.readOnly?.() !== undefined) return
      const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      const latest = latestDb?.getWork?.(workId)
      if (latest?.status !== 'running'
        || latest.claimToken !== expectedClaimToken
        || latest.activeDeliveryKey !== expectedDeliveryKey
        || activeWorkClaims.has(workId)) {
        clearAdoptionRecovery(workId)
        return
      }
      if (held.status === 'absent') {
        clearAdoptionRecovery(workId)
        return
      }
      if (typeof held.target === 'string' && held.target !== '') owner.sessionId = held.target
      if (held.status === 'found') {
        void rt.heldBack?.().catch(error => {
          rt.warn?.('ds-bot: handing on input kept in earlier parts failed: %s', error?.message ?? error)
        })
      }
    })().catch(error => {
      rt.warn?.('ds-bot: re-checking an earlier-part delivery for %s failed: %s', workId, error?.message ?? error)
    }).finally(() => {
      owner.inflight = Math.max(0, owner.inflight - 1)
    })
  }

  const adoptionRecoveryProtects = (workId, coordDb) => {
    const owner = adoptionRecoveryClaims.get(workId)
    if (owner === undefined) return false
    const current = coordDb?.getWork?.(workId)
    if (current?.status === 'running'
      && current.claimToken === owner.claimToken
      && current.activeDeliveryKey === owner.deliveryKey) return true
    clearAdoptionRecovery(workId)
    return false
  }

  const heldAdoptionRetryDelayMs = (workId) => {
    const initialMs = Math.max(10, Number(rt.schedulerRetryInitialMs) || SCHEDULER_RETRY_INITIAL_MS)
    const maxMs = Math.max(initialMs, Number(rt.schedulerRetryMaxMs) || SCHEDULER_RETRY_MAX_MS)
    const attempt = Math.max(1, adoptionActivationRetryAttempts.get(workId) ?? 1)
    return Math.min(initialMs * (2 ** (attempt - 1)), maxMs)
  }

  function scheduleHeldAdoptionRetry(sessionId, delayMs, sessionGuard) {
    if (disposed || sessionGuard?.isValid() === false || heldAdoptionRetryTimers.has(sessionId)) return
    const byWork = heldAdoptions.get(sessionId)
    if (byWork === undefined || byWork.size === 0) return
    const timer = setTimeout(() => {
      if (heldAdoptionRetryTimers.get(sessionId) === timer) heldAdoptionRetryTimers.delete(sessionId)
      if (!disposed) retryHeldAdoptions(sessionId)
    }, Math.max(1, delayMs))
    timer.unref?.()
    heldAdoptionRetryTimers.set(sessionId, timer)
  }

  function retryHeldAdoptions(sessionId) {
    const byWork = heldAdoptions.get(sessionId)
    if (byWork === undefined || byWork.size === 0) return
    const sessionGuard = acquireSessionGeneration(sessionId)
    const isStillCurrent = () => sessionGuard.isValid() && heldAdoptions.get(sessionId) === byWork
    queueMicrotask(() => {
      try {
        if (!isStillCurrent() || byWork.size === 0) return
        const firstWorkId = byWork.keys().next().value
        let coordDb
        try {
          coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
        } catch (error) {
          if (!isStillCurrent()) return
          if (isWriteLeaseLossError(error)) return
          if (isSqliteBusyError(error)) {
            warnPersistenceError(rt, `opening coordination database for held adoption on ${sessionId}`, error, { disposed })
            scheduleHeldAdoptionRetry(sessionId, heldAdoptionRetryDelayMs(firstWorkId), sessionGuard)
            return
          }
          warnPersistenceError(rt, `opening coordination database for held adoption on ${sessionId}`, error, { disposed })
          return
        }
        if (!isStillCurrent()) return
        const busyOpenError = coordDbBusyOpenError(coordDb)
        if (busyOpenError !== undefined) {
          warnPersistenceError(rt, `opening coordination database for held adoption on ${sessionId}`, busyOpenError, { disposed })
          scheduleHeldAdoptionRetry(sessionId, heldAdoptionRetryDelayMs(firstWorkId), sessionGuard)
          return
        }
        if (!coordDb || coordDb.isClosed?.() || isStopped(coordDb)) return
        let occupied
        try {
          occupied = pruneStaleActiveClaim(sessionId)
        } catch (error) {
          if (!isStillCurrent()) return
          if (isWriteLeaseLossError(error)) return
          if (isSqliteBusyError(error)) {
            warnPersistenceError(rt, `checking held adoption claim on ${sessionId}`, error, { disposed })
            scheduleHeldAdoptionRetry(sessionId, heldAdoptionRetryDelayMs(firstWorkId), sessionGuard)
            return
          }
          warnPersistenceError(rt, `checking held adoption claim on ${sessionId}`, error, { disposed })
          return
        }
        if (!isStillCurrent() || occupied !== undefined) return
        for (const [workId, held] of [...byWork.entries()]) {
          if (!isStillCurrent()) return
          let current
          try {
            current = coordDb.getWork(workId)
          } catch (error) {
            if (!isStillCurrent()) return
            if (isWriteLeaseLossError(error)) return
            if (isSqliteBusyError(error)) {
              warnPersistenceError(rt, `reading held adoption work ${workId}`, error, { disposed })
              scheduleHeldAdoptionRetry(sessionId, heldAdoptionRetryDelayMs(workId), sessionGuard)
              return
            }
            warnPersistenceError(rt, `reading held adoption work ${workId}`, error, { disposed })
            continue
          }
          if (!isStillCurrent()) return
          const key = held.work.activeDeliveryKey
          if (!current || current.status !== 'running' || current.claimToken !== held.work.claimToken || current.activeDeliveryKey !== key) {
            clearAdoptionRecovery(workId)
            continue
          }
          const owner = adoptionRecoveryClaims.get(workId)
          if ((owner?.inflight ?? 0) > 0) continue
          const waitMs = Number.isFinite(held.retryAfter) ? held.retryAfter - Date.now() : 0
          if (waitMs > 0) {
            scheduleHeldAdoptionRetry(sessionId, waitMs, sessionGuard)
            continue
          }
          if (owner !== undefined) owner.inflight += 1
          const adoptGuard = acquireSessionGeneration(sessionId)
          void adoptActiveDelivery(current, sessionId, held.deliveryStatus)
            .then((result) => {
              if (!adoptGuard.isValid() || heldAdoptions.get(sessionId) !== byWork) return
              if (result?.retrying === true || result?.held === true || result?.reconciled?.action === 'session_claim_occupied') return
              clearAdoptionRecovery(workId)
            })
            .catch(error => {
              if (!adoptGuard.isValid() || heldAdoptions.get(sessionId) !== byWork) return
              rt.warn?.('ds-bot: adopting held delivery for %s on %s failed: %s', workId, sessionId, error?.message ?? error)
              const latestHeld = byWork.get(workId)
              if (latestHeld !== undefined && !Number.isFinite(latestHeld.retryAfter)) {
                const retryAfter = Date.now() + heldAdoptionRetryDelayMs(workId)
                latestHeld.retryAfter = retryAfter
                scheduleHeldAdoptionRetry(sessionId, retryAfter - Date.now(), adoptGuard)
              }
            })
            .finally(() => {
              if (owner !== undefined) owner.inflight = Math.max(0, owner.inflight - 1)
              if (byWork.size === 0 && heldAdoptions.get(sessionId) === byWork) heldAdoptions.delete(sessionId)
              adoptGuard.release()
            })
        }
        if (byWork.size === 0 && heldAdoptions.get(sessionId) === byWork) heldAdoptions.delete(sessionId)
      } finally {
        sessionGuard.release()
      }
    })
  }

  const matchesActiveRetryDelivery = (source, active) => (
    active !== undefined
    && typeof source?.coordDeliveryKey === 'string' && source.coordDeliveryKey !== ''
    && source.coordWorkId === active.workId
    && source.coordClaimToken === active.claimToken
    && source.coordDeliveryKey === active.deliveryKey
  )

  // Generation-aware check for whether `event.info` (the message that opened a turn)
  // belongs to `claim`: when `coordClaimToken` or `coordDeliveryKey` is carried on `info`,
  // it MUST match the live/durable claim so a delayed stale retry from an older claim
  // generation can never settle a newer resumed claim for the same `workId`.
  const infoMatchesClaim = (info, claim) => {
    if (info === undefined || claim === undefined || info.coordWorkId === undefined) return false
    if (info.coordWorkId !== claim.workId && rt.workOf?.(info) !== claim.workId) return false
    if (typeof info.coordClaimToken === 'string' && info.coordClaimToken !== ''
      && typeof claim.claimToken === 'string' && claim.claimToken !== ''
      && info.coordClaimToken !== claim.claimToken) return false
    if (typeof info.coordDeliveryKey === 'string' && info.coordDeliveryKey !== ''
      && typeof claim.deliveryKey === 'string' && claim.deliveryKey !== ''
      && info.coordDeliveryKey !== claim.deliveryKey) return false
    return true
  }

  const recordTurnDeliveryEvidence = (sessionId, turn, source) => {
    if (!Number.isInteger(turn)) return
    let observed = turnObservedUserMessages.get(sessionId)
    if (observed === undefined) turnObservedUserMessages.set(sessionId, observed = new Set())
    observed.add(turn)
    if (observed.size > 80) observed.delete(observed.values().next().value)
    const keys = deliveryEvidenceKeys(source)
    // Auto-retries of a card continuation get a fresh send idempotencyKey while
    // carrying the original claim key in `coordDeliveryKey`. Only credit that copied
    // claim key as turn evidence when workId + claimToken + deliveryKey all match the
    // live claim on this session, so a superseded retry never gains cancel authority
    // over a replacement claim.
    const active = activeClaims.get(sessionId)
    if (matchesActiveRetryDelivery(source, active) && !keys.includes(source.coordDeliveryKey)) {
      keys.push(source.coordDeliveryKey)
    }
    if (keys.length === 0) return
    if (active !== undefined && keys.includes(active.deliveryKey)) {
      if (active.preWakeAdoption === true) active.preWakeAdoption = false
      if (active.reconcileOnUnrelatedTurnEnd !== undefined) delete active.reconcileOnUnrelatedTurnEnd
    }
    let byTurn = turnDeliveryEvidence.get(sessionId)
    if (byTurn === undefined) turnDeliveryEvidence.set(sessionId, byTurn = new Map())
    let evidence = byTurn.get(turn)
    if (evidence === undefined) byTurn.set(turn, evidence = new Set())
    for (const key of keys) evidence.add(key)
    if (byTurn.size > 80) byTurn.delete(byTurn.keys().next().value)
    const claimed = claimedInboxEvidence.get(sessionId)
    if (claimed !== undefined) {
      for (const claimedTurn of [turn, -1]) {
        const set = claimed.get(claimedTurn)
        if (set === undefined) continue
        for (const key of keys) set.delete(key)
        if (set.size === 0) claimed.delete(claimedTurn)
      }
      if (claimed.size === 0) claimedInboxEvidence.delete(sessionId)
    }
  }

  const findParkedInboxEntries = (agent, deliveryKey, claim) => {
    if (!agent?.inbox || typeof deliveryKey !== 'string' || deliveryKey === '') return []
    const hits = []
    for (const bucket of [agent.inbox.nextStep, agent.inbox.nextTurn]) {
      for (const msg of Array.isArray(bucket) ? bucket : []) {
        const src = msg?.source
        const matchesClaimRetry = claim !== undefined && (
          matchesActiveRetryDelivery(src, claim)
          || (claim.claimToken == null
            && typeof src?.coordDeliveryKey === 'string' && src.coordDeliveryKey !== ''
            && src.coordDeliveryKey === deliveryKey
            && src.coordWorkId === claim.workId)
        )
        if (matchesIdempotency(src, deliveryKey) || matchesClaimRetry) {
          hits.push(msg)
        }
      }
    }
    return hits
  }

  const hasUnflushedRemovedInboxKey = (agent, deliveryKey) => {
    if (typeof deliveryKey !== 'string' || deliveryKey === '') return false
    const sessionKey = agent?.session !== null && typeof agent?.session === 'object'
      ? unwrapService(agent.session)
      : undefined
    return sessionKey !== undefined && unflushedRemovedInboxKeys.get(sessionKey)?.has(deliveryKey) === true
  }

  async function removeAndFlushParkedInboxDelivery(sessionId, agent, deliveryKey, {
    claim,
    isStillValid,
    logContext,
    flushPendingIfMissing = false,
  } = {}) {
    const parkedEntries = findParkedInboxEntries(agent, deliveryKey, claim)
    const sessionsSvc = serviceOf(ctx, 'sessions')
    const hasSessionFlush = typeof sessionsSvc?.flush === 'function'
    const sessionKey = agent?.session !== null && typeof agent?.session === 'object'
      ? unwrapService(agent.session)
      : undefined
    if (parkedEntries.length === 0) {
      const pendingKeys = sessionKey !== undefined ? unflushedRemovedInboxKeys.get(sessionKey) : undefined
      const hasPendingKey = pendingKeys !== undefined && pendingKeys.has(deliveryKey)
      if (hasSessionFlush && agent?.session !== undefined && agent?.session !== null && (hasPendingKey || flushPendingIfMissing)) {
        try {
          let flushedPending = false
          if (sessionKey !== undefined) {
            flushedPending = await boundedDispatchStage(
              () => ensureSessionInboxFlushed(ctx, agent.session, {
                markDirty: false,
                label: logContext ?? `removed parked inbox entry on ${sessionId}`,
              }),
              'session flush',
              sessionId,
              flushTimeoutMs(),
            ) === true
          }
          if (!flushedPending) {
            // Reloaded Session instances (or callers without a prior `markSessionInboxDirty`
            // entry in `services.js`) return `false` from `ensureSessionInboxFlushed(..., { markDirty: false })`;
            // explicitly flush before treating the removal as durable.
            const directFlushed = await boundedDispatchStage(
              () => sessionsSvc.flush(agent.session),
              'session flush',
              sessionId,
              flushTimeoutMs(),
            )
            if (directFlushed === false) {
              return { status: 'flush_failed', removed: false }
            }
            flushedPending = true
          }
          if (hasPendingKey) {
            pendingKeys.delete(deliveryKey)
            if (pendingKeys.size === 0) unflushedRemovedInboxKeys.delete(sessionKey)
            return { status: 'removed_and_flushed', removed: true }
          }
          return { status: 'not_parked', removed: false, flushedPending: true }
        } catch (error) {
          if (!disposed && isStillValid?.() !== false && !isWriteLeaseLossError(error)) {
            warnPersistenceError(rt, `${logContext ?? 'flushing pending removed inbox entry'} on ${sessionId}`, error, { disposed })
          }
          return { status: 'flush_failed', removed: false, error }
        }
      }
      return { status: 'not_parked', removed: false, flushedPending: false }
    }
    if (typeof agent.inbox?.remove !== 'function') return { status: 'remove_failed', removed: false }
    let removedAny = false
    let removeFailure
    for (const parked of parkedEntries) {
      let removed = false
      try {
        removed = agent.inbox.remove(parked.id) === true
      } catch (error) {
        if (!disposed && isStillValid?.() !== false && !isWriteLeaseLossError(error)) {
          warnPersistenceError(rt, `removing parked inbox entry ${parked.id} (${logContext ?? deliveryKey}) on ${sessionId}`, error, { disposed })
        }
        removeFailure = { error }
        break
      }
      if (!removed) {
        removeFailure = {}
        break
      }
      removedAny = true
      if (sessionKey !== undefined) {
        markSessionInboxDirty(agent.session)
        let pendingKeys = unflushedRemovedInboxKeys.get(sessionKey)
        if (pendingKeys === undefined) unflushedRemovedInboxKeys.set(sessionKey, pendingKeys = new Set())
        pendingKeys.add(deliveryKey)
      }
    }
    if (removeFailure !== undefined) {
      if (removedAny && hasSessionFlush && agent?.session !== undefined && agent?.session !== null) {
        try {
          const flushed = await boundedDispatchStage(
            () => sessionKey !== undefined
              ? ensureSessionInboxFlushed(ctx, agent.session, {
                  markDirty: false,
                  label: logContext ?? `partially removed parked inbox entry on ${sessionId}`,
                })
              : sessionsSvc.flush(agent.session),
            'session flush',
            sessionId,
            flushTimeoutMs(),
          )
          if (flushed !== false && sessionKey !== undefined) {
            const pendingKeys = unflushedRemovedInboxKeys.get(sessionKey)
            pendingKeys?.delete(deliveryKey)
            if (pendingKeys?.size === 0) unflushedRemovedInboxKeys.delete(sessionKey)
          }
        } catch {
          // Best-effort flush on partial removal failure; keep `unflushedRemovedInboxKeys` dirty for retry.
        }
      }
      return removeFailure.error !== undefined
        ? { status: 'remove_failed', removed: removedAny, error: removeFailure.error }
        : { status: 'remove_failed', removed: removedAny }
    }
    if (!hasSessionFlush) {
      if (sessionKey !== undefined) {
        const pendingKeys = unflushedRemovedInboxKeys.get(sessionKey)
        pendingKeys?.delete(deliveryKey)
        if (pendingKeys?.size === 0) unflushedRemovedInboxKeys.delete(sessionKey)
      }
      return { status: 'removed_and_flushed', removed: true }
    }
    try {
      const flushed = await boundedDispatchStage(
        () => sessionKey !== undefined
          ? ensureSessionInboxFlushed(ctx, agent.session, {
              markDirty: false,
              label: logContext ?? `removed parked inbox entry on ${sessionId}`,
            })
          : sessionsSvc.flush(agent.session),
        'session flush',
        sessionId,
        flushTimeoutMs(),
      )
      if (flushed === false) return { status: 'flush_failed', removed: true }
    } catch (error) {
      if (!disposed && isStillValid?.() !== false && !isWriteLeaseLossError(error)) {
        warnPersistenceError(rt, `${logContext ?? 'flushing removed parked inbox entry'} on ${sessionId}`, error, { disposed })
      }
      return { status: 'flush_failed', removed: true, error }
    }
    if (sessionKey !== undefined) {
      const pendingKeys = unflushedRemovedInboxKeys.get(sessionKey)
      pendingKeys?.delete(deliveryKey)
      if (pendingKeys?.size === 0) unflushedRemovedInboxKeys.delete(sessionKey)
    }
    return { status: 'removed_and_flushed', removed: true }
  }

  const isDeliveryQueuedInLiveInbox = (sessionId, active, agent) => {
    const deliveryKey = typeof active === 'string' ? active : active?.deliveryKey
    if (typeof deliveryKey !== 'string' || deliveryKey === '') return false
    const liveAgent = agent ?? serviceOf(ctx, 'agents')?.get?.(sessionId)
    const claim = typeof active === 'object' ? active : activeClaims.get(sessionId)
    return findParkedInboxEntries(liveAgent, deliveryKey, claim).length > 0
  }

  const hasOpenClaimedInboxEvidence = (sessionId, deliveryKey) => {
    if (typeof deliveryKey !== 'string' || deliveryKey === '') return false
    const byTurn = claimedInboxEvidence.get(sessionId)
    if (byTurn === undefined) return false
    for (const keys of byTurn.values()) {
      if (keys.has(deliveryKey)) return true
    }
    return false
  }

  const hasOtherCommittedActiveTurn = (sessionId, deliveryKey) => {
    const latestTurn = latestObservedTurn.get(sessionId)
    if (latestTurn?.active !== true) return false
    if (turnObservedUserMessages.get(sessionId)?.has(latestTurn.turn) !== true) return false
    return !turnClaimsDeliveryKey(sessionId, latestTurn.turn, deliveryKey)
  }

  const isLiveAgentDrainingOrRunningDelivery = (sessionId, deliveryKey, liveAgent, d2Status, { wasParkedInLiveInbox = false } = {}) => {
    if (liveAgent === undefined) return false
    if (hasOpenTurnDeliveryEvidence(sessionId, deliveryKey) || hasOpenClaimedInboxEvidence(sessionId, deliveryKey)) return true
    if (d2Status?.status === 'running') return true
    if (d2Status !== undefined && (d2Status.status === 'completed' || d2Status.status === 'aborted' || d2Status.status === 'failed')) {
      return false
    }
    const liveTurnActive = liveAgent.status === 'running' || rt.live?.get?.(sessionId)?.turn !== undefined
    if (!liveTurnActive) return false
    if (!wasParkedInLiveInbox) return false
    // `deliveryKey` was parked in `liveAgent.inbox`, is no longer there, and `liveAgent` is
    // actively running without having committed a different user/message for the active turn:
    // fail closed because `liveAgent` may have just popped it in the pre-commit window.
    return !hasOtherCommittedActiveTurn(sessionId, deliveryKey)
  }

  const turnClaimsDeliveryKey = (sessionId, turn, deliveryKey) => (
    Number.isInteger(turn) && turnDeliveryEvidence.get(sessionId)?.get(turn)?.has(deliveryKey) === true
  )

  // True while any still-open turn on this session provably committed `deliveryKey` as a
  // user/message. Evidence rows are cleared the moment their turn's terminal lifecycle event
  // is processed, so a hit means the turn carrying this input has not ended yet.
  const hasOpenTurnDeliveryEvidence = (sessionId, deliveryKey) => {
    if (typeof deliveryKey !== 'string' || deliveryKey === '') return false
    const byTurn = turnDeliveryEvidence.get(sessionId)
    if (byTurn === undefined) return false
    for (const evidence of byTurn.values()) {
      if (evidence.has(deliveryKey)) return true
    }
    return false
  }

  const clearTurnDeliveryEvidence = (sessionId, turn, extraKey, { eventType } = {}) => {
    const hasTurn = Number.isInteger(turn)
    const hasExtraKey = typeof extraKey === 'string' && extraKey !== ''
    const hasEventType = typeof eventType === 'string' && eventType !== ''
    if (!hasTurn && !hasExtraKey && !hasEventType) return
    const byTurn = turnDeliveryEvidence.get(sessionId)
    const endedKeys = hasTurn ? byTurn?.get(turn) : undefined
    if (hasTurn) {
      byTurn?.delete(turn)
      if (byTurn?.size === 0) turnDeliveryEvidence.delete(sessionId)
    }
    const claimed = claimedInboxEvidence.get(sessionId)
    if (claimed !== undefined) {
      if (hasTurn) claimed.delete(turn)
      const unnumbered = claimed.get(-1)
      if (unnumbered !== undefined) {
        if (endedKeys !== undefined) {
          for (const key of endedKeys) unnumbered.delete(key)
        }
        if (hasExtraKey) unnumbered.delete(extraKey)
        let shouldClearUnnumbered = unnumbered.size === 0
        if (!shouldClearUnnumbered && hasEventType) {
          const liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
          if (liveAgent?.status !== 'running') {
            shouldClearUnnumbered = true
          } else if (eventType === 'turn/failed' || eventType === 'turn/aborted') {
            const hasOtherOpenTurn = [...(turnDeliveryEvidence.get(sessionId)?.keys() ?? [])].some(t => Number.isInteger(t) && t >= 0)
              || [...claimed.keys()].some(t => Number.isInteger(t) && t >= 0)
            if (!hasOtherOpenTurn) shouldClearUnnumbered = true
          }
        }
        if (shouldClearUnnumbered) claimed.delete(-1)
      }
      if (claimed.size === 0) claimedInboxEvidence.delete(sessionId)
    }
    if (hasTurn) {
      const observed = turnObservedUserMessages.get(sessionId)
      observed?.delete(turn)
      if (observed?.size === 0) turnObservedUserMessages.delete(sessionId)
    }
  }

  const exactTurnDeliveryEvidence = (sessionId, event, deliveryKey, turnEvidence) => (
    sourceClaimsDeliveryKey(event?.info, deliveryKey)
    || sourceClaimsDeliveryKey(event?.source, deliveryKey)
    || turnClaimsDeliveryKey(sessionId, event?.turn, deliveryKey)
    || turnEvidence?.has(deliveryKey) === true
    || event?.verifiedDeliveryKey === deliveryKey
  )

  const deliveryAckThroughSeq = active => (active?.consumesInbox === false || Number.isInteger(active?.exactSeq))
    ? undefined
    : active?.throughSeq
  const ackExactDeliveryIfNeeded = (coordDb, active, turn) => {
    if (!Number.isInteger(active?.exactSeq)) return
    try {
      coordDb.ackInboxSeq(active.workId, active.exactSeq, Number.isInteger(turn) ? { turn } : undefined)
    } catch (error) {
      warnPersistenceError(rt, `acknowledging exact delivery seq ${active.exactSeq} for ${active.workId}`, error, { disposed })
    }
  }
  const preStepContinuationKey = (sessionId, source) => [
    sessionId,
    source?.coordWorkId ?? '',
    source?.idempotencyKey ?? '',
    source?.coordContinuationToken ?? '',
    source?.coordClaimToken ?? '',
  ].join('\0')
  const clearPreStepAcceptedContinuations = (sessionId) => {
    const prefix = `${sessionId}\0`
    for (const key of [...preStepAcceptedContinuations]) {
      if (key.startsWith(prefix)) preStepAcceptedContinuations.delete(key)
    }
  }

  const activeClaimOwnsWork = (coordDb, active, work = coordDb?.getWork?.(active?.workId)) => (
    work?.status === 'running'
    && typeof work.claimToken === 'string' && work.claimToken !== ''
    && work.claimToken === active?.claimToken
    && typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== ''
    && work.activeDeliveryKey === active?.deliveryKey
  )

  const emittedWorkRefs = new WeakSet()
  const emitWorkSettled = (payload) => {
    const work = payload?.work
    if (typeof work?.workId === 'string') {
      clearAdoptionRecovery(work.workId)
      // Scan all parent sessions for `work.workId` so records migrated across part rollovers
      // are always stopped even if `work.sessionId` still references an earlier part ID.
      void rt.stopDispatchedSessions?.(undefined, { workId: work.workId })?.catch?.(() => {})
    }
    if (work && typeof work === 'object') {
      if (emittedWorkRefs.has(work)) return
      emittedWorkRefs.add(work)
    }
    for (const listener of workSettledListeners) {
      try { listener(payload) } catch (error) { rt.warn?.('ds-bot: work settled listener failed: %s', error) }
    }
  }
  const onWorkSettled = (listener) => {
    workSettledListeners.add(listener)
    return () => workSettledListeners.delete(listener)
  }

  const dshCapabilities = (agent) => {
    const ctrlCaps = ctx.sessionController?.capabilities
    const agentCaps = agent?.capabilities
    return Object.freeze({
      zeroWakeNote: Boolean(ctrlCaps?.zeroWakeNote || agentCaps?.zeroWakeNote || typeof agent?.appendNote === 'function'),
      idempotency: Boolean(ctrlCaps?.idempotency || agentCaps?.idempotency),
      beforePrompt: Boolean(ctrlCaps?.beforePrompt),
      beforeSend: Boolean(ctrlCaps?.beforeSend || agentCaps?.beforeSend),
      yieldTurn: Boolean(ctrlCaps?.yieldTurn || agentCaps?.yieldTurn),
    })
  }

  // D3: Unified prompt gate registration (native `session/before-prompt` or 0.2.2-rc.5 wrapper).
  const runPromptGates = async (payload) => {
    for (const gate of promptGates) {
      const decision = await gate(payload)
      if (decision && decision.kind && decision.kind !== 'pass') return decision
    }
    return { kind: 'pass' }
  }

  const registerPromptGate = (gate) => {
    if (typeof gate !== 'function') return () => {}
    promptGates.push(gate)
    return () => {
      const at = promptGates.indexOf(gate)
      if (at !== -1) promptGates.splice(at, 1)
    }
  }

  // D3: Native `session/before-prompt` gate when supported by DSH. On official
  // `0.2.2-rc.5` (no `beforePrompt` capability), DS Bot never wraps or patches
  // `sessionController.prompt` — foreground isolation uses the public
  // `agent/inbox/inserted` handoff path in `bot-tasks.js`.
  if (ctx.sessionController?.capabilities?.beforePrompt) {
    ctx.on('session/before-prompt', async (payload, next) => {
      const decision = await runPromptGates({
        ...payload,
        sessionId: payload?.request?.sessionId,
      })
      if (decision.kind !== 'pass') return decision
      const targetSid = payload?.request?.sessionId
      if (typeof targetSid === 'string' && targetSid !== '') {
        await drainPendingNotes(targetSid).catch((error) => {
          warnPersistenceError(rt, `draining pending notes for ${targetSid}`, error, { disposed })
        })
      }
      return next()
    })
  }

  // D4: Deterministic tool yield (native `exec.yieldTurn` or 0.2.2-rc.5 `concludeTurn` + clean pre-step break).
  const yieldToolTurn = (exec, reason = 'yielded') => {
    if (typeof exec?.yieldTurn === 'function') {
      exec.yieldTurn(reason)
      return
    }
    exec?.concludeTurn?.()
    const sessionId = exec?.sessionId ?? exec?.agent?.id ?? exec?.session?.id
    if (typeof sessionId === 'string' && sessionId !== '') {
      fallbackYieldedSessions.set(sessionId, { reason, at: Date.now() })
    }
  }

  const foregroundNoteGeneration = work => work?.kind === 'foreground' ? rt.botOf?.(work.botId)?.foregroundNoteGeneration : undefined
  const scopedNoteTarget = note => (
    typeof note?.payload?.targetSessionId === 'string' && note.payload.targetSessionId !== ''
      ? note.payload.targetSessionId
      : undefined
  )
  // Notes explicitly scoped to a non-foreground session (e.g. a group or task session)
  // do not belong to a foreground DM generation and must survive `/new-part`.
  const currentNote = (work, note) => (
    work?.kind !== 'foreground'
    || scopedNoteTarget(note) !== undefined
    || note?.payload?.foregroundGeneration === foregroundNoteGeneration(work)
  )
  const noteTargetsSession = (note, sessionId) => {
    const target = scopedNoteTarget(note)
    return target === undefined || target === sessionId
  }
  const isRetiredForegroundSessionForBot = (botId, sid) => {
    if (typeof botId !== 'string' || botId === '' || typeof sid !== 'string' || sid === '') return false
    const bot = rt.botOf?.(botId)
    const live = typeof rt.chatOf === 'function' ? rt.chatOf(botId) : bot?.sessionId
    if (live === sid) return false
    return threadOfPart(bot, sid)?.thread === 'current'
  }
  const findRetiredForegroundBot = (sid, preferredBotId) => {
    if (typeof sid !== 'string' || sid === '') return undefined
    if (isRetiredForegroundSessionForBot(preferredBotId, sid)) return preferredBotId
    const direct = [
      rt.selfOf?.(sid),
      rt.chatOwners?.get?.(sid),
      rt.pastOwners?.get?.(sid)?.botId,
    ]
    for (const candidate of direct) {
      if (isRetiredForegroundSessionForBot(candidate, sid)) return candidate
    }
    const bots = rt.state?.bots
    if (bots && typeof bots === 'object') {
      for (const [key, bot] of Object.entries(bots)) {
        const botId = typeof bot?.id === 'string' && bot.id !== '' ? bot.id : key
        if (isRetiredForegroundSessionForBot(botId, sid)) return botId
      }
    }
    return undefined
  }
  const noteBelongsToSession = (work, note, sessionId) => {
    const hasSession = typeof sessionId === 'string' && sessionId !== ''
    if (hasSession && work?.botId && isRetiredForegroundSessionForBot(work.botId, sessionId)) {
      return false
    }
    const target = scopedNoteTarget(note)
    if (target !== undefined) return hasSession && target === sessionId
    if (hasSession && work?.kind === 'foreground' && typeof rt.chatOf === 'function' && rt.chatOf(work.botId) !== sessionId) {
      return false
    }
    return true
  }
  const isActiveNoteContainer = candidate => (
    candidate !== undefined
    && !TERMINAL_WORK_STATUSES.has(candidate.status)
    && candidate.status !== 'stopping'
  )

  // A foreground logical target may carry an explicit non-foreground container for
  // cancellation notices. Check foreground thread history before `getWorkBySessionId`
  // so a retired DM segment that once hosted a delegated `task` work stays `'foreground'`.
  const explicitSessionScopeForBot = (coordDb, botId, sessionId) => {
    if (typeof botId !== 'string' || botId === '' || typeof sessionId !== 'string' || sessionId === '') return { kind: 'none' }
    if (typeof rt.chatOf === 'function' && rt.chatOf(botId) === sessionId) return { kind: 'foreground' }
    const thread = threadOfPart(rt.botOf?.(botId), sessionId)
    if (thread?.thread === 'current') return { kind: 'foreground' }
    const sessionWork = coordDb && !coordDb.isClosed() && typeof coordDb.getWorkBySessionId === 'function'
      ? coordDb.getWorkBySessionId(sessionId)
      : undefined
    if (sessionWork?.botId === botId) {
      return sessionWork.kind === 'foreground'
        ? { kind: 'foreground' }
        : { kind: 'owned-non-foreground', work: sessionWork }
    }
    if (thread?.thread === 'task') return { kind: 'owned-non-foreground' }
    if (typeof rt.selfOf === 'function' && rt.selfOf(sessionId) === botId) return { kind: 'owned-non-foreground' }
    if (rt.groupOwners?.get?.(sessionId)?.botId === botId || rt.taskOwners?.get?.(sessionId)?.botId === botId) {
      return { kind: 'owned-non-foreground' }
    }
    return { kind: 'foreign' }
  }
  const explicitSessionScope = (coordDb, foregroundWork, sessionId) => (
    foregroundWork?.kind === 'foreground'
      ? explicitSessionScopeForBot(coordDb, foregroundWork.botId, sessionId)
      : { kind: 'none' }
  )

  // Tracks native `appendNote` deliveries already handed to a live `agent` instance in
  // this process so late activation replay, pre-prompt drains, scheduler drains, and
  // step-1 `agent/pre-step` never double-deliver the same SQLite note. Keyed by live
  // `agent` object via WeakMap so agent eviction/restart starts fresh and falls back to
  // inspecting `agent.session.snapshotEvents()` + `agent.inbox`.
  const appendedNativeNotes = new WeakMap()

  const noteSeqKey = (workId, seq) => (
    typeof workId === 'string' && workId !== '' && Number.isInteger(seq)
      ? `${workId}:${seq}`
      : undefined
  )

  const recordAppendedNativeNote = (agent, { key, workId, seq, exchangeId } = {}) => {
    if (!agent || typeof agent !== 'object') return
    let entry = appendedNativeNotes.get(agent)
    if (entry === undefined) {
      entry = { keys: new Set(), weakExchangeIds: new Set(), seqKeys: new Set() }
      appendedNativeNotes.set(agent, entry)
    }
    const sk = noteSeqKey(workId, seq)
    const hasKey = typeof key === 'string' && key !== ''
    if (hasKey) entry.keys.add(key)
    if (sk !== undefined) entry.seqKeys.add(sk)
    if (!hasKey && sk === undefined && typeof exchangeId === 'string' && exchangeId !== '') {
      entry.weakExchangeIds.add(exchangeId)
    }
  }

  const noteStrongKey = (note) => {
    if (typeof note?.dshIdempotencyKey === 'string' && note.dshIdempotencyKey !== '') return note.dshIdempotencyKey
    if (typeof note?.dedupKey === 'string' && note.dedupKey !== '') return note.dedupKey
    return undefined
  }

  const isLegacySyntheticSourceKey = src => (
    typeof src?.coordWorkId === 'string' && src.coordWorkId !== ''
    && Number.isInteger(src?.coordNoteSeq)
    && src.idempotencyKey === `coord-note:${src.coordWorkId}:${src.coordNoteSeq}`
  )

  const sourceExplicitKey = (src, { legacyKeyCache, neededKeys } = {}) => {
    if (!src || typeof src !== 'object') return undefined
    if (src.coordSyntheticKey === true) return undefined
    if (typeof src.idempotencyKey !== 'string' || src.idempotencyKey === '') return undefined
    // Pre-upgrade (v0.4.12) session logs wrote `coord-note:<workId>:<seq>` without
    // `coordSyntheticKey` for unkeyed stored rows, and also omitted `coordExplicitKey`
    // when a caller's explicit request ID happened to match that coordinate string.
    // Disambiguate using the original SQLite row when available: preserve the key as
    // explicit only when that row stored the same strong key; otherwise keep it synthetic.
    if (src.coordExplicitKey !== true && isLegacySyntheticSourceKey(src)) {
      if (neededKeys !== undefined && !neededKeys.has(src.idempotencyKey)) return undefined
      const rowCacheKey = `${src.coordWorkId}\0${src.coordNoteSeq}`
      if (legacyKeyCache !== undefined && legacyKeyCache.has(rowCacheKey)) {
        const cached = legacyKeyCache.get(rowCacheKey)
        return cached === src.idempotencyKey ? cached : undefined
      }
      let queried = false
      let storedStrongKey
      try {
        const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
        if (db && !db.isClosed?.() && typeof db.listInbox === 'function' && src.coordNoteSeq >= 1) {
          const origRow = db.listInbox(src.coordWorkId, {
            afterSeq: src.coordNoteSeq - 1,
            kind: 'note',
            limit: 1,
          })[0]
          queried = true
          if (origRow?.seq === src.coordNoteSeq) storedStrongKey = noteStrongKey(origRow)
        }
      } catch {
        // Fall through to coordinate-only synthetic treatment if coordDb is unavailable.
      }
      if (queried && legacyKeyCache !== undefined) legacyKeyCache.set(rowCacheKey, storedStrongKey ?? null)
      return storedStrongKey === src.idempotencyKey ? src.idempotencyKey : undefined
    }
    return src.idempotencyKey
  }

  const collectNeededStrongKeys = (entries) => {
    const needed = new Set()
    for (const entry of entries) {
      const k = noteStrongKey(entry?.note) ?? (entry?.note === undefined && typeof entry?.key === 'string' && entry.key !== '' ? entry.key : undefined)
      if (k !== undefined) needed.add(k)
    }
    return needed
  }

  // Injective transport-key encoding for DSH `appendNote(..., { idempotencyKey })`:
  // - Explicit keys not starting with `coord-note:` pass through unchanged.
  // - Explicit keys starting with `coord-note:` escape under `coord-note:key:<raw>`.
  // - Unkeyed stored rows encode under `coord-note:row:<encodeURIComponent(workId)>:<seq>`.
  // The three images are pairwise disjoint and 1-to-1 on all strings.
  const explicitNoteTransportKey = key => (
    typeof key === 'string' && key.startsWith('coord-note:') ? `coord-note:key:${key}` : key
  )

  const syntheticNoteTransportKey = (workId, seq) => (
    `coord-note:row:${encodeURIComponent(String(workId))}:${seq}`
  )

  const buildStoredNoteMessage = (workId, note) => {
    const text = note.payload?.renderedText ?? note.bodyPreview ?? ''
    if (text === '') return undefined
    const storedKey = noteStrongKey(note)
    const transportKey = storedKey !== undefined
      ? explicitNoteTransportKey(storedKey)
      : syntheticNoteTransportKey(workId, note.seq)
    const files = Array.isArray(note.payload?.files) ? note.payload.files : []
    const images = Array.isArray(note.payload?.images) ? note.payload.images : []
    const senderName = note.payload?.fromName ?? note.payload?.senderName
    const exchangeId = typeof note.payload?.exchangeId === 'string' && note.payload.exchangeId !== ''
      ? note.payload.exchangeId
      : undefined
    return {
      key: storedKey,
      transportKey,
      exchangeId,
      message: createUserMessage({
        content: [
          { type: 'text', text },
          ...images.map(attachment => ({ type: 'image', attachment })),
          ...files.map(attachment => ({ type: 'file', attachment })),
        ],
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: note.payload?.role ?? 'note',
          silent: true,
          idempotencyKey: storedKey ?? transportKey,
          ...(storedKey === undefined
            ? { coordSyntheticKey: true }
            : (storedKey === `coord-note:${workId}:${note.seq}` ? { coordExplicitKey: true } : {})),
          coordWorkId: workId,
          coordNoteSeq: note.seq,
          ...(exchangeId ? { exchangeId } : {}),
          ...(typeof senderName === 'string' && senderName !== '' ? { senderName } : {}),
          ...(typeof note.payload?.workRef === 'string' && note.payload.workRef !== '' ? { workRef: note.payload.workRef } : {}),
          ...(note.senderBotId ? { senderSessionId: note.senderBotId } : {}),
        },
      }),
    }
  }

  const ownerBotIdsForSession = (coordDb, sessionId, { hintWork, sessionWork } = {}) => {
    const owners = new Set()
    const add = (id) => {
      if (typeof id === 'string' && id !== '') owners.add(id)
    }
    add(rt.chatOwners?.get?.(sessionId))
    add(rt.selfOf?.(sessionId))
    add(rt.groupOwners?.get?.(sessionId)?.botId)
    add(rt.taskOwners?.get?.(sessionId)?.botId)
    add(rt.pastOwners?.get?.(sessionId)?.botId)
    add(sessionWork?.botId)
    if (hintWork?.kind === 'foreground') {
      const scope = explicitSessionScopeForBot(coordDb, hintWork.botId, sessionId)
      if (scope.kind === 'foreground' || scope.kind === 'owned-non-foreground') add(hintWork.botId)
    }
    if (owners.size === 0) {
      const bots = rt.state?.bots
      if (bots && typeof bots === 'object') {
        for (const [key, bot] of Object.entries(bots)) {
          const botId = typeof bot?.id === 'string' && bot.id !== '' ? bot.id : key
          if (threadOfPart(bot, sessionId)?.thread === 'task' || rt.chatOf?.(botId) === sessionId) add(botId)
        }
      }
      const rooms = rt.state?.rooms
      if (rooms && typeof rooms === 'object') {
        for (const room of Object.values(rooms)) {
          for (const [botId, sid] of Object.entries(room?.sessions ?? {})) {
            if (sid === sessionId) add(botId)
          }
          for (const [botId, segments] of Object.entries(room?.segments ?? {})) {
            if (Array.isArray(segments) && segments.some(segment => segment?.sessionId === sessionId)) add(botId)
          }
        }
      }
    }
    return owners
  }

  const collectUnreadNotesForSession = (coordDb, sessionId, { hintWorkId } = {}) => {
    if (!coordDb || coordDb.isClosed() || typeof sessionId !== 'string' || sessionId === '') return []
    if (findRetiredForegroundBot(sessionId) !== undefined) return []
    const noteWorks = []
    const seenWorkIds = new Set()
    const addNoteWork = (w) => {
      if (!w || seenWorkIds.has(w.workId)) return
      let scopedOnly = false
      if (w.kind === 'foreground') {
        if (typeof rt.chatOf === 'function' && rt.chatOf(w.botId) !== sessionId) {
          // Retired foreground segments stay excluded; non-foreground Bot sessions
          // still read notes parked in `fg:<botId>` with `targetSessionId === sessionId`.
          if (threadOfPart(rt.botOf?.(w.botId), sessionId)?.thread === 'current') return
          scopedOnly = true
        }
      } else {
        if (isRetiredForegroundSessionForBot(w.botId, sessionId)) return
        if (typeof w.sessionId === 'string' && w.sessionId !== '' && w.sessionId !== sessionId) return
      }
      seenWorkIds.add(w.workId)
      noteWorks.push({ work: w, scopedOnly })
    }
    const unreadSessionWorks = typeof coordDb.listWorksWithUnreadNotesBySessionId === 'function'
      ? coordDb.listWorksWithUnreadNotesBySessionId(sessionId, { limit: 200 })
      : []
    const sessionWork = coordDb.getWorkBySessionId(sessionId) ?? unreadSessionWorks[0]
    const hintWork = typeof hintWorkId === 'string' && hintWorkId !== '' ? coordDb.getWork(hintWorkId) : undefined
    for (const botId of ownerBotIdsForSession(coordDb, sessionId, { hintWork, sessionWork })) {
      addNoteWork(coordDb.getForegroundWork(botId))
    }
    for (const w of unreadSessionWorks) addNoteWork(w)
    addNoteWork(sessionWork)
    if (hintWork !== undefined && hintWork.kind !== 'foreground' && !seenWorkIds.has(hintWork.workId)) {
      addNoteWork(hintWork)
    }
    if (noteWorks.length === 0) return []
    const unreadNotes = []
    for (const { work: w, scopedOnly } of noteWorks) {
      const listOpts = scopedOnly
        ? { unreadOnly: true, kind: 'note', targetSessionId: sessionId }
        : { unreadOnly: true, kind: 'note', noteGeneration: foregroundNoteGeneration(w), forSessionId: sessionId }
      for (const m of coordDb.listInbox(w.workId, listOpts)) {
        if (m.kind !== 'note' || m.archived === true) continue
        if (scopedOnly) {
          if (scopedNoteTarget(m) === sessionId) unreadNotes.push({ work: w, workId: w.workId, note: m })
        } else if (currentNote(w, m) && noteTargetsSession(m, sessionId)) {
          unreadNotes.push({ work: w, workId: w.workId, note: m })
        }
      }
    }
    return unreadNotes
  }

  const isNoteMessageSource = src => Boolean(
    src && typeof src === 'object'
    && (src.silent === true || src.role === 'note' || Number.isInteger(src.coordNoteSeq)),
  )

  const collectUnreadNotesForSessionByKey = (coordDb, sessionId, { idempotencyKey, exchangeId } = {}) => {
    if (!coordDb || coordDb.isClosed() || typeof sessionId !== 'string' || sessionId === '') return []
    if (findRetiredForegroundBot(sessionId) !== undefined) return []
    const hasIdem = typeof idempotencyKey === 'string' && idempotencyKey !== ''
    const hasEx = typeof exchangeId === 'string' && exchangeId !== ''
    if (!hasIdem && !hasEx) return []
    const fgWorkIds = new Set()
    const sessionWork = coordDb.getWorkBySessionId(sessionId)
    for (const botId of ownerBotIdsForSession(coordDb, sessionId, { sessionWork })) {
      const fgWork = coordDb.getForegroundWork(botId)
      if (fgWork !== undefined) fgWorkIds.add(fgWork.workId)
    }
    const candidates = []
    const seen = new Set()
    const addRow = (note) => {
      if (!note || note.kind !== 'note' || note.readAt !== null || note.archived === true) return
      const rowKey = `${note.workId}:${note.seq}`
      if (seen.has(rowKey)) return
      seen.add(rowKey)
      const work = coordDb.getWork(note.workId)
      if (work === undefined || !currentNote(work, note) || !noteBelongsToSession(work, note, sessionId)) return
      if (work.kind !== 'foreground' && typeof work.sessionId === 'string' && work.sessionId !== '' && work.sessionId !== sessionId) return
      candidates.push({ work, workId: work.workId, note })
    }
    if (typeof coordDb.findUnreadNotesByKey === 'function') {
      for (const note of coordDb.findUnreadNotesByKey({ sessionId, idempotencyKey, exchangeId })) addRow(note)
      for (const fgWorkId of fgWorkIds) {
        for (const note of coordDb.findUnreadNotesByKey({ workId: fgWorkId, idempotencyKey, exchangeId })) addRow(note)
      }
    }
    return candidates
  }

  const sourceMatchesStoredNote = (src, workId, note, key, exchangeId, keyOpts) => {
    if (!src || typeof src !== 'object') return false
    const noteSk = noteSeqKey(workId, note?.seq)
    const srcSk = noteSeqKey(src.coordWorkId, src.coordNoteSeq)
    if (noteSk !== undefined && srcSk !== undefined && noteSk === srcSk) return true
    const srcKey = sourceExplicitKey(src, keyOpts)
    const strongNoteKey = noteStrongKey(note) ?? (note === undefined && typeof key === 'string' && key !== '' ? key : undefined)
    if (srcKey !== undefined) {
      return strongNoteKey !== undefined && srcKey === strongNoteKey
    }
    // If the event carries an exact row coordinate `(coordWorkId, coordNoteSeq)` for a
    // different row without an explicit `idempotencyKey`, never fall back to `exchangeId`.
    if (srcSk !== undefined) return false
    const srcEx = typeof src.exchangeId === 'string' && src.exchangeId !== '' ? src.exchangeId : undefined
    const noteEx = typeof exchangeId === 'string' && exchangeId !== ''
      ? exchangeId
      : (typeof note?.payload?.exchangeId === 'string' && note.payload.exchangeId !== '' ? note.payload.exchangeId : undefined)
    return srcEx !== undefined && noteEx !== undefined && srcEx === noteEx
  }

  // Incremental per-session cursor cache for `collectAlreadyPresentNoteIdentities`:
  // avoids O(N) synchronous event-log scans on every `agent/pre-step`, `dispatchNote`,
  // and `appendStoredNotesToAgent` call on long sessions. Automatically resets on new
  // session objects (part rollover/reload), event truncation/reset, `snapshotEvents`
  // replacement, or explicit session release/archive.
  const sessionNoteEventCache = new WeakMap()
  const sessionNoteCacheById = new Map()
  const invalidateSessionNoteEventCache = (sessionOrId) => {
    if (typeof sessionOrId === 'string' && sessionOrId !== '') {
      const ref = sessionNoteCacheById.get(sessionOrId)
      sessionNoteCacheById.delete(sessionOrId)
      const cachedSession = ref?.deref()
      if (cachedSession !== undefined) sessionNoteEventCache.delete(cachedSession)
    } else if (sessionOrId !== null && typeof sessionOrId === 'object') {
      sessionNoteEventCache.delete(sessionOrId)
    }
  }
  // Per-session runtime state lifetime boundary on `rt.onSessionReleased`:
  // - Volatile session-instance cache (`sessionNoteEventCache` / `sessionNoteCacheById`)
  //   always invalidates on release (including `idle-unload`, which disposes the live
  //   Session instance).
  // - Recoverable `idle-unload` MUST preserve live/recoverable coordination ownership and
  //   turn evidence (`activeClaims`, `activeWorkClaims`, `heldAdoptions`,
  //   `heldAdoptionRetryTimers`, `adoptionRecoveryClaims`, `adoptionActivationRetryAttempts`,
  //   `turnDeliveryEvidence`, `turnObservedUserMessages`, `latestObservedTurn`,
  //   `fallbackYieldedSessions`, `recentFallbackYieldTurns`, `pendingFallbackNoteAcks`,
  //   `preStepAcceptedContinuations`) because the session can reload or finish recovery.
  // - Permanent releases (`reason !== 'idle-unload'`: archived, part-switched, group-new-part,
  //   task-archived/pruned, bot/room/agent deleted, released) always invalidate the note
  //   cache, bump the session release generation (fencing in-flight dispatches, adoptions,
  //   and retry timers), and clear held adoptions / timers / auxiliary maps without
  //   disturbing claims already moved to another session or work-scoped / self-cleaning
  //   in-flight maps (`inFlightColdObservations`, `adoptionChains`,
  //   `pendingContinuationFlushes`, `pendingCommittedNoteFlushes`).
  // - If a permanently released session still has a live DSH `Agent` executing a committed
  //   turn or holding an admitted/queued turn (for example, external
  //   `workspace/session-archived`, which does not dispose live Agents), immediately clear
  //   unrelated claims and scheduling state (note cache, held adoptions, retry timers) while
  //   deferring cleanup of that retained turn's ownership claim
  //   (`activeClaims`/`activeWorkClaims`), open `turnDeliveryEvidence`, and live-turn
  //   auxiliary maps (`fallbackYieldedSessions`, `recentFallbackYieldTurns`,
  //   `pendingFallbackNoteAcks`, `turnObservedUserMessages`, `latestObservedTurn`,
  //   `preStepAcceptedContinuations`) until the retained turn terminates
  //   (`notifyTurnLifecycle`), is aborted (`abortWorkExecution`), or its `Agent` disposes
  //   (`agent/disposed`), so live turn settlement and `abortWorkExecution` preserve full
  //   semantics and cancellation authority without leaving a zombie runaway Agent.
  function clearSessionClaims(sessionId, { keepClaim } = {}) {
    const activeClaim = activeClaims.get(sessionId)
    if (activeClaim !== undefined && activeClaim !== keepClaim) {
      activeClaims.delete(sessionId)
      if (activeWorkClaims.get(activeClaim.workId) === sessionId) {
        activeWorkClaims.delete(activeClaim.workId)
      }
    }
    const keepWorkId = keepClaim?.workId
    for (const [workId, mappedSid] of activeWorkClaims.entries()) {
      if (mappedSid === sessionId && workId !== keepWorkId) {
        activeWorkClaims.delete(workId)
      }
    }
  }

  function clearSessionSchedulingState(sessionId) {
    invalidateSessionNoteEventCache(sessionId)
    const heldTimer = heldAdoptionRetryTimers.get(sessionId)
    if (heldTimer !== undefined) {
      clearTimeout(heldTimer)
      heldAdoptionRetryTimers.delete(sessionId)
    }
    const heldByWork = heldAdoptions.get(sessionId)
    const evictedHeld = heldByWork !== undefined ? [...heldByWork.values()] : []
    heldAdoptions.delete(sessionId)
    if (heldByWork !== undefined) {
      for (const workId of heldByWork.keys()) {
        const owner = adoptionRecoveryClaims.get(workId)
        if (owner === undefined || owner.sessionId === sessionId) {
          adoptionRecoveryClaims.delete(workId)
          adoptionActivationRetryAttempts.delete(workId)
        }
      }
      heldByWork.clear()
    }
    for (const [workId, owner] of adoptionRecoveryClaims.entries()) {
      if (owner?.sessionId === sessionId) {
        adoptionRecoveryClaims.delete(workId)
        adoptionActivationRetryAttempts.delete(workId)
      }
    }
    return evictedHeld
  }

  function clearSessionLiveTurnAuxiliaryState(
    sessionId,
    { preserveRecentFallbackYield = false, preserveLatestObservedTurn = false } = {},
  ) {
    fallbackYieldedSessions.delete(sessionId)
    if (!preserveRecentFallbackYield) recentFallbackYieldTurns.delete(sessionId)
    pendingFallbackNoteAcks.delete(sessionId)
    turnObservedUserMessages.delete(sessionId)
    if (!preserveLatestObservedTurn) latestObservedTurn.delete(sessionId)
    clearPreStepAcceptedContinuations(sessionId)
  }

  function cancelPendingReleaseReconciles(sessionId) {
    const tokens = pendingReleaseReconciles.get(sessionId)
    if (tokens === undefined) return
    for (const token of tokens) {
      token.cancelled = true
      if (token.timer !== undefined) {
        clearTimeout(token.timer)
        token.timer = undefined
      }
      if (token.deferredSweepToken !== undefined) {
        const sweeps = pendingDeferredEvictionSweeps.get(sessionId)
        if (sweeps !== undefined) {
          sweeps.delete(token.deferredSweepToken)
          if (sweeps.size === 0) pendingDeferredEvictionSweeps.delete(sessionId)
        }
      }
    }
    pendingReleaseReconciles.delete(sessionId)
  }

  function isWorkInPendingReleaseReconcile(workId, sessionIds) {
    if (typeof workId !== 'string' || workId === '' || pendingReleaseReconciles.size === 0) return false
    for (const sid of sessionIds) {
      const tokens = pendingReleaseReconciles.get(sid)
      if (tokens === undefined) continue
      for (const tok of tokens) {
        if (!tok.cancelled && tok.workIds?.has(workId)) return true
      }
    }
    return false
  }

  function retainDeferredWorkOnLiveAgent(sessionId, work, deliveryStatus, {
    releaseReason = 'released',
    claimRecord,
    provenRunning = false,
    allowUnrelatedEndReconcile = false,
    parkedInLiveInbox = false,
  } = {}) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '' || !work || typeof work.workId !== 'string' || work.workId === '') {
      return false
    }
    const existingClaim = activeClaims.get(sessionId)
    const sameClaim = existingClaim !== undefined
      && existingClaim.workId === work.workId
      && existingClaim.claimToken === work.claimToken
      && existingClaim.deliveryKey === work.activeDeliveryKey

    if (sameClaim) {
      existingClaim.admitted = true
      existingClaim.preWakeAdoption = false
      if (provenRunning) {
        delete existingClaim.reconcileOnUnrelatedTurnEnd
      } else if (allowUnrelatedEndReconcile) {
        existingClaim.reconcileOnUnrelatedTurnEnd = {
          work: { ...work },
          deliveryStatus,
          releaseReason,
          parkedInLiveInbox,
        }
      }
      recordDeferredReleaseSession(sessionId, releaseReason)
      if (provenRunning && deliveryStatus?.status === 'running') {
        seedAdoptedLiveTurnEvidence(sessionId, work.activeDeliveryKey, deliveryStatus, work.activeTurn)
      }
      return true
    }

    const otherDirectTurnActive = hasOpenDirectTurnEvidenceOnLiveAgent(sessionId, undefined, { ignoreDeliveryKey: work.activeDeliveryKey })
    if (existingClaim !== undefined || otherDirectTurnActive) {
      // Another active claim or direct/group-dispatch turn owns this live Agent; never
      // overwrite `activeClaims` (which would strip cancel authority from that turn).
      // Queue this work back into `deferredEvictedHeldAdoptions` so it re-evaluates as
      // soon as the owning turn finishes and deferred release finalizes.
      let byWork = deferredEvictedHeldAdoptions.get(sessionId)
      if (byWork === undefined) deferredEvictedHeldAdoptions.set(sessionId, byWork = new Map())
      byWork.set(work.workId, {
        work: { ...work },
        deliveryStatus,
        releaseReason,
        parkedInLiveInbox,
      })
      recordDeferredReleaseSession(sessionId, releaseReason)
      return true
    }

    const restored = (claimRecord !== undefined
      && claimRecord.workId === work.workId
      && claimRecord.claimToken === work.claimToken
      && claimRecord.deliveryKey === work.activeDeliveryKey)
      ? claimRecord
      : claimFromWork(work)
    restored.admitted = true
    restored.preWakeAdoption = false
    if (provenRunning) {
      delete restored.reconcileOnUnrelatedTurnEnd
    } else if (allowUnrelatedEndReconcile) {
      restored.reconcileOnUnrelatedTurnEnd = {
        work: { ...work },
        deliveryStatus,
        releaseReason,
        parkedInLiveInbox,
      }
    }
    activeClaims.set(sessionId, restored)
    activeWorkClaims.set(work.workId, sessionId)
    recordDeferredReleaseSession(sessionId, releaseReason)
    if (provenRunning && deliveryStatus?.status === 'running') {
      seedAdoptedLiveTurnEvidence(sessionId, work.activeDeliveryKey, deliveryStatus, work.activeTurn)
    }
    return true
  }

  function scheduleReleasedHeldAdoptionReconciliation(sessionId, evictedEntries, { attempt = 0, deferredSweepToken, releaseReason } = {}) {
    if (disposed || !Array.isArray(evictedEntries) || evictedEntries.length === 0) {
      if (deferredSweepToken !== undefined) {
        const sweeps = pendingDeferredEvictionSweeps.get(sessionId)
        if (sweeps !== undefined) {
          sweeps.delete(deferredSweepToken)
          if (sweeps.size === 0) pendingDeferredEvictionSweeps.delete(sessionId)
        }
      }
      return
    }
    const dispatchLease = rt.teamWriteLease?.()
    const token = {
      cancelled: false,
      timer: undefined,
      deferredSweepToken,
      workIds: new Set(evictedEntries.map(e => e?.work?.workId).filter(Boolean)),
    }
    let handedOffSweepToken = false
    const requeuedWorkIds = []
    let tokens = pendingReleaseReconciles.get(sessionId)
    if (tokens === undefined) pendingReleaseReconciles.set(sessionId, tokens = new Set())
    tokens.add(token)
    const scheduleRemainingOnBusy = (fromIndex) => {
      if (disposed || token.cancelled || fromIndex >= evictedEntries.length) return
      const initialMs = Math.max(10, Number(rt.schedulerRetryInitialMs) || SCHEDULER_RETRY_INITIAL_MS)
      const maxMs = Math.max(initialMs, Number(rt.schedulerRetryMaxMs) || SCHEDULER_RETRY_MAX_MS)
      const delayMs = Math.min(initialMs * (2 ** Math.min(attempt, 5)), maxMs)
      const retryToken = {
        cancelled: false,
        timer: undefined,
        deferredSweepToken,
        workIds: new Set(evictedEntries.slice(fromIndex).map(e => e?.work?.workId).filter(Boolean)),
      }
      handedOffSweepToken = deferredSweepToken !== undefined
      let activeTokens = pendingReleaseReconciles.get(sessionId)
      if (activeTokens === undefined) pendingReleaseReconciles.set(sessionId, activeTokens = new Set())
      activeTokens.add(retryToken)
      retryToken.timer = setTimeout(() => {
        retryToken.timer = undefined
        const cur = pendingReleaseReconciles.get(sessionId)
        if (cur !== undefined) {
          cur.delete(retryToken)
          if (cur.size === 0) pendingReleaseReconciles.delete(sessionId)
        }
        if (!disposed && !retryToken.cancelled) {
          scheduleReleasedHeldAdoptionReconciliation(sessionId, evictedEntries.slice(fromIndex), {
            attempt: attempt + 1,
            deferredSweepToken,
            releaseReason,
          })
        } else if (deferredSweepToken !== undefined) {
          const sweeps = pendingDeferredEvictionSweeps.get(sessionId)
          if (sweeps !== undefined) {
            sweeps.delete(deferredSweepToken)
            if (sweeps.size === 0) pendingDeferredEvictionSweeps.delete(sessionId)
          }
        }
      }, delayMs)
      retryToken.timer.unref?.()
    }
    queueMicrotask(() => {
      void (async () => {
        try {
          if (disposed || token.cancelled || rt.readOnly?.() !== undefined) return
          let coordDb
          try {
            coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
          } catch (error) {
            if (isWriteLeaseLossError(error)) return
            if (isSqliteBusyError(error)) {
              scheduleRemainingOnBusy(0)
              return
            }
            warnPersistenceError(rt, `reconciling released held adoptions for ${sessionId}`, error, { disposed })
            return
          }
          if (!hasDispatchLease(coordDb, dispatchLease)) return

          const stillBoundToSession = (row) => {
            if (!row) return false
            if (typeof row.sessionId === 'string' && row.sessionId !== '' && row.sessionId !== sessionId) return false
            const resolvedSid = row.logicalAddress ? rt.resolveLogicalSession?.(row.logicalAddress) : undefined
            return typeof resolvedSid !== 'string' || resolvedSid === '' || resolvedSid === sessionId
          }

          const matchesEvictedRow = (row, heldWork) => (
            row !== undefined
            && row.status === 'running'
            && row.claimToken === heldWork.claimToken
            && row.activeDeliveryKey === heldWork.activeDeliveryKey
            && stillBoundToSession(row)
          )

          const classifyD2 = (status) => {
            const dead = status !== undefined && (
              (status.status === 'not_found' && status.truncated !== true)
              || ((status.status === 'aborted' || status.status === 'failed') && status.consumed === false)
            )
            const terminal = status !== undefined && !dead
              && (status.status === 'completed' || status.status === 'aborted' || status.status === 'failed')
            return { dead, terminal }
          }

          const resolvePauseReleaseReason = (entry, archiveRelease) => {
            const raw = entry?.releaseReason ?? releaseReason
            if (archiveRelease && (raw === undefined || raw === 'released')) {
              const deferredReason = deferredReleaseSessions.get(sessionId)
              return (deferredReason === 'archived' || deferredReason === 'task-archived') ? deferredReason : 'archived'
            }
            return raw ?? (archiveRelease ? 'archived' : 'released')
          }

          const reconcileEvictedWithD2 = async (workId, heldWork, currentWork, d2Status, entry) => {
            const { dead: d2Dead } = classifyD2(d2Status)
            const effectiveReason = entry?.releaseReason ?? releaseReason
            const archiveRelease = !isPermanentNonArchiveReason(effectiveReason) && (
              isSessionKnownArchived(sessionId)
              || effectiveReason === 'archived'
              || effectiveReason === 'task-archived'
            )
            if (d2Dead && (archiveRelease || entry?.flushFailed === true || entry?.removeFailed === true)) {
              const pauseReleaseReason = resolvePauseReleaseReason(entry, archiveRelease)
              let paused
              try {
                paused = coordDb.transaction(() => {
                  if (token.cancelled || pendingAttachWorks.has(workId)) return undefined
                  const latest = coordDb.getWork(workId)
                  if (!matchesEvictedRow(latest, heldWork)) return undefined
                  return coordDb.pauseWork(workId, {
                    status: 'needs_verification',
                    reason: 'session_released_while_held',
                    detail: {
                      sessionId,
                      deliveryKey: heldWork.activeDeliveryKey,
                      releaseReason: pauseReleaseReason,
                      deliveryStatus: d2Status?.status ?? 'not_found',
                      ...(entry?.inboxRemoved === true ? { inboxRemoved: true } : {}),
                      ...(entry?.flushFailed === true ? { flushFailed: true } : {}),
                      ...(entry?.removeFailed === true ? { removeFailed: true } : {}),
                    },
                  })
                })
              } catch (error) {
                if (isWriteLeaseLossError(error) || isStopped(coordDb)) return 'stopped'
                if (isSqliteBusyError(error)) return 'busy'
                warnPersistenceError(rt, `pausing evicted held work ${workId} on archived ${sessionId}`, error, { disposed })
                return 'handled'
              }
              if (paused !== undefined) {
                if (paused.wokenParents?.length > 0) kickSchedulerSafe()
                if (entry?.unarchivedAfterRelease === true
                  && !isSessionKnownArchived(sessionId)
                  && isUnarchivableReleaseReason(effectiveReason)
                  && (entry?.flushFailed === true || entry?.removeFailed === true)) {
                  scheduleUnarchivedHeldRetry(sessionId, workId)
                }
              }
              return 'handled'
            }
            if (typeof coordDb.reconcileDeliveryStatus !== 'function') return 'unsupported'
            let res
            try {
              res = await reconcileWorkWithD2Status({
                coordDb,
                dispatchLease,
                workId,
                workSnapshot: currentWork ?? heldWork,
                expectedClaimToken: heldWork.claimToken,
                expectedDeliveryKey: heldWork.activeDeliveryKey,
                sessionId,
                status: d2Status,
                isCancelled: () => token.cancelled,
                checkInFlightAfterStage: () => (
                  isWorkDispatching(workId)
                  || activeWorkClaims.has(workId)
                  || adoptionRecoveryProtects(workId, coordDb)
                  || pendingAttachWorks.has(workId)
                  || stoppingWorkIds.has(workId)
                ),
                validateInTransaction: (db) => {
                  if (token.cancelled || pendingAttachWorks.has(workId)) return { ok: false, result: { action: 'stale_snapshot' } }
                  const latest = db.getWork(workId)
                  if (!matchesEvictedRow(latest, heldWork)) return { ok: false, result: { action: 'stale_snapshot' } }
                  return { ok: true, work: latest }
                },
              })
            } catch (error) {
              if (isWriteLeaseLossError(error) || isStopped(coordDb)) return 'stopped'
              if (isSqliteBusyError(error)) return 'busy'
              warnPersistenceError(rt, `reconciling evicted held work ${workId} on ${sessionId}`, error, { disposed })
              return 'handled'
            }
            const reconciled = res?.reconciled
            if (!reconciled || reconciled.action === 'stale_snapshot' || res?.aborted !== undefined) return 'handled'
            if (reconciled.settled && (reconciled.action === 'settled' || reconciled.action === 'failed' || reconciled.action === 'stopped')) {
              emitWorkSettled({ outcome: reconciled.action === 'settled' ? 'done' : reconciled.action, ...reconciled })
              kickSchedulerSafe()
            } else if ((reconciled.action === 'requeue' || reconciled.work?.status === 'queued') && !archiveRelease) {
              if (deferredSweepToken !== undefined) requeuedWorkIds.push(workId)
              else kickSchedulerSafe({ workId })
            } else if (reconciled.action === 'needs_verification') {
              kickSchedulerSafe()
            } else if (reconciled.action === 'yielded') {
              if (hasPendingOtherContinuation(reconciled.work ?? res?.work ?? heldWork, heldWork.activeDeliveryKey)) {
                scanPendingDirectContinuationsSafe()
              }
            }
            return 'handled'
          }

          for (let entryIndex = 0; entryIndex < evictedEntries.length; entryIndex += 1) {
            const entry = evictedEntries[entryIndex]
            if (disposed || token.cancelled || !hasDispatchLease(coordDb, dispatchLease)) return
            const heldWork = entry?.work
            if (!heldWork || typeof heldWork.workId !== 'string' || heldWork.workId === '') continue
            const workId = heldWork.workId
            if (isWorkDispatching(workId) || activeWorkClaims.has(workId) || adoptionRecoveryProtects(workId, coordDb) || pendingAttachWorks.has(workId) || stoppingWorkIds.has(workId)) continue

            let current
            try {
              current = coordDb.getWork(workId)
            } catch (error) {
              if (isWriteLeaseLossError(error)) return
              if (isSqliteBusyError(error)) {
                scheduleRemainingOnBusy(entryIndex)
                return
              }
              warnPersistenceError(rt, `reading evicted held work ${workId} on ${sessionId}`, error, { disposed })
              continue
            }
            if (!matchesEvictedRow(current, heldWork)) continue

            let liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
            const wasParkedInLiveInbox = entry.parkedInLiveInbox === true
              || isDeliveryQueuedInLiveInbox(sessionId, claimFromWork(current), liveAgent)
            if (liveAgent !== undefined
              && (hasOpenTurnDeliveryEvidence(sessionId, current.activeDeliveryKey)
                || hasOpenClaimedInboxEvidence(sessionId, current.activeDeliveryKey))) {
              retainDeferredWorkOnLiveAgent(sessionId, current, entry.deliveryStatus, {
                releaseReason: entry.releaseReason ?? 'released',
                provenRunning: true,
              })
              continue
            }

            let d2Status
            if (hasDeliveryStatusBackend(sessionId)) {
              try {
                d2Status = await queryDeliveryStatusCancellable(sessionId, { idempotencyKey: current.activeDeliveryKey }, activationTimeoutMs())
              } catch {
                d2Status = undefined
              }
              if (disposed || token.cancelled || !hasDispatchLease(coordDb, dispatchLease)) return
              if (isWorkDispatching(workId) || activeWorkClaims.has(workId) || adoptionRecoveryProtects(workId, coordDb) || pendingAttachWorks.has(workId) || stoppingWorkIds.has(workId)) continue
            }

            const { dead: d2Dead, terminal: d2Terminal } = classifyD2(d2Status)
            if (d2Dead || d2Terminal) {
              const recStatus = await reconcileEvictedWithD2(workId, heldWork, current, d2Status, entry)
              if (recStatus === 'stopped') return
              if (recStatus === 'busy') {
                scheduleRemainingOnBusy(entryIndex)
                return
              }
              continue
            }

            try {
              current = coordDb.getWork(workId)
            } catch (error) {
              if (isWriteLeaseLossError(error)) return
              if (isSqliteBusyError(error)) {
                scheduleRemainingOnBusy(entryIndex)
                return
              }
              warnPersistenceError(rt, `re-reading evicted held work ${workId} on ${sessionId}`, error, { disposed })
              continue
            }
            if (!matchesEvictedRow(current, heldWork)) continue

            liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
            if (d2Status?.status === 'running' && liveAgent !== undefined) {
              retainDeferredWorkOnLiveAgent(sessionId, current, d2Status, {
                releaseReason: entry.releaseReason ?? 'released',
                provenRunning: true,
              })
              continue
            }

            let inboxRemoved = entry.inboxRemoved === true
            let flushFailed = entry.flushFailed === true
            let removeFailed = entry.removeFailed === true
            if (liveAgent !== undefined) {
              const inboxRes = await removeAndFlushParkedInboxDelivery(sessionId, liveAgent, current.activeDeliveryKey, {
                claim: claimFromWork(current),
                isStillValid: () => !token.cancelled,
                logContext: `flushing removed parked inbox entry for evicted held work ${workId}`,
                flushPendingIfMissing: flushFailed,
              })
              if (disposed || token.cancelled || !hasDispatchLease(coordDb, dispatchLease)) return
              if (isWorkDispatching(workId) || activeWorkClaims.has(workId) || adoptionRecoveryProtects(workId, coordDb) || pendingAttachWorks.has(workId) || stoppingWorkIds.has(workId)) continue

              try {
                current = coordDb.getWork(workId)
              } catch (error) {
                if (isWriteLeaseLossError(error)) return
                if (isSqliteBusyError(error)) {
                  scheduleRemainingOnBusy(entryIndex)
                  return
                }
                warnPersistenceError(rt, `re-reading evicted held work ${workId} after inbox sweep on ${sessionId}`, error, { disposed })
                continue
              }
              if (!matchesEvictedRow(current, heldWork)) continue

              if (inboxRes.status === 'removed_and_flushed') {
                inboxRemoved = true
                flushFailed = false
                removeFailed = false
              } else if (inboxRes.status === 'flush_failed') {
                // Entry was already removed from memory and marked dirty in `unflushedRemovedInboxKeys`;
                // do not attach a phantom active claim — pause with `flushFailed: true` so unarchive flushes first.
                flushFailed = true
                inboxRemoved = false
              } else if (inboxRes.status === 'remove_failed') {
                liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
                const liveTurnActive = liveAgent !== undefined
                  && (liveAgent.status === 'running' || rt.live?.get?.(sessionId)?.turn !== undefined || latestObservedTurn.get(sessionId)?.active === true)
                if (liveTurnActive) {
                  retainDeferredWorkOnLiveAgent(sessionId, current, d2Status ?? entry.deliveryStatus, {
                    releaseReason: entry.releaseReason ?? 'released',
                    provenRunning: false,
                    allowUnrelatedEndReconcile: false,
                    parkedInLiveInbox: true,
                  })
                  continue
                }
                // Idle Agent with no active turn will not drain this inbox item on an archived session;
                // pause without inserting a phantom claim that would wedge `anyCandidateSessionActive`.
                removeFailed = true
              } else {
                if (inboxRes.flushedPending === true) {
                  inboxRemoved = true
                  flushFailed = false
                }
                liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
                const liveTurnActive = liveAgent !== undefined
                  && (liveAgent.status === 'running' || rt.live?.get?.(sessionId)?.turn !== undefined)
                if (hasDeliveryStatusBackend(sessionId) && d2Status?.status === 'queued' && liveTurnActive) {
                  let d2Recheck
                  try {
                    d2Recheck = await queryDeliveryStatusCancellable(sessionId, { idempotencyKey: current.activeDeliveryKey }, activationTimeoutMs())
                  } catch {
                    d2Recheck = undefined
                  }
                  if (disposed || token.cancelled || !hasDispatchLease(coordDb, dispatchLease)) return
                  if (isWorkDispatching(workId) || activeWorkClaims.has(workId) || adoptionRecoveryProtects(workId, coordDb) || pendingAttachWorks.has(workId) || stoppingWorkIds.has(workId)) continue
                  if (d2Recheck !== undefined) d2Status = d2Recheck
                  const rechecked = classifyD2(d2Status)
                  if (rechecked.dead || rechecked.terminal) {
                    const updatedEntry = { ...entry, inboxRemoved, flushFailed, removeFailed }
                    const recStatus = await reconcileEvictedWithD2(workId, heldWork, current, d2Status, updatedEntry)
                    if (recStatus === 'stopped') return
                    if (recStatus === 'busy') {
                      scheduleRemainingOnBusy(entryIndex)
                      return
                    }
                    continue
                  }
                  try {
                    current = coordDb.getWork(workId)
                  } catch (error) {
                    if (isWriteLeaseLossError(error)) return
                    if (isSqliteBusyError(error)) {
                      scheduleRemainingOnBusy(entryIndex)
                      return
                    }
                    continue
                  }
                  if (!matchesEvictedRow(current, heldWork)) continue
                  liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
                }
                if (isLiveAgentDrainingOrRunningDelivery(sessionId, current.activeDeliveryKey, liveAgent, d2Status, { wasParkedInLiveInbox })) {
                  const provenRunning = hasOpenTurnDeliveryEvidence(sessionId, current.activeDeliveryKey)
                    || hasOpenClaimedInboxEvidence(sessionId, current.activeDeliveryKey)
                    || d2Status?.status === 'running'
                  retainDeferredWorkOnLiveAgent(sessionId, current, d2Status ?? entry.deliveryStatus, {
                    releaseReason: entry.releaseReason ?? 'released',
                    provenRunning,
                    allowUnrelatedEndReconcile: !provenRunning,
                    parkedInLiveInbox: false,
                  })
                  continue
                }
              }
            }

            const effectiveEntryReason = entry?.releaseReason ?? releaseReason
            const archiveRelease = !isPermanentNonArchiveReason(effectiveEntryReason) && (
              isSessionKnownArchived(sessionId)
              || effectiveEntryReason === 'archived'
              || effectiveEntryReason === 'task-archived'
            )
            const pauseReleaseReason = resolvePauseReleaseReason(entry, archiveRelease)
            let paused
            try {
              paused = coordDb.transaction(() => {
                if (token.cancelled || pendingAttachWorks.has(workId)) return undefined
                const latest = coordDb.getWork(workId)
                if (!matchesEvictedRow(latest, heldWork)) return undefined
                return coordDb.pauseWork(workId, {
                  status: 'needs_verification',
                  reason: 'session_released_while_held',
                  detail: {
                    sessionId,
                    deliveryKey: heldWork.activeDeliveryKey,
                    releaseReason: pauseReleaseReason,
                    deliveryStatus: d2Status?.status ?? entry.deliveryStatus?.status ?? 'queued',
                    ...(inboxRemoved ? { inboxRemoved: true } : {}),
                    ...(flushFailed ? { flushFailed: true } : {}),
                    ...(removeFailed ? { removeFailed: true } : {}),
                  },
                })
              })
            } catch (error) {
              if (isWriteLeaseLossError(error) || isStopped(coordDb)) return
              if (isSqliteBusyError(error)) {
                scheduleRemainingOnBusy(entryIndex)
                return
              }
              warnPersistenceError(rt, `pausing evicted held work ${workId} on ${sessionId}`, error, { disposed })
              continue
            }
            if (paused !== undefined) {
              if (paused.wokenParents?.length > 0) kickSchedulerSafe()
              if (entry?.unarchivedAfterRelease === true
                && !isSessionKnownArchived(sessionId)
                && isUnarchivableReleaseReason(pauseReleaseReason)
                && (flushFailed || removeFailed)) {
                scheduleUnarchivedHeldRetry(sessionId, workId)
              }
            }
          }
        } finally {
          const activeTokens = pendingReleaseReconciles.get(sessionId)
          if (activeTokens !== undefined) {
            activeTokens.delete(token)
            if (activeTokens.size === 0) pendingReleaseReconciles.delete(sessionId)
          }
          if (deferredSweepToken !== undefined && !handedOffSweepToken) {
            const sweeps = pendingDeferredEvictionSweeps.get(sessionId)
            if (sweeps !== undefined) {
              sweeps.delete(deferredSweepToken)
              if (sweeps.size === 0) pendingDeferredEvictionSweeps.delete(sessionId)
            }
            if (!disposed && !token.cancelled && deferredReleaseSessions.has(sessionId)) {
              maybeFinalizeDeferredSessionRelease(sessionId, { releaseReason })
            }
          }
          if (!disposed && !token.cancelled && requeuedWorkIds.length > 0 && !isSessionKnownArchived(sessionId)) {
            for (const wid of requeuedWorkIds) kickSchedulerSafe({ workId: wid })
          }
        }
      })().catch((error) => {
        if (!disposed && !isWriteLeaseLossError(error) && !isSqliteBusyError(error)) {
          warnPersistenceError(rt, `reconciling released held adoptions for ${sessionId}`, error, { disposed })
        }
      })
    })
  }

  const hasPendingTurnVerificationForSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    for (const entry of pendingTurnVerifications.values()) {
      if (entry?.sessionId === sessionId) return true
    }
    return false
  }

  function enqueueDeferredEvictedClaim(sessionId, claim, {
    parkedInLiveInbox = false,
    deliveryStatus,
    coordDb: passedDb,
  } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '' || !claim || !deferredReleaseSessions.has(sessionId) || rt.readOnly?.() !== undefined) {
      return false
    }
    let pendingReconcile = claim.reconcileOnUnrelatedTurnEnd
    if (pendingReconcile !== undefined) {
      delete claim.reconcileOnUnrelatedTurnEnd
    } else {
      let fallbackWork
      let readBusy = false
      try {
        const db = passedDb ?? (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb)
        if (!db || db.readonly || db.isClosed?.()) return false
        fallbackWork = db.getWork(claim.workId)
      } catch (readError) {
        if (isSqliteBusyError(readError)) {
          readBusy = true
        } else if (!isWriteLeaseLossError(readError)) {
          warnPersistenceError(rt, `reading retained claim work ${claim.workId} on deferred ${sessionId}`, readError, { disposed })
        }
      }
      if (readBusy) {
        pendingReconcile = {
          work: {
            workId: claim.workId,
            claimToken: claim.claimToken,
            activeDeliveryKey: claim.deliveryKey,
            status: 'running',
            sessionId,
          },
          deliveryStatus: deliveryStatus ?? { status: 'queued' },
          releaseReason: deferredReleaseSessions.get(sessionId) ?? 'released',
          parkedInLiveInbox,
        }
      } else if (fallbackWork !== undefined
        && fallbackWork.status === 'running'
        && fallbackWork.claimToken === claim.claimToken
        && fallbackWork.activeDeliveryKey === claim.deliveryKey) {
        pendingReconcile = {
          work: { ...fallbackWork },
          deliveryStatus: deliveryStatus ?? { status: 'queued' },
          releaseReason: deferredReleaseSessions.get(sessionId) ?? 'released',
          parkedInLiveInbox,
        }
      } else {
        return false
      }
    }
    const releaseReason = pendingReconcile.releaseReason ?? deferredReleaseSessions.get(sessionId) ?? 'released'
    let byWork = deferredEvictedHeldAdoptions.get(sessionId)
    if (byWork === undefined) deferredEvictedHeldAdoptions.set(sessionId, byWork = new Map())
    byWork.set(pendingReconcile.work.workId, {
      ...pendingReconcile,
      deliveryStatus: deliveryStatus ?? pendingReconcile.deliveryStatus ?? { status: 'queued' },
      releaseReason,
      parkedInLiveInbox,
    })
    return true
  }

  function canFinalizeDeferredSessionRelease(sessionId, { endedTurn, ignoreDeliveryKey } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    if (!deferredReleaseSessions.has(sessionId)) return false
    if ((unwindingCancelledSessions.get(sessionId)?.size ?? 0) > 0) return false
    if ((pendingDeferredEvictionSweeps.get(sessionId)?.size ?? 0) > 0) return false
    if ((inFlightPreWakeAdoptions.get(sessionId)?.size ?? 0) > 0) return false
    if (hasPendingTurnVerificationForSession(sessionId)) return false
    if (activeClaims.get(sessionId) !== undefined) return false
    return !hasOpenDirectTurnEvidenceOnLiveAgent(sessionId, endedTurn, { ignoreDeliveryKey })
  }

  function maybeFinalizeDeferredSessionRelease(sessionId, options) {
    if (!canFinalizeDeferredSessionRelease(sessionId, options)) return false
    finalizeDeferredSessionRelease(sessionId, options)
    return true
  }

  function finalizeDeferredSessionRelease(sessionId, {
    releaseReason,
    deferPostTurnCleanup = false,
    forceImmediate = false,
    endedTurn,
    ignoreDeliveryKey,
  } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const recordedReason = deferredReleaseSessions.get(sessionId)
    const effectiveReleaseReason = isPermanentNonArchiveReason(recordedReason) && !isPermanentNonArchiveReason(releaseReason)
      ? recordedReason
      : (releaseReason ?? recordedReason ?? 'released')
    unwindingCancelledSessions.delete(sessionId)
    clearSessionClaims(sessionId)
    const justEvicted = clearSessionSchedulingState(sessionId)
    const deferredEvicted = deferredEvictedHeldAdoptions.get(sessionId)
    deferredEvictedHeldAdoptions.delete(sessionId)

    const liveAgentForEvicted = serviceOf(ctx, 'agents')?.get?.(sessionId)
    const evictedByWork = new Map()
    if (deferredEvicted !== undefined) {
      for (const [workId, entry] of deferredEvicted.entries()) {
        const parkedInLiveInbox = entry.parkedInLiveInbox === true
          || isDeliveryQueuedInLiveInbox(sessionId, {
            workId: entry.work?.workId,
            claimToken: entry.work?.claimToken,
            deliveryKey: entry.work?.activeDeliveryKey,
          }, liveAgentForEvicted)
        const entryReason = isPermanentNonArchiveReason(effectiveReleaseReason) && !isPermanentNonArchiveReason(entry.releaseReason)
          ? effectiveReleaseReason
          : (entry.releaseReason ?? effectiveReleaseReason)
        evictedByWork.set(workId, { ...entry, releaseReason: entryReason, parkedInLiveInbox })
      }
    }
    for (const held of justEvicted) {
      const parkedInLiveInbox = held.parkedInLiveInbox === true
        || isDeliveryQueuedInLiveInbox(sessionId, {
          workId: held.work?.workId,
          claimToken: held.work?.claimToken,
          deliveryKey: held.work?.activeDeliveryKey,
        }, liveAgentForEvicted)
      evictedByWork.set(held.work.workId, { ...held, releaseReason: effectiveReleaseReason, parkedInLiveInbox })
    }
    let liveAgentNeedsEvictionSweep = false
    if (liveAgentForEvicted !== undefined && evictedByWork.size > 0) {
      if (liveAgentForEvicted.status === 'running'
        || rt.live?.get?.(sessionId)?.turn !== undefined
        || latestObservedTurn.get(sessionId)?.active === true) {
        liveAgentNeedsEvictionSweep = true
      } else {
        for (const entry of evictedByWork.values()) {
          if (entry.parkedInLiveInbox === true
            || entry.flushFailed === true
            || hasUnflushedRemovedInboxKey(liveAgentForEvicted, entry.work?.activeDeliveryKey)) {
            liveAgentNeedsEvictionSweep = true
            break
          }
        }
      }
    }
    const holdSiblingsForEvictionSweep = !disposed && !forceImmediate && evictedByWork.size > 0 && liveAgentNeedsEvictionSweep
    if (holdSiblingsForEvictionSweep) {
      // Clear only the just-ended/aborted turn's evidence while keeping any newly claimed
      // or other open turn evidence intact for the async eviction sweep.
      if (Number.isInteger(endedTurn)) clearTurnDeliveryEvidence(sessionId, endedTurn)
      if (typeof ignoreDeliveryKey === 'string' && ignoreDeliveryKey !== '') {
        for (const evidenceMap of [turnDeliveryEvidence, claimedInboxEvidence]) {
          const byTurn = evidenceMap.get(sessionId)
          if (byTurn === undefined) continue
          for (const [turnKey, keys] of byTurn.entries()) {
            if (keys.delete(ignoreDeliveryKey) && keys.size === 0) byTurn.delete(turnKey)
          }
          if (byTurn.size === 0) evidenceMap.delete(sessionId)
        }
      }
      // Keep `deferredReleaseSessions`, `turnDeliveryEvidence`, and `claimedInboxEvidence`
      // active (deferring sibling mount teardown) until the async eviction sweep inspects/
      // removes parked inbox entries on `liveAgent` and confirms none were retained for live execution.
      recordDeferredReleaseSession(sessionId, effectiveReleaseReason)
      const sweepToken = {}
      let sweeps = pendingDeferredEvictionSweeps.get(sessionId)
      if (sweeps === undefined) pendingDeferredEvictionSweeps.set(sessionId, sweeps = new Set())
      sweeps.add(sweepToken)
      scheduleReleasedHeldAdoptionReconciliation(sessionId, [...evictedByWork.values()], {
        deferredSweepToken: sweepToken,
        releaseReason: effectiveReleaseReason,
      })
      return
    }
    const preservedYieldTurn = deferPostTurnCleanup ? recentFallbackYieldTurns.get(sessionId) : undefined
    const preservedObserved = deferPostTurnCleanup ? latestObservedTurn.get(sessionId) : undefined
    const keepObserved = preservedObserved !== undefined && preservedObserved.active === false
    clearSessionLiveTurnAuxiliaryState(sessionId, {
      preserveRecentFallbackYield: preservedYieldTurn !== undefined,
      preserveLatestObservedTurn: keepObserved,
    })
    if (preservedYieldTurn !== undefined || keepObserved) {
      queueMicrotask(() => {
        if (disposed) return
        const currentObserved = latestObservedTurn.get(sessionId)
        const newerTurnStarted = keepObserved
          ? (currentObserved !== undefined && currentObserved !== preservedObserved)
          : (currentObserved !== undefined)
        if (preservedYieldTurn !== undefined
          && !newerTurnStarted
          && recentFallbackYieldTurns.get(sessionId) === preservedYieldTurn) {
          recentFallbackYieldTurns.delete(sessionId)
        }
        if (keepObserved && currentObserved === preservedObserved) {
          latestObservedTurn.delete(sessionId)
        }
      })
    }
    turnDeliveryEvidence.delete(sessionId)
    claimedInboxEvidence.delete(sessionId)
    deferredReleaseSessions.delete(sessionId)
    if (forceImmediate) pendingDeferredEvictionSweeps.delete(sessionId)
    if (evictedByWork.size > 0 && !disposed) {
      scheduleReleasedHeldAdoptionReconciliation(sessionId, [...evictedByWork.values()], {
        releaseReason: effectiveReleaseReason,
      })
    }
    if (!disposed) {
      rt.flushDeferredSessionRelease?.(sessionId, { deferMicrotask: deferPostTurnCleanup, reason: effectiveReleaseReason })
    }
  }

  const releaseSessionState = (sessionId, { agent, reason } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    invalidateSessionNoteEventCache(sessionId)
    if (reason === 'idle-unload') return

    unarchivingSessions.delete(sessionId)
    clearUnarchivedHeldRetriesForSession(sessionId)
    invalidateSessionGeneration(sessionId)
    const liveAgent = agent ?? serviceOf(ctx, 'agents')?.get?.(sessionId)
    const preWakeEntries = inFlightPreWakeAdoptions.get(sessionId)
    if (preWakeEntries !== undefined) {
      const nextPreWakeReason = reason ?? 'released'
      for (const entry of preWakeEntries) {
        entry.released = true
        if (!isPermanentNonArchiveReason(entry.releaseReason) || isPermanentNonArchiveReason(nextPreWakeReason)) {
          entry.releaseReason = nextPreWakeReason
        }
        entry.unarchivedAfterRelease = false
        if (entry.claimRecord !== undefined && isDeliveryQueuedInLiveInbox(sessionId, entry.claimRecord, liveAgent)) {
          entry.parkedInLiveInbox = true
        }
      }
    }

    const liveTurnActive = liveAgent !== undefined
      && (liveAgent.status === 'running' || rt.live?.get?.(sessionId)?.turn !== undefined)
    let retainClaim
    let retainTurnEvidence = false

    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch {
      coordDb = undefined
    }
    const dbReadable = Boolean(coordDb && !coordDb.isClosed?.())

    const activeClaim = activeClaims.get(sessionId)
    let evictedIdleClaim
    if (activeClaim !== undefined) {
      const verifyingSend = activeClaim.verifyingSend === true
      const hasCommittedEvidence = liveAgent !== undefined
        && (hasOpenTurnDeliveryEvidence(sessionId, activeClaim.deliveryKey)
          || hasOpenClaimedInboxEvidence(sessionId, activeClaim.deliveryKey))
      const unwokenPreWake = activeClaim.preWakeAdoption === true && !hasCommittedEvidence
      const parkedForLiveAgent = liveAgent !== undefined
        && activeClaim.admitted === true
        && !unwokenPreWake
        && isDeliveryQueuedInLiveInbox(sessionId, activeClaim, liveAgent)
      const pendingBindForLiveAgent = liveAgent !== undefined
        && activeClaim.pendingDispatchedTurnBind === true
        && !unwokenPreWake
      const queuedForLiveAgent = liveAgent !== undefined && liveTurnActive && (
        activeClaim.pendingDispatchedTurnBind === true
        || parkedForLiveAgent
      )
      if (verifyingSend || (liveTurnActive && !unwokenPreWake) || queuedForLiveAgent || parkedForLiveAgent || pendingBindForLiveAgent) {
        let claimWork
        let claimWorkReadable = false
        if (dbReadable) {
          try {
            claimWork = coordDb.getWork(activeClaim.workId)
            claimWorkReadable = true
          } catch {
            // Fail closed on transient DB read errors so an actively running,
            // admitted/queued, or send-verifying turn retains ownership until resolved.
          }
        }
        const isTerminalWork = claimWorkReadable
          && (claimWork === undefined || ['done', 'failed', 'stopped'].includes(claimWork.status))
        const claimStillRelevant = !isTerminalWork || stoppingWorkIds.has(activeClaim.workId)
        if (claimStillRelevant && (verifyingSend || queuedForLiveAgent || hasCommittedEvidence || (liveTurnActive && activeClaim.admitted === true && !unwokenPreWake))) {
          retainClaim = activeClaim
          retainTurnEvidence = true
        } else if (!isTerminalWork && !stoppingWorkIds.has(activeClaim.workId) && (parkedForLiveAgent || pendingBindForLiveAgent)) {
          evictedIdleClaim = {
            work: claimWork ?? {
              workId: activeClaim.workId,
              claimToken: activeClaim.claimToken,
              activeDeliveryKey: activeClaim.deliveryKey,
              status: 'running',
              sessionId,
            },
            deliveryStatus: { status: 'queued' },
            releaseReason: reason ?? 'released',
            parkedInLiveInbox: parkedForLiveAgent,
          }
        }
      }
    }

    if (evictedIdleClaim !== undefined) {
      let byWork = deferredEvictedHeldAdoptions.get(sessionId)
      if (byWork === undefined) deferredEvictedHeldAdoptions.set(sessionId, byWork = new Map())
      byWork.set(evictedIdleClaim.work.workId, evictedIdleClaim)
    }

    if (liveAgent !== undefined) {
      // Also preserve open `turnDeliveryEvidence` / `claimedInboxEvidence` when a live
      // direct/group-dispatch or durable-only running/stopping work on this session matches an open turn key.
      if (liveTurnActive && !retainTurnEvidence && (turnDeliveryEvidence.has(sessionId) || claimedInboxEvidence.has(sessionId))) {
        if (!dbReadable) {
          // Fail closed when coordDb cannot be opened, consistent with DB-read errors.
          retainTurnEvidence = true
        } else {
          try {
            const worksOnSession = typeof coordDb.listWorksBySessionId === 'function'
              ? coordDb.listWorksBySessionId(sessionId, { activeOnly: true, limit: null })
              : (() => {
                  const single = coordDb.getWorkBySessionId?.(sessionId)
                  return single ? [single] : []
                })()
            for (const w of worksOnSession) {
              if (!w || ['done', 'failed', 'stopped'].includes(w.status)) continue
              if (typeof w.activeDeliveryKey === 'string' && w.activeDeliveryKey !== ''
                && (hasOpenTurnDeliveryEvidence(sessionId, w.activeDeliveryKey)
                  || hasOpenClaimedInboxEvidence(sessionId, w.activeDeliveryKey))) {
                retainTurnEvidence = true
                break
              }
            }
            if (!retainTurnEvidence && stoppingWorkIds.size > 0) {
              for (const stoppingWorkId of stoppingWorkIds.keys()) {
                const w = coordDb.getWork(stoppingWorkId)
                if (w && w.sessionId === sessionId
                  && typeof w.activeDeliveryKey === 'string' && w.activeDeliveryKey !== ''
                  && (hasOpenTurnDeliveryEvidence(sessionId, w.activeDeliveryKey)
                    || hasOpenClaimedInboxEvidence(sessionId, w.activeDeliveryKey))) {
                  retainTurnEvidence = true
                  break
                }
              }
            }
          } catch {
            retainTurnEvidence = true
          }
        }
      }
    }

    const unwindingCancelActive = (unwindingCancelledSessions.get(sessionId)?.size ?? 0) > 0
    const evictionSweepActive = (pendingDeferredEvictionSweeps.get(sessionId)?.size ?? 0) > 0
    const deferredDirectTurnActive = deferredReleaseSessions.has(sessionId)
      && hasOpenDirectTurnEvidenceOnLiveAgent(sessionId)
    const preWakeActive = (preWakeEntries?.size ?? 0) > 0
    const turnVerifyActive = hasPendingTurnVerificationForSession(sessionId)

    if (retainClaim !== undefined || retainTurnEvidence || unwindingCancelActive || evictionSweepActive || deferredDirectTurnActive || preWakeActive || turnVerifyActive) {
      recordDeferredReleaseSession(sessionId, reason ?? 'released')
      const dominantReason = deferredReleaseSessions.get(sessionId) ?? reason ?? 'released'
      // Clear unrelated claims, note cache, held adoptions, and retry timers at once
      // without triggering `retryHeldAdoptions(sessionId)` on the retired session,
      // while preserving live-turn auxiliary maps until the retained turn finalizes.
      clearSessionClaims(sessionId, { keepClaim: retainClaim })
      const evictedHeld = clearSessionSchedulingState(sessionId)
      if (evictedHeld.length > 0) {
        let byWork = deferredEvictedHeldAdoptions.get(sessionId)
        if (byWork === undefined) deferredEvictedHeldAdoptions.set(sessionId, byWork = new Map())
        for (const held of evictedHeld) {
          const parkedInLiveInbox = held.parkedInLiveInbox === true
            || isDeliveryQueuedInLiveInbox(sessionId, {
              workId: held.work?.workId,
              claimToken: held.work?.claimToken,
              deliveryKey: held.work?.activeDeliveryKey,
            }, liveAgent)
          byWork.set(held.work.workId, { ...held, releaseReason: dominantReason, parkedInLiveInbox })
        }
      }
      return
    }

    finalizeDeferredSessionRelease(sessionId, { releaseReason: reason ?? 'released' })
  }

  function reconcilePostEnqueueSessionRelease(sessionId, claimRecord, { work, claimToken, deliveryKey }) {
    if (!deferredReleaseSessions.has(sessionId) && !isSessionKnownArchived(sessionId)) {
      return false
    }
    const liveAgentNow = serviceOf(ctx, 'agents')?.get?.(sessionId)
    const liveTurnRunning = liveAgentNow !== undefined
      && (liveAgentNow.status === 'running' || rt.live?.get?.(sessionId)?.turn !== undefined)
    const hasLiveEvidence = hasOpenTurnDeliveryEvidence(sessionId, deliveryKey)
      || hasOpenClaimedInboxEvidence(sessionId, deliveryKey)
    if (activeClaims.get(sessionId) === claimRecord && !hasLiveEvidence && !liveTurnRunning) {
      const releaseReason = deferredReleaseSessions.get(sessionId)
        ?? (isSessionKnownArchived(sessionId) ? 'archived' : 'released')
      let byWork = deferredEvictedHeldAdoptions.get(sessionId)
      if (byWork === undefined) deferredEvictedHeldAdoptions.set(sessionId, byWork = new Map())
      byWork.set(work.workId, {
        work: { ...work, claimToken, activeDeliveryKey: deliveryKey, status: 'running', sessionId },
        deliveryStatus: { status: 'queued' },
        releaseReason,
        parkedInLiveInbox: isDeliveryQueuedInLiveInbox(sessionId, claimRecord, liveAgentNow),
      })
      recordDeferredReleaseSession(sessionId, releaseReason)
      releaseClaimRecord(sessionId, claimRecord, { deferFinalize: true })
      queueMicrotask(() => {
        if (!disposed && deferredReleaseSessions.has(sessionId)) {
          maybeFinalizeDeferredSessionRelease(sessionId)
        }
      })
      return true
    }
    if (activeClaims.get(sessionId) !== claimRecord && deferredReleaseSessions.has(sessionId)) {
      queueMicrotask(() => {
        if (!disposed && deferredReleaseSessions.has(sessionId)) {
          maybeFinalizeDeferredSessionRelease(sessionId)
        }
      })
    }
    return false
  }

  function clearUnarchivedHeldRetry(workId) {
    const entry = unarchivedHeldRetryState.get(workId)
    if (entry === undefined) return
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    unarchivedHeldRetryState.delete(workId)
  }

  function clearUnarchivedHeldRetriesForSession(sessionId) {
    for (const [workId, entry] of unarchivedHeldRetryState.entries()) {
      if (entry.sessionId === sessionId) {
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        unarchivedHeldRetryState.delete(workId)
      }
    }
  }

  const hasPendingUnarchivedHeldRetries = () => {
    for (const entry of unarchivedHeldRetryState.values()) {
      if (entry.terminal !== true && entry.attempts <= 6) return true
    }
    return false
  }

  function scheduleUnarchivedHeldRetry(sessionId, workId) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '' || typeof workId !== 'string' || workId === '') return
    if (isSessionKnownArchived(sessionId)) {
      clearUnarchivedHeldRetry(workId)
      return
    }
    const prev = unarchivedHeldRetryState.get(workId)
    if (prev?.timer !== undefined) clearTimeout(prev.timer)
    const attempts = Math.min((prev?.attempts ?? 0) + 1, 7)
    const initialMs = Math.max(10, Number(rt.schedulerRetryInitialMs) || SCHEDULER_RETRY_INITIAL_MS)
    const maxMs = Math.max(initialMs, Number(rt.schedulerRetryMaxMs) || SCHEDULER_RETRY_MAX_MS)
    const delayMs = Math.min(initialMs * (2 ** Math.min(attempts - 1, 6)), maxMs)
    const isCapped = attempts > 6
    const entry = {
      sessionId,
      attempts,
      nextRetryAt: Date.now() + (isCapped ? Math.max(maxMs, MAX_IDLE_RECONCILE_INTERVAL_MS) : delayMs),
      timer: undefined,
    }
    unarchivedHeldRetryState.set(workId, entry)
    if (!isCapped) {
      const timer = setTimeout(() => {
        if (entry.timer === timer) entry.timer = undefined
        if (disposed || unarchivedHeldRetryState.get(workId) !== entry) return
        if (isSessionKnownArchived(sessionId)) {
          clearUnarchivedHeldRetry(workId)
          return
        }
        let coordDb
        try {
          coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
        } catch (error) {
          if (isWriteLeaseLossError(error)) return
          if (isSqliteBusyError(error)) scheduleUnarchivedHeldRetry(sessionId, workId)
          return
        }
        if (!coordDb || isStopped(coordDb) || coordDb.readonly) return
        let current
        try {
          current = coordDb.getWork(workId)
        } catch (error) {
          if (isSqliteBusyError(error)) scheduleUnarchivedHeldRetry(sessionId, workId)
          return
        }
        if (!current || current.status !== 'needs_verification'
          || current.pauseReason !== 'session_released_while_held'
          || current.pauseDetail?.sessionId !== sessionId) {
          clearUnarchivedHeldRetry(workId)
          return
        }
        const retryGuard = acquireSessionGeneration(sessionId)
        void recoverUnarchivedHeldWork(sessionId, current, retryGuard)
          .catch((error) => {
            if (!disposed && !isWriteLeaseLossError(error)) {
              warnPersistenceError(rt, `retrying held work ${workId} recovery on unarchived ${sessionId}`, error, { disposed })
            }
          })
          .finally(() => { retryGuard.release() })
      }, delayMs)
      timer.unref?.()
      entry.timer = timer
    }
  }

  function recoverUnarchivedHeldWork(sessionId, work, sessionGuard) {
    const workId = work?.workId
    const deliveryKey = work?.pauseDetail?.deliveryKey ?? work?.activeDeliveryKey
    if (typeof workId !== 'string' || workId === '' || typeof deliveryKey !== 'string' || deliveryKey === '') {
      return Promise.resolve('skipped')
    }
    if (!isUnarchivableReleaseReason(work?.pauseDetail?.releaseReason)) {
      clearUnarchivedHeldRetry(workId)
      return Promise.resolve('skipped')
    }
    const existing = inFlightUnarchivedHeldRecoveries.get(workId)
    if (existing !== undefined) {
      if (existing.sessionGuard?.isValid?.() === true || !sessionGuard?.isValid?.()) {
        return existing.rerunPromise ?? existing.promise
      }
      if (existing.rerunGuard?.isValid?.() === true && existing.rerunPromise !== undefined) {
        return existing.rerunPromise
      }
      // The in-flight recovery holds an invalidated guard (from an archive/unarchive toggle)
      // and will exit `'skipped'`; chain a fresh recovery with a retained valid guard once
      // the stale run settles so unarchive recovery is never silently dropped.
      const followUpGuard = acquireSessionGeneration(sessionId)
      const waitPrior = existing.rerunPromise ?? existing.promise
      const followUp = waitPrior
        .catch(() => 'skipped')
        .then(() => {
          if (inFlightUnarchivedHeldRecoveries.get(workId) === existing && existing.rerunPromise === followUp) {
            inFlightUnarchivedHeldRecoveries.delete(workId)
          }
          if (disposed || !followUpGuard.isValid() || isSessionKnownArchived(sessionId)) return 'skipped'
          return recoverUnarchivedHeldWork(sessionId, work, followUpGuard)
        })
        .finally(() => {
          if (inFlightUnarchivedHeldRecoveries.get(workId) === existing && existing.rerunPromise === followUp) {
            inFlightUnarchivedHeldRecoveries.delete(workId)
          }
          followUpGuard.release()
        })
      existing.rerunGuard = followUpGuard
      existing.rerunPromise = followUp
      return followUp
    }
    const entry = { promise: undefined, sessionGuard, rerunPromise: undefined, rerunGuard: undefined }
    const run = (async () => {
      const dispatchLease = rt.teamWriteLease?.()
      let coordDb
      try {
        coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      } catch (error) {
        if (isWriteLeaseLossError(error)) return 'stopped'
        if (isSqliteBusyError(error)) {
          scheduleUnarchivedHeldRetry(sessionId, workId)
          return 'retryable'
        }
        throw error
      }
      if (!sessionGuard.isValid() || !hasDispatchLease(coordDb, dispatchLease) || isSessionKnownArchived(sessionId)) return 'skipped'
      const matchesPausedHeld = (row) => (
        row !== undefined
        && row.status === 'needs_verification'
        && row.pauseReason === 'session_released_while_held'
        && row.pauseDetail?.sessionId === sessionId
        && isUnarchivableReleaseReason(row.pauseDetail?.releaseReason)
        && (row.pauseDetail?.deliveryKey ?? row.activeDeliveryKey) === deliveryKey
      )
      let currentRow
      try {
        currentRow = coordDb.getWork(workId)
      } catch (error) {
        if (isWriteLeaseLossError(error)) return 'stopped'
        if (isSqliteBusyError(error)) {
          scheduleUnarchivedHeldRetry(sessionId, workId)
          return 'retryable'
        }
        throw error
      }
      if (!matchesPausedHeld(currentRow)) {
        clearUnarchivedHeldRetry(workId)
        return 'terminal'
      }

      const markUnarchivedHeldTerminal = () => {
        clearUnarchivedHeldRetry(workId)
        unarchivedHeldRetryState.set(workId, {
          sessionId,
          attempts: 0,
          nextRetryAt: Infinity,
          timer: undefined,
          terminal: true,
        })
      }
      let safeToResume = false
      let agent = serviceOf(ctx, 'agents')?.get?.(sessionId)
      if (agent === undefined && typeof rt.resolveAgent === 'function') {
        try {
          agent = await boundedDispatchStage(
            Promise.resolve().then(() => rt.resolveAgent(sessionId, {
              activationTimeoutMs: activationTimeoutMs(),
              activationCancelTimeoutMs: activationCancelTimeoutMs(),
            })),
            'session activation',
            sessionId,
            activationTimeoutMs(),
          )
        } catch (error) {
          if (!disposed && sessionGuard.isValid() && !isWriteLeaseLossError(error)) {
            warnPersistenceError(rt, `hydrating unarchived session ${sessionId} for held work ${workId}`, error, { disposed })
            if (isNotFoundSessionError(error) && error?.archived !== true) {
              markUnarchivedHeldTerminal()
            } else {
              scheduleUnarchivedHeldRetry(sessionId, workId)
              return 'retryable'
            }
          }
          return 'skipped'
        }
      }
      if (!sessionGuard.isValid() || !hasDispatchLease(coordDb, dispatchLease) || isSessionKnownArchived(sessionId)) return 'skipped'
      try {
        currentRow = coordDb.getWork(workId)
      } catch (error) {
        if (isWriteLeaseLossError(error)) return 'stopped'
        if (isSqliteBusyError(error)) {
          scheduleUnarchivedHeldRetry(sessionId, workId)
          return 'retryable'
        }
        throw error
      }
      if (!matchesPausedHeld(currentRow)) {
        clearUnarchivedHeldRetry(workId)
        return 'terminal'
      }

      const claimForSweep = claimFromWork({
        ...currentRow,
        activeDeliveryKey: currentRow.activeDeliveryKey ?? deliveryKey,
      })
      const inboxRes = await removeAndFlushParkedInboxDelivery(sessionId, agent, deliveryKey, {
        claim: claimForSweep,
        isStillValid: () => sessionGuard.isValid(),
        logContext: `flushing removed parked inbox entry on unarchived ${sessionId} for ${workId}`,
        flushPendingIfMissing: currentRow.pauseDetail?.flushFailed === true,
      })
      if (!sessionGuard.isValid() || !hasDispatchLease(coordDb, dispatchLease) || isSessionKnownArchived(sessionId)) return 'skipped'

      if (inboxRes.status === 'removed_and_flushed') {
        safeToResume = true
      } else if (inboxRes.status === 'remove_failed' || inboxRes.status === 'flush_failed') {
        scheduleUnarchivedHeldRetry(sessionId, workId)
        return 'retryable'
      } else if (hasDeliveryStatusBackend(sessionId)) {
        let status
        try {
          status = await queryDeliveryStatusCancellable(sessionId, { idempotencyKey: deliveryKey }, activationTimeoutMs())
        } catch {
          scheduleUnarchivedHeldRetry(sessionId, workId)
          return 'retryable'
        }
        if (!sessionGuard.isValid() || !hasDispatchLease(coordDb, dispatchLease) || isSessionKnownArchived(sessionId)) return 'skipped'
        const unconsumed = (status?.status === 'not_found' && status?.truncated !== true)
          || ((status?.status === 'aborted' || status?.status === 'failed') && status?.consumed === false)
        const terminal = status !== undefined && !unconsumed
          && (status.status === 'completed' || status.status === 'aborted' || status.status === 'failed')
        if (terminal && typeof coordDb.reconcileDeliveryStatus === 'function') {
          let recRes
          try {
            recRes = await reconcileWorkWithD2Status({
              coordDb,
              dispatchLease,
              workId,
              workSnapshot: currentRow,
              expectedClaimToken: undefined,
              expectedDeliveryKey: undefined,
              sessionId,
              status: { ...status, idempotencyKey: deliveryKey },
              isCancelled: () => disposed || !sessionGuard.isValid(),
              checkInFlightAfterStage: () => (
                isWorkDispatching(workId)
                || activeWorkClaims.has(workId)
                || pendingAttachWorks.has(workId)
                || stoppingWorkIds.has(workId)
              ),
              validateInTransaction: (db) => {
                if (!sessionGuard.isValid() || pendingAttachWorks.has(workId)) return { ok: false, result: { action: 'stale_snapshot' } }
                const latest = db.getWork(workId)
                if (!matchesPausedHeld(latest)) return { ok: false, result: { action: 'stale_snapshot' } }
                // Transition out of `needs_verification` inside the same atomic transaction so
                // `reconcileDeliveryStatus` settles/requeues the already-finished delivery instead
                // of returning `keep_paused`.
                db.resumeWork(workId, {
                  resumeChain: false,
                  resetProgress: false,
                  reason: 'session_unarchived_reconcile',
                })
                const resumedRow = db.getWork(workId)
                const baseRow = resumedRow ?? latest
                const mergedMeta = baseRow?.meta?.activeDelivery
                  ? baseRow.meta
                  : (latest?.meta?.activeDelivery
                      ? { ...baseRow?.meta, activeDelivery: latest.meta.activeDelivery }
                      : baseRow?.meta)
                const effectiveWork = {
                  ...baseRow,
                  activeDeliveryKey: baseRow?.activeDeliveryKey ?? latest?.activeDeliveryKey ?? deliveryKey,
                  ...(mergedMeta !== undefined ? { meta: mergedMeta } : {}),
                }
                return { ok: true, work: effectiveWork, rollbackOnNonConverging: true }
              },
            })
          } catch (error) {
            if (isWriteLeaseLossError(error) || isStopped(coordDb)) return 'stopped'
            if (isSqliteBusyError(error)) {
              scheduleUnarchivedHeldRetry(sessionId, workId)
              return 'retryable'
            }
            throw error
          }
          const reconciled = recRes?.reconciled
          if (!reconciled
            || reconciled.action === 'stale_snapshot'
            || reconciled.action === 'excluded'
            || reconciled.action === 'keep_paused'
            || recRes?.aborted !== undefined) {
            if ((reconciled?.action === 'keep_paused' || reconciled?.action === 'excluded')
              && sessionGuard.isValid()
              && !isSessionKnownArchived(sessionId)) {
              markUnarchivedHeldTerminal()
            }
            return 'skipped'
          }
          clearUnarchivedHeldRetry(workId)
          if (reconciled.settled && (reconciled.action === 'settled' || reconciled.action === 'failed' || reconciled.action === 'stopped')) {
            emitWorkSettled({ outcome: reconciled.action === 'settled' ? 'done' : reconciled.action, ...reconciled })
            kickSchedulerSafe()
            return 'terminal'
          }
          if ((reconciled.action === 'requeue' || reconciled.work?.status === 'queued') && sessionGuard.isValid() && !isSessionKnownArchived(sessionId)) {
            kickSchedulerSafe({ workId })
            return 'resumed'
          }
          if (reconciled.action === 'needs_verification') {
            kickSchedulerSafe()
            return 'terminal'
          }
          if (reconciled.action === 'yielded') {
            if (hasPendingOtherContinuation(reconciled.work ?? recRes?.work ?? currentRow, deliveryKey)) {
              scanPendingDirectContinuationsSafe()
            }
            return 'terminal'
          }
          return 'terminal'
        }
        if (unconsumed) {
          // When an earlier archive sweep removed the inbox entry in memory but failed to flush
          // it to disk (`flushFailed` / in-memory `aborted` cancel), ensure the session log is
          // flushed before resuming so a fresh delivery key cannot race an unflushed removal.
          const sessionsSvc = serviceOf(ctx, 'sessions')
          if (agent?.session !== undefined
            && typeof sessionsSvc?.flush === 'function'
            && !inboxRes.flushedPending
            && (status?.status === 'aborted' || status?.status === 'failed' || currentRow.pauseDetail?.flushFailed === true)) {
            let flushed
            try {
              flushed = await boundedDispatchStage(
                () => sessionsSvc.flush(agent.session),
                'session flush',
                sessionId,
                flushTimeoutMs(),
              )
            } catch (error) {
              if (!disposed && sessionGuard.isValid() && !isWriteLeaseLossError(error)) {
                warnPersistenceError(rt, `flushing unarchived session ${sessionId} before resuming held work ${workId}`, error, { disposed })
              }
              scheduleUnarchivedHeldRetry(sessionId, workId)
              return 'retryable'
            }
            if (flushed === false) {
              scheduleUnarchivedHeldRetry(sessionId, workId)
              return 'retryable'
            }
            if (!sessionGuard.isValid() || !hasDispatchLease(coordDb, dispatchLease) || isSessionKnownArchived(sessionId)) return 'skipped'
          }
          safeToResume = true
        } else if (status?.status === 'running' || status?.status === 'queued') {
          scheduleUnarchivedHeldRetry(sessionId, workId)
          return 'retryable'
        }
      } else if (currentRow.pauseDetail?.inboxRemoved === true || (currentRow.pauseDetail?.flushFailed === true && inboxRes.flushedPending === true)) {
        safeToResume = true
      }

      if (!safeToResume) {
        if (sessionGuard.isValid() && !isSessionKnownArchived(sessionId)) {
          markUnarchivedHeldTerminal()
        } else {
          clearUnarchivedHeldRetry(workId)
        }
        return 'skipped'
      }
      if (!sessionGuard.isValid() || !hasDispatchLease(coordDb, dispatchLease) || isSessionKnownArchived(sessionId)) return 'skipped'
      let resumed
      try {
        resumed = coordDb.transaction(() => {
          if (!sessionGuard.isValid() || !matchesPausedHeld(coordDb.getWork(workId))) return undefined
          return coordDb.resumeWork(workId, {
            resumeChain: false,
            resetProgress: false,
            reason: 'session_unarchived',
          })
        })
      } catch (error) {
        if (isWriteLeaseLossError(error) || isStopped(coordDb)) return 'stopped'
        if (isSqliteBusyError(error)) {
          scheduleUnarchivedHeldRetry(sessionId, workId)
          return 'retryable'
        }
        throw error
      }
      clearUnarchivedHeldRetry(workId)
      if (resumed?.queuedWorkIds?.includes(workId) && sessionGuard.isValid()) {
        kickSchedulerSafe({ workId })
        return 'resumed'
      }
      return 'terminal'
    })().finally(() => {
      if (inFlightUnarchivedHeldRecoveries.get(workId) === entry && entry.rerunPromise === undefined) {
        inFlightUnarchivedHeldRecoveries.delete(workId)
      }
    })
    entry.promise = run
    inFlightUnarchivedHeldRecoveries.set(workId, entry)
    return run
  }

  function recoverUnarchivedHeldWorks({ coordDb: passedDb, force = false, concurrency } = {}) {
    if (disposed || rt.readOnly?.() !== undefined) return { launched: 0, pending: 0, promise: Promise.resolve([]) }
    const coordDb = passedDb ?? (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb)
    if (!coordDb || isStopped(coordDb) || coordDb.readonly) return { launched: 0, pending: 0, promise: Promise.resolve([]) }
    const pausedWorks = coordDb.listWorks({ statuses: ['needs_verification'], limit: null })
    const activePausedHeldIds = new Set()
    const now = Date.now()
    const hasRegistry = ctx.workspaceRegistry?.archivedSessionIds !== undefined
    const jobs = []
    let pending = 0
    for (const work of pausedWorks) {
      if (!work || work.pauseReason !== 'session_released_while_held') continue
      activePausedHeldIds.add(work.workId)
      if (isGroupRelayStrandedWork(work) || isExcludedStrandedWork(work)) continue
      const heldSid = work.pauseDetail?.sessionId
      if (typeof heldSid !== 'string' || heldSid === '') continue
      if (isSessionKnownArchived(heldSid)) {
        clearUnarchivedHeldRetry(work.workId)
        continue
      }
      const releaseReason = work.pauseDetail?.releaseReason
      const archivePaused = isUnarchivableReleaseReason(releaseReason)
      if (!archivePaused) {
        clearUnarchivedHeldRetry(work.workId)
        continue
      }
      let retry = unarchivedHeldRetryState.get(work.workId)
      let retryClearedForForce = false
      if (retry?.terminal === true) {
        if (!force && retry.sessionId === heldSid) continue
        retryClearedForForce = force && retry.sessionId === heldSid
        clearUnarchivedHeldRetry(work.workId)
        retry = undefined
      }
      if (retry === undefined && !retryClearedForForce && !(archivePaused && hasRegistry)) continue
      const inFlight = inFlightUnarchivedHeldRecoveries.get(work.workId)
      if (inFlight !== undefined && (inFlight.sessionGuard?.isValid?.() === true || inFlight.rerunGuard?.isValid?.() === true)) {
        pending += 1
        continue
      }
      if (activeHeldRecoveryScan !== null && activeHeldRecoveryScan.queue.some(item => item.work?.workId === work.workId)) {
        pending += 1
        continue
      }
      if (isWorkDispatching(work.workId) || pendingAttachWorks.has(work.workId) || stoppingWorkIds.has(work.workId)) continue
      if (!force && retry !== undefined && retry.nextRetryAt > now) {
        pending += 1
        continue
      }
      jobs.push({ heldSid, work })
    }
    if (unarchivedHeldRetryState.size > 0) {
      for (const workId of [...unarchivedHeldRetryState.keys()]) {
        if (!activePausedHeldIds.has(workId)) clearUnarchivedHeldRetry(workId)
      }
    }
    const launched = jobs.length
    if (launched === 0) {
      return { launched: 0, pending, promise: Promise.resolve([]) }
    }
    const configuredLimit = concurrency ?? rt.config?.startupDeliveryConcurrency
    const parsedLimit = Number(configuredLimit)
    const limit = Math.max(1, Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.floor(parsedLimit) : 3)
    const scan = activeHeldRecoveryScan ?? (activeHeldRecoveryScan = { queue: [], activeWorkers: 0, limit })
    scan.limit = Math.min(scan.limit, limit)
    const results = Array.from({ length: launched })
    let remaining = launched
    let resolveScan
    const promise = new Promise(resolve => { resolveScan = resolve })
    const completeItem = (index, value) => {
      results[index] = { status: 'fulfilled', value }
      remaining -= 1
      if (remaining === 0) resolveScan(results)
    }
    for (let index = 0; index < launched; index += 1) {
      const { heldSid, work } = jobs[index]
      scan.queue.push({
        heldSid,
        work,
        onDone: value => completeItem(index, value),
      })
    }
    const runWorker = async () => {
      try {
        while (!disposed && scan.queue.length > 0) {
          const activeInFlight = []
          for (const entry of inFlightUnarchivedHeldRecoveries.values()) {
            if (entry.sessionGuard?.isValid?.() === true || entry.rerunGuard?.isValid?.() === true) {
              const inFlightPromise = entry.rerunPromise ?? entry.promise
              if (inFlightPromise !== undefined) activeInFlight.push(inFlightPromise.catch(() => {}))
            }
          }
          if (activeInFlight.length >= scan.limit) {
            await Promise.race(activeInFlight)
            continue
          }
          const item = scan.queue.shift()
          if (item === undefined) break
          const { heldSid, work, onDone } = item
          const childGuard = acquireSessionGeneration(heldSid)
          let value
          try {
            value = await recoverUnarchivedHeldWork(heldSid, work, childGuard)
          } catch (error) {
            if (!disposed && !isWriteLeaseLossError(error)) {
              warnPersistenceError(rt, `recovering held work ${work.workId} on unarchived ${heldSid}`, error, { disposed })
            }
            value = undefined
          } finally {
            childGuard.release()
            onDone(value)
          }
        }
      } finally {
        scan.activeWorkers -= 1
        if (disposed) {
          while (scan.queue.length > 0) scan.queue.shift()?.onDone(undefined)
        }
        if (scan.activeWorkers === 0 && scan.queue.length === 0 && activeHeldRecoveryScan === scan) {
          activeHeldRecoveryScan = null
        }
      }
    }
    while (!disposed && scan.queue.length > 0 && scan.activeWorkers < scan.limit) {
      scan.activeWorkers += 1
      void runWorker()
    }
    return {
      launched,
      pending,
      promise,
    }
  }

  function recoverSessionAfterUnarchive(sessionId, sessionGuard) {
    try {
      pruneStaleUnarchivingSessions()
      if (disposed || !sessionGuard.isValid() || rt.readOnly?.() !== undefined) return
      let coordDb
      try {
        coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      } catch (error) {
        if (!isWriteLeaseLossError(error)) {
          warnPersistenceError(rt, `scanning unarchived session ${sessionId}`, error, { disposed })
        }
        return
      }
      if (isStopped(coordDb) || coordDb.readonly) return
      let works = []
      try {
        if (typeof coordDb.listWorksBySessionId === 'function') {
          const bySession = coordDb.listWorksBySessionId(sessionId, { activeOnly: true, limit: null })
          const byId = new Map(bySession.map(w => [w.workId, w]))
          if (typeof coordDb.listWorks === 'function') {
            for (const w of coordDb.listWorks({ statuses: ['needs_verification', 'queued'], limit: null })) {
              if (byId.has(w.workId)) continue
              if (w.pauseDetail?.sessionId === sessionId
                || (w.status === 'queued' && w.logicalAddress && rt.resolveLogicalSession?.(w.logicalAddress) === sessionId)) {
                byId.set(w.workId, w)
              }
            }
          }
          works = [...byId.values()]
        } else {
          works = coordDb.listWorks({ statuses: ['running', 'needs_verification', 'queued'], limit: null })
            .filter(w => w.sessionId === sessionId
              || w.pauseDetail?.sessionId === sessionId
              || (w.status === 'queued' && w.logicalAddress && rt.resolveLogicalSession?.(w.logicalAddress) === sessionId))
        }
      } catch (error) {
        if (!isWriteLeaseLossError(error)) {
          warnPersistenceError(rt, `listing works for unarchived session ${sessionId}`, error, { disposed })
        }
        return
      }

      let shouldKick = false
      let hasPendingContinuations = false
      for (const work of works) {
        if (!sessionGuard.isValid()) return
        if (!work || isGroupRelayStrandedWork(work) || isExcludedStrandedWork(work)) continue
        if (pendingContinuationsOf(work).length > 0) hasPendingContinuations = true
        if (work.status === 'running' && typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== '') {
          if (isWorkDispatching(work.workId) || adoptionRecoveryProtects(work.workId, coordDb) || pendingAttachWorks.has(work.workId) || stoppingWorkIds.has(work.workId)) continue
          if (activeWorkClaims.get(work.workId) === sessionId && isSessionTurnLive(sessionId)) continue
          void adoptActiveDelivery(work, sessionId, { status: 'queued' }).catch((error) => {
            if (!disposed && !isWriteLeaseLossError(error)) {
              warnPersistenceError(rt, `re-adopting running work ${work.workId} on unarchived ${sessionId}`, error, { disposed })
            }
          })
          continue
        }
        if (work.status === 'needs_verification'
          && work.pauseReason === 'session_released_while_held'
          && work.pauseDetail?.sessionId === sessionId) {
          clearUnarchivedHeldRetry(work.workId)
          const childGuard = acquireSessionGeneration(sessionId)
          void recoverUnarchivedHeldWork(sessionId, work, childGuard)
            .catch((error) => {
              if (!disposed && !isWriteLeaseLossError(error)) {
                warnPersistenceError(rt, `recovering held work ${work.workId} on unarchived ${sessionId}`, error, { disposed })
              }
            })
            .finally(() => { childGuard.release() })
          continue
        }
        if (work.status === 'queued') {
          shouldKick = true
        }
      }
      if (hasPendingContinuations && sessionGuard.isValid()) scanPendingDirectContinuationsSafe()
      if (shouldKick && sessionGuard.isValid()) kickSchedulerSafe()
    } finally {
      pruneStaleUnarchivingSessions()
      sessionGuard.release()
    }
  }

  const offSessionReleased = rt.onSessionReleased?.((sessionId, info) => {
    releaseSessionState(sessionId, info)
  }, { beforeSiblings: true })
  const offSessionUnarchiving = rt.onSessionUnarchiving?.((sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const deferredReason = deferredReleaseSessions.get(sessionId)
    if (deferredReason !== undefined && !isUnarchivableReleaseReason(deferredReason)) {
      return
    }
    const archivedNow = ctx.workspaceRegistry?.archivedSessionIds
    pruneStaleUnarchivingSessions(archivedNow)
    if (typeof rt.isSessionUnarchiving !== 'function'
      && archivedNow !== null
      && typeof archivedNow === 'object'
      && registryContainsArchived(archivedNow, sessionId)) {
      if (unarchivingSessions.size >= 256 && !unarchivingSessions.has(sessionId)) {
        unarchivingSessions.delete(unarchivingSessions.keys().next().value)
      }
      unarchivingSessions.set(sessionId, { ref: new WeakRef(archivedNow), expiresAt: Date.now() + UNARCHIVING_GRACE_MS })
    } else {
      unarchivingSessions.delete(sessionId)
    }
    deferredReleaseSessions.delete(sessionId)
    pendingDeferredEvictionSweeps.delete(sessionId)
    deferredEvictedHeldAdoptions.delete(sessionId)
    cancelPendingReleaseReconciles(sessionId)
    clearUnarchivedHeldRetriesForSession(sessionId)
    const preWakeEntries = inFlightPreWakeAdoptions.get(sessionId)
    if (preWakeEntries !== undefined) {
      for (const entry of preWakeEntries) {
        if (entry.released && isUnarchivableReleaseReason(entry.releaseReason)) {
          entry.unarchivedAfterRelease = true
        }
      }
    }
    const unarchiveGuard = acquireSessionGeneration(sessionId)
    queueMicrotask(() => {
      recoverSessionAfterUnarchive(sessionId, unarchiveGuard)
    })
  })
  const offInboxClaimed = ctx.on?.('agent/inbox/claimed', ({ agent, message, turn } = {}) => {
    const sid = agent?.id ?? agent?.session?.id
    if (typeof sid !== 'string' || sid === '') return
    if (isNoteMessageSource(message?.source)) return
    if (typeof rt.isTeamSession === 'function'
      && !rt.isTeamSession(sid)
      && !activeClaims.has(sid)
      && !heldAdoptions.has(sid)
      && !deferredReleaseSessions.has(sid)
      && !inFlightPreWakeAdoptions.has(sid)
      && typeof message?.source?.coordWorkId !== 'string'
      && message?.source?.kind !== SOURCE_KIND) {
      return
    }
    const keys = deliveryEvidenceKeys(message?.source)
    const active = activeClaims.get(sid)
    if (matchesActiveRetryDelivery(message?.source, active) && !keys.includes(message.source.coordDeliveryKey)) {
      keys.push(message.source.coordDeliveryKey)
    }
    if (keys.length === 0) return
    if (active !== undefined && keys.includes(active.deliveryKey)) {
      if (active.preWakeAdoption === true) active.preWakeAdoption = false
      if (active.reconcileOnUnrelatedTurnEnd !== undefined) delete active.reconcileOnUnrelatedTurnEnd
    }
    const observed = latestObservedTurn.get(sid)
    const observedTurn = observed?.active === true && Number.isInteger(observed.turn) ? observed.turn : undefined
    const canBindObservedTurn = observedTurn !== undefined
      && ((!turnDeliveryEvidence.get(sid)?.has(observedTurn)
          && !turnObservedUserMessages.get(sid)?.has(observedTurn))
        || (active !== undefined && keys.includes(active.deliveryKey)))
    const turnKey = Number.isInteger(turn)
      ? turn
      : (canBindObservedTurn ? observedTurn : -1)
    let byTurn = claimedInboxEvidence.get(sid)
    if (byTurn === undefined) {
      if (claimedInboxEvidence.size >= 512) {
        const agentsSvc = serviceOf(ctx, 'agents')
        let victim
        let fallbackVictim
        for (const key of claimedInboxEvidence.keys()) {
          if (activeClaims.has(key) || deferredReleaseSessions.has(key)) continue
          if (fallbackVictim === undefined) fallbackVictim = key
          if (!inFlightPreWakeAdoptions.has(key)
            && agentsSvc?.get?.(key)?.status !== 'running'
            && latestObservedTurn.get(key)?.active !== true) {
            victim = key
            break
          }
        }
        const evictKey = victim ?? fallbackVictim
        if (evictKey !== undefined) claimedInboxEvidence.delete(evictKey)
      }
      claimedInboxEvidence.set(sid, byTurn = new Map())
    }
    let set = byTurn.get(turnKey)
    if (set === undefined) byTurn.set(turnKey, set = new Set())
    for (const key of keys) set.add(key)
    if (byTurn.size > 80) byTurn.delete(byTurn.keys().next().value)
  })
  const offAgentStatus = ctx.on?.('agent/status', ({ agent } = {}) => {
    const sid = agent?.id ?? agent?.session?.id
    if (typeof sid !== 'string' || sid === '') return
    if (agent?.status !== 'idle') return
    const currentAgent = serviceOf(ctx, 'agents')?.get?.(sid)
    if (currentAgent !== undefined && agent !== undefined && currentAgent !== agent) return
    if (rt.live?.get?.(sid)?.turn !== undefined) return
    const byTurn = claimedInboxEvidence.get(sid)
    if (byTurn !== undefined) {
      byTurn.delete(-1)
      if (byTurn.size === 0) claimedInboxEvidence.delete(sid)
    }
    if (deferredReleaseSessions.has(sid)) {
      const active = activeClaims.get(sid)
      if (active !== undefined
        && (active.admitted === true || active.pendingDispatchedTurnBind === true)
        && active.verifyingSend !== true
        && active.preWakeAdoption !== true
        && !hasOpenTurnDeliveryEvidence(sid, active.deliveryKey)
        && !hasOpenClaimedInboxEvidence(sid, active.deliveryKey)) {
        const parkedInLiveInbox = isDeliveryQueuedInLiveInbox(sid, active, agent)
        enqueueDeferredEvictedClaim(sid, active, { parkedInLiveInbox })
        releaseClaimRecord(sid, active, { deferFinalize: true })
      }
      maybeFinalizeDeferredSessionRelease(sid)
    }
  })
  const offAgentDisposed = ctx.on?.('agent/disposed', ({ agent } = {}) => {
    const sid = agent?.id ?? agent?.session?.id
    if (typeof sid !== 'string' || sid === '') return
    const currentAgent = serviceOf(ctx, 'agents')?.get?.(sid)
    if (currentAgent !== undefined && agent !== undefined && currentAgent !== agent) return
    claimedInboxEvidence.delete(sid)
    unwindingCancelledSessions.delete(sid)
    pendingDeferredEvictionSweeps.delete(sid)
    if (deferredReleaseSessions.has(sid)) {
      finalizeDeferredSessionRelease(sid, { forceImmediate: true })
    }
  })
  const offNoteCacheArchived = ctx.on?.('workspace/session-archived', ({ sessionId } = {}) => {
    if (typeof sessionId === 'string' && sessionId !== '') unarchivingSessions.delete(sessionId)
    pruneStaleUnarchivingSessions()
    invalidateSessionNoteEventCache(sessionId)
  })

  const scanSessionNoteEvents = (session) => {
    if (!session || typeof session !== 'object') return undefined
    const canUseSeqCursor = Number.isInteger(session.seq) && session.seq >= 0
      && typeof session.eventAt === 'function'
      && (typeof session.snapshotEvents !== 'function' || !Object.hasOwn(session, 'snapshotEvents'))
    let length
    let getAt
    let snapshotFn
    if (canUseSeqCursor) {
      length = session.seq
      getAt = index => session.eventAt(index)
      snapshotFn = null
    } else if (typeof session.snapshotEvents === 'function') {
      snapshotFn = session.snapshotEvents
      const events = snapshotFn.call(session)
      if (!Array.isArray(events)) return undefined
      length = events.length
      getAt = index => events[index]
    } else {
      return undefined
    }
    let cache = sessionNoteEventCache.get(session)
    let valid = cache !== undefined
      && cache.snapshotFn === snapshotFn
      && length >= cache.cursor
    if (valid && cache.cursor > 0) {
      const prevLast = getAt(cache.cursor - 1)
      valid = getAt(0) === cache.firstEvent
        && prevLast === cache.lastEvent
        && prevLast?.seq === cache.lastSeq
    }
    if (!valid) {
      cache = {
        snapshotFn,
        cursor: 0,
        firstEvent: undefined,
        lastEvent: undefined,
        lastSeq: undefined,
        queues: { 'next-step': [], 'next-turn': [], note: [] },
        currentTurn: undefined,
        claimedInCurrentTurn: [],
        committed: { keys: new Set(), weakExchangeIds: new Set(), seqKeys: new Set() },
        legacyCommittedByKey: new Map(),
      }
      sessionNoteEventCache.set(session, cache)
      if (typeof session.id === 'string' && session.id !== '') {
        if (sessionNoteCacheById.size >= 512) {
          for (const [sid, ref] of sessionNoteCacheById) {
            if (ref.deref() === undefined) sessionNoteCacheById.delete(sid)
          }
        }
        sessionNoteCacheById.set(session.id, new WeakRef(session))
      }
    }
    for (let i = cache.cursor; i < length; i += 1) {
      const ev = getAt(i)
      if (!ev || typeof ev !== 'object') continue
      if (ev.type === 'session/end-seed' && ev.data?.inherited === true) {
        cache.queues.note.length = 0
        cache.claimedInCurrentTurn.length = 0
        continue
      }
      if (ev.type === 'turn/start') {
        cache.currentTurn = ev.data?.turn
        cache.claimedInCurrentTurn.length = 0
        continue
      }
      if (ev.type === 'turn/end') {
        cache.currentTurn = undefined
        cache.claimedInCurrentTurn.length = 0
        continue
      }
      if (ev.type === 'user/message') {
        const src = ev.data?.source
        if (!isNoteMessageSource(src)) continue
        const sk = noteSeqKey(src.coordWorkId, src.coordNoteSeq)
        if (sk !== undefined) cache.committed.seqKeys.add(sk)
        if (src.coordSyntheticKey !== true && typeof src.idempotencyKey === 'string' && src.idempotencyKey !== '') {
          if (src.coordExplicitKey !== true && isLegacySyntheticSourceKey(src)) {
            let list = cache.legacyCommittedByKey.get(src.idempotencyKey)
            if (list === undefined) cache.legacyCommittedByKey.set(src.idempotencyKey, list = [])
            list.push(src)
          } else {
            cache.committed.keys.add(src.idempotencyKey)
          }
        } else if (sk === undefined && typeof src.exchangeId === 'string' && src.exchangeId !== '') {
          cache.committed.weakExchangeIds.add(src.exchangeId)
        }
        continue
      }
      if (ev.type === 'agent/inbox/spliced' || ev.type === 'agent/inbox/note-spliced') {
        const targetName = ev.type === 'agent/inbox/note-spliced' ? 'note' : ev.data?.target
        const queue = cache.queues[targetName]
        const inserted = Array.isArray(ev.data?.inserted) ? ev.data.inserted : []
        let removed = []
        if (queue !== undefined) {
          const start = Number.isInteger(ev.data?.start) && ev.data.start >= 0 ? ev.data.start : 0
          const removedCount = Number.isInteger(ev.data?.removedCount) && ev.data.removedCount >= 0 ? ev.data.removedCount : 0
          removed = queue.splice(start, removedCount, ...inserted)
        }
        if (cache.currentTurn !== undefined && ev.data?.outcome !== 'canceled' && ev.data?.outcome !== 'cancelled') {
          for (const msg of removed) {
            if (targetName === 'note' || isNoteMessageSource(msg?.source)) cache.claimedInCurrentTurn.push(msg)
          }
        }
      }
    }
    if (length !== cache.cursor) {
      cache.cursor = length
      if (length > 0) {
        if (cache.firstEvent === undefined) cache.firstEvent = getAt(0)
        cache.lastEvent = getAt(length - 1)
        cache.lastSeq = cache.lastEvent?.seq
      } else {
        cache.firstEvent = undefined
        cache.lastEvent = undefined
        cache.lastSeq = undefined
      }
    }
    return cache
  }

  const collectAlreadyPresentNoteIdentities = (agent, extraMessages = [], { sessionId, includePendingPreStep = false, neededKeys } = {}) => {
    const keys = new Set()
    const weakExchangeIds = new Set()
    const seqKeys = new Set()
    const committedKeys = new Set()
    const committedWeakExchangeIds = new Set()
    const committedSeqKeys = new Set()
    const legacyKeyCache = new Map()
    const keyOpts = { legacyKeyCache, neededKeys }
    const addSource = (src, { committed = false } = {}) => {
      if (!src || typeof src !== 'object') return
      const sk = noteSeqKey(src.coordWorkId, src.coordNoteSeq)
      const srcKey = sourceExplicitKey(src, keyOpts)
      if (srcKey !== undefined) {
        keys.add(srcKey)
        if (committed) committedKeys.add(srcKey)
      }
      if (sk !== undefined) {
        seqKeys.add(sk)
        if (committed) committedSeqKeys.add(sk)
      }
      if (srcKey === undefined && sk === undefined && typeof src.exchangeId === 'string' && src.exchangeId !== '') {
        weakExchangeIds.add(src.exchangeId)
        if (committed) committedWeakExchangeIds.add(src.exchangeId)
      }
    }

    for (const msg of Array.isArray(extraMessages) ? extraMessages : []) {
      if (isNoteMessageSource(msg?.source)) addSource(msg.source)
    }

    const tracked = agent && typeof agent === 'object' ? appendedNativeNotes.get(agent) : undefined
    if (tracked !== undefined) {
      for (const k of tracked.keys) keys.add(k)
      for (const ex of tracked.weakExchangeIds) weakExchangeIds.add(ex)
      for (const sk of tracked.seqKeys) seqKeys.add(sk)
    }

    if (includePendingPreStep && typeof sessionId === 'string' && sessionId !== '') {
      const pendingAck = pendingFallbackNoteAcks.get(sessionId)
      for (const entry of Array.isArray(pendingAck?.entries) ? pendingAck.entries : []) {
        const sk = noteSeqKey(entry?.workId, entry?.seq)
        if (typeof entry?.key === 'string' && entry.key !== '') keys.add(entry.key)
        if (sk !== undefined) seqKeys.add(sk)
      }
    }

    const inbox = agent?.inbox
    if (inbox && typeof inbox === 'object') {
      for (const bucket of [inbox.notes, inbox.note]) {
        for (const msg of Array.isArray(bucket) ? bucket : []) addSource(msg?.source)
      }
      for (const bucket of [inbox.nextStep, inbox.nextTurn]) {
        for (const msg of Array.isArray(bucket) ? bucket : []) {
          if (isNoteMessageSource(msg?.source)) addSource(msg.source)
        }
      }
    }

    const scanned = scanSessionNoteEvents(agent?.session)
    if (scanned !== undefined) {
      if (scanned.legacyCommittedByKey.size > 0) {
        if (neededKeys !== undefined) {
          for (const key of neededKeys) {
            const sources = scanned.legacyCommittedByKey.get(key)
            if (sources === undefined) continue
            for (const src of sources) addSource(src, { committed: true })
          }
        } else {
          for (const sources of scanned.legacyCommittedByKey.values()) {
            for (const src of sources) addSource(src, { committed: true })
          }
        }
      }
      for (const msg of scanned.queues.note) addSource(msg?.source)
      for (const queue of [scanned.queues['next-step'], scanned.queues['next-turn']]) {
        for (const msg of queue) {
          if (isNoteMessageSource(msg?.source)) addSource(msg.source)
        }
      }
      if (agent?.status === 'running') {
        for (const msg of scanned.claimedInCurrentTurn) addSource(msg?.source)
      }
    }

    return {
      keys,
      weakExchangeIds,
      seqKeys,
      committedKeys,
      committedWeakExchangeIds,
      committedSeqKeys,
      cachedCommitted: scanned?.committed,
    }
  }

  const matchesNoteIdentitySets = (keySet, weakExSet, seqKeySet, workId, note, key, exchangeId) => {
    const sk = noteSeqKey(workId, note?.seq)
    if (sk !== undefined && seqKeySet.has(sk)) return true
    const strongKey = noteStrongKey(note) ?? (note === undefined && typeof key === 'string' && key !== '' ? key : undefined)
    if (strongKey !== undefined && keySet.has(strongKey)) return true
    const noteEx = typeof exchangeId === 'string' && exchangeId !== ''
      ? exchangeId
      : (typeof note?.payload?.exchangeId === 'string' && note.payload.exchangeId !== '' ? note.payload.exchangeId : undefined)
    if (noteEx !== undefined && weakExSet.has(noteEx)) return true
    return false
  }

  const matchesCachedCommitted = (already, workId, note, key, exchangeId) => (
    already.cachedCommitted !== undefined && matchesNoteIdentitySets(
      already.cachedCommitted.keys, already.cachedCommitted.weakExchangeIds, already.cachedCommitted.seqKeys,
      workId, note, key, exchangeId,
    )
  )

  const isNoteAlreadyPresent = (already, workId, note, key, exchangeId) => (
    matchesNoteIdentitySets(already.keys, already.weakExchangeIds, already.seqKeys, workId, note, key, exchangeId)
    || matchesCachedCommitted(already, workId, note, key, exchangeId)
  )

  const isNoteCommitted = (already, workId, note, key, exchangeId) => (
    matchesNoteIdentitySets(already.committedKeys, already.committedWeakExchangeIds, already.committedSeqKeys, workId, note, key, exchangeId)
    || matchesCachedCommitted(already, workId, note, key, exchangeId)
  )

  const buildCommittedNoteIndex = (events, { legacyKeyCache, neededKeys } = {}) => {
    if (!Array.isArray(events) || events.length === 0) return undefined
    const keys = new Set()
    const weakExchangeIds = new Set()
    const seqKeys = new Set()
    const keyOpts = { legacyKeyCache, neededKeys }
    for (const ev of events) {
      if (ev?.type !== 'user/message') continue
      const src = ev.data?.source
      if (!isNoteMessageSource(src)) continue
      const sk = noteSeqKey(src.coordWorkId, src.coordNoteSeq)
      const srcKey = sourceExplicitKey(src, keyOpts)
      if (srcKey !== undefined) keys.add(srcKey)
      if (sk !== undefined) seqKeys.add(sk)
      if (srcKey === undefined && sk === undefined && typeof src.exchangeId === 'string' && src.exchangeId !== '') {
        weakExchangeIds.add(src.exchangeId)
      }
    }
    return { keys, weakExchangeIds, seqKeys }
  }

  const committedIndexMatchesNote = (index, workId, note, key, exchangeId) => (
    index !== undefined
    && matchesNoteIdentitySets(index.keys, index.weakExchangeIds, index.seqKeys, workId, note, key, exchangeId)
  )

  const eventsContainCommittedNote = (events, workId, note, key, exchangeId, { legacyKeyCache } = {}) => {
    if (!Array.isArray(events) || events.length === 0) return false
    const strongNoteKey = noteStrongKey(note) ?? (note === undefined && typeof key === 'string' && key !== '' ? key : undefined)
    const keyOpts = {
      legacyKeyCache,
      neededKeys: strongNoteKey !== undefined ? new Set([strongNoteKey]) : new Set(),
    }
    for (const ev of events) {
      if (ev?.type !== 'user/message') continue
      const src = ev.data?.source
      if (!isNoteMessageSource(src)) continue
      if (sourceMatchesStoredNote(src, workId, note, key, exchangeId, keyOpts)) return true
    }
    return false
  }

  // Persisted-only session log reader for note durability checkpoints:
  // 1. Prefers `sessionPersistence.open(sessionId, 'read')`, which reads disk directly even
  //    when a live session exists (unlike `observeSession`, which prefers live snapshots).
  // 2. Falls back to `sessionQuery.observeSession` ONLY when `obs.source === 'prepared'`.
  // 3. Never invokes non-persisted readers (`inspectSession`, `readSession`, etc.).
  // 4. Always enforces a hard wall-clock deadline via `boundedDispatchStage`, actively closing
  //    any open handle or observation immediately on timeout (and again if `open` resolves late).
  const readPersistedNoteEvidenceBounded = async (sessionId, { signal, timeoutMs = flushTimeoutMs() } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '' || disposed || signal?.aborted) return undefined
    const ac = new AbortController()
    let activeHandle
    let activeObs
    const closedHandles = new Set()
    const disposedObservations = new Set()
    const closeHandleOnce = (handle) => {
      const target = handle ?? activeHandle
      if (!target) return
      if (target === activeHandle) activeHandle = undefined
      if (closedHandles.has(target)) return
      closedHandles.add(target)
      try { void Promise.resolve(target.close?.()).catch(() => {}) } catch { /* best-effort handle cleanup */ }
    }
    const disposeObsOnce = (obs) => {
      const target = obs ?? activeObs
      if (!target) return
      if (target === activeObs) activeObs = undefined
      if (disposedObservations.has(target)) return
      disposedObservations.add(target)
      try { target?.[Symbol.dispose]?.() } catch { /* best-effort observer disposal */ }
    }
    const abortAndRelease = () => {
      if (!ac.signal.aborted) ac.abort()
      closeHandleOnce()
      disposeObsOnce()
    }
    if (signal) {
      if (signal.aborted) return undefined
      signal.addEventListener('abort', abortAndRelease, { once: true })
    }
    const timer = setTimeout(abortAndRelease, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const readPersistedOnly = async () => {
      const persistence = serviceOf(ctx, 'sessionPersistence')
      if (typeof persistence?.open === 'function') {
        let handle
        try {
          handle = await persistence.open(sessionId, 'read', { signal: ac.signal })
          if (ac.signal.aborted) {
            closeHandleOnce(handle)
            return { status: 'error', error: ac.signal.reason }
          }
          activeHandle = handle
          const read = await handle.read(0, undefined, { signal: ac.signal })
          return { status: 'ok', events: Array.isArray(read?.events) ? [...read.events] : [], persisted: true, source: 'persisted' }
        } catch (error) {
          if (error?.name === 'SessionPersistenceNotFoundError' || isMissingSessionError(error) || isNotFoundSessionError(error)) {
            return { status: 'not_found', events: [], persisted: true, source: 'persisted' }
          }
          return { status: 'error', error }
        } finally {
          closeHandleOnce(handle)
        }
      }
      const query = serviceOf(ctx, 'sessionQuery')
      if (typeof query?.observeSession === 'function') {
        let obs
        try {
          obs = await query.observeSession(sessionId, { projectionMode: 'none', signal: ac.signal })
          if (ac.signal.aborted) {
            disposeObsOnce(obs)
            return { status: 'error', error: ac.signal.reason }
          }
          activeObs = obs
          const isPrepared = obs?.source === 'prepared'
          return {
            status: 'ok',
            events: isPrepared && Array.isArray(obs?.events) ? [...obs.events] : [],
            persisted: isPrepared,
            source: isPrepared ? 'persisted' : (obs?.source === 'live' ? 'live' : 'unknown'),
          }
        } catch (error) {
          if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
            return { status: 'not_found', events: [], persisted: true, source: 'persisted' }
          }
          return { status: 'error', error }
        } finally {
          disposeObsOnce(obs)
        }
      }
      return { status: 'unavailable' }
    }
    try {
      const evidence = await boundedDispatchStage(
        readPersistedOnly,
        'persisted note evidence',
        sessionId,
        timeoutMs,
      )
      if (evidence?.status === 'ok' && evidence.persisted === true && Array.isArray(evidence.events)) {
        return evidence.events
      }
      return undefined
    } catch {
      abortAndRelease()
      return undefined
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', abortAndRelease)
    }
  }

  const ackStoredNoteIfWritable = (coordDb, workId, note, dispatchLease = rt.teamWriteLease?.(), ackOptions = {}) => {
    if (!coordDb || !hasNoteWriteLease(coordDb, dispatchLease) || typeof coordDb.ackInboxSeq !== 'function') return false
    if (typeof workId !== 'string' || workId === '' || !Number.isInteger(note?.seq) || note?.archived === true) return false
    try {
      coordDb.ackInboxSeq(workId, note.seq, ackOptions)
      return true
    } catch {
      return false
    }
  }

  const ackCommittedNotesAfterPersist = async (sessionId, agent, candidates, {
    coordDb,
    dispatchLease = rt.teamWriteLease?.(),
    signal,
    skipFlush = false,
  } = {}) => {
    if (!Array.isArray(candidates) || candidates.length === 0 || disposed || signal?.aborted) return 0
    if (typeof sessionId !== 'string' || sessionId === '') return 0
    let flushConfirmed = false
    const session = agent?.status !== 'disposed' ? (agent?.session ?? liveSessionForFlush(sessionId)) : undefined
    const hasEvidenceRequired = candidates.some(candidate => candidate.requireEvidence === true)
    // Snapshot live session events BEFORE flushing so any committed event accepted under
    // `flushConfirmed` is strictly known to have been present prior to the durability flush.
    const liveEvents = hasEvidenceRequired && typeof session?.snapshotEvents === 'function'
      ? session.snapshotEvents()
      : undefined
    if (!skipFlush && session !== undefined && typeof ctx.sessions?.flush === 'function') {
      try {
        const flushed = await boundedDispatchStage(
          () => ctx.sessions.flush(session),
          'session flush',
          sessionId,
          flushTimeoutMs(),
        )
        flushConfirmed = flushed !== false
      } catch {
        flushConfirmed = false
      }
    }
    const legacyKeyCache = new Map()
    const neededKeys = collectNeededStrongKeys(candidates)
    const liveIndex = flushConfirmed
      ? buildCommittedNoteIndex(liveEvents, { legacyKeyCache, neededKeys })
      : undefined
    const needsPersistedCheck = !flushConfirmed || (
      hasEvidenceRequired && candidates.some(candidate => (
        candidate.requireEvidence === true
        && !committedIndexMatchesNote(liveIndex, candidate.workId, candidate.note, candidate.key, candidate.exchangeId)
      ))
    )
    let persistedEvents
    if (needsPersistedCheck && !disposed && !signal?.aborted) {
      persistedEvents = await readPersistedNoteEvidenceBounded(sessionId, { signal, timeoutMs: flushTimeoutMs() })
    }
    if ((!flushConfirmed && persistedEvents === undefined) || disposed || signal?.aborted) return 0
    const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : coordDb
    if (!latestDb || !hasNoteWriteLease(latestDb, dispatchLease)) return 0
    const persistedIndex = buildCommittedNoteIndex(persistedEvents, { legacyKeyCache, neededKeys })
    let acked = 0
    for (const candidate of candidates) {
      if (candidate.requireEvidence === true) {
        const confirmedInLive = flushConfirmed
          && committedIndexMatchesNote(liveIndex, candidate.workId, candidate.note, candidate.key, candidate.exchangeId)
        const confirmedOnDisk = committedIndexMatchesNote(persistedIndex, candidate.workId, candidate.note, candidate.key, candidate.exchangeId)
        if (!confirmedInLive && !confirmedOnDisk) continue
      } else if (!flushConfirmed && !committedIndexMatchesNote(persistedIndex, candidate.workId, candidate.note, candidate.key, candidate.exchangeId)) {
        continue
      }
      if (ackStoredNoteIfWritable(latestDb, candidate.workId, candidate.note, dispatchLease)) acked += 1
    }
    return acked
  }

  const retireCommittedNoteCopiesAfterFlush = (coordDb, sessionId, source) => {
    if (!isNoteMessageSource(source)) return
    const directWorkId = typeof source.coordWorkId === 'string' && source.coordWorkId !== '' ? source.coordWorkId : undefined
    const directSeq = Number.isInteger(source.coordNoteSeq) ? source.coordNoteSeq : undefined
    const hasDirectNote = directWorkId !== undefined && directSeq !== undefined
    const idempotencyKey = sourceExplicitKey(source)
    // When the event carries an exact row coordinate `(coordWorkId, coordNoteSeq)` without a
    // strong `idempotencyKey`, never query or cross-ack other rows via `exchangeId`.
    const exchangeId = !hasDirectNote && typeof source.exchangeId === 'string' && source.exchangeId !== ''
      ? source.exchangeId
      : undefined
    if (!hasDirectNote && idempotencyKey === undefined && exchangeId === undefined) return
    const dispatchLease = rt.teamWriteLease?.()
    if (!hasNoteWriteLease(coordDb, dispatchLease)) return
    const keyMatchesNow = (idempotencyKey !== undefined || exchangeId !== undefined)
      ? collectUnreadNotesForSessionByKey(coordDb, sessionId, { idempotencyKey, exchangeId })
        .filter(({ workId: noteWorkId, note }) => sourceMatchesStoredNote(source, noteWorkId, note, noteStrongKey(note), note.payload?.exchangeId))
      : []
    if (!hasDirectNote && keyMatchesNow.length === 0) return
    const flushKey = `${sessionId}\0${hasDirectNote ? `${directWorkId}:${directSeq}` : ''}\0${idempotencyKey ?? ''}\0${exchangeId ?? ''}`
    if (pendingCommittedNoteFlushes.has(flushKey)) return
    const initialSession = liveSessionForFlush(sessionId)
    const run = (async () => {
      // Yield one microtask before flushing so any DSH persistence listener registered
      // after this callback has enqueued the `user/message` event into the checkpoint batch.
      await Promise.resolve()
      try {
        const midDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : coordDb
        if (disposed || !hasNoteWriteLease(midDb, dispatchLease)) return
        let flushConfirmed = false
        const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
        if (initialSession !== undefined
          && liveAgent?.status !== 'disposed'
          && liveSessionForFlush(sessionId) === initialSession
          && typeof ctx.sessions?.flush === 'function') {
          try {
            const flushed = await boundedDispatchStage(
              () => ctx.sessions.flush(initialSession),
              'session flush',
              sessionId,
              flushTimeoutMs(),
            )
            flushConfirmed = flushed !== false
          } catch {
            flushConfirmed = false
          }
        }
        let persistedEvents
        if (!flushConfirmed && !disposed) {
          persistedEvents = await readPersistedNoteEvidenceBounded(sessionId, { timeoutMs: flushTimeoutMs() })
        }
        if ((!flushConfirmed && persistedEvents === undefined) || disposed) return
        const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : midDb
        if (!latestDb || !hasNoteWriteLease(latestDb, dispatchLease)) return
        const legacyKeyCache = new Map()
        let persistedIndex
        let persistedIndexKeys
        const getPersistedIndex = (needed) => {
          if (flushConfirmed) return undefined
          if (persistedIndex === undefined || [...needed].some(k => !persistedIndexKeys.has(k))) {
            persistedIndexKeys = new Set(needed)
            if (typeof idempotencyKey === 'string' && idempotencyKey !== '') persistedIndexKeys.add(idempotencyKey)
            persistedIndex = buildCommittedNoteIndex(persistedEvents, {
              legacyKeyCache,
              neededKeys: persistedIndexKeys,
            })
          }
          return persistedIndex
        }
        if (hasDirectNote) {
          const directRow = latestDb.listInbox(directWorkId, { afterSeq: directSeq - 1, unreadOnly: true, kind: 'note', limit: 1 })[0]
          const hasDirectRow = directRow?.seq === directSeq
          const directNote = hasDirectRow ? directRow : { seq: directSeq }
          const directKey = hasDirectRow ? noteStrongKey(directRow) : idempotencyKey
          const directEx = hasDirectRow ? directRow.payload?.exchangeId : source.exchangeId
          const directNeeded = new Set()
          if (typeof directKey === 'string' && directKey !== '') directNeeded.add(directKey)
          if (flushConfirmed || committedIndexMatchesNote(getPersistedIndex(directNeeded), directWorkId, directNote, directKey, directEx)) {
            // Single-row note ack: NEVER marks earlier unread waking messages read, and never
            // stamps `works.active_turn` (delayed flush completion could otherwise restore an
            // ended turn or clobber a newer turn's `activeTurn`).
            ackStoredNoteIfWritable(latestDb, directWorkId, directNote, dispatchLease)
          }
        }
        if (idempotencyKey !== undefined || exchangeId !== undefined) {
          const matching = collectUnreadNotesForSessionByKey(latestDb, sessionId, { idempotencyKey, exchangeId })
          const matchingIndex = matching.length > 0 ? getPersistedIndex(collectNeededStrongKeys(matching)) : undefined
          for (const { workId: noteWorkId, note } of matching) {
            const key = noteStrongKey(note)
            const exId = typeof note.payload?.exchangeId === 'string' && note.payload.exchangeId !== ''
              ? note.payload.exchangeId
              : undefined
            if (!sourceMatchesStoredNote(source, noteWorkId, note, key, exId, { legacyKeyCache })) continue
            if (!flushConfirmed && !committedIndexMatchesNote(matchingIndex, noteWorkId, note, key, exId)) {
              continue
            }
            ackStoredNoteIfWritable(latestDb, noteWorkId, note, dispatchLease)
          }
        }
      } catch (error) {
        if (!disposed && !isWriteLeaseLossError(error)) {
          rt.warn?.('ds-bot: durable flush for committed note %s on %s failed: %s', idempotencyKey ?? exchangeId ?? `${directWorkId}:${directSeq}`, sessionId, error?.message ?? error)
        }
      } finally {
        if (pendingCommittedNoteFlushes.get(flushKey) === run) pendingCommittedNoteFlushes.delete(flushKey)
      }
    })()
    pendingCommittedNoteFlushes.set(flushKey, run)
  }

  const markNoteSeenInSet = (already, workId, note, key, exchangeId) => {
    const hasKey = typeof key === 'string' && key !== ''
    const sk = noteSeqKey(workId, note.seq)
    if (hasKey) already.keys.add(key)
    if (sk !== undefined) already.seqKeys.add(sk)
    if (!hasKey && sk === undefined && typeof exchangeId === 'string' && exchangeId !== '') {
      already.weakExchangeIds.add(exchangeId)
    }
  }

  const appendStoredNotesToAgent = (agent, unreadNotes, { sessionId, committedCandidates } = {}) => {
    if (!agent || agent.status === 'disposed' || typeof agent.appendNote !== 'function') return 0
    if (!Array.isArray(unreadNotes) || unreadNotes.length === 0) return 0
    const targetSid = sessionId ?? agent.id ?? agent.session?.id
    const already = collectAlreadyPresentNoteIdentities(agent, [], {
      sessionId: targetSid,
      includePendingPreStep: agent.status === 'running',
      neededKeys: collectNeededStrongKeys(unreadNotes),
    })
    let appended = 0
    for (const { work, workId: noteWorkId, note } of unreadNotes) {
      if (work !== undefined && !currentNote(work, note)) continue
      if (!noteBelongsToSession(work, note, targetSid)) continue
      const built = buildStoredNoteMessage(noteWorkId, note)
      if (built === undefined) continue
      if (isNoteAlreadyPresent(already, noteWorkId, note, built.key, built.exchangeId)) {
        if (Array.isArray(committedCandidates) && isNoteCommitted(already, noteWorkId, note, built.key, built.exchangeId)) {
          committedCandidates.push({ workId: noteWorkId, note, key: built.key, exchangeId: built.exchangeId })
        }
        continue
      }
      const appendResult = agent.appendNote(built.message, { idempotencyKey: built.transportKey })
      if (appendResult?.alreadyDelivered === true) {
        // Do NOT mark `appendedNativeNotes` here: a cross-upgrade DSH transport-key collision
        // can report `alreadyDelivered` without actually storing this row, so leaving it out
        // of `appendedNativeNotes` keeps `agent/pre-step` fallback delivery intact unless
        // positive commit evidence confirms this exact row is durable in DSH.
        markNoteSeenInSet(already, noteWorkId, note, built.key, built.exchangeId)
        if (Array.isArray(committedCandidates)) {
          committedCandidates.push({
            workId: noteWorkId,
            note,
            key: built.key,
            exchangeId: built.exchangeId,
            requireEvidence: true,
          })
        }
        continue
      }
      recordAppendedNativeNote(agent, {
        key: built.key,
        workId: noteWorkId,
        seq: note.seq,
        exchangeId: built.exchangeId,
      })
      markNoteSeenInSet(already, noteWorkId, note, built.key, built.exchangeId)
      appended += 1
    }
    return appended
  }

  // D1 fallback + native safety net + D4 fallback pre-step hook (never marks newly prepended
  // SQLite notes read in pre-step; waits for durable `user/message` commit, while acknowledging
  // unread copies only after a bounded durability flush or persisted session log confirms them).
  // Even when native `zeroWakeNote` is supported, any unread SQLite note that missed immediate
  // `appendNote` (e.g. cold activation timeout or restart before flush) and is not yet present
  // on `agent` or in `decision.messages` is prepended here so direct chat turns never drop queued notes.
  ctx.on('agent/pre-step', async ({ agent, step, messages, signal }, next) => {
    const id = agent?.id ?? agent?.session?.id
    if (id !== undefined && step > 1 && fallbackYieldedSessions.has(id)) {
      return { kind: 'enter', messages: [] }
    }
    const proposed = await next()
    if (proposed?.kind === 'reject' || signal?.aborted || !Array.isArray(proposed?.messages)) return proposed
    const decision = await (rt.projectScheduledStep?.(id, proposed, step, agent) ?? proposed)
    // A schedule gate may collapse a noise-only batch into a reject, which carries no
    // messages at all: it must pass through untouched, exactly like a reject from next().
    if (decision?.kind === 'reject' || step !== 1 || id === undefined) return decision
    const gated = gateCoordinationStep(id, step, messages, decision)
    if (gated !== undefined) {
      if (gated.kind === 'enter' && Array.isArray(gated.messages) && gated.messages.length === 0
        && typeof rt.redriveInbox === 'function'
        && ((agent?.inbox?.nextTurn?.length ?? 0) > 0 || (agent?.inbox?.nextStep?.length ?? 0) > 0)) {
        const redrive = rt.redriveInbox
        void agent.whenIdle?.().then(() => { redrive(agent) }).catch(() => {})
      }
      return gated
    }
    if (!decision.messages.some(isWakingPreStepMessage) || (Array.isArray(messages) && !messages.some(isWakingPreStepMessage))) {
      return decision
    }
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.isClosed()) return decision
    const unreadNotes = collectUnreadNotesForSession(coordDb, id)
    if (unreadNotes.length === 0) return decision

    const already = collectAlreadyPresentNoteIdentities(
      agent,
      [...(Array.isArray(messages) ? messages : []), ...decision.messages],
      { sessionId: id, includePendingPreStep: false, neededKeys: collectNeededStrongKeys(unreadNotes) },
    )
    const toPrepend = []
    const attachedEntries = []
    const committedCandidates = []
    for (const { workId: noteWorkId, note } of unreadNotes) {
      const built = buildStoredNoteMessage(noteWorkId, note)
      if (built === undefined) continue
      if (isNoteAlreadyPresent(already, noteWorkId, note, built.key, built.exchangeId)) {
        if (isNoteCommitted(already, noteWorkId, note, built.key, built.exchangeId)) {
          committedCandidates.push({ workId: noteWorkId, note, key: built.key, exchangeId: built.exchangeId })
        }
        continue
      }
      markNoteSeenInSet(already, noteWorkId, note, built.key, built.exchangeId)
      toPrepend.push(built.message)
      attachedEntries.push({ workId: noteWorkId, seq: note.seq, ...(built.key !== undefined ? { key: built.key } : {}) })
    }
    if (committedCandidates.length > 0) {
      await ackCommittedNotesAfterPersist(id, agent, committedCandidates, {
        coordDb,
        dispatchLease: rt.teamWriteLease?.(),
        signal,
      })
    }
    if (signal?.aborted || toPrepend.length === 0) return decision
    pendingFallbackNoteAcks.set(id, { entries: attachedEntries })
    return {
      ...decision,
      messages: [...toPrepend, ...decision.messages],
    }
  })

  // D1: Zero-wake silent note delivery.
  const hasNoteWriteLease = (coordDb, dispatchLease) => {
    if (disposed || rt.readOnly?.() !== undefined) return false
    if (coordDb) return hasDispatchLease(coordDb, dispatchLease)
    if (typeof rt.teamWriteLease === 'function') {
      if (dispatchLease === undefined) return false
      if (typeof rt.assertTeamWriteLease === 'function') {
        try {
          rt.assertTeamWriteLease(dispatchLease)
        } catch (error) {
          if (isWriteLeaseLossError(error)) return false
          throw error
        }
      }
    }
    return true
  }

  const activationTimeoutMs = () => positiveTimeoutMs(rt.dispatchActivationTimeoutMs, DISPATCH_ACTIVATION_TIMEOUT_MS)
  const flushTimeoutMs = () => positiveTimeoutMs(rt.dispatchFlushTimeoutMs, DISPATCH_FLUSH_TIMEOUT_MS)
  const activationCancelTimeoutMs = () => positiveTimeoutMs(rt.dispatchActivationCancelTimeoutMs, DISPATCH_ACTIVATION_CANCEL_TIMEOUT_MS)

  async function replayPendingNotesToAgent(sessionId, {
    agent: initialAgent,
    dispatchLease,
    hintWorkId,
    resolveIfCold = false,
    flush = false,
  } = {}) {
    if (disposed || rt.readOnly?.() !== undefined || typeof sessionId !== 'string' || sessionId === '') return 0
    const lease = dispatchLease !== undefined ? dispatchLease : rt.teamWriteLease?.()
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.isClosed() || !hasNoteWriteLease(coordDb, lease)) return 0
    if (collectUnreadNotesForSession(coordDb, sessionId, { hintWorkId }).length === 0) return 0

    const run = async () => {
      const currentDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      if (disposed || !currentDb || currentDb.isClosed() || !hasNoteWriteLease(currentDb, lease)) return 0
      const live = ctx.get?.('agents')?.get?.(sessionId)
      let agent = live ?? (initialAgent?.status !== 'disposed' ? initialAgent : undefined)
      if (!agent && resolveIfCold && dshCapabilities().zeroWakeNote && typeof rt.resolveAgent === 'function') {
        const actBudgetMs = activationTimeoutMs()
        agent = await boundedDispatchStage(
          () => rt.resolveAgent(sessionId, { activationTimeoutMs: actBudgetMs, activationCancelTimeoutMs: activationCancelTimeoutMs() }),
          'session activation',
          sessionId,
          actBudgetMs,
          {
            onLateRejection: (lateError, { elapsedMs }) => {
              rt.warn?.(
                'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s elapsedMs=%d errorCode=%s',
                'session activation',
                sessionId,
                elapsedMs,
                safeDispatchErrorCode(lateError),
              )
            },
          },
        ).catch(() => undefined)
      }
      if (!agent || agent.status === 'disposed' || typeof agent.appendNote !== 'function') return 0
      const postDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      if (disposed || !postDb || postDb.isClosed() || !hasNoteWriteLease(postDb, lease)) return 0
      const unreadNotes = collectUnreadNotesForSession(postDb, sessionId, { hintWorkId })
      if (unreadNotes.length === 0) return 0
      const committedCandidates = []
      const appended = appendStoredNotesToAgent(agent, unreadNotes, { sessionId, committedCandidates })
      if (committedCandidates.length > 0) {
        await ackCommittedNotesAfterPersist(sessionId, agent, committedCandidates, {
          coordDb: postDb,
          dispatchLease: lease,
        })
      }
      if (appended > 0 && flush && typeof ctx.sessions?.flush === 'function') {
        const flBudgetMs = flushTimeoutMs()
        await boundedDispatchStage(
          () => ctx.sessions.flush(agent.session),
          'session flush',
          sessionId,
          flBudgetMs,
          {
            onLateRejection: (lateError, { elapsedMs }) => {
              rt.warn?.(
                'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s elapsedMs=%d errorCode=%s',
                'session flush',
                sessionId,
                elapsedMs,
                safeDispatchErrorCode(lateError),
              )
            },
          },
        ).catch(() => {})
      }
      return appended
    }

    return typeof rt.withSessionLease === 'function'
      ? await rt.withSessionLease(sessionId, run)
      : await run()
  }

  async function drainPendingNotes(sessionId, { agent, flush = false } = {}) {
    try {
      return await replayPendingNotesToAgent(sessionId, {
        agent,
        resolveIfCold: true,
        flush,
      })
    } catch (error) {
      if (isWriteLeaseLossError(error)) return 0
      rt.warn?.(
        'ds-bot: draining pending silent notes for %s failed errorCode=%s',
        sessionId,
        safeDispatchErrorCode(error),
      )
      return 0
    }
  }

  async function dispatchNote(target, msgSpec, opts = {}) {
    const idempotencyKey = opts.idempotencyKey ?? opts.dedupKey ?? msgSpec?.source?.idempotencyKey ?? msgSpec?.source?.exchangeId ?? `note_${randomUUID()}`
    if (disposed || rt.readOnly?.() !== undefined) {
      return { delivered: false, queuedInDb: false, idempotencyKey }
    }
    const dispatchLease = rt.teamWriteLease?.()
    let coordDb
    try {
      coordDb = rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { delivered: false, queuedInDb: false, idempotencyKey }
      throw error
    }
    if (!hasNoteWriteLease(coordDb, dispatchLease)) {
      return { delivered: false, queuedInDb: false, idempotencyKey }
    }

    let workId = opts.workId
    let sessionId = opts.sessionId
    const explicitSessionId = typeof opts.sessionId === 'string' && opts.sessionId !== '' ? opts.sessionId : undefined
    let noteTargetSessionId
    let retiredForegroundTarget = false
    let parkedTerminalNote = false
    const dbOpen = Boolean(coordDb && !coordDb.isClosed())
    const rawTarget = typeof target === 'string' && target !== '' ? target : undefined
    const targetFgPrefixBotId = !workId && rawTarget !== undefined
      ? (rawTarget.startsWith('fg:') ? rawTarget.slice(3)
          : (rawTarget.startsWith('foreground:') ? rawTarget.slice('foreground:'.length) : undefined))
      : undefined
    const hasLiveOrOwnedSessionRecord = (botId, sid) => {
      if (typeof botId !== 'string' || botId === '' || typeof sid !== 'string' || sid === '') return false
      if (ctx.get?.('agents')?.get?.(sid) !== undefined) return true
      if (threadOfPart(rt.botOf?.(botId), sid)?.thread === 'task') return true
      if (rt.groupOwners?.get?.(sid)?.botId === botId || rt.taskOwners?.get?.(sid)?.botId === botId) return true
      if (typeof rt.selfOf === 'function' && rt.selfOf(sid) === botId) return true
      const rooms = rt.state?.rooms
      if (rooms && typeof rooms === 'object') {
        for (const room of Object.values(rooms)) {
          if (room?.sessions?.[botId] === sid) return true
        }
      }
      if (dbOpen && typeof coordDb.listWorksBySessionId === 'function'
        && coordDb.listWorksBySessionId(sid, { activeOnly: true, limit: 1 }).length > 0) {
        return true
      }
      return false
    }
    const shouldParkTerminalWork = (candidate, sid) => (
      candidate === undefined
      || candidate.status === 'stopping'
      || hasLiveOrOwnedSessionRecord(candidate.botId, sid)
    )
    const effectiveDedupKey = opts.dedupKey ?? idempotencyKey
    let reusedExistingNote
    const ensureFgWorkFor = (botId) => {
      if (!dbOpen || typeof botId !== 'string' || botId === '') return { work: undefined, leaseLost: false }
      const existing = coordDb.getForegroundWork(botId)
      if (existing !== undefined) return { work: existing, leaseLost: false }
      if (coordDb.readonly) return { work: undefined, leaseLost: false }
      const fgBot = rt.botOf?.(botId)
      if (fgBot === undefined) return { work: undefined, leaseLost: false }
      try {
        return {
          work: coordDb.ensureForegroundWork({
            botId: fgBot.id,
            sessionId: rt.chatOf?.(fgBot.id) ?? fgBot.sessionId ?? null,
            privacyScoped: fgBot.private === true,
            visibility: fgBot.private === true ? 'private' : 'private',
          }).work,
          leaseLost: false,
        }
      } catch (error) {
        if (isWriteLeaseLossError(error)) return { work: undefined, leaseLost: true }
        throw error
      }
    }
    let work = workId && dbOpen ? coordDb.getWork(workId) : undefined
    let addressedByWork = Boolean(workId)
    let chatBotId
    let ownChat = false
    if (!workId && rawTarget !== undefined) {
      const byAddress = dbOpen ? (coordDb.getWork(rawTarget) ?? coordDb.getWorkByLogicalAddress(rawTarget)) : undefined
      addressedByWork = byAddress !== undefined
      work = byAddress ?? (dbOpen ? coordDb.getWorkBySessionId(rawTarget) : undefined)
      chatBotId = byAddress === undefined ? rt.chatOwners?.get?.(rawTarget) : undefined
      if (byAddress === undefined && chatBotId === undefined && work?.botId && rt.chatOf?.(work.botId) === rawTarget) {
        chatBotId = work.botId
      }
      // A delegation can share the Bot's own session. Only that live chat can
      // fall back to foreground; explicit work addresses keep their scope.
      ownChat = chatBotId !== undefined && rt.chatOf?.(chatBotId) === rawTarget
      if (ownChat && work?.kind !== 'foreground' && !isActiveNoteContainer(work)) work = undefined
      workId = work?.workId
    }
    const rawTargetSessionId = !addressedByWork && targetFgPrefixBotId === undefined ? rawTarget : undefined
    const initialBotId = work?.botId ?? targetFgPrefixBotId ?? (ownChat ? chatBotId : undefined)
      ?? (rawTargetSessionId !== undefined ? findRetiredForegroundBot(rawTargetSessionId) : undefined)
    if (explicitSessionId !== undefined && initialBotId !== undefined) {
      const sameNonRetiredWorkSession = work?.sessionId === explicitSessionId
        && !isRetiredForegroundSessionForBot(initialBotId, explicitSessionId)
      if (!sameNonRetiredWorkSession && explicitSessionScopeForBot(coordDb, initialBotId, explicitSessionId).kind === 'foreign') {
        return { delivered: false, queuedInDb: false, idempotencyKey }
      }
    }
    const tryReuseExistingNote = (sourceWorkId, botId, sid) => {
      if (!dbOpen || coordDb.readonly || typeof coordDb.findNoteByKey !== 'function') return false
      const existing = coordDb.findNoteByKey({
        workId: sourceWorkId,
        botId,
        sessionId: sid,
        dedupKey: effectiveDedupKey,
        idempotencyKey,
      })
      if (existing === undefined) return false
      const existingWork = existing.workId === work?.workId ? work : coordDb.getWork(existing.workId)
      const sameSession = existingWork?.sessionId === sid || scopedNoteTarget(existing) === sid
      if (!sameSession || !noteBelongsToSession(existingWork, existing, sid)) return false
      work = existingWork ?? work
      workId = existing.workId
      noteTargetSessionId = scopedNoteTarget(existing)
      sessionId ??= sid
      reusedExistingNote = existing
      return true
    }
    const candidateSessionId = explicitSessionId ?? rawTargetSessionId ?? work?.sessionId
    const retiredBotId = candidateSessionId !== undefined
      ? findRetiredForegroundBot(candidateSessionId, initialBotId)
      : undefined
    if (retiredBotId !== undefined && (initialBotId === undefined || retiredBotId === initialBotId)) {
      // Retired `/new-part` DM segments (even when addressed by raw sessionId or via a
      // historical task workId) stay queued on `fg:<botId>` for the live foreground part
      // to drain and never write into or cold-activate the retired segment.
      retiredForegroundTarget = true
      noteTargetSessionId = undefined
      const ensured = ensureFgWorkFor(retiredBotId)
      if (ensured.leaseLost) return { delivered: false, queuedInDb: false, idempotencyKey }
      work = ensured.work
      workId = work?.workId
    } else if (work !== undefined && work.kind !== 'foreground') {
      if (!isActiveNoteContainer(work)) {
        const parkSessionId = explicitSessionId ?? rawTargetSessionId ?? work.sessionId
        const parkScope = parkSessionId !== undefined && work.botId
          ? explicitSessionScopeForBot(coordDb, work.botId, parkSessionId)
          : { kind: 'none' }
        if (parkScope.kind === 'foreign') {
          return { delivered: false, queuedInDb: false, idempotencyKey }
        }
        if (parkScope.kind === 'owned-non-foreground') {
          // Never archive non-foreground notes onto a reachable terminal or stopping work;
          // park them unread on `fg:<botId>` with `targetSessionId` (and no foregroundGeneration).
          // Terminal works targeting an unreachable session with no live agent, active work, or
          // Bot/room record keep archiving regardless of addressing form (logicalAddress, workId,
          // or raw sessionId) so unreachable notes cannot mark the ledger delivered or stall
          // `fg:<botId>`'s consumed watermark; finished own-chat works also keep archiving (#3204).
          if (shouldParkTerminalWork(work, parkSessionId) && !tryReuseExistingNote(work.workId, work.botId, parkSessionId)) {
            const ensured = ensureFgWorkFor(work.botId)
            if (ensured.leaseLost) return { delivered: false, queuedInDb: false, idempotencyKey }
            if (ensured.work !== undefined) {
              work = ensured.work
              workId = work.workId
              noteTargetSessionId = parkSessionId
              parkedTerminalNote = true
            }
          }
        }
      }
    } else if (!workId && !work) {
      const fgBotId = targetFgPrefixBotId ?? (ownChat ? chatBotId : undefined)
      const fgBot = fgBotId ? rt.botOf?.(fgBotId) : undefined
      if (fgBot !== undefined) {
        const explicitScope = explicitSessionId !== undefined
          ? explicitSessionScopeForBot(coordDb, fgBot.id, explicitSessionId)
          : undefined
        if (explicitScope?.kind === 'foreign') {
          return { delivered: false, queuedInDb: false, idempotencyKey }
        }
        if (explicitScope?.kind === 'owned-non-foreground' && isActiveNoteContainer(explicitScope.work)) {
          work = explicitScope.work
          workId = work.workId
          noteTargetSessionId = explicitSessionId
        } else if (explicitScope?.kind === 'owned-non-foreground' && explicitScope.work !== undefined && !shouldParkTerminalWork(explicitScope.work, explicitSessionId)) {
          work = explicitScope.work
          workId = work.workId
        } else if (explicitScope?.kind === 'owned-non-foreground' && tryReuseExistingNote(explicitScope.work?.workId, fgBot.id, explicitSessionId)) {
          // Reused existing non-archived session note without parking a duplicate copy on `fg:<botId>`.
        } else if (dbOpen && !coordDb.readonly) {
          const ensured = ensureFgWorkFor(fgBot.id)
          if (ensured.leaseLost) return { delivered: false, queuedInDb: false, idempotencyKey }
          work = ensured.work
          workId = work?.workId
        } else if (explicitScope?.kind === 'owned-non-foreground') {
          noteTargetSessionId = explicitSessionId
        }
      }
    }
    if (!retiredForegroundTarget && !parkedTerminalNote && reusedExistingNote === undefined && work?.kind === 'foreground' && explicitSessionId !== undefined) {
      const scope = explicitSessionScope(coordDb, work, explicitSessionId)
      if (scope.kind === 'owned-non-foreground') {
        // Never re-bind onto a reachable terminal or stopping work: `receiveMessage` auto-archives
        // notes on terminal works, which hides them from SQLite fallback drains. Unreachable
        // terminal works archive directly instead of stranding a scoped note on `fg:<botId>`.
        if (isActiveNoteContainer(scope.work)) {
          noteTargetSessionId = explicitSessionId
          workId = scope.work.workId
          work = scope.work
        } else if (scope.work !== undefined && !shouldParkTerminalWork(scope.work, explicitSessionId)) {
          workId = scope.work.workId
          work = scope.work
        } else if (!tryReuseExistingNote(scope.work?.workId, work.botId, explicitSessionId)) {
          noteTargetSessionId = explicitSessionId
        }
      } else if (scope.kind === 'foreign') {
        return { delivered: false, queuedInDb: false, idempotencyKey }
      }
    }
    const generation = noteTargetSessionId === undefined ? foregroundNoteGeneration(work) : undefined
    sessionId ??= noteTargetSessionId ?? (generation !== undefined ? rt.chatOf?.(work.botId) : undefined) ?? (opts.workId ? undefined : work?.sessionId)
    if (!sessionId && typeof target === 'string') {
      sessionId = rt.resolveLogicalSession?.(target) ?? target
    }

    let queuedInDb = false
    let note
    if (reusedExistingNote !== undefined) {
      note = reusedExistingNote
      queuedInDb = reusedExistingNote.archived !== true
    } else if (workId && coordDb && !coordDb.readonly && !coordDb.isClosed()) {
      const renderedText = typeof msgSpec === 'string'
        ? msgSpec
        : (typeof msgSpec?.text === 'string' ? msgSpec.text : textOf(msgSpec?.content))
      const contentBlocks = Array.isArray(msgSpec?.content) ? msgSpec.content : []
      const msgFiles = contentBlocks.filter(b => b?.type === 'file' && b.attachment !== undefined).map(b => b.attachment)
      const msgImages = contentBlocks.filter(b => b?.type === 'image' && b.attachment !== undefined).map(b => b.attachment)
      const basePayload = opts.payload && typeof opts.payload === 'object' ? opts.payload : {}
      const notePayload = {
        ...basePayload,
        renderedText,
        ...(basePayload.role === undefined && typeof msgSpec?.source?.role === 'string' ? { role: msgSpec.source.role } : {}),
        ...(basePayload.exchangeId === undefined && typeof msgSpec?.source?.exchangeId === 'string' ? { exchangeId: msgSpec.source.exchangeId } : {}),
        ...(basePayload.fromName === undefined && basePayload.senderName === undefined && typeof msgSpec?.source?.senderName === 'string' ? { senderName: msgSpec.source.senderName } : {}),
        ...(basePayload.workRef === undefined && typeof msgSpec?.source?.workRef === 'string' ? { workRef: msgSpec.source.workRef } : {}),
        ...(!Array.isArray(basePayload.files) && msgFiles.length > 0 ? { files: msgFiles } : {}),
        ...(!Array.isArray(basePayload.images) && msgImages.length > 0 ? { images: msgImages } : {}),
        ...(generation !== undefined ? { foregroundGeneration: generation } : {}),
      }
      if (noteTargetSessionId !== undefined) {
        notePayload.targetSessionId = noteTargetSessionId
        delete notePayload.foregroundGeneration
      } else {
        delete notePayload.targetSessionId
      }
      try {
        const recv = coordDb.receiveMessage({
          workId,
          kind: 'note',
          dedupKey: effectiveDedupKey,
          senderAddress: opts.senderAddress,
          senderBotId: opts.senderBotId,
          bodyPreview: opts.bodyPreview ?? renderedText.slice(0, 400),
          payload: notePayload,
          dshIdempotencyKey: idempotencyKey,
          wake: false,
        })
        note = recv?.message
        queuedInDb = recv?.archived !== true
      } catch (error) {
        if (isWriteLeaseLossError(error)) return { delivered: false, queuedInDb: false, idempotencyKey }
        throw error
      }
    }

    const archivedScopedNote = note !== undefined
      && !queuedInDb
      && note.archived === true
      && noteTargetSessionId !== undefined
      && typeof sessionId === 'string'
      && sessionId !== ''
      && scopedNoteTarget(note) === sessionId
    if (
      retiredForegroundTarget
      || (reusedExistingNote !== undefined && reusedExistingNote.readAt != null)
      || (note !== undefined && !archivedScopedNote && (!queuedInDb || note.readAt != null))
    ) {
      return { delivered: false, queuedInDb, idempotencyKey }
    }
    if (sessionId) {
      if (findRetiredForegroundBot(sessionId, work?.botId ?? initialBotId) !== undefined) {
        return { delivered: false, queuedInDb, idempotencyKey }
      }
      if (work?.kind === 'foreground' && noteTargetSessionId === undefined && typeof rt.chatOf === 'function' && rt.chatOf(work.botId) !== sessionId) {
        return { delivered: false, queuedInDb, idempotencyKey }
      }
      const runNative = async () => {
        const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
        const actBudgetMs = activationTimeoutMs()
        let actTimedOut = false
        const actStartedAt = performance.now()
        const agent = liveAgent ?? (dshCapabilities().zeroWakeNote && typeof rt.resolveAgent === 'function'
          ? await boundedDispatchStage(
              () => rt.resolveAgent(sessionId, { activationTimeoutMs: actBudgetMs, activationCancelTimeoutMs: activationCancelTimeoutMs() }),
              'session activation',
              sessionId,
              actBudgetMs,
              {
                onTimeout: ({ elapsedMs, timeoutMs }) => {
                  actTimedOut = true
                  rt.warn?.(
                    'ds-bot: dispatchNote stage timed out stage=%s sessionId=%s idempotencyKey=%s queuedInDb=%s elapsedMs=%d budgetMs=%d',
                    'session activation',
                    sessionId,
                    idempotencyKey,
                    queuedInDb,
                    elapsedMs,
                    Math.round(timeoutMs),
                  )
                },
                onLateRejection: (lateError, { elapsedMs }) => {
                  rt.warn?.(
                    'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s idempotencyKey=%s elapsedMs=%d errorCode=%s',
                    'session activation',
                    sessionId,
                    idempotencyKey,
                    elapsedMs,
                    safeDispatchErrorCode(lateError),
                  )
                },
                onLateSettle: ({ rejected, value: lateAgent }) => {
                  if (rejected || !lateAgent) return
                  void replayPendingNotesToAgent(sessionId, {
                    agent: lateAgent,
                    dispatchLease,
                    hintWorkId: workId,
                    flush: true,
                  }).catch((lateReplayError) => {
                    rt.warn?.(
                      'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s idempotencyKey=%s elapsedMs=%d errorCode=%s',
                      'note replay',
                      sessionId,
                      idempotencyKey,
                      Math.max(0, Math.round(performance.now() - actStartedAt)),
                      safeDispatchErrorCode(lateReplayError),
                    )
                  })
                },
              },
            ).catch((error) => {
              if (!actTimedOut && error?.code === 'session/activation-timeout') {
                rt.warn?.(
                  'ds-bot: dispatchNote stage timed out stage=%s sessionId=%s idempotencyKey=%s queuedInDb=%s elapsedMs=%d budgetMs=%d',
                  'session activation',
                  sessionId,
                  idempotencyKey,
                  queuedInDb,
                  Math.max(0, Math.round(performance.now() - actStartedAt)),
                  Math.round(actBudgetMs),
                )
              }
              return undefined
            })
          : undefined)
        const currentDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : coordDb
        if ((coordDb && (!currentDb || currentDb.isClosed())) || !hasNoteWriteLease(currentDb ?? coordDb, dispatchLease)) {
          return { delivered: false, queuedInDb, idempotencyKey }
        }
        const liveNow = ctx.get?.('agents')?.get?.(sessionId)
        const targetAgent = liveNow ?? agent
        if (!targetAgent || targetAgent.status === 'disposed' || typeof targetAgent.appendNote !== 'function') {
          return { delivered: false, queuedInDb, idempotencyKey }
        }
        const latestWork = (workId && currentDb && !currentDb.isClosed())
          ? (currentDb.getWork(workId) ?? work)
          : work
        if (findRetiredForegroundBot(sessionId, latestWork?.botId ?? work?.botId ?? initialBotId) !== undefined) {
          return { delivered: false, queuedInDb, idempotencyKey }
        }
        if (latestWork?.kind === 'foreground') {
          const explicitScope = noteTargetSessionId !== undefined && sessionId === noteTargetSessionId
            ? explicitSessionScope(currentDb ?? coordDb, latestWork, sessionId)
            : undefined
          if (explicitScope !== undefined) {
            if (explicitScope.kind !== 'owned-non-foreground') {
              return { delivered: false, queuedInDb, idempotencyKey }
            }
          } else if (typeof rt.chatOf === 'function' && rt.chatOf(latestWork.botId) !== sessionId) {
            return { delivered: false, queuedInDb, idempotencyKey }
          }
        } else if (typeof latestWork?.sessionId === 'string' && latestWork.sessionId !== '' && latestWork.sessionId !== sessionId) {
          return { delivered: false, queuedInDb, idempotencyKey }
        }
        if (note !== undefined) {
          if ((!queuedInDb && !archivedScopedNote) || !currentNote(latestWork, note)) {
            return { delivered: false, queuedInDb, idempotencyKey }
          }
          if (workId && currentDb && !currentDb.isClosed() && Number.isInteger(note.seq) && typeof currentDb.listInbox === 'function') {
            const storedRow = currentDb.listInbox(workId, {
              afterSeq: note.seq - 1,
              ...(archivedScopedNote ? {} : { unreadOnly: true }),
              includeNotes: true,
              limit: 1,
            })[0]
            const rowStateValid = storedRow !== undefined && (archivedScopedNote
              ? storedRow.archived === true
              : (storedRow.readAt == null && storedRow.archived !== true))
            if (!rowStateValid || storedRow.seq !== note.seq || storedRow.kind !== 'note' || !currentNote(latestWork, storedRow) || !noteBelongsToSession(latestWork, storedRow, sessionId)) {
              return { delivered: false, queuedInDb, idempotencyKey }
            }
          }
        }
        const baseMsg = typeof msgSpec === 'string'
          ? createUserMessage({
              content: [{ type: 'text', text: msgSpec }],
              source: {
                kind: SOURCE_KIND,
                form: 'relay',
                role: 'note',
                silent: true,
              },
            })
          : msgSpec
        const userMessage = {
          ...baseMsg,
          source: {
            ...(baseMsg?.source ?? { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true }),
            idempotencyKey,
            ...(workId && Number.isInteger(note?.seq) && idempotencyKey === `coord-note:${workId}:${note.seq}` ? { coordExplicitKey: true } : {}),
            ...(workId ? { coordWorkId: workId } : {}),
            ...(Number.isInteger(note?.seq) ? { coordNoteSeq: note.seq } : {}),
          },
        }
        const singleNeededKeys = collectNeededStrongKeys([{ note, key: idempotencyKey }])
        const already = collectAlreadyPresentNoteIdentities(targetAgent, [], {
          sessionId,
          includePendingPreStep: targetAgent.status === 'running',
          neededKeys: singleNeededKeys,
        })
        if (isNoteAlreadyPresent(already, workId, note, idempotencyKey, userMessage.source?.exchangeId)) {
          if (note !== undefined && queuedInDb && !archivedScopedNote
            && isNoteCommitted(already, workId, note, idempotencyKey, userMessage.source?.exchangeId)) {
            await ackCommittedNotesAfterPersist(
              sessionId,
              targetAgent,
              [{ workId, note, key: idempotencyKey, exchangeId: userMessage.source?.exchangeId }],
              { coordDb: currentDb, dispatchLease },
            )
          }
          return { delivered: true, queuedInDb, idempotencyKey }
        }
        const appendResult = targetAgent.appendNote(userMessage, { idempotencyKey: explicitNoteTransportKey(idempotencyKey) })
        const reportedAlreadyDelivered = appendResult?.alreadyDelivered === true
        if (!reportedAlreadyDelivered) {
          recordAppendedNativeNote(targetAgent, {
            key: idempotencyKey,
            workId,
            seq: note?.seq,
            exchangeId: userMessage.source?.exchangeId,
          })
        }
        const preFlushLiveEvents = reportedAlreadyDelivered && typeof targetAgent.session?.snapshotEvents === 'function'
          ? targetAgent.session.snapshotEvents()
          : undefined
        let flushConfirmed = false
        if (typeof ctx.sessions?.flush === 'function') {
          const flBudgetMs = flushTimeoutMs()
          try {
            const flushed = await boundedDispatchStage(
              () => ctx.sessions.flush(targetAgent.session),
              'session flush',
              sessionId,
              flBudgetMs,
              {
                onTimeout: ({ elapsedMs, timeoutMs }) => {
                  rt.warn?.(
                    'ds-bot: dispatchNote stage timed out stage=%s sessionId=%s idempotencyKey=%s queuedInDb=%s elapsedMs=%d budgetMs=%d',
                    'session flush',
                    sessionId,
                    idempotencyKey,
                    queuedInDb,
                    elapsedMs,
                    Math.round(timeoutMs),
                  )
                },
                onLateRejection: (lateError, { elapsedMs }) => {
                  rt.warn?.(
                    'ds-bot: dispatchNote late stage failure stage=%s sessionId=%s idempotencyKey=%s elapsedMs=%d errorCode=%s',
                    'session flush',
                    sessionId,
                    idempotencyKey,
                    elapsedMs,
                    safeDispatchErrorCode(lateError),
                  )
                },
              },
            )
            flushConfirmed = flushed !== false
          } catch {
            flushConfirmed = false
          }
        }
        if (reportedAlreadyDelivered) {
          // A preserved pre-upgrade DSH dedup entry can return `alreadyDelivered: true` for a
          // colliding transport key without writing this note. Require positive commit evidence
          // for THIS note before acknowledging SQLite, and confirm actual presence before
          // reporting `delivered: true`.
          const noteExchangeId = userMessage.source?.exchangeId
          const legacyKeyCache = new Map()
          const confirmedInLive = flushConfirmed
            && Array.isArray(preFlushLiveEvents)
            && eventsContainCommittedNote(preFlushLiveEvents, workId, note, idempotencyKey, noteExchangeId, { legacyKeyCache })
          let confirmedOnDisk = false
          if (!confirmedInLive && !disposed) {
            const persistedEvents = await readPersistedNoteEvidenceBounded(sessionId, { timeoutMs: flushTimeoutMs() })
            confirmedOnDisk = Array.isArray(persistedEvents)
              && eventsContainCommittedNote(persistedEvents, workId, note, idempotencyKey, noteExchangeId, { legacyKeyCache })
          }
          const confirmedCommitted = confirmedInLive || confirmedOnDisk
          if (confirmedCommitted && note !== undefined && queuedInDb && !archivedScopedNote) {
            const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : currentDb
            ackStoredNoteIfWritable(latestDb, workId, note, dispatchLease)
          }
          let confirmedPresent = confirmedCommitted
          if (!confirmedPresent) {
            const postAlready = collectAlreadyPresentNoteIdentities(targetAgent, [], {
              sessionId,
              includePendingPreStep: targetAgent.status === 'running',
              neededKeys: singleNeededKeys,
            })
            confirmedPresent = isNoteAlreadyPresent(postAlready, workId, note, idempotencyKey, noteExchangeId)
          }
          return { delivered: confirmedPresent, queuedInDb, idempotencyKey }
        }
        return { delivered: true, queuedInDb, idempotencyKey }
      }
      return typeof rt.withSessionLease === 'function'
        ? await rt.withSessionLease(sessionId, runNative)
        : await runNative()
    }
    return { delivered: false, queuedInDb, idempotencyKey }
  }

  // Detects when DSH skipped indexing a corrupt persisted `.jsonl` file on disk and
  // reported `SESSION_QUERY_SESSION_NOT_FOUND` / `session/not-found`: in that case
  // cold-read MUST fail closed (`session/log_unreadable`) so recovery pauses as
  // `needs_verification` rather than fabricating `not_found` and blindly re-running.
  const persistedSessionProbeRoots = () => {
    const roots = new Set()
    const persistenceRoot = ctx.get?.('sessionPersistence')?.root
    if (typeof persistenceRoot === 'string' && persistenceRoot !== '') roots.add(persistenceRoot)
    if (typeof rt.dshHome === 'string' && rt.dshHome !== '') roots.add(join(rt.dshHome, 'sessions'))
    if (typeof rt.home === 'string' && rt.home !== '') {
      roots.add(join(rt.home, 'sessions'))
      roots.add(join(dirname(rt.home), 'sessions'))
    }
    return roots
  }
  const hasPersistedSessionFileOnDisk = createPersistedSessionFileProbe(persistedSessionProbeRoots)

  const handleNotFoundSessionError = async (sessionId, error) => {
    if (await hasPersistedSessionFileOnDisk(sessionId)) {
      throw Object.assign(
        new Error(`Persisted session log for ${sessionId} exists on disk but could not be read/indexed`),
        { code: 'session/log_unreadable', cause: error },
      )
    }
    return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
  }

  // Native D2 `deliveryStatus` / `queryDeliveryStatus` internally maps `SESSION_QUERY_SESSION_NOT_FOUND`
  // to `{ status: 'not_found' }`. When a persisted `.jsonl` file exists on disk for a cold session,
  // probe `observeSession` once (disposing the lease immediately) to distinguish a valid session whose
  // delivery never arrived (B1 -> `not_found`) from a corrupt-header file skipped by the scanner (B6a -> fail closed).
  const verifyNotFoundAgainstDisk = async (sessionId, result, signal) => {
    if (result?.status !== 'not_found') return result
    if (ctx.get?.('agents')?.get?.(sessionId) !== undefined) return result
    if (!await hasPersistedSessionFileOnDisk(sessionId)) return result
    const sessionQuery = ctx.get?.('sessionQuery')
    if (typeof sessionQuery?.observeSession !== 'function') return result
    let obs
    try {
      obs = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal })
      return result
    } catch (probeError) {
      if (isNotFoundSessionError(probeError)) return handleNotFoundSessionError(sessionId, probeError)
      throw probeError
    } finally {
      obs?.[Symbol.dispose]?.()
    }
  }

  // D2: Cold-read-safe delivery status query (never hydrates cold agents; propagates real I/O & corrupt-log errors).
  async function queryDeliveryStatus(sessionId, query, { liveStatus, signal } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
    }
    if (typeof ctx.sessionController?.deliveryStatus === 'function') {
      try {
        const res = await ctx.sessionController.deliveryStatus({
          sessionId,
          ...query,
        }, signal)
        return await verifyNotFoundAgainstDisk(sessionId, res, signal)
      } catch (error) {
        if (isNotFoundSessionError(error)) return handleNotFoundSessionError(sessionId, error)
        throw error
      }
    }
    const sessionQuery = ctx.get?.('sessionQuery')
    if (typeof sessionQuery?.queryDeliveryStatus === 'function') {
      try {
        const res = await sessionQuery.queryDeliveryStatus(sessionId, query, { signal })
        return await verifyNotFoundAgainstDisk(sessionId, res, signal)
      } catch (error) {
        if (isNotFoundSessionError(error)) return handleNotFoundSessionError(sessionId, error)
        throw error
      }
    }
    const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
    if (liveAgent && typeof liveAgent.getDeliveryStatus === 'function') {
      return liveAgent.getDeliveryStatus(query)
    }
    const effectiveLiveStatus = liveStatus ?? (liveAgent ? liveAgent.status : 'idle')
    if (liveAgent && typeof liveAgent.session?.snapshotEvents === 'function') {
      return inspectDeliveryStatusFromEvents(liveAgent.session.snapshotEvents(), query, {
        inheritedEventCount: liveAgent.session.inheritedEventCount ?? 0,
        liveStatus: effectiveLiveStatus,
        liveInbox: liveAgent.inbox,
      })
    }
    if (typeof sessionQuery?.observeSession === 'function') {
      let obs
      try {
        obs = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal })
        const events = Array.isArray(obs?.events) ? obs.events : (Array.isArray(obs?.records) ? obs.records.map(r => r.event) : [])
        return inspectDeliveryStatusFromEvents(events, query, {
          inheritedEventCount: obs?.inheritedEventCount ?? 0,
          liveStatus: effectiveLiveStatus,
        })
      } catch (error) {
        if (isNotFoundSessionError(error)) return handleNotFoundSessionError(sessionId, error)
        throw error
      } finally {
        obs?.[Symbol.dispose]?.()
      }
    }
    if (hasSessionEventsReader(ctx.sessionController)) {
      const pages = []
      let beforeSeq
      let truncated = false
      const effectiveSignal = signal ?? new AbortController().signal
      try {
        for (let i = 0; i < 20; i += 1) {
          const page = await readSessionEventsPage(ctx.sessionController, {
            address: { kind: 'session', sessionId },
            ...(beforeSeq !== undefined ? { beforeSeq } : {}),
            maxMessages: 200,
          }, effectiveSignal)
          const events = (page.records ?? []).map(r => r.event).filter(Boolean)
          if (events.length > 0) pages.push(events)
          if (!page.hasMore || events.length === 0) break
          if (i === 19 || events[0].seq === undefined || events[0].seq === beforeSeq) {
            truncated = true
            break
          }
          beforeSeq = events[0].seq
        }
      } catch (error) {
        if (isNotFoundSessionError(error)) return handleNotFoundSessionError(sessionId, error)
        throw error
      }
      const inspected = inspectDeliveryStatusFromEvents(pages.reverse().flat(), query, {
        liveStatus: effectiveLiveStatus,
        ...(liveAgent?.inbox !== undefined ? { liveInbox: liveAgent.inbox } : {}),
      })
      return truncated ? { ...inspected, truncated: true } : inspected
    }
    return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
  }

  // A card receipt re-delivered through the coordination queue (a secret card
  // answer waking a suspended work) carries the call it answers. It must reach
  // the Bot as a message of its own: folding it into a mixed batch would both
  // drop its call identity behind the batch's metadata and bury unrelated
  // content inside the tool result the suspended call receives.
  // Only card-receipt roles count (the same roles whose receipts the local-agent
  // bridge folds into a suspended card call): a delegated request also names
  // its coordination call in `payload.callId`, and that is not a card call.
  const CARD_RECEIPT_ROLES = new Set(['secret', 'connector', 'mail', 'answer'])
  const isCardReceiptInboxMessage = msg => CARD_RECEIPT_ROLES.has(msg?.payload?.role)
    && ((typeof msg.payload.callId === 'string' && msg.payload.callId !== '')
      || (typeof msg.payload.rootCallId === 'string' && msg.payload.rootCallId !== ''))

  // Worker results from one chat can share an answer. Mixed with anything else,
  // the batch loses its reply address and the IM user never hears back.
  const sharesWorkerOrigin = messages => messages.every(({ payload }) => isWorkerResultSource(payload)
    && ((!payload.imOrigin && !messages[0].payload.imOrigin) || sameImOrigin(payload.imOrigin, messages[0].payload.imOrigin)))

  // Split the unread set into delivery parts in input order: card receipts and
  // Worker results that cannot share an answer ride as singletons, everything
  // else batches as before.
  function partitionInboxParts(unreadMessages) {
    const splitWorkers = !sharesWorkerOrigin(unreadMessages)
    const parts = []
    let batch = []
    const flushBatch = () => {
      if (batch.length > 0) parts.push({ messages: batch.splice(0), receipt: false })
    }
    for (const msg of unreadMessages) {
      const card = isCardReceiptInboxMessage(msg)
      if (card || (splitWorkers && isWorkerResultSource(msg.payload))) {
        flushBatch()
        parts.push({ messages: [msg], receipt: true, card })
      } else {
        batch.push(msg)
      }
    }
    flushBatch()
    // A resumed work can re-dispatch with its input already committed (the
    // transient-retry path rewinds no unread rows): the turn still needs its
    // '(continue work)' nudge, exactly as the unpartitioned batch sent one.
    if (parts.length === 0) parts.push({ messages: [], receipt: false })
    return parts
  }

  function formatInboxBatch(work, unreadMessages) {
    const parts = []
    for (const msg of unreadMessages) {
      const payloadText = typeof msg.payload?.text === 'string' && msg.payload.text !== '' ? msg.payload.text : undefined
      const fallbackText = payloadText ?? msg.bodyPreview ?? msg.bodyRef ?? ''
      if (typeof msg.payload?.renderedText === 'string' && msg.payload.renderedText !== '') {
        parts.push(msg.payload.renderedText)
      } else if (msg.kind === 'revise') {
        parts.push(`[Revision #${msg.targetRevision ?? work.revision}]\n${fallbackText}`)
      } else if (msg.kind === 'ask') {
        parts.push(`[Question from ${msg.senderAddress ?? 'teammate'} · wait ${msg.waitId ?? ''}]\n${fallbackText}`)
      } else if (msg.kind === 'answer') {
        parts.push(`[Answer · wait ${msg.waitId ?? ''}]\n${fallbackText}`)
      } else if (msg.kind === 'result') {
        parts.push(`[Result for call ${msg.callId ?? ''}]\n${fallbackText}`)
      } else {
        parts.push(fallbackText)
      }
    }
    return parts.filter(Boolean).join('\n\n')
  }

  // Single coordination scheduler pump with merged filter state, anti-livelock deferral,
  // bounded self-driving retries (#2694), and a level-triggered runtime reconciler (#2808)
  // so starved waits, missing ready tokens, or stale claims can never stall indefinitely.
  const SCHEDULER_RETRY_INITIAL_MS = 2_000
  const SCHEDULER_RETRY_MAX_MS = 10_000
  const SCHEDULER_RECONCILE_INTERVAL_MS = 10_000
  const MAX_IDLE_RECONCILE_INTERVAL_MS = 60_000
  let disposed = false
  let pumping = null
  let pendingPumpAll = false
  const pendingBotIds = new Set()
  const pendingWorkIds = new Set()
  const LOGGED_SCHEDULER_ERROR = Symbol('dsBotLoggedSchedulerError')
  const markLoggedSchedulerError = (error) => {
    if (error && typeof error === 'object') {
      try { error[LOGGED_SCHEDULER_ERROR] = true } catch { /* ignore non-extensible error */ }
    }
    return error
  }
  const kickSchedulerSafe = (options) => {
    try {
      const promise = kickScheduler(options)
      if (promise && typeof promise.catch === 'function') {
        void promise.catch((error) => {
          if (!disposed && !isWriteLeaseLossError(error) && !isSqliteBusyError(error) && error?.[LOGGED_SCHEDULER_ERROR] !== true) {
            warnPersistenceError(rt, 'pumping coordination scheduler', error, { disposed })
          }
        })
      }
    } catch (error) {
      if (!disposed && !isWriteLeaseLossError(error) && error?.[LOGGED_SCHEDULER_ERROR] !== true) {
        warnPersistenceError(rt, 'kicking coordination scheduler', error, { disposed })
      }
    }
  }
  const scanPendingDirectContinuationsSafe = () => {
    try {
      const promise = scanPendingDirectContinuations()
      if (promise && typeof promise.catch === 'function') {
        void promise.catch((error) => {
          if (!disposed && !isWriteLeaseLossError(error) && !isSqliteBusyError(error)) {
            warnPersistenceError(rt, 'scanning pending direct continuations', error, { disposed })
          }
        })
      }
    } catch (error) {
      if (!disposed && !isWriteLeaseLossError(error)) {
        warnPersistenceError(rt, 'scanning pending direct continuations', error, { disposed })
      }
    }
  }
  /** @type {Map<string, number>} workIds -> refcount currently awaiting async `attachLong`/pre-staging before SQLite settlement */
  const pendingAttachWorks = new Map()
  const retainPendingAttach = (workId) => {
    pendingAttachWorks.set(workId, (pendingAttachWorks.get(workId) ?? 0) + 1)
  }
  const releasePendingAttach = (workId) => {
    const next = (pendingAttachWorks.get(workId) ?? 0) - 1
    if (next <= 0) pendingAttachWorks.delete(workId)
    else pendingAttachWorks.set(workId, next)
  }
  /** @type {Map<string, number>} workId -> refcount of in-flight dispatches (scheduler, direct continuation, adopt) */
  const dispatchingWorkCounts = new Map()
  const beginWorkDispatch = (workId) => {
    if (typeof workId !== 'string' || workId === '') return
    dispatchingWorkCounts.set(workId, (dispatchingWorkCounts.get(workId) ?? 0) + 1)
  }
  const endWorkDispatch = (workId) => {
    if (typeof workId !== 'string' || workId === '') return
    const next = (dispatchingWorkCounts.get(workId) ?? 0) - 1
    if (next <= 0) dispatchingWorkCounts.delete(workId)
    else dispatchingWorkCounts.set(workId, next)
  }
  const isWorkDispatching = workId => (dispatchingWorkCounts.get(workId) ?? 0) > 0
  /** @type {Map<string, { promise: Promise<void> | undefined, sessionId: string }>} workId -> in-flight async D2 pre-commit ownership check */
  const pendingTurnVerifications = new Map()
  /** @type {Map<string, { promise: Promise<object>, requestKick: () => void }>} workId -> in-flight async D2 stranded-running check */
  const pendingStrandedVerifications = new Map()
  /** @type {ReturnType<typeof setTimeout> | null} */
  let retryTimer = null
  let retryDelayMs = 0
  /** @type {ReturnType<typeof setTimeout> | null} */
  let pendingContinuationRetryTimer = null
  let pendingContinuationRetryDelayMs = 0
  /** @type {ReturnType<typeof setInterval> | null} */
  let reconcileTimer = null
  const idleWatchers = new Set()
  const queryDeliveryStatusCancellable = (sessionId, query, timeoutMs) => {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return queryDeliveryStatus(sessionId, query)
    const controller = new AbortController()
    let timer
    return Promise.race([
      queryDeliveryStatus(sessionId, query, { signal: controller.signal }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = dispatchStageTimeout('delivery status check', sessionId, timeoutMs)
          controller.abort(error)
          reject(error)
        }, timeoutMs)
      }),
    ]).finally(() => clearTimeout(timer))
  }
  // Cold activation and capability mounting are separate budgets: activation may
  // consume its whole timeout without starving the independently bounded mount.
  const capabilityCheckTimeoutMs = () => {
    const configuredMount = Number(rt.capabilityEnsureTimeoutMs)
    const mountBudgetMs = Number.isFinite(configuredMount) ? Math.max(1, configuredMount) : 15_000
    return activationTimeoutMs() + mountBudgetMs
  }
  const isActivationClassDispatchError = error => error?.code === 'coordination/dispatch-timeout' || error?.code === 'session/activation-timeout'
  const isCurrentCoordHandle = (db) => {
    if (!db) return false
    if (typeof rt.existingCoordDb === 'function') {
      try {
        return rt.existingCoordDb() === db
      } catch (error) {
        if (isWriteLeaseLossError(error)) return false
        throw error
      }
    }
    try {
      return rt.coordDb === undefined || rt.coordDb === db
    } catch (error) {
      if (isWriteLeaseLossError(error)) return false
      throw error
    }
  }
  // `coordination-db.js`'s `openHandle()` catches non-corrupt open errors (including SQLITE_BUSY)
  // and exposes them via `rt.coordDbError()` while returning `null`. Surface that busy error so
  // scheduler / reconciler / timer loops schedule backoff instead of silently treating null as stopped.
  const hasCoordWriteLease = () => {
    if (rt.readOnly?.() !== undefined) return false
    if (typeof rt.teamWriteLease === 'function' && typeof rt.assertTeamWriteLease === 'function') {
      return rt.teamWriteLease() !== undefined
    }
    return true
  }
  const coordDbBusyOpenError = (coordDb) => {
    if (coordDb != null || disposed || !hasCoordWriteLease()) return undefined
    const error = rt.coordDbError?.()
    return isSqliteBusyError(error) ? error : undefined
  }
  const isStopped = (db) => {
    if (db) hookCoordDbTimerCleanup(db)
    if (disposed || !db || db.readonly || db.isClosed?.() || rt.readOnly?.() !== undefined) return true
    if (typeof db.assertWritable === 'function') {
      try {
        db.assertWritable()
      } catch (error) {
        if (isWriteLeaseLossError(error)) return true
        throw error
      }
    }
    return false
  }
  const hasDispatchLease = (db, dispatchLease) => {
    if (isStopped(db)) return false
    if (dispatchLease !== undefined && typeof rt.assertTeamWriteLease === 'function') {
      try {
        rt.assertTeamWriteLease(dispatchLease)
      } catch (error) {
        if (isWriteLeaseLossError(error)) return false
        throw error
      }
    }
    return isCurrentCoordHandle(db)
  }

  /** @type {Map<string, {retryId:string, timer:NodeJS.Timeout}>} workId -> bounded transient retry timer */
  const transientRetryTimers = new Map()

  const clearTransientRetryTimer = (workId) => {
    const pending = transientRetryTimers.get(workId)
    if (pending === undefined) return
    clearTimeout(pending.timer)
    transientRetryTimers.delete(workId)
  }

  const timerCleanupHooked = new WeakSet()
  const coordDbUnsubscribers = []
  const hookCoordDbTimerCleanup = (coordDb) => {
    if (!coordDb || typeof coordDb !== 'object' || timerCleanupHooked.has(coordDb)) return
    timerCleanupHooked.add(coordDb)
    if (typeof coordDb.onWorkSettled === 'function') {
      const off = coordDb.onWorkSettled((payload) => {
        if (disposed) return
        const workId = payload?.work?.workId
        if (typeof workId === 'string' && workId !== '') clearTransientRetryTimer(workId)
        emitWorkSettled(payload)
      })
      if (typeof off === 'function') coordDbUnsubscribers.push(off)
    }
    if (typeof coordDb.settleWork === 'function') {
      const original = coordDb.settleWork
      coordDb.settleWork = function wrappedSettleWork(...args) {
        const result = original.apply(this, args)
        const workId = args[0]?.workId
        if (typeof workId === 'string' && (result?.settled === true || result?.alreadyTerminal === true || result?.conflict === true)) {
          clearTransientRetryTimer(workId)
        }
        return result
      }
    }
    if (typeof coordDb.stopWork === 'function') {
      const original = coordDb.stopWork
      coordDb.stopWork = function wrappedStopWork(...args) {
        const result = original.apply(this, args)
        const workId = args[0]
        if (typeof workId === 'string' && result?.settled === true) clearTransientRetryTimer(workId)
        for (const childWorkId of result?.stoppedChildren ?? []) clearTransientRetryTimer(childWorkId)
        return result
      }
    }
    if (typeof coordDb.resumeWork === 'function') {
      const original = coordDb.resumeWork
      coordDb.resumeWork = function wrappedResumeWork(...args) {
        const result = original.apply(this, args)
        for (const resumedWorkId of result?.resumedWorkIds ?? []) clearTransientRetryTimer(resumedWorkId)
        return result
      }
    }
    if (typeof coordDb.close === 'function') {
      const original = coordDb.close
      coordDb.close = function wrappedClose(...args) {
        if (!disposed) transientRetryRestoreNeeded = true
        for (const workId of [...transientRetryTimers.keys()]) clearTransientRetryTimer(workId)
        return original.apply(this, args)
      }
    }
  }

  const transientRetryDelayMs = (attempt, failure) => {
    const providerDelay = providerRetryAfterMsOf(failure)
    if (providerDelay !== undefined) {
      return {
        delayMs: Math.min(providerDelay, TRANSIENT_RETRY_MAX_DELAY_MS),
        providerDelayMs: providerDelay,
        exceedsCap: providerDelay > TRANSIENT_RETRY_MAX_DELAY_MS,
      }
    }
    const configured = typeof rt.coordinationTransientRetryBackoffMs === 'function'
      ? rt.coordinationTransientRetryBackoffMs(attempt, failure)
      : rt.coordinationTransientRetryBackoffMs
    if (Number.isFinite(configured) && configured >= 0) {
      return { delayMs: Math.min(configured, TRANSIENT_RETRY_MAX_DELAY_MS), exceedsCap: false }
    }
    const localDelay = TRANSIENT_RETRY_INITIAL_DELAY_MS * (2 ** Math.max(0, attempt - 1))
    return { delayMs: Math.min(localDelay, TRANSIENT_RETRY_MAX_DELAY_MS), exceedsCap: false }
  }

  const transientRetryCountOf = work => Math.max(0, Math.trunc(
    work?.apiMeta?.transientRetryCount ?? work?.pauseDetail?.transientRetryCount ?? 0,
  ))

  const resetTransientRetryCount = (coordDb, workId) => {
    try {
      const work = coordDb.getWork(workId)
      if (transientRetryCountOf(work) > 0) {
        coordDb.updateApiMeta?.(workId, current => ({ ...current, transientRetryCount: 0 }))
      }
    } catch (error) {
      warnPersistenceError(rt, `resetting transient retry count for ${workId}`, error, { disposed })
    }
  }

  const armTransientRetryTimer = (workId, retryId, delayMs) => {
    clearTransientRetryTimer(workId)
    const boundedDelay = Math.min(Math.max(0, Number.isFinite(delayMs) ? delayMs : 0), TRANSIENT_RETRY_MAX_DELAY_MS)
    const retryFloorMs = Math.max(10, Number(rt.schedulerRetryInitialMs) || SCHEDULER_RETRY_INITIAL_MS)
    const timer = setTimeout(() => {
      transientRetryTimers.delete(workId)
      if (disposed) return
      let coordDb
      try {
        coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      } catch (error) {
        if (isWriteLeaseLossError(error)) {
          transientRetryRestoreNeeded = true
          return
        }
        if (isSqliteBusyError(error)) {
          transientRetryRestoreNeeded = true
          warnPersistenceError(rt, `opening coordination database for transient retry ${workId}`, error, { disposed })
          armTransientRetryTimer(workId, retryId, Math.max(retryFloorMs, boundedDelay))
          return
        }
        warnPersistenceError(rt, `opening coordination database for transient retry ${workId}`, error, { disposed })
        return
      }
      const busyOpenError = coordDbBusyOpenError(coordDb)
      if (busyOpenError !== undefined) {
        transientRetryRestoreNeeded = true
        warnPersistenceError(rt, `opening coordination database for transient retry ${workId}`, busyOpenError, { disposed })
        armTransientRetryTimer(workId, retryId, Math.max(retryFloorMs, boundedDelay))
        return
      }
      if (isStopped(coordDb)) {
        transientRetryRestoreNeeded = true
        return
      }
      try {
        const latest = coordDb.getWork(workId)
        if (latest?.status !== 'paused'
          || latest.pauseReason !== 'transient_failure_retry'
          || latest.pauseDetail?.retryId !== retryId) return
        const resumed = coordDb.resumeWork(workId, { resumeChain: false, resetProgress: false, reason: 'transient_failure_retry' })
        if (resumed.queuedWorkIds?.includes(workId)) {
          queueMicrotask(() => kickSchedulerSafe({ workId }))
        }
      } catch (error) {
        if (isStopped(coordDb) || isWriteLeaseLossError(error)) {
          transientRetryRestoreNeeded = true
        } else if (isSqliteBusyError(error)) {
          transientRetryRestoreNeeded = true
          warnPersistenceError(rt, `transient retry for work ${workId}`, error, { disposed })
          armTransientRetryTimer(workId, retryId, Math.max(retryFloorMs, boundedDelay))
        } else {
          rt.warn?.('ds-bot: transient retry for work %s failed: %s', workId, error?.message ?? error)
        }
      }
    }, boundedDelay)
    timer.unref?.()
    transientRetryTimers.set(workId, { retryId, timer })
  }

  const claimAuthFor = (active) => active?.requeuedClaimSnapshot !== undefined
    ? { requeuedClaim: active.requeuedClaimSnapshot }
    : (typeof active?.claimToken === 'string' && active.claimToken !== ''
        ? { claimToken: active.claimToken }
        : undefined)

  const pauseForTransientRetry = (coordDb, work, active, failure, hadUserMessage, retryCount) => {
    const auth = claimAuthFor(active)
    if (!auth) return false
    const retryId = randomUUID()
    const delay = transientRetryDelayMs(retryCount, failure)
    const pauseDetail = {
      retryId,
      transientRetryCount: retryCount,
      maxAttempts: TRANSIENT_RETRY_MAX_ATTEMPTS,
      retryAt: Date.now() + delay.delayMs,
      inputCommitted: hadUserMessage === true,
      failure,
      ...(delay.providerDelayMs !== undefined ? { providerRetryAfterMs: delay.providerDelayMs } : {}),
    }
    const exceedsCap = delay.exceedsCap === true
    let yielded
    const ackThroughSeq = deliveryAckThroughSeq(active)
    coordDb.transaction(() => {
      if (hadUserMessage === true) ackExactDeliveryIfNeeded(coordDb, active)
      yielded = coordDb.yieldWork({
        workId: work.workId,
        ...auth,
        nextStatus: exceedsCap ? 'needs_verification' : 'paused',
        expectedRevision: active.claimedRevision,
        expectedInboxSeq: active.claimedInboxSeq,
        ...(active.forceSettle ? { respectConflictOnHold: true } : {}),
        ...(hadUserMessage === true && ackThroughSeq !== undefined ? { ackThroughSeq } : {}),
        pauseReason: exceedsCap ? 'transient_failure_retry_after_exceeds_cap' : 'transient_failure_retry',
        pauseDetail: exceedsCap
          ? { ...pauseDetail, message: `Provider asked to wait ${Math.ceil(delay.providerDelayMs)}ms, above the automatic retry wait cap` }
          : pauseDetail,
      })
      if (yielded.yielded === true) {
        coordDb.updateApiMeta?.(work.workId, current => ({ ...current, transientRetryCount: retryCount }))
      }
    })
    if (yielded.yielded !== true) return yielded.requeued === true
    if (!exceedsCap) armTransientRetryTimer(work.workId, retryId, delay.delayMs)
    return true
  }

  const listAllPausedWorks = (coordDb) => coordDb.listWorks({ statuses: ['paused'], limit: null })

  let transientRetryRestoreNeeded = true
  const restoreTransientRetries = () => {
    if (disposed || !transientRetryRestoreNeeded || rt.readOnly?.() !== undefined) return
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return
      if (isSqliteBusyError(error)) {
        warnPersistenceError(rt, 'restoring transient retries', error, { disposed })
        return
      }
      warnPersistenceError(rt, 'restoring transient retries', error, { disposed })
      return
    }
    const busyOpenError = coordDbBusyOpenError(coordDb)
    if (busyOpenError !== undefined) {
      warnPersistenceError(rt, 'restoring transient retries', busyOpenError, { disposed })
      return
    }
    if (isStopped(coordDb)) return
    transientRetryRestoreNeeded = false
    let paused
    try {
      paused = listAllPausedWorks(coordDb)
    } catch (error) {
      transientRetryRestoreNeeded = true
      warnPersistenceError(rt, 'listing paused works for transient retry restore', error, { disposed })
      return
    }
    for (const work of paused) {
      try {
        if (work.pauseReason !== 'transient_failure_retry') continue
        const retryId = work.pauseDetail?.retryId
        if (typeof retryId !== 'string' || retryId === '') continue
        const retryAt = Number(work.pauseDetail?.retryAt)
        const delayMs = Number.isFinite(retryAt) ? retryAt - Date.now() : 0
        armTransientRetryTimer(work.workId, retryId, Math.min(Math.max(0, delayMs), TRANSIENT_RETRY_MAX_DELAY_MS))
      } catch (error) {
        warnPersistenceError(rt, `restoring transient retry timer for ${work?.workId}`, error, { disposed })
      }
    }
  }
  queueMicrotask(restoreTransientRetries)
  const offAdopted = rt.onAdopted?.(() => {
    if (disposed) return
    transientRetryRestoreNeeded = true
    queueMicrotask(restoreTransientRetries)
  })

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const clearReconcileTimer = () => {
    if (reconcileTimer !== null) {
      clearTimeout(reconcileTimer)
      reconcileTimer = null
    }
  }

  const isSessionTurnLive = (sessionId) => {
    const liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
    if (liveAgent?.status === 'running') return true
    if (rt.live?.get?.(sessionId)?.turn !== undefined) return true
    return false
  }

  const pruneStaleActiveClaim = (sessionId, { turnEnded = false } = {}) => {
    const claim = activeClaims.get(sessionId)
    if (claim === undefined) return undefined
    const coordDb = rt.coordDb
    if (coordDb && !coordDb.isClosed?.()) {
      const w = coordDb.getWork(claim.workId)
      const terminal = !w || w.status === 'done' || w.status === 'failed' || w.status === 'stopped'
      const released = w !== undefined && (
        w.status !== 'running'
        || (claim.claimToken !== undefined && w.claimToken !== claim.claimToken)
      )
      // `pauseWork` / stagnation updates SQLite without cancelling an in-flight DSH turn;
      // never evict a non-terminal claim while the session's live turn is still running (#2694).
      // During `turn/end`, the turn has just completed even if the DSH agent has not yet
      // flipped `status` from `'running'` to `'idle'`, so `turnEnded: true` prunes released claims.
      const stale = terminal || (released && (turnEnded || !isSessionTurnLive(sessionId)))
      if (stale) {
        if (stoppingWorkIds.has(claim.workId)) return claim
        activeClaims.delete(sessionId)
        if (activeWorkClaims.get(claim.workId) === sessionId) activeWorkClaims.delete(claim.workId)
        if (!turnEnded) maybeFinalizeDeferredSessionRelease(sessionId)
        return undefined
      }
    }
    return claim
  }

  const isSessionSamePartStalled = (s) => {
    if (typeof s !== 'string' || s === '') return false
    if (typeof rt.isSamePartStalledSwitch === 'function') {
      return rt.isSamePartStalledSwitch(s) === true
    }
    const sw = rt.state?.switching?.[s]
    if (!sw || sw.archiveOnly === true || sw.orphanOnly === true || sw.stalled !== true) return false
    if (sw.roomId !== undefined && sw.botId !== undefined) {
      return rt.roomOf?.(sw.roomId)?.sessions?.[sw.botId] === s
    }
    if (sw.botId !== undefined) {
      return rt.chatOf?.(sw.botId) === s || rt.taskOwners?.has?.(s) === true
    }
    return true
  }

  const isSessionDispatchBlockedBySwitch = (s) => (
    isSessionSamePartStalled(s) || rt.isSwitchingPart?.(s) === true
  )

  const collectBusySessions = () => {
    const busy = new Set()
    let dbBusy = false
    for (const sid of [...activeClaims.keys()]) {
      if (dbBusy) {
        busy.add(sid)
        continue
      }
      try {
        if (pruneStaleActiveClaim(sid) !== undefined) busy.add(sid)
      } catch (error) {
        if (isWriteLeaseLossError(error)) throw error
        warnPersistenceError(rt, `checking active claim on ${sid}`, error, { disposed })
        busy.add(sid)
        if (isSqliteBusyError(error)) dbBusy = true
      }
    }
    for (const sid of Object.keys(rt.state?.switching ?? {})) {
      if (isSessionDispatchBlockedBySwitch(sid)) busy.add(sid)
    }
    return busy
  }

  // Startup reconciliation and the part retry can run in either order. Reattach
  // the parked original before forwarding, including when the successor refuses again.
  function restoreHeldPartClaim(sessionId, source) {
    if (source?.kind !== SOURCE_KIND || !source.coordWorkId || !source.idempotencyKey
      || activeWorkClaims.has(source.coordWorkId)) return
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb)) return
    const work = coordDb.getWork(source.coordWorkId)
    if (work?.status !== 'running' || work.activeDeliveryKey !== source.idempotencyKey
      || work.claimToken !== source.coordClaimToken || work.activeDeliveryKey !== source.coordDeliveryKey
      || pruneStaleActiveClaim(sessionId) !== undefined) return
    const restored = claimFromWork(work)
    restored.admitted = true
    activeClaims.set(sessionId, restored)
    activeWorkClaims.set(work.workId, sessionId)
  }

  // Reserve the successor for the exact delivery being handed on. A refused
  // enqueue puts ownership back; after admission even a failed flush can leave
  // a live turn on the successor, so the claim must stay with that turn.
  function movePartDeliveryClaim(message, target, heldSessionId, { explicitCommit = false } = {}) {
    const source = message.source
    const direct = source?.kind === REPLY_KIND && source.coordDirectContinuation === true
    if ((!direct && source?.kind !== SOURCE_KIND) || !source.coordWorkId || !source.idempotencyKey) return
    if (heldSessionId !== undefined) restoreHeldPartClaim(heldSessionId, source)
    const from = activeWorkClaims.get(source.coordWorkId)
    if (from === undefined || from === target) return
    const claim = activeClaims.get(from)
    if (claim?.workId !== source.coordWorkId || claim.deliveryKey !== source.idempotencyKey) return
    if (!matchesActiveRetryDelivery(source, claim) || (direct && claim.continuationToken !== source.coordContinuationToken)) return
    if (pruneStaleActiveClaim(target) !== undefined) {
      throw new Error(`Cannot hand on delivery to part ${target} while it is handling another delivery`)
    }
    const move = (oldId, newId) => {
      activeClaims.delete(oldId)
      activeClaims.set(newId, claim)
      activeWorkClaims.set(claim.workId, newId)
    }
    let rolledBack = false
    let committed = false
    const previousTransfer = claim.transferredMessageId
    if (direct) claim.transferredMessageId = message.id
    move(from, target)
    const finalizeFrom = () => {
      if (disposed || rolledBack) return
      if (deferredReleaseSessions.has(from)) {
        maybeFinalizeDeferredSessionRelease(from)
      }
    }
    if (!explicitCommit && deferredReleaseSessions.has(from)) {
      queueMicrotask(finalizeFrom)
    }
    const rollback = () => {
      if (committed) return
      rolledBack = true
      if (activeClaims.get(target) !== claim) return
      if (direct) claim.transferredMessageId = previousTransfer
      move(target, from)
    }
    rollback.commit = () => {
      if (rolledBack || committed) return
      committed = true
      finalizeFrom()
    }
    return rollback
  }

  const liveInboxHasPendingMessages = (sessionId) => {
    const inbox = ctx.get?.('agents')?.get?.(sessionId)?.inbox
    return (inbox?.nextStep?.length ?? 0) > 0 || (inbox?.nextTurn?.length ?? 0) > 0
  }

  // A card reply bypasses the coordination inbox by design (it must remain a user/card
  // reply in chat). Once that reply commits to a real turn, bind the turn to the work it
  // resumes so terminal lifecycle settlement uses the same claim contract as inbox dispatch.
  const adoptDirectContinuation = (sessionId, source) => {
    if (source?.coordDirectContinuation !== true || typeof source.coordWorkId !== 'string' || source.coordWorkId === '') return undefined
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb)) return undefined
    const workId = source.coordWorkId
    const work = coordDb.getWork(workId)
    if (rt.startupDispatchHoldReason?.(work) !== undefined) return undefined
    const deliveryKey = typeof source.idempotencyKey === 'string' && source.idempotencyKey !== ''
      ? source.idempotencyKey
      : `coord-direct:${workId}:${typeof source.callId === 'string' && source.callId !== '' ? source.callId : randomUUID()}`
    const continuationToken = typeof source.coordContinuationToken === 'string' && source.coordContinuationToken !== ''
      ? source.coordContinuationToken
      : undefined
    const existingForWork = activeWorkClaims.get(workId)
    if (existingForWork !== undefined) {
      const existing = pruneStaleActiveClaim(existingForWork)
      if (existing !== undefined && existing.workId === workId) {
        return existingForWork === sessionId
          && existing.deliveryKey === deliveryKey
          && existing.continuationToken === continuationToken
          ? { ...existing, alreadyClaimed: true, reusedInMemory: true, claimRecord: existing }
          : undefined
      }
      if (activeWorkClaims.get(workId) === existingForWork) activeWorkClaims.delete(workId)
    }
    if (pruneStaleActiveClaim(sessionId) !== undefined) return undefined
    let claim
    try {
      claim = coordDb.claimDirectContinuation?.({
        workId,
        owner: 'user-card-reply',
        sessionId,
        idempotencyKey: deliveryKey,
        continuationToken,
        ignoreWaitTargetIds: [typeof source.coordWaitTarget === 'string' ? source.coordWaitTarget : undefined].filter(Boolean),
      })
    } catch (error) {
      if (!disposed && !isWriteLeaseLossError(error)) {
        rt.warn?.('ds-bot: claiming direct continuation for work %s failed: %s', workId, error?.message ?? error)
      }
      return undefined
    }
    if (claim?.claimed !== true) return undefined
    const claimRecord = {
      workId,
      claimToken: claim.claimToken,
      claimedRevision: claim.claimedRevision,
      claimedInboxSeq: claim.claimedInboxSeq,
      deliveryKey: claim.deliveryKey,
      continuationToken,
      throughSeq: claim.throughSeq,
      exactSeq: null,
      consumesInbox: false,
      logicalAddress: claim.work?.logicalAddress,
    }
    activeClaims.set(sessionId, claimRecord)
    activeWorkClaims.set(workId, sessionId)
    return {
      ...claimRecord,
      alreadyClaimed: claim.alreadyClaimed === true,
      reusedInMemory: false,
      claimRecord,
    }
  }

  const hasBlockingRequiredWaitsForDispatched = (coordDb, work, sessionId) => {
    if (hasUnownedOrOwnSessionCard(coordDb, work, [sessionId])) return true
    return coordDb.listWaits({ workId: work.workId, status: 'open' }).some((w) => {
      if (w.required === false) return false
      if (w.kind !== 'call') return true
      if (!w.targetWorkId) return false
      const target = coordDb.getWork(w.targetWorkId)
      return target !== undefined
        && !['done', 'failed', 'stopped', 'paused', 'needs_verification', 'stopping'].includes(target.status)
    })
  }

  const adoptDispatchedSessionContinuation = (sessionId, { workId, childSessionId, turn } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '' || typeof workId !== 'string' || workId === '') return undefined
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb) || coordDb.readonly) return undefined
    const work = coordDb.getWork(workId)
    if (!work || work.status !== 'waiting' || work.kind === 'foreground') return undefined
    if (rt.startupDispatchHoldReason?.(work) !== undefined) return undefined
    if (hasBlockingRequiredWaitsForDispatched(coordDb, work, sessionId)) return undefined
    // Decline raw DSH adoption if `#W` already has unread non-note SQLite inbox messages
    // (e.g. an earlier sibling's error/timeout/receipt or a caller `revise`) so `turns.js`
    // appends this receipt into SQLite inbox and the scheduler dispatches one unified turn.
    if (coordDb.listInbox?.(workId, { unreadOnly: true })?.some(m => m.kind !== 'note')) return undefined
    const existingForWork = activeWorkClaims.get(workId)
    if (existingForWork !== undefined && pruneStaleActiveClaim(existingForWork) !== undefined) return undefined
    if (pruneStaleActiveClaim(sessionId) !== undefined) return undefined
    const deliveryKey = `coord-dispatched:${workId}:${childSessionId ?? randomUUID()}:${randomUUID()}`
    let claim
    try {
      claim = coordDb.claimDirectContinuation?.({
        workId,
        owner: 'dispatched-session-receipt',
        sessionId,
        idempotencyKey: deliveryKey,
      })
    } catch (error) {
      if (!disposed && !isWriteLeaseLossError(error)) {
        rt.warn?.('ds-bot: claiming dispatched-session continuation for work %s failed: %s', workId, error?.message ?? error)
      }
      return undefined
    }
    if (claim?.claimed !== true) return undefined
    const claimRecord = {
      workId,
      claimToken: claim.claimToken,
      claimedRevision: claim.claimedRevision,
      claimedInboxSeq: claim.claimedInboxSeq,
      deliveryKey: claim.deliveryKey,
      throughSeq: claim.throughSeq,
      exactSeq: null,
      consumesInbox: false,
      logicalAddress: claim.work?.logicalAddress,
      pendingDispatchedTurnBind: !Number.isInteger(turn),
    }
    activeClaims.set(sessionId, claimRecord)
    activeWorkClaims.set(workId, sessionId)
    if (Number.isInteger(turn)) {
      recordTurnDeliveryEvidence(sessionId, turn, {
        idempotencyKey: claim.deliveryKey,
        coordWorkId: workId,
        coordClaimToken: claim.claimToken,
        coordDeliveryKey: claim.deliveryKey,
      })
      try {
        coordDb.recordActiveTurn(workId, turn, { claimToken: claim.claimToken })
      } catch (error) {
        warnPersistenceError(rt, `recording active turn for ${workId}`, error, { disposed })
      }
    }
    return claimRecord
  }

  const onDispatchedSessionEnded = (sessionId, { workId, childSessionId, childKey, outcome, label, onlyWhenWaiting = false, receiptText, reason, kick = true } = {}) => {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb) || coordDb.readonly) return
    if (typeof workId !== 'string' || workId === '') {
      if (kick) kickSchedulerSafe()
      return
    }
    const siblingsActive = rt.hasDispatchedSessions?.(sessionId, workId) === true
    const work = coordDb.getWork(workId)
    if (!work || work.kind === 'foreground') {
      if (!siblingsActive && kick) kickSchedulerSafe({ workId })
      return
    }
    const isPausedHold = work.status === 'paused' || work.status === 'needs_verification'
    const eligibleStatus = onlyWhenWaiting
      ? (work.status === 'waiting' || work.status === 'queued' || work.status === 'idle' || isPausedHold)
      : (work.status === 'waiting' || work.status === 'running' || work.status === 'queued' || work.status === 'idle' || isPausedHold)
    if (!eligibleStatus) {
      if (!siblingsActive && kick) kickSchedulerSafe({ workId })
      return
    }
    const hasBlockingWait = hasBlockingRequiredWaitsForDispatched(coordDb, work, sessionId)
    const shouldWake = !siblingsActive && !isPausedHold && !hasBlockingWait
    const idLabel = childSessionId ?? childKey ?? 'dispatched session'
    const tag = label ? `${idLabel} (${label})` : idLabel
    const cleanReceipt = typeof receiptText === 'string' ? receiptText.trim() : ''
    const outcomeText = outcome === 'receipt'
      ? (cleanReceipt !== ''
          ? `Dispatched session ${tag} returned a receipt while you were busy:\n${cleanReceipt}`
          : `Dispatched session ${tag} returned a receipt while you were busy.`)
      : outcome === 'timeout'
        ? `Dispatched session ${tag} timed out without returning a receipt.`
        : outcome === 'error'
          ? `Dispatched session ${tag} ended with an error without returning a receipt.`
          : outcome === 'aborted'
            ? (reason === 'user-stop'
                ? `Dispatched session ${tag} was stopped by the user before returning a receipt.`
                : `Dispatched session ${tag} was aborted without returning a receipt.`)
            : `Dispatched session ${tag} finished without sending a receipt.`
    const renderedText = outcome === 'receipt'
      ? `[${outcomeText}]\nContinue and finish this work.`
      : `[${outcomeText} Check its result if needed, or finish and report on this work.]`
    try {
      // Even while sibling dispatched sessions or blocking required waits/cards remain
      // active, persist this child's terminal outcome or concurrent receipt into SQLite
      // inbox (`kind: 'result'`, `wake: false`) so it is never swallowed and never
      // bypasses blocking waits or `yieldWork({ nextStatus: 'waiting' })`.
      coordDb.receiveMessage({
        workId,
        kind: 'result',
        dedupKey: `dispatched-end:${workId}:${childKey ?? childSessionId ?? randomUUID()}:${outcome ?? 'ended'}`,
        bodyPreview: headOf(renderedText, 400),
        payload: {
          role: 'continue',
          text: renderedText,
          renderedText,
          source: { dispatchedSessionId: childSessionId ?? childKey, outcome, ...(reason ? { reason } : {}) },
        },
        wake: shouldWake,
      })
    } catch (error) {
      warnPersistenceError(rt, `waking work ${workId} after dispatched session ${idLabel} ended`, error, { disposed })
    }
    if (shouldWake && kick) kickSchedulerSafe({ workId })
  }

  const releaseAdoptedDispatchedContinuation = (sessionId, { workId, claimToken, receipts, childSessionId, childKey, label, receiptText, kick = true } = {}) => {
    if (disposed || typeof sessionId !== 'string' || sessionId === '' || typeof workId !== 'string' || workId === '') return false
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb) || coordDb.readonly) return false
    const active = activeClaims.get(sessionId)
    if (active !== undefined && active.workId === workId && (!claimToken || active.claimToken === claimToken)) {
      releaseClaimRecord(sessionId, active)
      try {
        coordDb.yieldWork({
          workId,
          claimToken: active.claimToken,
          nextStatus: 'waiting',
          expectedRevision: active.claimedRevision,
          expectedInboxSeq: active.claimedInboxSeq,
        })
      } catch (error) {
        warnPersistenceError(rt, `releasing adopted dispatched continuation for work ${workId}`, error, { disposed })
      }
    }
    const items = Array.isArray(receipts) && receipts.length > 0
      ? receipts
      : [{ childSessionId, childKey, label, receiptText }]
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      onDispatchedSessionEnded(sessionId, {
        workId,
        childSessionId: item.childSessionId,
        childKey: item.childKey,
        outcome: 'receipt',
        label: item.label,
        receiptText: item.receiptText,
        kick: kick && i === items.length - 1,
      })
    }
    return true
  }

  const clearPendingContinuationRetryTimer = () => {
    if (pendingContinuationRetryTimer !== null) {
      clearTimeout(pendingContinuationRetryTimer)
      pendingContinuationRetryTimer = null
    }
  }

  // Activation timeouts fire before the card reply is committed. They leave no ready
  // row behind, so the scan needs its own bounded backoff instead of waiting for an
  // external turn/scheduler event; the periodic reconciler is the durable fallback.
  const schedulePendingContinuationRetry = () => {
    if (disposed || rt.readOnly?.() !== undefined || pendingContinuationRetryTimer !== null) return
    const initialMs = Math.max(10, Number(rt.schedulerRetryInitialMs) || SCHEDULER_RETRY_INITIAL_MS)
    const maxMs = Math.max(initialMs, Number(rt.schedulerRetryMaxMs) || SCHEDULER_RETRY_MAX_MS)
    const delay = Math.min(Math.max(pendingContinuationRetryDelayMs, initialMs), maxMs)
    pendingContinuationRetryDelayMs = Math.min(delay * 2, maxMs)
    pendingContinuationRetryTimer = setTimeout(() => {
      pendingContinuationRetryTimer = null
      if (disposed) return
      scanPendingDirectContinuationsSafe()
    }, delay)
    pendingContinuationRetryTimer.unref?.()
  }

  const PENDING_DIRECT_CONTINUATIONS = 'pendingDirectContinuations'
  const pendingContinuationsOf = work => (
    Array.isArray(work?.meta?.[PENDING_DIRECT_CONTINUATIONS])
      ? work.meta[PENDING_DIRECT_CONTINUATIONS].filter(item => item && typeof item === 'object')
      : []
  )
  const updatePendingContinuations = (coordDb, workId, update) => {
    if (typeof coordDb.updateWorkMeta !== 'function') return undefined
    return coordDb.updateWorkMeta(workId, (meta) => {
      const nextMeta = { ...(meta ?? {}) }
      const current = Array.isArray(nextMeta[PENDING_DIRECT_CONTINUATIONS]) ? nextMeta[PENDING_DIRECT_CONTINUATIONS] : []
      const next = update(current.slice())
      if (next.length > 0) nextMeta[PENDING_DIRECT_CONTINUATIONS] = next
      else delete nextMeta[PENDING_DIRECT_CONTINUATIONS]
      return nextMeta
    })
  }
  const putPendingContinuation = (coordDb, item) => {
    const durable = {
      ...item,
      continuationToken: typeof item.continuationToken === 'string' && item.continuationToken !== '' ? item.continuationToken : randomUUID(),
      state: item.state === 'enqueued' ? 'enqueued' : 'pending',
    }
    updatePendingContinuations(coordDb, item.workId, (items) => {
      const rest = items.filter(existing => existing.idempotencyKey !== item.idempotencyKey)
      return [...rest, durable]
    })
    return durable
  }
  const dropPendingContinuation = (coordDb, workId, idempotencyKey, continuationToken) => {
    updatePendingContinuations(coordDb, workId, items => items.filter(item => item.idempotencyKey !== idempotencyKey
      || (continuationToken !== undefined && item.continuationToken !== continuationToken)))
  }
  const markPendingContinuationEnqueued = (coordDb, workId, idempotencyKey, continuationToken, claim) => {
    updatePendingContinuations(coordDb, workId, items => items.map(item => (
      item.idempotencyKey === idempotencyKey && item.continuationToken === continuationToken
        ? { ...item, state: 'enqueued', claimToken: claim?.claimToken, enqueuedAt: Date.now() }
        : item
    )))
  }
  const rebindPendingContinuation = (coordDb, workId, idempotencyKey, continuationToken, nextSessionId) => {
    let rebound
    updatePendingContinuations(coordDb, workId, items => items.map((item) => {
      if (item.idempotencyKey === idempotencyKey && item.continuationToken === continuationToken) {
        rebound = { ...item, sessionId: nextSessionId }
        return rebound
      }
      return item
    }))
    return rebound
  }
  const resolveLiveContinuationSession = (work, item) => {
    const isRetired = sid => typeof sid === 'string' && sid !== '' && rt.pastOwners?.has?.(sid) === true
    const liveCandidate = sid => (typeof sid === 'string' && sid !== '' && !isRetired(sid) ? sid : undefined)
    const logicalSid = work?.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
    const liveLogicalSid = liveCandidate(logicalSid)
    if (liveLogicalSid !== undefined) return liveLogicalSid
    if (typeof work?.roomId === 'string' && work.roomId !== '' && typeof work?.botId === 'string' && work.botId !== '' && typeof rt.roomOf === 'function') {
      const room = rt.roomOf(work.roomId)
      if (room === undefined) return undefined
      if (!Array.isArray(room.members) || !room.members.includes(work.botId)) return undefined
      return liveCandidate(room.sessions?.[work.botId])
    }
    if (typeof work?.logicalAddress === 'string' && work.logicalAddress.startsWith('room:') && typeof rt.resolveLogicalSession === 'function') {
      return undefined
    }
    if (typeof work?.sessionId === 'string' && work.sessionId !== '' && work.sessionId !== item?.sessionId) {
      return liveCandidate(work.sessionId)
    }
    if (isRetired(item?.sessionId)) return undefined
    return liveCandidate(work?.sessionId) ?? liveCandidate(item?.sessionId)
  }

  const liveSessionForFlush = (sessionId) => {
    const sessionsSvc = serviceOf(ctx, 'sessions')
    const direct = typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined
    if (direct !== undefined) return direct
    const agentsSvc = serviceOf(ctx, 'agents')
    return typeof agentsSvc?.get === 'function' ? agentsSvc.get(sessionId)?.session : undefined
  }

  // `user/message` is only the in-memory commit point. Keep the SQLite recovery row until
  // the session durability checkpoint that includes it has completed; a flush failure must
  // leave the row intact for replay instead of turning the event into an unrecoverable loss.
  const retirePendingContinuationAfterFlush = (coordDb, sessionId, source) => {
    const workId = source?.coordWorkId
    const idempotencyKey = source?.idempotencyKey
    const continuationToken = source?.coordContinuationToken
    if (typeof workId !== 'string' || workId === ''
      || typeof idempotencyKey !== 'string' || idempotencyKey === ''
      || typeof continuationToken !== 'string' || continuationToken === '') return
    const dispatchLease = rt.teamWriteLease?.()
    if (!hasDispatchLease(coordDb, dispatchLease)) return
    const flushKey = preStepContinuationKey(sessionId, source)
    if (pendingContinuationFlushes.has(flushKey)) return
    const run = (async () => {
      // Never start the checkpoint synchronously inside `session/event` dispatch: another
      // listener registered after this one may still be the persistence writer enqueueing
      // this very event. Yielding first makes the flush observe the complete live batch.
      await Promise.resolve()
      try {
        if (!hasDispatchLease(coordDb, dispatchLease)) return
        const session = liveSessionForFlush(sessionId)
        if (session === undefined) return
        const flushed = await ctx.sessions?.flush?.(session)
        if (flushed === false) return
        if (hasDispatchLease(coordDb, dispatchLease)) {
          dropPendingContinuation(coordDb, workId, idempotencyKey, continuationToken)
          preStepAcceptedContinuations.delete(flushKey)
        }
      } catch (error) {
        if (!disposed && !isWriteLeaseLossError(error)) {
          rt.warn?.('ds-bot: durable flush for direct continuation %s on %s failed: %s', idempotencyKey, sessionId, error?.message ?? error)
        }
      } finally {
        if (pendingContinuationFlushes.get(flushKey) === run) pendingContinuationFlushes.delete(flushKey)
      }
    })()
    pendingContinuationFlushes.set(flushKey, run)
  }
  const continuationTerminal = work => work === undefined || work.status === 'done' || work.status === 'failed' || work.status === 'stopped'
  const releaseUncommittedClaim = (coordDb, active, { sessionId, dispatchLease, allowAlreadyClaimedSqlRelease = false } = {}) => {
    if (!active) return
    const record = active.claimRecord ?? active
    const leaseHeld = hasDispatchLease(coordDb, dispatchLease)
    const dropMatchingInMemoryClaim = () => {
      if (typeof sessionId === 'string' && sessionId !== '') {
        if (releaseClaimRecord(sessionId, record)) return
      }
      for (const [sid, claim] of activeClaims.entries()) {
        if (claim === record || (claim.workId === active.workId && claim.claimToken === active.claimToken)) {
          releaseClaimRecord(sid, claim)
        }
      }
    }

    if (active.alreadyClaimed === true && !allowAlreadyClaimedSqlRelease) {
      if (!leaseHeld) {
        if (typeof sessionId === 'string' && sessionId !== '') {
          releaseClaimRecord(sessionId, record)
        } else {
          dropMatchingInMemoryClaim()
        }
      } else if (active.reusedInMemory !== true) {
        const sid = typeof sessionId === 'string' && sessionId !== '' ? sessionId : activeWorkClaims.get(active.workId)
        if (typeof sid === 'string' && sid !== '' && !hasOpenTurnDeliveryEvidence(sid, active.deliveryKey)) {
          releaseClaimRecord(sid, record)
        }
      }
      return
    }

    if (leaseHeld) {
      try {
        const work = coordDb.getWork(active.workId)
        const unstartedForAlreadyClaimed = active.alreadyClaimed !== true || work?.activeTurn == null
        if (work?.status === 'running'
          && work.claimToken === active.claimToken
          && work.activeDeliveryKey === active.deliveryKey
          && unstartedForAlreadyClaimed) {
          coordDb.yieldWork({
            workId: active.workId,
            claimToken: active.claimToken,
            expectedRevision: active.claimedRevision,
            expectedInboxSeq: active.claimedInboxSeq,
          })
        }
        const after = coordDb.getWork(active.workId)
        if (after && after.claimToken !== active.claimToken && typeof coordDb.updateWorkMeta === 'function') {
          const binding = after.meta?.activeDirectContinuation
          const matchesBinding = binding && typeof binding === 'object'
            && binding.claimToken === active.claimToken
            && binding.idempotencyKey === active.deliveryKey
            && binding.continuationToken === active.continuationToken
          if (matchesBinding) {
            coordDb.updateWorkMeta(active.workId, (meta) => {
              const nextMeta = { ...meta }
              const curBinding = nextMeta.activeDirectContinuation
              if (curBinding && typeof curBinding === 'object'
                && curBinding.claimToken === active.claimToken
                && curBinding.idempotencyKey === active.deliveryKey
                && curBinding.continuationToken === active.continuationToken) {
                delete nextMeta.activeDirectContinuation
                const curDelivery = nextMeta.activeDelivery
                if (after.activeDeliveryKey !== active.deliveryKey
                  && curDelivery && typeof curDelivery === 'object'
                  && curDelivery.idempotencyKey === active.deliveryKey
                  && curDelivery.consumesInbox === false) {
                  delete nextMeta.activeDelivery
                }
              }
              return nextMeta
            })
          }
        }
      } catch (error) {
        if (!disposed && !isWriteLeaseLossError(error)) {
          rt.warn?.('ds-bot: releasing uncommitted direct continuation claim for work %s failed: %s', active.workId, error?.message ?? error)
        }
      }
    }
    dropMatchingInMemoryClaim()
  }

  const continuationPumps = new Map()
  const pendingContinuationRebinds = new Map()
  const beginContinuationRebind = (id) => {
    pendingContinuationRebinds.set(id, (pendingContinuationRebinds.get(id) ?? 0) + 1)
  }
  const endContinuationRebind = (id) => {
    const next = (pendingContinuationRebinds.get(id) ?? 0) - 1
    if (next <= 0) pendingContinuationRebinds.delete(id)
    else pendingContinuationRebinds.set(id, next)
  }
  async function pumpDirectContinuation(workId, wantedKey) {
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    const dispatchLease = rt.teamWriteLease?.()
    if (!hasDispatchLease(coordDb, dispatchLease)) return { sent: false, held: false, stopped: true }
    const pumpKey = `${workId}:${wantedKey ?? '*'}`
    const existing = continuationPumps.get(pumpKey)
    if (existing !== undefined) return existing
    let rescanKey
    const run = (async () => {
      let work = coordDb.getWork(workId)
      let item = pendingContinuationsOf(work).find(candidate => wantedKey === undefined || candidate.idempotencyKey === wantedKey)
      if (item === undefined) return { sent: false, held: false, missing: true }
      if (continuationTerminal(work) || item.source?.coordDiscardContinuation === true) {
        dropPendingContinuation(coordDb, workId, item.idempotencyKey)
        return { sent: false, held: false, terminal: true, discarded: item.source?.coordDiscardContinuation === true }
      }
      if (work.status === 'paused' || work.status === 'needs_verification' || work.status === 'stopping') {
        return { sent: false, held: true, status: work.status }
      }
      const matchesContinuationClaim = (claim, entry) => claim !== undefined
        && claim.workId === workId
        && claim.deliveryKey === entry.idempotencyKey
        && claim.continuationToken === entry.continuationToken
      const activeClaimForItem = (entry) => {
        const sid = activeWorkClaims.get(workId)
        return sid !== undefined ? activeClaims.get(sid) : activeClaims.get(entry.sessionId)
      }
      if (item.state === 'enqueued' && matchesContinuationClaim(activeClaimForItem(item), item)) {
        return { sent: true, held: false, alreadyEnqueued: true }
      }
      const isContinuationAlreadyAdmittedMeta = (workRow, entry) => {
        if (entry.state === 'enqueued') return true
        if (typeof entry.claimToken === 'string' && entry.claimToken !== '') return true
        if (matchesContinuationClaim(activeClaimForItem(entry), entry)) return true
        const binding = workRow?.meta?.activeDirectContinuation && typeof workRow.meta.activeDirectContinuation === 'object'
          ? workRow.meta.activeDirectContinuation
          : undefined
        if (workRow?.status === 'running' && (
          workRow.activeDeliveryKey === entry.idempotencyKey
          || (binding?.idempotencyKey === entry.idempotencyKey
            && binding?.continuationToken === entry.continuationToken
            && binding?.claimToken === workRow.claimToken)
        )) {
          return true
        }
        return false
      }
      const matchesPendingMessage = (entry, msg) => msg?.source?.coordDirectContinuation === true
        && msg?.source?.coordWorkId === workId
        && msg?.source?.idempotencyKey === entry.idempotencyKey
        && msg?.source?.coordContinuationToken === entry.continuationToken

      let liveSessionId = resolveLiveContinuationSession(work, item)
      let targetSessionId = item.sessionId
      if (liveSessionId === undefined) {
        return {
          sent: false,
          held: true,
          status: isContinuationAlreadyAdmittedMeta(work, item) ? 'already_admitted' : 'session_unavailable',
        }
      } else if (liveSessionId !== item.sessionId) {
        // Keep already-admitted continuations on the existing exact-delivery handoff path.
        if (isContinuationAlreadyAdmittedMeta(work, item)) {
          return { sent: false, held: true, status: 'already_admitted' }
        }
        const oldSessionId = item.sessionId
        const oldLiveAgent = ctx.get?.('agents')?.get?.(oldSessionId)
        const inOldLiveInbox = [...(oldLiveAgent?.inbox?.nextStep ?? []), ...(oldLiveAgent?.inbox?.nextTurn ?? [])]
          .some(msg => matchesPendingMessage(item, msg))
        if (inOldLiveInbox) {
          return { sent: false, held: true, status: 'already_admitted' }
        }
        const binding = work.meta?.activeDirectContinuation && typeof work.meta.activeDirectContinuation === 'object'
          ? work.meta.activeDirectContinuation
          : undefined
        const wasPreviouslyClaimedOnOld = binding?.idempotencyKey === item.idempotencyKey
          && binding?.continuationToken === item.continuationToken
        const hasStatusBackend = hasDeliveryStatusBackend(oldSessionId)
        const hasColdInboxReader = typeof rt.readSessionInbox === 'function'
        // `readSessionInbox` only exposes unconsumed inbox entries and cannot prove
        // a previously-claimed continuation was never consumed on `oldSessionId`.
        if (wasPreviouslyClaimedOnOld && !hasStatusBackend) {
          return { sent: false, held: true, status: 'admission_unverified' }
        }
        if (hasStatusBackend || hasColdInboxReader) {
          let admittedOnOld = false
          let unverified = false
          beginContinuationRebind(workId)
          beginWorkDispatch(workId)
          try {
            if (hasStatusBackend) {
              try {
                const status = await queryDeliveryStatusCancellable(
                  oldSessionId,
                  { idempotencyKey: item.idempotencyKey },
                  activationTimeoutMs(),
                )
                if (status?.consumed === true || (status?.status !== undefined && status.status !== 'not_found')) {
                  admittedOnOld = true
                } else if (status?.truncated === true && wasPreviouslyClaimedOnOld) {
                  unverified = true
                }
              } catch (error) {
                if (isActivationClassDispatchError(error)) {
                  unverified = true
                  schedulePendingContinuationRetry()
                } else if (wasPreviouslyClaimedOnOld) {
                  unverified = true
                }
              }
            }
            if (!admittedOnOld && !unverified && hasColdInboxReader) {
              try {
                const coldInbox = await boundedDispatchStage(
                  Promise.resolve().then(() => rt.readSessionInbox(oldSessionId, { allowHydration: false })),
                  'cold inbox check',
                  oldSessionId,
                  activationTimeoutMs(),
                )
                if ([...(coldInbox?.nextStep ?? []), ...(coldInbox?.nextTurn ?? [])].some(msg => matchesPendingMessage(item, msg))) {
                  admittedOnOld = true
                }
              } catch (error) {
                if (isActivationClassDispatchError(error)) {
                  unverified = true
                  schedulePendingContinuationRetry()
                } else if (wasPreviouslyClaimedOnOld || !hasStatusBackend) {
                  unverified = true
                  if (!hasStatusBackend) schedulePendingContinuationRetry()
                }
              }
            }
          } finally {
            endWorkDispatch(workId)
            endContinuationRebind(workId)
          }
          if (admittedOnOld) return { sent: false, held: true, status: 'already_admitted' }
          if (unverified) return { sent: false, held: true, status: 'admission_unverified' }
          if (!hasDispatchLease(coordDb, dispatchLease)) return { sent: false, held: false, stopped: true }
          work = coordDb.getWork(workId)
          item = pendingContinuationsOf(work).find(candidate =>
            candidate.idempotencyKey === item.idempotencyKey
            && candidate.continuationToken === item.continuationToken)
          if (item === undefined) return { sent: false, held: false, missing: true }
          if (continuationTerminal(work) || item.source?.coordDiscardContinuation === true) {
            dropPendingContinuation(coordDb, workId, item.idempotencyKey)
            return { sent: false, held: false, terminal: true, discarded: item.source?.coordDiscardContinuation === true }
          }
          if (work.status === 'paused' || work.status === 'needs_verification' || work.status === 'stopping') {
            return { sent: false, held: true, status: work.status }
          }
          if (isContinuationAlreadyAdmittedMeta(work, item)) {
            return { sent: false, held: true, status: 'already_admitted' }
          }
          liveSessionId = resolveLiveContinuationSession(work, item)
          if (liveSessionId === undefined) return { sent: false, held: true, status: 'session_unavailable' }
        }
        if (liveSessionId !== item.sessionId) {
          if (!hasDispatchLease(coordDb, dispatchLease)) return { sent: false, held: false, stopped: true }
          try {
            const rebound = rebindPendingContinuation(coordDb, workId, item.idempotencyKey, item.continuationToken, liveSessionId)
            if (rebound !== undefined) item = rebound
            else item = { ...item, sessionId: liveSessionId }
          } catch (rebindError) {
            if (isWriteLeaseLossError(rebindError)) return { sent: false, held: false, stopped: true }
            throw rebindError
          }
        }
        targetSessionId = item.sessionId
      }
      if (isSessionDispatchBlockedBySwitch(targetSessionId)) {
        return {
          sent: false,
          held: true,
          status: isSessionSamePartStalled(targetSessionId) ? 'part_switch_stalled' : 'part_switching',
        }
      }
      if (item.state === 'enqueued' && matchesContinuationClaim(activeClaimForItem(item), item)) {
        return { sent: true, held: false, alreadyEnqueued: true }
      }
      const source = {
        ...(item.source ?? {}),
        coordWorkId: workId,
        coordDirectContinuation: true,
        ...(item.coordWaitTarget ? { coordWaitTarget: item.coordWaitTarget } : {}),
        idempotencyKey: item.idempotencyKey,
        coordContinuationToken: item.continuationToken,
      }
      const claim = adoptDirectContinuation(targetSessionId, source)
      if (claim === undefined) return { sent: false, held: true, status: coordDb.getWork(workId)?.status }
      const claimRecord = claim.claimRecord ?? claim
      const sessionGuard = acquireSessionGeneration(targetSessionId)
      const releaseReleasedContinuationBeforeSend = () => {
        const canReleaseSqlClaim = claim.alreadyClaimed !== true
          || (claim.reusedInMemory !== true
            && item.state !== 'enqueued'
            && !hasOpenTurnDeliveryEvidence(targetSessionId, claim.deliveryKey)
            && !hasOpenClaimedInboxEvidence(targetSessionId, claim.deliveryKey)
            && !isDeliveryQueuedInLiveInbox(targetSessionId, claimRecord))
        releaseUncommittedClaim(coordDb, claim, {
          sessionId: targetSessionId,
          dispatchLease,
          allowAlreadyClaimedSqlRelease: canReleaseSqlClaim,
        })
        if (!canReleaseSqlClaim || !hasDispatchLease(coordDb, dispatchLease)) {
          return { sent: false, held: true, status: 'session_released' }
        }
        try {
          const afterRelease = coordDb.getWork(workId)
          const latestItem = afterRelease !== undefined
            ? pendingContinuationsOf(afterRelease).find(candidate =>
                candidate.idempotencyKey === item.idempotencyKey
                && candidate.continuationToken === item.continuationToken)
            : undefined
          const latestLiveSessionId = afterRelease !== undefined
            ? resolveLiveContinuationSession(afterRelease, latestItem ?? item)
            : undefined
          const stillNeedsPump = afterRelease !== undefined
            && !continuationTerminal(afterRelease)
            && afterRelease.status !== 'paused'
            && afterRelease.status !== 'needs_verification'
            && afterRelease.status !== 'stopping'
            && rt.startupDispatchHoldReason?.(afterRelease) === undefined
            && latestItem !== undefined
            && latestItem.source?.coordDiscardContinuation !== true
          const hasLiveUnblockedSuccessor = typeof latestLiveSessionId === 'string'
            && latestLiveSessionId !== ''
            && latestLiveSessionId !== targetSessionId
            && !isSessionDispatchBlockedBySwitch(latestLiveSessionId)
          if (stillNeedsPump) {
            if (hasLiveUnblockedSuccessor) {
              rescanKey = latestItem.idempotencyKey
            } else if (typeof latestLiveSessionId === 'string'
              && latestLiveSessionId !== ''
              && latestLiveSessionId !== targetSessionId
              && !isSessionSamePartStalled(latestLiveSessionId)) {
              schedulePendingContinuationRetry()
            }
          }
        } catch (error) {
          if (!isWriteLeaseLossError(error)) {
            warnPersistenceError(rt, `checking continuation rescan for ${workId}`, error, { disposed })
          }
        }
        return { sent: false, held: true, status: 'session_released' }
      }
      let enqueued = false
      let sendAttempted = false
      const ownsCreatedClaim = claim.reusedInMemory !== true
      beginWorkDispatch(workId)
      try {
        await boundedDispatchStage(
          Promise.resolve().then(() => rt.ensureCapabilities?.(targetSessionId, { activationTimeoutMs: activationTimeoutMs(), activationCancelTimeoutMs: activationCancelTimeoutMs() })),
          'capability check',
          targetSessionId,
          capabilityCheckTimeoutMs(),
        )
        if (!hasDispatchLease(coordDb, dispatchLease)) {
          releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          return { sent: false, held: false, stopped: true }
        }
        if (!sessionGuard.isValid()) {
          return releaseReleasedContinuationBeforeSend()
        }
        const agent = await boundedDispatchStage(
          Promise.resolve().then(() => rt.resolveAgent(targetSessionId, { activationTimeoutMs: activationTimeoutMs(), activationCancelTimeoutMs: activationCancelTimeoutMs() })),
          'session activation',
          targetSessionId,
          activationTimeoutMs(),
        )
        if (!hasDispatchLease(coordDb, dispatchLease)) {
          releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          return { sent: false, held: false, stopped: true }
        }
        if (!sessionGuard.isValid()) {
          return releaseReleasedContinuationBeforeSend()
        }
        const latest = coordDb.getWork(workId)
        if (!latest || latest.status !== 'running' || latest.claimToken !== claim.claimToken || latest.activeDeliveryKey !== claim.deliveryKey) {
          if (claim.alreadyClaimed !== true) {
            releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          } else if (claim.reusedInMemory !== true) {
            if (!hasOpenTurnDeliveryEvidence(targetSessionId, claim.deliveryKey)) {
              releaseClaimRecord(targetSessionId, claimRecord)
            }
          } else {
            pruneStaleActiveClaim(targetSessionId)
          }
          return { sent: false, held: true, status: latest?.status }
        }
        if (!hasDispatchLease(coordDb, dispatchLease)) {
          releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          return { sent: false, held: false, stopped: true }
        }
        const latestItem = pendingContinuationsOf(latest).find(candidate =>
          candidate.idempotencyKey === item.idempotencyKey
          && candidate.continuationToken === item.continuationToken)
        const latestLiveSessionId = resolveLiveContinuationSession(latest, latestItem ?? item)
        const targetBlocked = isSessionDispatchBlockedBySwitch(targetSessionId)
        if (latest.sessionId !== targetSessionId || latestLiveSessionId !== targetSessionId || targetBlocked) {
          releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          if (claim.alreadyClaimed === true) {
            return {
              sent: false,
              held: true,
              status: targetBlocked
                ? (isSessionSamePartStalled(targetSessionId) ? 'part_switch_stalled' : 'part_switching')
                : 'already_admitted',
            }
          }
          const afterRelease = coordDb.getWork(workId)
          const stillNeedsPump = afterRelease !== undefined
            && !continuationTerminal(afterRelease)
            && afterRelease.status !== 'paused'
            && afterRelease.status !== 'needs_verification'
            && afterRelease.status !== 'stopping'
            && rt.startupDispatchHoldReason?.(afterRelease) === undefined
            && latestItem !== undefined
            && latestItem.source?.coordDiscardContinuation !== true
          const hasLiveUnblockedSuccessor = typeof latestLiveSessionId === 'string'
            && latestLiveSessionId !== ''
            && latestLiveSessionId !== targetSessionId
            && !isSessionDispatchBlockedBySwitch(latestLiveSessionId)
          if (stillNeedsPump) {
            if (hasLiveUnblockedSuccessor) {
              rescanKey = latestItem.idempotencyKey
            } else if (latestLiveSessionId !== undefined && !isSessionSamePartStalled(latestLiveSessionId)) {
              schedulePendingContinuationRetry()
            }
          }
          return {
            sent: false,
            held: true,
            status: targetBlocked
              ? (isSessionSamePartStalled(targetSessionId) ? 'part_switch_stalled' : 'part_switching')
              : (latestLiveSessionId === undefined ? 'session_unavailable' : 'session_changed'),
          }
        }
        if (!sessionGuard.isValid()) {
          return releaseReleasedContinuationBeforeSend()
        }
        sendAttempted = true
        claimRecord.admitted = true
        claimRecord.verifyingSend = true
        agent.followup(createUserMessage({
          content: item.content,
          source: { ...source, coordClaimToken: claim.claimToken, coordDeliveryKey: claim.deliveryKey },
        }), { idempotencyKey: item.idempotencyKey })
        enqueued = true
        await boundedDispatchStage(
          Promise.resolve().then(() => ctx.sessions?.flush?.(agent.session)),
          'session flush',
          targetSessionId,
          flushTimeoutMs(),
        )
        claimRecord.verifyingSend = false
        if (!hasDispatchLease(coordDb, dispatchLease)) {
          releaseClaimRecord(targetSessionId, claimRecord)
          return { sent: false, held: false, stopped: true }
        }
        if (reconcilePostEnqueueSessionRelease(targetSessionId, claimRecord, { work, claimToken: claim.claimToken, deliveryKey: claim.deliveryKey })) {
          return { sent: false, held: false }
        }
      } catch (error) {
        if (!enqueued) {
          if (!sendAttempted) {
            claimRecord.verifyingSend = false
            if (ownsCreatedClaim) claimRecord.admitted = false
            if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
              releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
              return { sent: false, held: false, stopped: true }
            }
            if (!sessionGuard.isValid()) return releaseReleasedContinuationBeforeSend()
            releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
            if (isActivationClassDispatchError(error)) schedulePendingContinuationRetry()
            return { sent: false, held: true, error }
          }
          if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
            claimRecord.verifyingSend = false
            if (ownsCreatedClaim) claimRecord.admitted = false
            releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
            return { sent: false, held: false, stopped: true }
          }
          const matchesOriginalContinuation = (current) => current !== undefined
            && current.status === 'running'
            && current.claimToken === claim.claimToken
            && current.activeDeliveryKey === claim.deliveryKey
            && current.sessionId === targetSessionId
          let status
          let statusCheckFailed = false
          try {
            if (hasDeliveryStatusBackend(targetSessionId)) {
              try {
                status = await queryDeliveryStatusCancellable(targetSessionId, { idempotencyKey: item.idempotencyKey }, activationTimeoutMs())
              } catch (statusError) {
                if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(statusError)) {
                  if (ownsCreatedClaim) claimRecord.admitted = false
                  releaseClaimRecord(targetSessionId, claimRecord)
                  return { sent: false, held: false, stopped: true }
                }
                statusCheckFailed = true
                if (ownsCreatedClaim) claimRecord.admitted = false
                releaseClaimRecord(targetSessionId, claimRecord)
                try {
                  const paused = coordDb.transaction(() => {
                    if (!matchesOriginalContinuation(coordDb.getWork(workId))) return undefined
                    return coordDb.pauseWork(workId, {
                      status: 'needs_verification',
                      reason: 'delivery_status_unreadable',
                      detail: {
                        sessionId: targetSessionId,
                        deliveryKey: item.idempotencyKey,
                        dispatchError: String(error?.message ?? error),
                        statusError: String(statusError?.message ?? statusError),
                      },
                    })
                  })
                  if (paused?.wokenParents?.length > 0) kickSchedulerSafe()
                } catch (pauseError) {
                  if (isStopped(coordDb) || isWriteLeaseLossError(pauseError)) return { sent: false, held: false, stopped: true }
                  throw pauseError
                }
              }
            } else {
              const liveAgent = serviceOf(ctx, 'agents')?.get?.(targetSessionId)
              if (hasOpenTurnDeliveryEvidence(targetSessionId, claim.deliveryKey)) {
                status = { status: 'running', consumed: true }
              } else if (isDeliveryQueuedInLiveInbox(targetSessionId, claimRecord, liveAgent)) {
                status = { status: 'queued', consumed: false }
              } else {
                status = { status: 'not_found', consumed: false }
              }
            }
          } finally {
            claimRecord.verifyingSend = false
          }
          if (statusCheckFailed) return { sent: false, held: true, error }
          if (!hasDispatchLease(coordDb, dispatchLease)) {
            if (ownsCreatedClaim) claimRecord.admitted = false
            releaseClaimRecord(targetSessionId, claimRecord)
            return { sent: false, held: false, stopped: true }
          }
          if (!matchesOriginalContinuation(coordDb.getWork(workId))) {
            if (ownsCreatedClaim) claimRecord.admitted = false
            releaseClaimRecord(targetSessionId, claimRecord)
            return { sent: false, held: true, error }
          }
          if (status.status === 'running' || status.status === 'queued') {
            if (sessionGuard.isValid() || isDeliveryStillAliveOnLiveAgent(targetSessionId, claimRecord, status)) {
              claimRecord.admitted = true
              activeClaims.set(targetSessionId, claimRecord)
              activeWorkClaims.set(workId, targetSessionId)
              seedAdoptedLiveTurnEvidence(targetSessionId, claim.deliveryKey, status)
              try {
                markPendingContinuationEnqueued(coordDb, workId, item.idempotencyKey, item.continuationToken, claim)
              } catch (markError) {
                if (!isWriteLeaseLossError(markError)) throw markError
              }
              return { sent: false, held: true, error }
            }
            const inboxSweep = await sweepIdleParkedInboxBeforeUncertainPause(
              targetSessionId,
              claimRecord,
              claim.deliveryKey,
              status,
              `flushing removed parked inbox entry for uncertain continuation ${workId}`,
            )
            if (ownsCreatedClaim) claimRecord.admitted = false
            releaseClaimRecord(targetSessionId, claimRecord)
            if (disposed || !hasDispatchLease(coordDb, dispatchLease)) return { sent: false, held: false, stopped: true }
            try {
              const paused = coordDb.transaction(() => {
                if (!matchesOriginalContinuation(coordDb.getWork(workId))) return undefined
                return coordDb.pauseWork(workId, {
                  status: 'needs_verification',
                  reason: 'released_session_delivery_uncertain',
                  detail: {
                    sessionId: targetSessionId,
                    deliveryKey: item.idempotencyKey,
                    deliveryStatus: status.status,
                    dispatchError: String(error?.message ?? error),
                    ...inboxSweep,
                  },
                })
              })
              if (paused?.wokenParents?.length > 0) kickSchedulerSafe()
            } catch (pauseError) {
              if (isStopped(coordDb) || isWriteLeaseLossError(pauseError)) return { sent: false, held: false, stopped: true }
              throw pauseError
            }
            return { sent: false, held: true, status: 'session_released', error }
          }
          if (ownsCreatedClaim) claimRecord.admitted = false
          if ((status.status === 'not_found' && status.truncated !== true)
            || ((status.status === 'aborted' || status.status === 'failed') && status.consumed === false)) {
            releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          } else {
            try {
              coordDb.transaction(() => {
                if (!matchesOriginalContinuation(coordDb.getWork(workId))) return { action: 'stale_snapshot' }
                return coordDb.reconcileDeliveryStatus({
                  workId,
                  deliveryStatus: status,
                  expectedClaimToken: claim.claimToken,
                  expectedDeliveryKey: claim.deliveryKey,
                })
              })
            } catch (reconcileError) {
              if (isStopped(coordDb) || isWriteLeaseLossError(reconcileError)) {
                releaseClaimRecord(targetSessionId, claimRecord)
                return { sent: false, held: false, stopped: true }
              }
              releaseClaimRecord(targetSessionId, claimRecord)
              throw reconcileError
            }
            releaseClaimRecord(targetSessionId, claimRecord)
          }
          if (!sessionGuard.isValid()) return { sent: false, held: true, status: 'session_released' }
          if (isActivationClassDispatchError(error)) schedulePendingContinuationRetry()
        } else {
          claimRecord.verifyingSend = false
          if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
            releaseClaimRecord(targetSessionId, claimRecord)
            return { sent: false, held: false, stopped: true }
          }
          if (reconcilePostEnqueueSessionRelease(targetSessionId, claimRecord, { work, claimToken: claim.claimToken, deliveryKey: claim.deliveryKey })) {
            return { sent: false, held: false, error }
          }
          try {
            markPendingContinuationEnqueued(coordDb, workId, item.idempotencyKey, item.continuationToken, claim)
          } catch (markError) {
            if (!isWriteLeaseLossError(markError)) throw markError
          }
        }
        return { sent: false, held: true, error }
      } finally {
        claimRecord.verifyingSend = false
        sessionGuard.release()
        endWorkDispatch(workId)
      }
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(targetSessionId, claimRecord)
        return { sent: false, held: false, stopped: true }
      }
      try {
        markPendingContinuationEnqueued(coordDb, workId, item.idempotencyKey, item.continuationToken, claim)
      } catch (markError) {
        if (!isWriteLeaseLossError(markError)) throw markError
      }
      pendingContinuationRetryDelayMs = 0
      return { sent: true, held: false }
    })().finally(() => {
      if (continuationPumps.get(pumpKey) === run) continuationPumps.delete(pumpKey)
      if (rescanKey !== undefined && !disposed) {
        const retryKey = rescanKey
        queueMicrotask(() => {
          if (disposed) return
          void pumpDirectContinuation(workId, retryKey).catch((error) => {
            warnPersistenceError(rt, `pumping direct continuation for ${workId}`, error, { disposed })
          })
        })
      }
    })
    continuationPumps.set(pumpKey, run)
    return run
  }

  let pendingContinuationScan = null
  function scanPendingDirectContinuations() {
    if (pendingContinuationScan !== null) return pendingContinuationScan
    pendingContinuationScan = (async () => {
      let coordDb
      try {
        coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      } catch (error) {
        if (isWriteLeaseLossError(error)) return
        if (isSqliteBusyError(error)) {
          warnPersistenceError(rt, 'scanning pending direct continuations', error, { disposed })
          schedulePendingContinuationRetry()
          return
        }
        throw error
      }
      const busyOpenError = coordDbBusyOpenError(coordDb)
      if (busyOpenError !== undefined) {
        warnPersistenceError(rt, 'scanning pending direct continuations', busyOpenError, { disposed })
        schedulePendingContinuationRetry()
        return
      }
      if (isStopped(coordDb)) return
      let works = []
      try {
        works = coordDb.listWorks({ activeOnly: true, limit: null })
      } catch (error) {
        if (isSqliteBusyError(error)) {
          warnPersistenceError(rt, 'listing works for direct continuations', error, { disposed })
          schedulePendingContinuationRetry()
        } else {
          warnPersistenceError(rt, 'listing active works for pending direct continuations', error, { disposed })
        }
        return
      }
      for (const work of works) {
        try {
          // Direct card continuations are claims too: they use exactly the startup
          // arbitration barrier as ordinary claimReady candidates. While classification
          // is pending (or upgrade migration still owns a legacy task), the durable item
          // stays pending instead of being committed early and then stopped.
          if (rt.startupDispatchHoldReason?.(work) !== undefined) continue
          for (const item of pendingContinuationsOf(work)) {
            // Pumps synchronously claim their Session before their first await. Starting
            // them without awaiting keeps one cold activation from blocking every other
            // ready work behind the singleton scheduler pump.
            void pumpDirectContinuation(work.workId, item.idempotencyKey).catch((error) => {
              warnPersistenceError(rt, `pumping direct continuation for ${work.workId}`, error, { disposed })
            })
          }
        } catch (error) {
          if (isWriteLeaseLossError(error)) break
          warnPersistenceError(rt, `scanning pending direct continuations for ${work?.workId}`, error, { disposed })
        }
      }
    })().finally(() => { pendingContinuationScan = null })
    return pendingContinuationScan
  }

  async function sendDirectContinuation({ sessionId, workId, coordWaitTarget, content, source, idempotencyKey }) {
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb) || typeof workId !== 'string' || workId === '') return { sent: false, held: false, unavailable: true }
    const continuationToken = randomUUID()
    const item = {
      idempotencyKey: typeof idempotencyKey === 'string' && idempotencyKey !== '' ? idempotencyKey : `coord-direct:${workId}:${randomUUID()}`,
      continuationToken,
      sessionId,
      workId,
      ...(typeof coordWaitTarget === 'string' && coordWaitTarget !== '' ? { coordWaitTarget } : {}),
      content,
      source: { ...(source ?? {}), coordContinuationToken: continuationToken },
      createdAt: Date.now(),
    }
    const durable = putPendingContinuation(coordDb, item)
    return pumpDirectContinuation(workId, durable?.idempotencyKey ?? item.idempotencyKey)
  }

  const preserveDirectContinuationMessage = (coordDb, sessionId, message) => {
    const src = message?.source
    if (src?.coordDirectContinuation !== true || typeof src.coordWorkId !== 'string' || src.coordWorkId === '') return false
    const work = coordDb.getWork(src.coordWorkId)
    if (continuationTerminal(work)) return false
    const key = typeof src.idempotencyKey === 'string' && src.idempotencyKey !== '' ? src.idempotencyKey : `coord-direct:${src.coordWorkId}:${randomUUID()}`
    const pendingForKey = pendingContinuationsOf(work).find(item => item?.idempotencyKey === key)
    const activeBinding = work.meta?.activeDirectContinuation && typeof work.meta.activeDirectContinuation === 'object'
      ? work.meta.activeDirectContinuation
      : undefined
    if (activeBinding?.idempotencyKey === key) {
      if (src.coordContinuationToken !== activeBinding.continuationToken) return false
      if (typeof activeBinding.claimToken === 'string' && activeBinding.claimToken !== '' && src.coordClaimToken !== activeBinding.claimToken) return false
      if (pendingForKey === undefined) return false
    }
    if (work.status === 'running' && typeof work.claimToken === 'string' && work.claimToken !== '' && src.coordClaimToken !== work.claimToken) {
      return false
    }
    const liveClaim = activeClaims.get(sessionId)
    if (liveClaim?.workId === src.coordWorkId && liveClaim.claimToken !== src.coordClaimToken) {
      return false
    }
    if (pendingForKey !== undefined && src.coordContinuationToken !== pendingForKey.continuationToken) return false
    const continuationToken = randomUUID()
    putPendingContinuation(coordDb, {
      idempotencyKey: key,
      continuationToken,
      sessionId,
      workId: src.coordWorkId,
      ...(typeof src.coordWaitTarget === 'string' && src.coordWaitTarget !== '' ? { coordWaitTarget: src.coordWaitTarget } : {}),
      content: message.content,
      source: { ...src, idempotencyKey: key, coordContinuationToken: continuationToken },
      createdAt: Date.now(),
    })
    return true
  }

  // Last pre-model gate for coordination-owned input. A queue race must never execute a
  // continuation or stale auto-retry after its work was paused/cancelled or superseded.
  const gateCoordinationStep = (sessionId, step, claimed, decision) => {
    if (step !== 1 || !Array.isArray(claimed) || decision?.kind !== 'enter') return undefined
    const isCoordMessage = message => message?.source?.coordDirectContinuation === true
      && typeof message?.source?.coordWorkId === 'string'
      && message.source.coordWorkId !== ''
    const isCoordRetryMessage = message => message?.source?.retried === true
      && typeof message?.source?.coordWorkId === 'string'
      && message.source.coordWorkId !== ''
      && typeof message?.source?.coordClaimToken === 'string'
      && message.source.coordClaimToken !== ''
    const coordMessages = claimed.filter(isCoordMessage)
    const coordRetryMessages = claimed.filter(isCoordRetryMessage)
    if (coordMessages.length === 0 && coordRetryMessages.length === 0) return undefined
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb)) return undefined

    const isStaleCoordRetry = (message) => {
      if (!isCoordRetryMessage(message)) return false
      const src = message.source
      const work = coordDb.getWork(src.coordWorkId)
      if (!work || work.status !== 'running') return true
      if (work.claimToken !== src.coordClaimToken) return true
      if (typeof src.coordDeliveryKey === 'string' && src.coordDeliveryKey !== '' && work.activeDeliveryKey !== src.coordDeliveryKey) {
        return true
      }
      return false
    }

    if (coordMessages.length === 0) {
      if (!coordRetryMessages.some(isStaleCoordRetry)) return undefined
      const messages = decision.messages.filter(message => !isStaleCoordRetry(message))
      if (messages.length === decision.messages.length) return undefined
      if (messages.some(message => message?.source?.kind !== 'runtime-context')) return { ...decision, messages }
      return { kind: 'enter', messages: [] }
    }

    const pendingMatches = (workRow, src) => pendingContinuationsOf(workRow).some(item =>
      item?.idempotencyKey === src.idempotencyKey
      && item?.continuationToken === src.coordContinuationToken
    )
    const activeContinuationOf = workRow => (
      workRow?.meta?.activeDirectContinuation && typeof workRow.meta.activeDirectContinuation === 'object'
        ? workRow.meta.activeDirectContinuation
        : undefined
    )
    const activeContinuationMatches = (workRow, src) => {
      const binding = activeContinuationOf(workRow)
      return binding?.idempotencyKey === src.idempotencyKey
        && binding?.continuationToken === src.coordContinuationToken
        && binding?.claimToken === src.coordClaimToken
    }
    const adoptionCandidate = (workRow, src) => {
      if (workRow?.status === 'running' && typeof workRow.claimToken === 'string' && workRow.claimToken !== '' && src.coordClaimToken !== workRow.claimToken) {
        return false
      }
      const binding = activeContinuationOf(workRow)
      if (binding?.idempotencyKey === src.idempotencyKey) {
        return binding.continuationToken === src.coordContinuationToken
          && binding.claimToken === src.coordClaimToken
      }
      return pendingMatches(workRow, src)
    }

    // Startup/pre-step adoption is generation-aware: a stale queued copy must never create
    // or hydrate a claim just because it reached the gate before the current redispatch.
    for (const message of coordMessages) {
      const src = message.source
      const active = activeClaims.get(sessionId)
      if (active?.workId === src.coordWorkId) continue
      if (adoptionCandidate(coordDb.getWork(src.coordWorkId), src)) {
        const adopted = adoptDirectContinuation(sessionId, src)
        if (adopted?.claimRecord !== undefined) adopted.claimRecord.admitted = true
      }
    }

    const validCounts = new Map()
    const acceptedKeys = []
    const invalidReleases = []
    let sawCoordInDecision = false

    for (const message of coordMessages) {
      const src = message.source
      const key = preStepContinuationKey(sessionId, src)
      const work = coordDb.getWork(src.coordWorkId)
      const active = activeClaims.get(sessionId)
      const exactActiveClaim = active !== undefined
        && active.workId === src.coordWorkId
        && active.deliveryKey === src.idempotencyKey
        && active.continuationToken === src.coordContinuationToken
        && active.claimToken === src.coordClaimToken
      const workOwnsClaim = work?.status === 'running'
        && work.claimToken === src.coordClaimToken
        && work.activeDeliveryKey === src.idempotencyKey
      const alreadyAccepted = preStepAcceptedContinuations.has(key) || validCounts.has(key)

      // A repeated copy of an accepted or already committed delivery is only filtered.
      // In particular it must never release the live claim that the first copy legitimately owns.
      if (alreadyAccepted) continue
      if (exactActiveClaim && workOwnsClaim && activeContinuationMatches(work, src)) {
        // A switch can hand on a turn after its old user/message retired the pending row.
        const transferred = message.id !== undefined && active.transferredMessageId === message.id
        if (transferred || pendingMatches(work, src)) {
          if (transferred) delete active.transferredMessageId
          active.admitted = true
          validCounts.set(key, 1)
          acceptedKeys.push(key)
        }
        // If the exact durable row is already gone, `user/message` has retired it after a
        // successful durability checkpoint; this copy is a post-commit duplicate and is dropped.
        continue
      }

      // Only the exact uncommitted claim generation may release its own memory/SQLite claim.
      // Older generations, wrong claim tokens and post-commit duplicates are inert by design.
      if (exactActiveClaim && pendingMatches(work, src)) invalidReleases.push(active)
      preserveDirectContinuationMessage(coordDb, sessionId, message)
    }

    for (const key of acceptedKeys) preStepAcceptedContinuations.add(key)
    for (const active of new Set(invalidReleases)) releaseUncommittedClaim(coordDb, active, { sessionId })

    const remainingValidCounts = new Map(validCounts)
    const messages = decision.messages.filter((message) => {
      if (isStaleCoordRetry(message)) return false
      if (!isCoordMessage(message)) return true
      sawCoordInDecision = true
      const key = preStepContinuationKey(sessionId, message.source)
      const remaining = remainingValidCounts.get(key) ?? 0
      if (remaining > 0) {
        remainingValidCounts.set(key, remaining - 1)
        return true
      }
      return false
    })
    if (!sawCoordInDecision && validCounts.size === 0) return { kind: 'enter', messages: [] }
    const removedAny = messages.length !== decision.messages.length
    if (!removedAny) return undefined
    if (messages.some(message => message?.source?.kind !== 'runtime-context')) return { ...decision, messages }
    return { kind: 'enter', messages: [] }
  }

  const watchBusySessionsForIdle = () => {
    const agentsSvc = ctx.get?.('agents')
    if (typeof agentsSvc?.get !== 'function') return
    for (const sid of collectBusySessions()) {
      if (idleWatchers.has(sid)) continue
      const liveAgent = agentsSvc.get(sid)
      if (liveAgent?.status === 'running' && typeof liveAgent.whenIdle === 'function') {
        idleWatchers.add(sid)
        void Promise.resolve(liveAgent.whenIdle()).catch(() => {}).finally(() => {
          idleWatchers.delete(sid)
          // Only kick immediately if the agent actually left `running` (guards against
          // instant-resolving `whenIdle()` stubs spinning the microtask queue).
          if (!disposed && liveAgent.status !== 'running') {
            const t = setTimeout(() => { if (!disposed) kickSchedulerSafe() }, 0)
            t.unref?.()
          }
        })
      }
    }
  }

  const scheduleRetryIfReady = ({ madeProgress = false, forceRetry = false } = {}) => {
    if (disposed || rt.readOnly?.() !== undefined) {
      clearRetryTimer()
      return
    }
    let coordDb
    let busy = forceRetry === true
    if (!busy) {
      try {
        coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      } catch (error) {
        if (isWriteLeaseLossError(error)) {
          clearRetryTimer()
          return
        }
        if (isSqliteBusyError(error)) {
          warnPersistenceError(rt, 'scheduling coordination retry', error, { disposed })
          busy = true
        } else {
          throw error
        }
      }
      if (!busy) {
        const busyOpenError = coordDbBusyOpenError(coordDb)
        if (busyOpenError !== undefined) {
          warnPersistenceError(rt, 'scheduling coordination retry', busyOpenError, { disposed })
          busy = true
        }
      }
    }
    if (!busy && isStopped(coordDb)) {
      clearRetryTimer()
      return
    }
    const initialMs = Math.max(10, Number(rt.schedulerRetryInitialMs) || SCHEDULER_RETRY_INITIAL_MS)
    const maxMs = Math.max(initialMs, Number(rt.schedulerRetryMaxMs) || SCHEDULER_RETRY_MAX_MS)
    let hasReady = busy
    if (!hasReady) {
      try {
        hasReady = coordDb.peekReady({ limit: 1 }).length > 0
      } catch (error) {
        if (isSqliteBusyError(error)) {
          warnPersistenceError(rt, 'peeking ready coordination work', error, { disposed })
          hasReady = true
        } else {
          hasReady = false
          warnPersistenceError(rt, 'checking ready queue for scheduler retry', error, { disposed })
        }
      }
    }
    if (!hasReady) {
      clearRetryTimer()
      retryDelayMs = 0
      return
    }
    watchBusySessionsForIdle()
    if (madeProgress) retryDelayMs = 0
    if (retryTimer !== null) return
    const delay = Math.min(Math.max(retryDelayMs, initialMs), maxMs)
    retryDelayMs = Math.min(delay * 2, maxMs)
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (disposed) return
      kickSchedulerSafe()
    }, delay)
    retryTimer.unref?.()
  }

  const ownSessionCard = (map, sessionId) => (
    map && typeof map === 'object' && Object.hasOwn(map, sessionId)
      ? map[sessionId]
      : undefined
  )

  const hasUnownedOrOwnSessionCard = (coordDb, work, sessionIds) => {
    const questions = rt.state?.questions
    const views = rt.state?.views
    if (!questions && !views) return false
    let openQuestionWaits
    for (const sid of sessionIds) {
      if (typeof sid !== 'string' || sid === '') continue
      const q = ownSessionCard(questions, sid)
      const v = ownSessionCard(views, sid)
      if (q === undefined && v === undefined) continue
      const targets = [
        ...(q !== undefined ? [typeof q?.id === 'string' && q.id !== '' ? `question:${q.id}` : 'question'] : []),
        ...(v !== undefined ? [typeof v?.id === 'string' && v.id !== '' ? `view:${v.id}` : 'view'] : []),
      ]
      if (openQuestionWaits === undefined) {
        openQuestionWaits = typeof coordDb?.listWaits === 'function'
          ? coordDb.listWaits({ status: 'open', kind: 'user_question', limit: 200 })
          : []
      }
      for (const targetId of targets) {
        const ownerWait = openQuestionWaits.find(w => w.targetId === targetId)
        if (ownerWait === undefined || ownerWait.workId === work?.workId) return true
      }
    }
    return false
  }

  const hasPendingOtherContinuation = (work, activeDeliveryKey = work?.activeDeliveryKey) => {
    const pending = pendingContinuationsOf(work)
    if (pending.length === 0) return false
    const activeKey = typeof activeDeliveryKey === 'string' && activeDeliveryKey !== ''
      ? activeDeliveryKey
      : undefined
    return pending.some(item => item?.source?.coordDiscardContinuation !== true && (activeKey === undefined || item.idempotencyKey !== activeKey))
  }

  const isGroupRelayStrandedWork = work => (
    work?.kind === 'room_work' && (work.originKind === 'group' || work.originKind === 'group_report')
  )

  const isExcludedStrandedWork = work => (
    (work?.apiRunId !== undefined && work.apiRunId !== null) || (work?.originKind ?? '') === 'request_dedup'
  )

  const buildTerminalResultMeta = (coordDb, targetWork, outcome, bodyText, failure, long) => {
    const senderName = rt.botOf?.(targetWork.botId)?.name ?? 'The other Bot'
    const displayBody = long?.text ?? bodyText
    const parentWork = targetWork.parentWorkId ? coordDb.getWork(targetWork.parentWorkId) : undefined
    const grandAsker = parentWork && parentWork.kind !== 'foreground'
      ? rt.botOf?.(coordDb.listCalls({ childWorkId: parentWork.workId, status: 'open', limit: 1 })[0]?.callerBotId)?.name
      : undefined
    const renderedText = terminalWorkResultText({
      outcome,
      workRef: targetWork.workRef,
      senderName,
      grandAsker,
      body: displayBody,
      failure,
      includeBody: outcome === 'done',
    })
    return {
      role: 'reply',
      replyTo: targetWork.workId,
      ...(targetWork.workRef ? { workRef: targetWork.workRef } : {}),
      senderName,
      renderedText,
      ...(long?.files?.length ? { files: long.files } : {}),
      ...(long?.length !== undefined ? { length: long.length, ...(Number.isFinite(long?.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
      source: {
        replyTo: targetWork.workId,
        ...(targetWork.workRef ? { workRef: targetWork.workRef } : {}),
        senderName,
        ...(long?.length !== undefined ? { length: long.length, ...(Number.isFinite(long?.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
      },
    }
  }

  const isSessionPartTransitioning = (s) => {
    if (rt.isSwitchingPart?.(s) === true
      || rt.isCheckingContext?.(s) === true
      || rt.isHandingOff?.(s) === true) return true
    const sw = rt.state?.switching?.[s]
    // Stalled (retry-exhausted), archiveOnly, or orphanOnly markers are no longer actively transitioning
    // and must not permanently suppress coordination recovery or work claims.
    return Boolean(sw && sw.archiveOnly !== true && sw.orphanOnly !== true && sw.stalled !== true)
  }

  const collectExternalWaitSessions = (coordDb) => {
    const busy = collectBusySessions()
    let candidateWorks = []
    try {
      candidateWorks = coordDb.listWorks({ statuses: ['waiting', 'idle'], limit: null })
    } catch (error) {
      if (isWriteLeaseLossError(error) || isSqliteBusyError(error)) throw error
      warnPersistenceError(rt, 'listing waiting/idle works for busy-session scan', error, { disposed })
      return busy
    }
    for (const work of candidateWorks) {
      const sid = work.sessionId
      if (!sid || busy.has(sid)) continue
      try {
        if ((rt.runningJobs?.(sid)?.length ?? 0) > 0
          || rt.hasSubagents?.(sid) === true
          || rt.hasDispatchedSessions?.(sid, work.workId) === true
          || rt.waitsForApproval?.(sid) === true
          || rt.hasPendingApproval?.(sid) === true
          || isSessionPartTransitioning(sid)
          || hasUnownedOrOwnSessionCard(coordDb, work, [sid])
          || pendingContinuationsOf(work).some(item => item?.source?.coordDiscardContinuation !== true)
          || isSessionTurnLive(sid)
          || liveInboxHasPendingMessages(sid)) {
          busy.add(sid)
        }
      } catch (error) {
        if (isWriteLeaseLossError(error)) throw error
        busy.add(sid)
        warnPersistenceError(rt, `checking external wait activity for ${work.workId} on ${sid}`, error, { disposed })
      }
    }
    return busy
  }

  const isUnownedIdleOwnDeliveryInInbox = (sessionId, work) => {
    if (typeof work?.activeDeliveryKey !== 'string' || work.activeDeliveryKey === '') return false
    if (activeClaims.get(sessionId) !== undefined) return false
    if (isSessionTurnLive(sessionId)) return false
    const inbox = ctx.get?.('agents')?.get?.(sessionId)?.inbox
    if (!inbox) return false
    const items = [
      ...(Array.isArray(inbox.nextStep) ? inbox.nextStep : []),
      ...(Array.isArray(inbox.nextTurn) ? inbox.nextTurn : []),
    ]
    if (items.length === 0) return false
    return items.every(msg => matchesIdempotency(msg?.source, work.activeDeliveryKey))
  }

  const anyCandidateSessionActive = (sessionIds, workId, work) => {
    for (const s of sessionIds) {
      if (typeof s !== 'string' || s === '') continue
      if (isSessionTurnLive(s)
        || (liveInboxHasPendingMessages(s) && !isUnownedIdleOwnDeliveryInInbox(s, work))
        || (rt.runningJobs?.(s)?.length ?? 0) > 0
        || rt.hasSubagents?.(s) === true
        || rt.hasDispatchedSessions?.(s, workId) === true
        || rt.waitsForApproval?.(s) === true
        || rt.hasPendingApproval?.(s) === true
        || isSessionPartTransitioning(s)) {
        return true
      }
    }
    return false
  }

  const candidateSessionsForWork = (work, claimSid) => {
    const resolvedSid = work?.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
    return new Set([work?.sessionId, resolvedSid, claimSid].filter(s => typeof s === 'string' && s !== ''))
  }

  const releaseAllWorkClaims = (workId, sessionIds) => {
    const claimSid = activeWorkClaims.get(workId)
    if (claimSid !== undefined) {
      const claim = activeClaims.get(claimSid)
      if (claim !== undefined && claim.workId === workId) releaseClaimRecord(claimSid, claim)
    }
    for (const s of sessionIds) {
      const sidClaim = activeClaims.get(s)
      if (sidClaim !== undefined && sidClaim.workId === workId) releaseClaimRecord(s, sidClaim)
    }
  }

  const hasDeliveryStatusBackend = (sessionId) => {
    if (typeof ctx.sessionController?.deliveryStatus === 'function') return true
    const sessionQuery = ctx.get?.('sessionQuery')
    if (typeof sessionQuery?.queryDeliveryStatus === 'function') return true
    if (typeof sessionId === 'string' && sessionId !== '') {
      const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
      if (liveAgent && (typeof liveAgent.getDeliveryStatus === 'function'
        || typeof liveAgent.session?.snapshotEvents === 'function')) {
        return true
      }
    }
    if (typeof sessionQuery?.observeSession === 'function') return true
    if (hasSessionEventsReader(ctx.sessionController)) return true
    return false
  }

  async function reconcileWorkWithD2Status({
    coordDb,
    dispatchLease,
    workId,
    workSnapshot,
    expectedClaimToken,
    expectedDeliveryKey,
    sessionId,
    status,
    isCancelled,
    checkInFlightAfterStage,
    validateInTransaction,
  }) {
    let preAttachedLong
    let preAttachText
    let preStagedResultRef
    let preStagedResultText
    let preStagedResultGen
    const resolvedDeliveryKey = expectedDeliveryKey ?? status?.idempotencyKey ?? workSnapshot?.activeDeliveryKey
    if (status?.status === 'completed'
      && status.yielded !== true
      && workSnapshot.kind !== 'foreground'
      && !hasPendingOtherContinuation(workSnapshot, resolvedDeliveryKey)) {
      const preOpenReqWaits = (coordDb.listWaits?.({ workId, status: 'open' }) ?? []).some(w => w.required)
      const preRevisionChanged = workSnapshot.claimedRevision != null && workSnapshot.revision !== workSnapshot.claimedRevision
      const preSenderName = rt.botOf?.(workSnapshot.botId)?.name ?? 'The other Bot'
      const preRawText = typeof status.assistantText === 'string' ? status.assistantText : ''
      const candidateFullText = !preOpenReqWaits && !preRevisionChanged
        ? (rt.answerText?.(workId, preRawText, preSenderName, { consume: false }) ?? preRawText)
        : ''
      const preParentWork = workSnapshot.parentWorkId ? coordDb.getWork(workSnapshot.parentWorkId) : undefined
      const preNeedsResultFile = preParentWork !== undefined && preParentWork.kind !== 'foreground'
      const needsAttach = candidateFullText.length > MESSAGE_INLINE_MAX && typeof rt.attachLong === 'function'
      const needsResultStage = preNeedsResultFile
        && candidateFullText.length > TEXT_KEPT
        && (typeof rt.keepResultAsync === 'function' || typeof rt.keepResultFile === 'function')
      if (needsAttach || needsResultStage) {
        retainPendingAttach(workId)
        try {
          const [attached, stagedRef] = await Promise.all([
            needsAttach
              ? rt.attachLong(candidateFullText, `Answer from ${preSenderName}.txt`).catch((error) => {
                  rt.warn?.('ds-bot: attaching long recovered answer for %s failed: %s', workId, error?.message ?? error)
                  return undefined
                })
              : undefined,
            needsResultStage
              ? (typeof rt.keepResultAsync === 'function'
                  ? rt.keepResultAsync(workId, candidateFullText, {
                      stage: true,
                      onStaged: (gen) => { preStagedResultGen = gen },
                    })
                  : Promise.resolve().then(() => rt.keepResultFile(workId, candidateFullText))
                ).catch((error) => {
                  rt.warn?.('ds-bot: staging recovered result file for %s failed: %s', workId, error?.message ?? error)
                  return undefined
                })
              : undefined,
          ])
          if (attached !== undefined) {
            preAttachedLong = attached
            preAttachText = candidateFullText
          }
          if (stagedRef !== undefined) {
            preStagedResultRef = stagedRef
            preStagedResultText = candidateFullText
          }
        } finally {
          releasePendingAttach(workId)
        }
        if (disposed || isStopped(coordDb) || rt.readOnly?.() !== undefined || !hasDispatchLease(coordDb, dispatchLease) || isCancelled?.() === true) {
          if (preStagedResultRef !== undefined) void rt.discardStagedResultFile?.(workId, preStagedResultRef)
          return { aborted: 'stopped' }
        }
        if (checkInFlightAfterStage?.() === true) {
          if (preStagedResultRef !== undefined) void rt.discardStagedResultFile?.(workId, preStagedResultRef)
          return { aborted: 'in_flight' }
        }
      }
    }

    let reconciled
    let reconciledUsedStagedRef = false
    let reconciledResultGen
    let reconciledNeedsResultFile = false
    let reconciledFullText
    let txWork
    const nonConvergingRollback = {}
    try {
      reconciled = coordDb.transaction(() => {
        const guard = validateInTransaction(coordDb)
        if (guard.ok !== true) return guard.result
        const current = guard.work
        txWork = current

        const currentDeliveryKey = expectedDeliveryKey ?? status?.idempotencyKey ?? current.activeDeliveryKey
        const effectiveStatus = (status.status === 'completed' && hasPendingOtherContinuation(current, currentDeliveryKey))
          ? { ...status, yielded: true }
          : status
        let reconcileDelivery = effectiveStatus
        let reconcileResultMeta
        let reconcileResultRef
        let reconcileOrigLength
        let reconcileNeedsResultFile = false
        let reconcileFullText
        if (current.kind !== 'foreground' && (effectiveStatus.status === 'completed' || effectiveStatus.status === 'failed')) {
          if (effectiveStatus.status === 'completed') {
            const openReqWaits = (coordDb.listWaits?.({ workId, status: 'open' }) ?? []).some(w => w.required)
            const revisionChanged = current.claimedRevision != null && current.revision !== current.claimedRevision
            const deliveryKey = effectiveStatus.idempotencyKey ?? current.activeDeliveryKey
            const unreadInbox = coordDb.listInbox?.(workId, { unreadOnly: true, includeNotes: false, limit: 500 }) ?? []
            const hasKeyedRows = typeof deliveryKey === 'string' && deliveryKey !== ''
              && unreadInbox.some(row => row.dshIdempotencyKey === deliveryKey)
            const activeDelivery = current.meta?.activeDelivery && typeof current.meta.activeDelivery === 'object'
              ? current.meta.activeDelivery
              : undefined
            const resolvedExactSeq = activeDelivery?.idempotencyKey === deliveryKey
              && Number.isInteger(activeDelivery.exactSeq)
              && activeDelivery.exactSeq > 0
              ? activeDelivery.exactSeq
              : null
            const consumesBatch = hasKeyedRows
              || resolvedExactSeq !== null
              || (activeDelivery?.idempotencyKey === deliveryKey
                ? activeDelivery.consumesInbox === true
                : (typeof deliveryKey === 'string' && deliveryKey.startsWith('coord:') && !deliveryKey.startsWith('coord-direct:')))
            const batchBound = Math.max(current.lastConsumedSeq ?? 0, current.lastDeliveredSeq ?? 0)
            const hasUnreadOutsideBatch = unreadInbox.some(row => (
              hasKeyedRows
                ? row.dshIdempotencyKey !== deliveryKey
                : (resolvedExactSeq !== null
                    ? row.seq !== resolvedExactSeq
                    : (!consumesBatch || row.seq > batchBound))
            ))
            const willSettleDone = effectiveStatus.yielded !== true && !openReqWaits && !revisionChanged && !hasUnreadOutsideBatch
            if (willSettleDone) {
              const senderName = rt.botOf?.(current.botId)?.name ?? 'The other Bot'
              const rawAssistantText = typeof effectiveStatus.assistantText === 'string' ? effectiveStatus.assistantText : ''
              const fullText = rt.answerText?.(workId, rawAssistantText, senderName, { consume: false }) ?? rawAssistantText
              const parentWork = current.parentWorkId ? coordDb.getWork(current.parentWorkId) : undefined
              const needsResultFile = parentWork !== undefined && parentWork.kind !== 'foreground'
              reconcileNeedsResultFile = needsResultFile && fullText.length > TEXT_KEPT
              reconcileFullText = fullText
              reconcileOrigLength = fullText.length > TEXT_KEPT ? fullText.length : undefined
              const longForResult = preAttachedLong !== undefined && fullText === preAttachText ? preAttachedLong : undefined
              const summaryText = fullText !== '' ? headOf(fullText, TEXT_KEPT) : undefined
              reconcileDelivery = summaryText !== undefined
                ? { ...effectiveStatus, assistantText: summaryText }
                : effectiveStatus
              if (needsResultFile && preStagedResultRef !== undefined && fullText === preStagedResultText) {
                if (typeof rt.ensureStagedResultFile === 'function') {
                  const ensured = rt.ensureStagedResultFile(workId, preStagedResultRef, fullText, { expectedGen: preStagedResultGen })
                  if (ensured !== undefined) {
                    reconcileResultRef = ensured.ref
                    reconciledResultGen = ensured.gen
                  } else {
                    preStagedResultRef = undefined
                    preStagedResultGen = undefined
                  }
                } else {
                  reconcileResultRef = preStagedResultRef
                }
              }
              reconcileResultMeta = {
                ...buildTerminalResultMeta(coordDb, current, 'done', fullText, undefined, longForResult),
                ...(reconcileOrigLength !== undefined ? { resultLength: reconcileOrigLength } : {}),
              }
            }
          } else {
            const failure = effectiveStatus.error ?? { code: 'turn/failed', message: 'Turn failed before host acknowledgement' }
            reconcileResultMeta = buildTerminalResultMeta(coordDb, current, 'failed', effectiveStatus.assistantText ?? '', failure)
          }
        }

        const result = coordDb.reconcileDeliveryStatus({
          workId,
          deliveryStatus: reconcileDelivery,
          autoSettle: true,
          expectedClaimToken,
          expectedDeliveryKey,
          ...(reconcileResultRef !== undefined ? { resultRef: reconcileResultRef } : {}),
          ...(reconcileResultMeta !== undefined ? { resultMeta: reconcileResultMeta } : {}),
        })
        if (guard.rollbackOnNonConverging === true
          && (result === undefined
            || result.action === 'stale_snapshot'
            || result.action === 'excluded'
            || result.action === 'keep_paused')) {
          throw Object.assign(nonConvergingRollback, { result: result ?? { action: 'stale_snapshot' } })
        }
        if (result?.settled) {
          reconciledUsedStagedRef = reconcileResultRef !== undefined
          reconciledNeedsResultFile = reconcileNeedsResultFile
          reconciledFullText = reconcileFullText
          rt.answerText?.(workId, '', '', { consume: true })
          if (reconcileOrigLength !== undefined) {
            try {
              coordDb.updateApiMeta?.(workId, { resultLength: reconcileOrigLength })
            } catch (error) {
              warnPersistenceError(rt, `updating apiMeta resultLength for ${workId}`, error, { disposed })
            }
          }
        }
        const consumedKey = expectedDeliveryKey ?? status?.idempotencyKey ?? current.activeDeliveryKey
        if ((status?.consumed === true || status?.status === 'completed')
          && result?.action !== 'stale_snapshot'
          && result?.action !== 'already_terminal'
          && result?.action !== 'keep_paused'
          && result?.settled !== true
          && typeof consumedKey === 'string'
          && consumedKey !== ''
          && pendingContinuationsOf(result?.work ?? current).some(item => item.idempotencyKey === consumedKey)) {
          dropPendingContinuation(coordDb, workId, consumedKey)
          return { ...result, work: coordDb.getWork(workId) ?? result.work }
        }
        return result
      })
    } catch (error) {
      if (preStagedResultRef !== undefined) void rt.discardStagedResultFile?.(workId, preStagedResultRef)
      if (error === nonConvergingRollback) {
        return { reconciled: error.result, work: txWork }
      }
      if (isStopped(coordDb) || isWriteLeaseLossError(error)) return { aborted: 'stopped' }
      throw error
    }
    if (reconciled?.settled === true && reconciledUsedStagedRef && preStagedResultRef !== undefined) {
      rt.commitStagedResultFile?.(workId, preStagedResultRef, preStagedResultText, { expectedGen: reconciledResultGen })
    } else {
      if (preStagedResultRef !== undefined) {
        void rt.discardStagedResultFile?.(workId, preStagedResultRef)
      }
      if (reconciled?.settled === true && reconciledNeedsResultFile && reconciledFullText !== undefined) {
        rt.commitStagedResultFile?.(workId, undefined, reconciledFullText)
      }
    }
    if (reconciled
      && reconciled.action !== 'stale_snapshot'
      && reconciled.action !== 'excluded'
      && reconciled.action !== 'already_terminal'
      && reconciled.action !== 'keep_paused'
      && (status?.consumed === true || status?.status === 'completed')) {
      const targetWork = txWork ?? workSnapshot
      const activeDelivery = targetWork.meta?.activeDelivery && typeof targetWork.meta.activeDelivery === 'object'
        && typeof targetWork.activeDeliveryKey === 'string' && targetWork.activeDeliveryKey !== ''
        && targetWork.meta.activeDelivery.idempotencyKey === targetWork.activeDeliveryKey
        ? targetWork.meta.activeDelivery
        : undefined
      const activeExactSeq = Number.isInteger(activeDelivery?.exactSeq) && activeDelivery.exactSeq > 0
        ? activeDelivery.exactSeq
        : null
      markWorkDeliveredPairs(
        targetWork,
        activeExactSeq !== null ? 0 : (targetWork.lastDeliveredSeq ?? targetWork.claimedInboxSeq ?? 0),
        sessionId,
        {
          ...(activeDelivery?.consumesInbox !== undefined ? { consumesInbox: activeDelivery.consumesInbox === true } : {}),
          ...(activeExactSeq !== null ? { exactSeq: activeExactSeq } : {}),
        },
      )
    }
    return { reconciled, work: txWork ?? workSnapshot }
  }

  // Recovers a non-group work left in SQLite `status = 'running'` when its turn is
  // provably gone (no live turn, no parked DSH inbox delivery, no in-flight dispatch or
  // external wait across BOTH the claim's session and the work's current session) while
  // unread waking inbox input (e.g. an `answer_work` reply) sits waiting with zero
  // blocking required waits (#2947).
  const conservativeBusyCount = () => {
    const busy = new Set(activeClaims.keys())
    for (const sid of Object.keys(rt.state?.switching ?? {})) {
      if (isSessionDispatchBlockedBySwitch(sid)) busy.add(sid)
    }
    return busy.size
  }

  const deliveryQueryCandidatesForWork = (work, claimSid) => {
    const hasActiveKey = typeof work?.activeDeliveryKey === 'string' && work.activeDeliveryKey !== ''
    const resolvedSid = work?.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
    const liveChatSid = work?.kind === 'foreground' && work?.botId ? rt.chatOf?.(work.botId) : undefined
    const roomSid = work?.roomId !== undefined && work?.botId !== undefined
      ? rt.roomOf?.(work.roomId)?.sessions?.[work.botId]
      : undefined
    // Match by globally unique idempotencyKey across current destination and older parts;
    // turn numbers are per-session, so turn-only queries stay scoped to claim/work session
    // and only fall back to resolved/live chat when neither is recorded.
    const candidates = hasActiveKey
      ? [...new Set([resolvedSid, roomSid, liveChatSid, claimSid, work?.sessionId]
          .filter(s => typeof s === 'string' && s !== ''))]
      : [...new Set([claimSid, work?.sessionId]
          .filter(s => typeof s === 'string' && s !== ''))]
    if (!hasActiveKey && candidates.length === 0) {
      for (const fallbackSid of [resolvedSid, liveChatSid]) {
        if (typeof fallbackSid === 'string' && fallbackSid !== '' && !candidates.includes(fallbackSid)) {
          candidates.push(fallbackSid)
        }
      }
    }
    return candidates
  }

  // Single guarded recovery path for permanent foreground works stranded in `running`
  // or `stopping` with no unverified `activeDeliveryKey`/`activeTurn`. Shared by
  // `reconcileScheduler`, `resetBotLoops`, and unowned foreground `turn/end` recovery
  // so every caller enforces the full live-turn, adoption, attach, and claim guard set.
  const recoverStrandedForegroundWork = (workId, { reason = 'stranded_foreground_recovery', allowStopping = false } = {}) => {
    if (disposed || rt.readOnly?.() !== undefined || typeof workId !== 'string' || workId === '') {
      return { recovered: false, reason: 'stopped' }
    }
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { recovered: false, reason: 'stopped' }
      throw error
    }
    if (isStopped(coordDb) || typeof coordDb.recoverStrandedForegroundWork !== 'function') {
      return { recovered: false, reason: 'stopped' }
    }
    if (stoppingWorkIds.has(workId)
      || isWorkDispatching(workId)
      || adoptionRecoveryProtects(workId, coordDb)
      || rt.isAdoptingLiveWork?.() === true
      || pendingAttachWorks.has(workId)
      || pendingTurnVerifications.has(workId)) {
      return { recovered: false, reason: 'in_flight' }
    }
    const work = coordDb.getWork(workId)
    if (!work) return { recovered: false, reason: 'not_found' }
    if (work.kind !== 'foreground') return { recovered: false, reason: 'not_foreground', work }
    if (work.status !== 'running' && !(allowStopping && work.status === 'stopping')) {
      return { recovered: false, reason: 'not_stranded', work }
    }
    if ((typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== '') || work.activeTurn !== null) {
      return { recovered: false, reason: 'delivery_unverified', work }
    }
    const claimSid = activeWorkClaims.get(workId)
    const candidateSids = candidateSessionsForWork(work, claimSid)
    const liveChatSid = work.botId ? rt.chatOf?.(work.botId) : undefined
    if (typeof liveChatSid === 'string' && liveChatSid !== '') candidateSids.add(liveChatSid)
    if (isWorkInPendingReleaseReconcile(workId, candidateSids)) {
      return { recovered: false, reason: 'release_reconcile_in_flight' }
    }
    if (anyCandidateSessionActive(candidateSids, work.workId, work)
      || hasUnownedOrOwnSessionCard(coordDb, work, candidateSids)) {
      return { recovered: false, reason: 'session_active' }
    }
    let res
    try {
      res = coordDb.recoverStrandedForegroundWork(workId, { reason, allowStopping })
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { recovered: false, reason: 'stopped' }
      throw error
    }
    if (res?.recovered === true) {
      releaseAllWorkClaims(workId, candidateSids)
    }
    return res
  }

  const recoverStrandedRunningWork = (workId, { reason = 'stranded_running_requeue' } = {}) => {
    if (disposed || rt.readOnly?.() !== undefined || typeof workId !== 'string' || workId === '') {
      return { requeued: false, reason: 'stopped' }
    }
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
      throw error
    }
    if (isStopped(coordDb) || typeof coordDb.requeueStrandedRunningWork !== 'function') {
      return { requeued: false, reason: 'stopped' }
    }
    if (isWorkDispatching(workId) || adoptionRecoveryProtects(workId, coordDb) || rt.isAdoptingLiveWork?.() === true || pendingAttachWorks.has(workId) || pendingTurnVerifications.has(workId) || stoppingWorkIds.has(workId)) {
      return { requeued: false, reason: 'in_flight' }
    }
    const work = coordDb.getWork(workId)
    if (!work || work.status !== 'running') return { requeued: false, reason: 'not_running' }
    if (isGroupRelayStrandedWork(work)) return { requeued: false, reason: 'relay_managed', work }
    if (isExcludedStrandedWork(work)) return { requeued: false, reason: 'excluded_work', work }
    const claimSid = activeWorkClaims.get(workId)
    const candidateSids = candidateSessionsForWork(work, claimSid)
    if (isWorkInPendingReleaseReconcile(workId, candidateSids)) {
      return { requeued: false, reason: 'release_reconcile_in_flight' }
    }
    if (anyCandidateSessionActive(candidateSids, work.workId, work) || hasUnownedOrOwnSessionCard(coordDb, work, candidateSids)) {
      return { requeued: false, reason: 'session_active' }
    }
    const activeClaim = claimSid !== undefined ? activeClaims.get(claimSid) : undefined
    const hasLiveClaimRecord = activeClaim !== undefined && activeClaim.workId === workId
    const hasLiveAgentEvidence = [...candidateSids].some(sid => ctx.get?.('agents')?.get?.(sid) !== undefined)
    const hasUnownedParkedInLiveInbox = [...candidateSids].some(sid => isUnownedIdleOwnDeliveryInInbox(sid, work))
    const hasActiveKey = typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== ''
    const hasActiveTurn = Number.isInteger(work.activeTurn)
    const resolvedDestSid = work.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
    const roomDestSid = work.roomId !== undefined && work.botId !== undefined
      ? rt.roomOf?.(work.roomId)?.sessions?.[work.botId]
      : undefined
    const targetSidForArchive = (typeof resolvedDestSid === 'string' && resolvedDestSid !== '')
      ? resolvedDestSid
      : ((typeof roomDestSid === 'string' && roomDestSid !== '') ? roomDestSid : (claimSid ?? work.sessionId))
    const canVerifyForegroundDelivery = work.kind === 'foreground'
      && (hasActiveKey || hasActiveTurn)
      && deliveryQueryCandidatesForWork(work, claimSid).some(sid => hasDeliveryStatusBackend(sid))
    if ((work.kind === 'foreground' && !hasActiveKey && hasActiveTurn) || canVerifyForegroundDelivery) {
      return { requeued: false, reason: 'delivery_unverified' }
    }
    if (hasActiveKey && (!hasLiveAgentEvidence || hasUnownedParkedInLiveInbox || isSessionKnownArchived(targetSidForArchive) || hasPendingHeldPartForTargets(heldPartTargetsForWork(work, claimSid)))) {
      return { requeued: false, reason: 'delivery_unverified' }
    }
    // If an in-memory claim still points at this work (e.g. a mock agent before its turn
    // flipped status) — OR the work carries a durable delivery key that can be verified via
    // D2 / event-log fallback — only requeue synchronously when strictly newer unread waking
    // input arrived after the claimed inbox watermark (such as an `answer_work` reply after
    // `ask_back`). Otherwise let the async D2 verifier distinguish an unstarted delivery from
    // an already-completed/failed turn so finished work is settled instead of replayed (#3783).
    const canVerifyDelivery = hasActiveKey && [...candidateSids].some(sid => hasDeliveryStatusBackend(sid))
    let res
    try {
      res = coordDb.requeueStrandedRunningWork(workId, { reason, afterClaimedOnly: hasLiveClaimRecord || canVerifyDelivery })
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
      throw error
    }
    if (res?.requeued === true) {
      releaseAllWorkClaims(workId, candidateSids)
    }
    return res
  }

  // Async companion to `recoverStrandedRunningWork`: verifies a stranded `running` work's
  // active delivery via `queryDeliveryStatus` (native D2 or DSH 0.2.2-rc.5 event-log fallback).
  // Unconsumed/dead deliveries requeue unread waking input; deliveries that already finished
  // after consuming their batch (`completed` / `failed` / `aborted`) reconcile through
  // `reconcileDeliveryStatus({ autoSettle: true })` so missed live `turn/end` events settle
  // cleanly, release claims, emit `workSettled`, and wake parent Bots (#2947, #3783).
  const recoverStrandedRunningWorkAsync = async (workId, { reason = 'stranded_running_requeue', kick = false, allowStopping = false } = {}) => {
    let syncRes = recoverStrandedRunningWork(workId, { reason })
    if (syncRes?.requeued === true) {
      if (kick) kickSchedulerSafe({ workId })
      return syncRes
    }
    if (allowStopping && syncRes?.reason === 'not_running') {
      const fgSync = recoverStrandedForegroundWork(workId, { reason, allowStopping: true })
      if (fgSync?.recovered === true) {
        const requeued = fgSync.action === 'requeue'
        if (kick && requeued) kickSchedulerSafe({ workId })
        return { requeued, ...fgSync }
      }
      if (fgSync?.reason !== 'delivery_unverified') {
        return { requeued: false, ...fgSync }
      }
      syncRes = { requeued: false, reason: 'delivery_unverified', work: fgSync.work }
    } else if (syncRes?.reason !== 'no_unread_waking'
      && syncRes?.reason !== 'delivery_unverified'
      && syncRes?.reason !== 'still_blocked') {
      return syncRes
    }
    const existing = pendingStrandedVerifications.get(workId)
    if (existing !== undefined) {
      if (kick) existing.requestKick()
      return existing.promise
    }
    const dispatchLease = rt.teamWriteLease?.()
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
      throw error
    }
    if (!hasDispatchLease(coordDb, dispatchLease)) return { requeued: false, reason: 'stopped' }
    const snapshot = coordDb.getWork(workId)
    if (syncRes?.reason === 'still_blocked' && snapshot?.kind !== 'foreground') {
      return syncRes
    }
    const snapshotStatusOk = snapshot !== undefined
      && (snapshot.status === 'running' || (allowStopping && snapshot.kind === 'foreground' && snapshot.status === 'stopping'))
    const hasActiveKey = typeof snapshot?.activeDeliveryKey === 'string' && snapshot.activeDeliveryKey !== ''
    const hasActiveTurn = Number.isInteger(snapshot?.activeTurn)
    if (!snapshotStatusOk || (!hasActiveKey && !(snapshot.kind === 'foreground' && hasActiveTurn))) {
      return syncRes
    }
    if (isGroupRelayStrandedWork(snapshot)) return { requeued: false, reason: 'relay_managed', work: snapshot }
    if (isExcludedStrandedWork(snapshot)) return { requeued: false, reason: 'excluded_work', work: snapshot }
    const deliveryQuery = hasActiveKey
      ? { idempotencyKey: snapshot.activeDeliveryKey }
      : { turn: snapshot.activeTurn }
    const matchesSnapshot = (current) => (
      current !== undefined
      && current !== null
      && current.status === snapshot.status
      && current.claimToken === snapshot.claimToken
      && current.activeDeliveryKey === snapshot.activeDeliveryKey
      && current.activeTurn === snapshot.activeTurn
    )
    const resolveCurrentDestSid = (work) => {
      const resolved = work?.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
      if (typeof resolved === 'string' && resolved !== '') return resolved
      const roomSid = work?.roomId !== undefined && work?.botId !== undefined
        ? rt.roomOf?.(work.roomId)?.sessions?.[work.botId]
        : undefined
      return typeof roomSid === 'string' && roomSid !== '' ? roomSid : undefined
    }
    const snapClaimSid = activeWorkClaims.get(workId)
    const queryCandidates = deliveryQueryCandidatesForWork(snapshot, snapClaimSid)
    const initialQuerySid = queryCandidates.find(sid => hasDeliveryStatusBackend(sid))
    const parkedLiveSid = hasActiveKey ? queryCandidates.find(sid => isUnownedIdleOwnDeliveryInInbox(sid, snapshot)) : undefined
    const canQueryStatus = initialQuerySid !== undefined || parkedLiveSid !== undefined
    const snapHeldTargets = heldPartTargetsForWork(snapshot, snapClaimSid)
    const canCheckHeldPart = hasActiveKey && typeof rt.hasHeldPartDelivery === 'function' && hasPendingHeldPartForTargets(snapHeldTargets)
    if (!canQueryStatus && !canCheckHeldPart) return syncRes

    let shouldKick = kick
    const entry = {
      promise: undefined,
      requestKick: () => { shouldKick = true },
    }
    const checkPromise = (async () => {
      let querySid = initialQuerySid ?? parkedLiveSid
      const revalidatePostAwait = () => {
        if (disposed || rt.readOnly?.() !== undefined) {
          return { ok: false, result: { requeued: false, reason: 'stopped' } }
        }
        let db
        try {
          db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
        } catch (error) {
          if (isWriteLeaseLossError(error)) return { ok: false, result: { requeued: false, reason: 'stopped' } }
          throw error
        }
        if (!hasDispatchLease(db, dispatchLease) || typeof db.requeueStrandedRunningWork !== 'function') {
          return { ok: false, result: { requeued: false, reason: 'stopped' } }
        }
        if (isWorkDispatching(workId) || adoptionRecoveryProtects(workId, db) || rt.isAdoptingLiveWork?.() === true || pendingAttachWorks.has(workId) || pendingTurnVerifications.has(workId) || stoppingWorkIds.has(workId)) {
          return { ok: false, result: { requeued: false, reason: 'in_flight' } }
        }
        const current = db.getWork(workId)
        if (!matchesSnapshot(current)) {
          return { ok: false, result: { requeued: false, reason: 'claim_changed' } }
        }
        if (isGroupRelayStrandedWork(current)) return { ok: false, result: { requeued: false, reason: 'relay_managed', work: current } }
        if (isExcludedStrandedWork(current)) return { ok: false, result: { requeued: false, reason: 'excluded_work', work: current } }
        const currentClaimSid = activeWorkClaims.get(workId)
        if (currentClaimSid !== undefined && currentClaimSid !== snapClaimSid) {
          return { ok: false, result: { requeued: false, reason: 'claim_changed' } }
        }
        const currentSids = candidateSessionsForWork(current, currentClaimSid)
        if (current.kind === 'foreground' && current.botId) {
          const liveChatSid = rt.chatOf?.(current.botId)
          if (typeof liveChatSid === 'string' && liveChatSid !== '') currentSids.add(liveChatSid)
        }
        if (typeof querySid === 'string' && querySid !== '') currentSids.add(querySid)
        if (isWorkInPendingReleaseReconcile(workId, currentSids)) {
          return { ok: false, result: { requeued: false, reason: 'release_reconcile_in_flight' } }
        }
        if (anyCandidateSessionActive(currentSids, current.workId, current) || hasUnownedOrOwnSessionCard(db, current, currentSids)) {
          return { ok: false, result: { requeued: false, reason: 'session_active' } }
        }
        return { ok: true, db, work: current, claimSid: currentClaimSid, candidateSids: currentSids }
      }

      if (!canQueryStatus) {
        const held = await checkHeldPartDeliveryForWork(snapshot, snapClaimSid)
        const afterHeld = revalidatePostAwait()
        if (!afterHeld.ok) return afterHeld.result
        if (held.status === 'found' || held.status === 'unknown') {
          noteHeldPartDeliveryRecovery(afterHeld.work, held.target)
          return { requeued: false, reason: 'held_in_earlier_part' }
        }
        const hasLiveAgentEvidence = [...afterHeld.candidateSids].some(sid => ctx.get?.('agents')?.get?.(sid) !== undefined)
        if (!hasLiveAgentEvidence) return { requeued: false, reason: 'delivery_unverified' }
        const destNoStatus = resolveCurrentDestSid(afterHeld.work)
        const archivedNoStatusSid = destNoStatus !== undefined
          ? (isSessionKnownArchived(destNoStatus) ? destNoStatus : undefined)
          : (isSessionKnownArchived(afterHeld.claimSid ?? afterHeld.work.sessionId) ? (afterHeld.claimSid ?? afterHeld.work.sessionId) : undefined)
        if (archivedNoStatusSid !== undefined) {
          let paused
          try {
            paused = afterHeld.db.transaction(() => {
              const current = afterHeld.db.getWork(workId)
              if (!matchesSnapshot(current)) {
                return undefined
              }
              return afterHeld.db.pauseWork(workId, {
                status: 'needs_verification',
                reason: 'session_released_while_held',
                detail: {
                  sessionId: archivedNoStatusSid,
                  deliveryKey: snapshot.activeDeliveryKey,
                  releaseReason: 'archived',
                  deliveryStatus: 'unknown',
                },
              })
            })
          } catch (error) {
            if (isWriteLeaseLossError(error) || isStopped(afterHeld.db)) return { requeued: false, reason: 'stopped' }
            throw error
          }
          if (paused !== undefined) {
            releaseAllWorkClaims(workId, afterHeld.candidateSids)
            if (shouldKick && paused.wokenParents?.length > 0) kickSchedulerSafe()
            return { requeued: false, paused: true, action: 'needs_verification', reason: 'needs_verification', work: paused.work }
          }
          return { requeued: false, reason: 'claim_changed' }
        }
        const activeClaim = afterHeld.claimSid !== undefined ? activeClaims.get(afterHeld.claimSid) : undefined
        const hasLiveClaimRecord = activeClaim !== undefined && activeClaim.workId === workId
        let rec
        try {
          rec = afterHeld.db.requeueStrandedRunningWork(workId, { reason, afterClaimedOnly: hasLiveClaimRecord })
        } catch (error) {
          if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
          throw error
        }
        if (rec?.requeued === true) {
          releaseAllWorkClaims(workId, afterHeld.candidateSids)
          if (shouldKick) kickSchedulerSafe({ workId })
        }
        return rec
      }

      let status
      if (initialQuerySid !== undefined) {
        try {
          status = await queryDeliveryStatusCancellable(querySid, deliveryQuery, activationTimeoutMs())
        } catch {
          return { requeued: false, reason: 'delivery_status_error' }
        }
      } else {
        status = { status: 'queued', consumed: false }
      }
      let checked = revalidatePostAwait()
      if (!checked.ok) return checked.result
      let latestDb = checked.db
      let latest = checked.work
      let currentClaimSid = checked.claimSid
      let currentSids = checked.candidateSids

      const classifyStatus = (s) => {
        const dead = (s?.status === 'not_found' && s?.truncated !== true)
          || ((s?.status === 'aborted' || s?.status === 'failed') && s?.consumed === false)
        const ended = !dead && (s?.status === 'completed' || s?.status === 'aborted' || s?.status === 'failed')
        return { dead, ended }
      }
      const nonTerminalReason = (s) => (
        s?.truncated === true && s?.status === 'not_found'
          ? 'delivery_history_truncated'
          : `delivery_${s?.status ?? 'unknown'}`
      )
      let { dead: deadAndUnconsumed, ended: endedAfterConsuming } = classifyStatus(status)
      if (!deadAndUnconsumed && !endedAfterConsuming) {
        if (status?.status === 'queued') {
          if (isSessionKnownArchived(querySid)) {
            let liveAgentForArchived = serviceOf(ctx, 'agents')?.get?.(querySid)
            let inboxRemoved = false
            let flushFailed = false
            let removeFailed = false
            if (hasActiveKey && liveAgentForArchived !== undefined) {
              if (isWorkInPendingReleaseReconcile(workId, currentSids)) {
                return { requeued: false, reason: 'release_reconcile_in_flight' }
              }
              const inboxRes = await removeAndFlushParkedInboxDelivery(querySid, liveAgentForArchived, snapshot.activeDeliveryKey, {
                claim: claimFromWork(latest),
                isStillValid: () => isSessionKnownArchived(querySid),
                logContext: `flushing removed parked inbox entry on archived ${querySid} for ${workId}`,
              })
              checked = revalidatePostAwait()
              if (!checked.ok) return checked.result
              latestDb = checked.db
              latest = checked.work
              currentClaimSid = checked.claimSid
              currentSids = checked.candidateSids
              if (!isSessionKnownArchived(querySid)) {
                if (inboxRes.status === 'flush_failed' || inboxRes.status === 'remove_failed') {
                  const detailFlag = inboxRes.status === 'flush_failed' ? { flushFailed: true } : { removeFailed: true }
                  let paused
                  let pauseBusy = false
                  try {
                    paused = latestDb.transaction(() => {
                      const current = latestDb.getWork(workId)
                      if (!matchesSnapshot(current)) {
                        return undefined
                      }
                      return latestDb.pauseWork(workId, {
                        status: 'needs_verification',
                        reason: 'session_released_while_held',
                        detail: {
                          sessionId: querySid,
                          deliveryKey: snapshot.activeDeliveryKey,
                          releaseReason: 'archived',
                          deliveryStatus: status?.status ?? 'queued',
                          ...detailFlag,
                        },
                      })
                    })
                  } catch (pauseError) {
                    if (isWriteLeaseLossError(pauseError) || isStopped(latestDb)) {
                      return { requeued: false, reason: 'stopped' }
                    }
                    if (isSqliteBusyError(pauseError)) {
                      pauseBusy = true
                    } else {
                      warnPersistenceError(rt, `pausing stranded work ${workId} after unarchive ${inboxRes.status} on ${querySid}`, pauseError, { disposed })
                    }
                  }
                  releaseAllWorkClaims(workId, currentSids)
                  if (pauseBusy) {
                    if (!disposed) {
                      scheduleReleasedHeldAdoptionReconciliation(querySid, [{
                        work: { ...latest },
                        deliveryStatus: status ?? { status: 'queued' },
                        releaseReason: 'archived',
                        unarchivedAfterRelease: true,
                        parkedInLiveInbox: false,
                        ...detailFlag,
                      }], { releaseReason: 'archived' })
                    }
                    return { requeued: false, reason: `inbox_${inboxRes.status}_busy` }
                  }
                  if (paused !== undefined) {
                    clearAdoptionRecovery(workId)
                    if (paused.wokenParents?.length > 0) kickSchedulerSafe()
                    scheduleUnarchivedHeldRetry(querySid, workId)
                    return { requeued: false, paused, reason: `inbox_${inboxRes.status}` }
                  }
                  return { requeued: false, reason: 'session_unarchived' }
                }
                if (inboxRes.status === 'removed_and_flushed' && typeof latestDb.reconcileDeliveryStatus === 'function') {
                  const requeued = latestDb.transaction(() => {
                    const current = latestDb.getWork(workId)
                    if (!matchesSnapshot(current)) {
                      return { action: 'stale_snapshot' }
                    }
                    return latestDb.reconcileDeliveryStatus({
                      workId,
                      deliveryStatus: { status: 'not_found', consumed: false },
                      autoSettle: true,
                      expectedClaimToken: snapshot.claimToken,
                      expectedDeliveryKey: snapshot.activeDeliveryKey,
                    })
                  })
                  if (requeued?.action === 'requeue' || requeued?.work?.status === 'queued') {
                    releaseAllWorkClaims(workId, currentSids)
                    if (shouldKick) kickSchedulerSafe({ workId })
                    return { requeued: true, action: 'requeue', reason: 'requeue', work: requeued.work }
                  }
                  if (requeued?.action === 'yielded') {
                    releaseAllWorkClaims(workId, currentSids)
                    return { requeued: false, yielded: true, action: 'yielded', work: requeued.work }
                  }
                }
                return { requeued: false, reason: 'session_unarchived' }
              }
              if (inboxRes.status === 'removed_and_flushed') {
                inboxRemoved = true
              } else if (inboxRes.status === 'flush_failed') {
                // The parked entry has already been removed from liveAgent.inbox in memory,
                // so liveAgent cannot run it in this process; pause without `inboxRemoved: true`
                // so unarchive flushes or removes it durably instead of requeuing onto an archived session.
                flushFailed = true
              } else if (inboxRes.status === 'remove_failed') {
                liveAgentForArchived = serviceOf(ctx, 'agents')?.get?.(querySid)
                const liveTurnActive = liveAgentForArchived !== undefined
                  && (liveAgentForArchived.status === 'running' || rt.live?.get?.(querySid)?.turn !== undefined || latestObservedTurn.get(querySid)?.active === true)
                if (liveTurnActive) {
                  retainDeferredWorkOnLiveAgent(querySid, latest, status, {
                    releaseReason: 'archived',
                    provenRunning: false,
                    allowUnrelatedEndReconcile: false,
                    parkedInLiveInbox: true,
                  })
                  return { requeued: false, reason: `inbox_${inboxRes.status}` }
                }
                removeFailed = true
              } else {
                liveAgentForArchived = serviceOf(ctx, 'agents')?.get?.(querySid)
                if (isLiveAgentDrainingOrRunningDelivery(querySid, snapshot.activeDeliveryKey, liveAgentForArchived, status, { wasParkedInLiveInbox: parkedLiveSid === querySid })) {
                  const provenRunning = hasOpenTurnDeliveryEvidence(querySid, snapshot.activeDeliveryKey)
                    || hasOpenClaimedInboxEvidence(querySid, snapshot.activeDeliveryKey)
                  retainDeferredWorkOnLiveAgent(querySid, latest, status, {
                    releaseReason: 'archived',
                    provenRunning,
                    allowUnrelatedEndReconcile: !provenRunning,
                    parkedInLiveInbox: false,
                  })
                  return { requeued: false, reason: 'delivery_running_on_live_agent' }
                }
              }
            }
            let paused
            try {
              paused = latestDb.transaction(() => {
                const current = latestDb.getWork(workId)
                if (!matchesSnapshot(current)) {
                  return undefined
                }
                return latestDb.pauseWork(workId, {
                  status: 'needs_verification',
                  reason: 'session_released_while_held',
                  detail: {
                    sessionId: querySid,
                    deliveryKey: snapshot.activeDeliveryKey,
                    releaseReason: 'archived',
                    deliveryStatus: 'queued',
                    ...(inboxRemoved ? { inboxRemoved: true } : {}),
                    ...(flushFailed ? { flushFailed: true } : {}),
                    ...(removeFailed ? { removeFailed: true } : {}),
                  },
                })
              })
            } catch (error) {
              if (isWriteLeaseLossError(error) || isStopped(latestDb)) return { requeued: false, reason: 'stopped' }
              throw error
            }
            if (paused !== undefined) {
              releaseAllWorkClaims(workId, currentSids)
              if (deferredReleaseSessions.has(querySid)) maybeFinalizeDeferredSessionRelease(querySid)
              if (shouldKick && paused.wokenParents?.length > 0) kickSchedulerSafe()
              return { requeued: false, paused: true, action: 'needs_verification', reason: 'needs_verification', work: paused.work }
            }
            return { requeued: false, reason: 'claim_changed' }
          }
          const liveAgentForQueued = serviceOf(ctx, 'agents')?.get?.(querySid)
          if (hasActiveKey && liveAgentForQueued !== undefined && hasUnflushedRemovedInboxKey(liveAgentForQueued, snapshot.activeDeliveryKey)) {
            const inboxRes = await removeAndFlushParkedInboxDelivery(querySid, liveAgentForQueued, snapshot.activeDeliveryKey, {
              claim: claimFromWork(latest),
              isStillValid: () => !isSessionKnownArchived(querySid),
              logContext: `flushing pending removed parked inbox entry on ${querySid} for ${workId}`,
            })
            checked = revalidatePostAwait()
            if (!checked.ok) return checked.result
            latestDb = checked.db
            latest = checked.work
            currentClaimSid = checked.claimSid
            currentSids = checked.candidateSids
            if (inboxRes.status === 'flush_failed') {
              return { requeued: false, reason: 'inbox_flush_failed' }
            }
            if (inboxRes.status === 'removed_and_flushed'
              && !isSessionKnownArchived(querySid)
              && typeof latestDb.reconcileDeliveryStatus === 'function') {
              const requeued = latestDb.transaction(() => {
                const current = latestDb.getWork(workId)
                if (!matchesSnapshot(current)) {
                  return { action: 'stale_snapshot' }
                }
                return latestDb.reconcileDeliveryStatus({
                  workId,
                  deliveryStatus: { status: 'not_found', consumed: false },
                  autoSettle: true,
                  expectedClaimToken: snapshot.claimToken,
                  expectedDeliveryKey: snapshot.activeDeliveryKey,
                })
              })
              if (requeued?.action === 'requeue' || requeued?.work?.status === 'queued') {
                releaseAllWorkClaims(workId, currentSids)
                if (shouldKick) kickSchedulerSafe({ workId })
                return { requeued: true, action: 'requeue', reason: 'requeue', work: requeued.work }
              }
              if (requeued?.action === 'yielded') {
                releaseAllWorkClaims(workId, currentSids)
                return { requeued: false, yielded: true, action: 'yielded', work: requeued.work }
              }
            }
            if (isSessionKnownArchived(querySid)) {
              let paused
              try {
                paused = latestDb.transaction(() => {
                  const current = latestDb.getWork(workId)
                  if (!matchesSnapshot(current)) {
                    return undefined
                  }
                  return latestDb.pauseWork(workId, {
                    status: 'needs_verification',
                    reason: 'session_released_while_held',
                    detail: {
                      sessionId: querySid,
                      deliveryKey: snapshot.activeDeliveryKey,
                      releaseReason: deferredReleaseSessions.get(querySid) ?? 'archived',
                      deliveryStatus: 'queued',
                      ...(inboxRes.status === 'removed_and_flushed' ? { inboxRemoved: true } : {}),
                    },
                  })
                })
              } catch (error) {
                if (isWriteLeaseLossError(error) || isStopped(latestDb)) return { requeued: false, reason: 'stopped' }
                throw error
              }
              if (paused !== undefined) {
                releaseAllWorkClaims(workId, currentSids)
                if (deferredReleaseSessions.has(querySid)) maybeFinalizeDeferredSessionRelease(querySid)
                if (shouldKick && paused.wokenParents?.length > 0) kickSchedulerSafe()
                return { requeued: false, paused: true, action: 'needs_verification', reason: 'needs_verification', work: paused.work }
              }
              return { requeued: false, reason: 'claim_changed' }
            }
          }
          if (hasActiveKey && !isSessionKnownArchived(querySid) && liveAgentForQueued !== undefined && liveAgentForQueued.status !== 'running' && activeClaims.get(querySid) === undefined) {
            let workForAdopt = latest
            if (latest.status === 'stopping' && typeof latestDb.reconcileDeliveryStatus === 'function') {
              const promoted = latestDb.transaction(() => {
                const current = latestDb.getWork(workId)
                if (!matchesSnapshot(current)) return { action: 'stale_snapshot' }
                return latestDb.reconcileDeliveryStatus({
                  workId,
                  deliveryStatus: status,
                  autoSettle: false,
                  expectedClaimToken: snapshot.claimToken,
                  expectedDeliveryKey: snapshot.activeDeliveryKey,
                })
              })
              if (promoted?.action !== 'adopt_live' || !promoted.work) {
                return { requeued: false, reason: 'claim_changed' }
              }
              workForAdopt = promoted.work
            }
            const adoption = await adoptActiveDelivery(workForAdopt, querySid, status)
            if (adoption?.woken === true) {
              return { requeued: false, adopted: true, woken: true, reason: 'delivery_queued_woken', adoption }
            }
            if (adoption?.adopted === true) {
              return { requeued: false, adopted: true, woken: false, reason: 'delivery_queued_adopted', adoption }
            }
            if (adoption?.paused !== undefined) {
              return { requeued: false, paused: true, action: 'needs_verification', reason: 'needs_verification', work: adoption.paused.work, adoption }
            }
            if (adoption?.reconciled !== undefined && adoption.reconciled.action !== 'stale_snapshot') {
              const requeued = adoption.reconciled.action === 'requeue' || adoption.reconciled.work?.status === 'queued'
              if (shouldKick && requeued) kickSchedulerSafe({ workId })
              return { requeued, action: adoption.reconciled.action, reason: requeued ? 'requeue' : adoption.reconciled.action, work: adoption.reconciled.work, adoption }
            }
            if (adoption?.held === true || adoption?.retrying === true) {
              return { requeued: false, held: true, reason: 'delivery_queued_held', adoption }
            }
          }
        }
        return { requeued: false, reason: nonTerminalReason(status) }
      }

      let checkedHeldPart = false
      const runHeldPartCheck = async () => {
        if (!hasActiveKey || typeof rt.hasHeldPartDelivery !== 'function') return { held: false }
        checkedHeldPart = true
        const held = await checkHeldPartDeliveryForWork(latest, currentClaimSid)
        checked = revalidatePostAwait()
        if (!checked.ok) return { abort: checked.result }
        latestDb = checked.db
        latest = checked.work
        currentClaimSid = checked.claimSid
        currentSids = checked.candidateSids
        if (held.status === 'found' || held.status === 'unknown') {
          noteHeldPartDeliveryRecovery(latest, held.target)
          return { held: true, result: { requeued: false, reason: 'held_in_earlier_part' } }
        }
        return { held: false }
      }

      // Never trust an old part's terminal/dead state (or any result while a pending
      // held-part source targets this work) without first checking held-part handoffs/inboxes
      // and inspecting the current live destination.
      const heldTargets = heldPartTargetsForWork(latest, currentClaimSid)
      const currentDestSid = resolveCurrentDestSid(latest)
      const queriedOldPart = typeof currentDestSid === 'string' && currentDestSid !== '' && currentDestSid !== querySid
      const shouldCheckHeldPart = hasActiveKey
        && typeof rt.hasHeldPartDelivery === 'function'
        && (hasPendingHeldPartForTargets(heldTargets)
          || queriedOldPart
          || (deadAndUnconsumed && status?.status === 'not_found' && status?.truncated !== true))
      if (shouldCheckHeldPart) {
        const heldCheck = await runHeldPartCheck()
        if (heldCheck.abort !== undefined) return heldCheck.abort
        if (heldCheck.held) return heldCheck.result
      }

      const nextDestSid = resolveCurrentDestSid(latest)
      if (hasActiveKey && typeof nextDestSid === 'string' && nextDestSid !== '' && nextDestSid !== querySid) {
        if (!checkedHeldPart && typeof rt.hasHeldPartDelivery === 'function') {
          const heldCheck = await runHeldPartCheck()
          if (heldCheck.abort !== undefined) return heldCheck.abort
          if (heldCheck.held) return heldCheck.result
        }
        const liveDestSid = resolveCurrentDestSid(latest)
        if (typeof liveDestSid === 'string' && liveDestSid !== '' && liveDestSid !== querySid) {
          if (hasDeliveryStatusBackend(liveDestSid)) {
            let destStatus
            try {
              destStatus = await queryDeliveryStatusCancellable(liveDestSid, deliveryQuery, activationTimeoutMs())
            } catch {
              return { requeued: false, reason: 'delivery_status_error' }
            }
            const prevQuerySid = querySid
            querySid = liveDestSid
            checked = revalidatePostAwait()
            if (!checked.ok) return checked.result
            latestDb = checked.db
            latest = checked.work
            currentClaimSid = checked.claimSid
            currentSids = checked.candidateSids
            const destClass = classifyStatus(destStatus)
            if (!destClass.dead && !destClass.ended) {
              return { requeued: false, reason: nonTerminalReason(destStatus) }
            }
            if (destClass.ended || !(destStatus?.status === 'not_found' && destStatus?.truncated !== true && endedAfterConsuming)) {
              status = destStatus
              deadAndUnconsumed = destClass.dead
              endedAfterConsuming = destClass.ended
            } else {
              // Destination has no record while the older part had a consumed terminal turn
              // (e.g. finished on old part before an idle rollover); re-check held parts if a
              // switching source appeared mid-await before trusting the older part.
              querySid = prevQuerySid
              if (hasPendingHeldPartForTargets(heldPartTargetsForWork(latest, currentClaimSid))) {
                const heldCheck = await runHeldPartCheck()
                if (heldCheck.abort !== undefined) return heldCheck.abort
                if (heldCheck.held) return heldCheck.result
              }
            }
          } else if (!(status?.status === 'completed' && status?.consumed === true)) {
            return { requeued: false, reason: 'delivery_unverified' }
          }
        }
      }

      if (hasActiveKey && deadAndUnconsumed && status?.status === 'not_found' && status?.truncated !== true) {
        // When the current destination has no record and no earlier part holds a pending
        // handoff/inbox copy, check older work/claim sessions so a work that already ran
        // to completion on an earlier part before a clean idle rollover is settled instead
        // of replayed on the new part.
        const destSid = resolveCurrentDestSid(latest)
        const olderCandidates = [...new Set([currentClaimSid, latest.sessionId]
          .filter(s => typeof s === 'string' && s !== '' && s !== querySid && s !== destSid))]
        for (const oldSid of olderCandidates) {
          if (!hasDeliveryStatusBackend(oldSid)) continue
          let oldStatus
          try {
            oldStatus = await queryDeliveryStatusCancellable(oldSid, deliveryQuery, activationTimeoutMs())
          } catch {
            return { requeued: false, reason: 'delivery_status_error' }
          }
          checked = revalidatePostAwait()
          if (!checked.ok) return checked.result
          latestDb = checked.db
          latest = checked.work
          currentClaimSid = checked.claimSid
          currentSids = checked.candidateSids
          const oldClass = classifyStatus(oldStatus)
          if (!oldClass.dead && !oldClass.ended) {
            return { requeued: false, reason: nonTerminalReason(oldStatus) }
          }
          if (oldClass.ended) {
            if (hasPendingHeldPartForTargets(heldPartTargetsForWork(latest, currentClaimSid))) {
              const heldCheck = await runHeldPartCheck()
              if (heldCheck.abort !== undefined) return heldCheck.abort
              if (heldCheck.held) return heldCheck.result
            }
            const latestDestSid = resolveCurrentDestSid(latest)
            if (typeof latestDestSid === 'string' && latestDestSid !== '' && latestDestSid !== oldSid) {
              if (hasDeliveryStatusBackend(latestDestSid)) {
                let destStatus
                try {
                  destStatus = await queryDeliveryStatusCancellable(latestDestSid, deliveryQuery, activationTimeoutMs())
                } catch {
                  return { requeued: false, reason: 'delivery_status_error' }
                }
                const prevQuerySid = querySid
                querySid = latestDestSid
                checked = revalidatePostAwait()
                if (!checked.ok) return checked.result
                latestDb = checked.db
                latest = checked.work
                currentClaimSid = checked.claimSid
                currentSids = checked.candidateSids
                const destClass = classifyStatus(destStatus)
                if (!destClass.dead && !destClass.ended) {
                  return { requeued: false, reason: nonTerminalReason(destStatus) }
                }
                if (destClass.ended || !(destStatus?.status === 'not_found' && destStatus?.truncated !== true)) {
                  status = destStatus
                  deadAndUnconsumed = destClass.dead
                  endedAfterConsuming = destClass.ended
                  break
                }
                querySid = prevQuerySid
                if (hasPendingHeldPartForTargets(heldPartTargetsForWork(latest, currentClaimSid))) {
                  const heldCheck = await runHeldPartCheck()
                  if (heldCheck.abort !== undefined) return heldCheck.abort
                  if (heldCheck.held) return heldCheck.result
                }
              } else if (!(oldStatus?.status === 'completed' && oldStatus?.consumed === true)) {
                return { requeued: false, reason: 'delivery_unverified' }
              }
            }
            querySid = oldSid
            status = oldStatus
            deadAndUnconsumed = false
            endedAfterConsuming = true
            break
          }
        }
      }

      if (deadAndUnconsumed) {
        const destForArchive = resolveCurrentDestSid(latest)
        const archivedTargetSid = destForArchive !== undefined
          ? (isSessionKnownArchived(destForArchive) ? destForArchive : undefined)
          : (isSessionKnownArchived(querySid) ? querySid : undefined)
        if (archivedTargetSid !== undefined) {
          let paused
          try {
            paused = latestDb.transaction(() => {
              const current = latestDb.getWork(workId)
              if (!matchesSnapshot(current)) {
                return undefined
              }
              return latestDb.pauseWork(workId, {
                status: 'needs_verification',
                reason: 'session_released_while_held',
                detail: {
                  sessionId: archivedTargetSid,
                  deliveryKey: snapshot.activeDeliveryKey,
                  releaseReason: 'archived',
                  deliveryStatus: status?.status ?? 'not_found',
                },
              })
            })
          } catch (error) {
            if (isWriteLeaseLossError(error) || isStopped(latestDb)) return { requeued: false, reason: 'stopped' }
            throw error
          }
          if (paused !== undefined) {
            releaseAllWorkClaims(workId, currentSids)
            if (shouldKick && paused.wokenParents?.length > 0) kickSchedulerSafe()
            return { requeued: false, paused: true, action: 'needs_verification', reason: 'needs_verification', work: paused.work }
          }
          return { requeued: false, reason: 'claim_changed' }
        }
        const liveAgentForDead = serviceOf(ctx, 'agents')?.get?.(querySid)
        if (hasActiveKey && liveAgentForDead !== undefined && hasUnflushedRemovedInboxKey(liveAgentForDead, snapshot.activeDeliveryKey)) {
          const flushRes = await removeAndFlushParkedInboxDelivery(querySid, liveAgentForDead, snapshot.activeDeliveryKey, {
            claim: claimFromWork(latest),
            isStillValid: () => !isSessionKnownArchived(querySid),
            logContext: `flushing pending removed inbox entry before requeuing ${workId} on ${querySid}`,
          })
          checked = revalidatePostAwait()
          if (!checked.ok) return checked.result
          latestDb = checked.db
          latest = checked.work
          currentClaimSid = checked.claimSid
          currentSids = checked.candidateSids
          if (flushRes.status === 'flush_failed') {
            return { requeued: false, reason: 'inbox_flush_failed' }
          }
          if (isSessionKnownArchived(querySid)) {
            return { requeued: false, reason: 'session_archived' }
          }
        }
        if (latest.status === 'running') {
          let rec
          try {
            rec = latestDb.requeueStrandedRunningWork(workId, { reason, afterClaimedOnly: false })
          } catch (error) {
            if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
            throw error
          }
          if (rec?.requeued === true) {
            releaseAllWorkClaims(workId, currentSids)
            if (shouldKick) kickSchedulerSafe({ workId })
            return rec
          }
          const allowForegroundReconcile = latest.kind === 'foreground'
            && (rec?.reason === 'still_blocked' || rec?.reason === 'no_unread_waking')
          if (!allowForegroundReconcile && (status?.status !== 'failed' || rec?.reason !== 'no_unread_waking')) {
            return rec
          }
        }
      }

      if (typeof latestDb.reconcileDeliveryStatus !== 'function') {
        let rec
        try {
          rec = latestDb.requeueStrandedRunningWork(workId, { reason, afterClaimedOnly: endedAfterConsuming })
        } catch (error) {
          if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
          throw error
        }
        if (rec?.requeued === true) {
          releaseAllWorkClaims(workId, currentSids)
          if (shouldKick) kickSchedulerSafe({ workId })
        }
        return rec
      }

      const d2Outcome = await reconcileWorkWithD2Status({
        coordDb: latestDb,
        dispatchLease,
        workId,
        workSnapshot: latest,
        expectedClaimToken: snapshot.claimToken,
        expectedDeliveryKey: snapshot.activeDeliveryKey,
        sessionId: querySid,
        status,
        checkInFlightAfterStage: () => (
          isWorkDispatching(workId)
          || adoptionRecoveryProtects(workId, latestDb)
          || rt.isAdoptingLiveWork?.() === true
          || pendingAttachWorks.has(workId)
          || pendingTurnVerifications.has(workId)
          || stoppingWorkIds.has(workId)
        ),
        validateInTransaction: (db) => {
          const current = db.getWork(workId)
          if (!matchesSnapshot(current)) {
            return { ok: false, result: { action: 'stale_snapshot', work: current ?? latest } }
          }
          if (isGroupRelayStrandedWork(current)) return { ok: false, result: { action: 'excluded', reason: 'relay_managed', work: current } }
          if (isExcludedStrandedWork(current)) return { ok: false, result: { action: 'excluded', reason: 'excluded_work', work: current } }
          const txSids = candidateSessionsForWork(current, activeWorkClaims.get(workId))
          if (current.kind === 'foreground' && current.botId) {
            const liveChatSid = rt.chatOf?.(current.botId)
            if (typeof liveChatSid === 'string' && liveChatSid !== '') txSids.add(liveChatSid)
          }
          txSids.add(querySid)
          if (anyCandidateSessionActive(txSids, current.workId, current) || hasUnownedOrOwnSessionCard(db, current, txSids)) {
            return { ok: false, result: { action: 'excluded', reason: 'session_active', work: current } }
          }
          return { ok: true, work: current }
        },
      })
      if (d2Outcome.aborted !== undefined) {
        return { requeued: false, reason: d2Outcome.aborted }
      }
      const reconciled = d2Outcome.reconciled

      if (!reconciled || reconciled.action === 'stale_snapshot') {
        return { requeued: false, reason: 'claim_changed', work: reconciled?.work }
      }
      if (reconciled.action === 'excluded') {
        return { requeued: false, reason: reconciled.reason, work: reconciled.work }
      }
      if (reconciled.action === 'already_terminal' || reconciled.action === 'keep_paused') {
        releaseAllWorkClaims(workId, currentSids)
        return { requeued: false, reason: 'not_running', action: reconciled.action, work: reconciled.work }
      }

      releaseAllWorkClaims(workId, currentSids)

      const requeueTargetSid = resolveCurrentDestSid(reconciled.work ?? latest) ?? querySid
      if (reconciled.action === 'requeue') {
        if (shouldKick && !isSessionKnownArchived(requeueTargetSid)) kickSchedulerSafe({ workId })
        return { requeued: true, action: 'requeue', work: reconciled.work }
      }
      if (reconciled.action === 'settled' || reconciled.action === 'failed' || reconciled.action === 'stopped') {
        const outcome = reconciled.action === 'settled' ? 'done' : reconciled.action
        if (reconciled.settled) {
          emitWorkSettled({ outcome, ...reconciled })
          if (shouldKick) kickSchedulerSafe()
          return { requeued: false, ...reconciled, settled: true, outcome, action: reconciled.action }
        }
        const requeued = reconciled.work?.status === 'queued'
        if (shouldKick && requeued && !isSessionKnownArchived(requeueTargetSid)) kickSchedulerSafe({ workId })
        return { requeued, ...reconciled, settled: false, action: reconciled.action }
      }
      if (reconciled.action === 'yielded') {
        if (hasPendingOtherContinuation(reconciled.work ?? latest, snapshot.activeDeliveryKey)) {
          scanPendingDirectContinuationsSafe()
        }
        return { requeued: false, yielded: true, action: 'yielded', work: reconciled.work }
      }
      if (reconciled.action === 'needs_verification') {
        if (shouldKick) kickSchedulerSafe()
        return { requeued: false, paused: true, action: 'needs_verification', work: reconciled.work }
      }
      return { requeued: false, action: reconciled.action, work: reconciled.work }
    })().finally(() => {
      if (pendingStrandedVerifications.get(workId) === entry) {
        pendingStrandedVerifications.delete(workId)
      }
    })
    entry.promise = checkPromise
    pendingStrandedVerifications.set(workId, entry)
    return checkPromise
  }

  // Level-triggered runtime reconciler: scans SQLite directly for invariants that
  // edge-triggered events can miss (stale required waits on active works, missing ready
  // rows, unblocked unread inbox items, stranded running works with unread waking input,
  // and stale in-memory activeClaims) and pumps the scheduler whenever work is healed or
  // still ready (#2808, #2947).
  const reconcileScheduler = ({ reason = 'runtime_reconcile', kick = true } = {}) => {
    if (disposed || rt.readOnly?.() !== undefined) return { swept: 0, kicked: false }
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { swept: 0, kicked: false }
      if (isSqliteBusyError(error)) {
        warnPersistenceError(rt, 'runtime coordination reconcile', error, { disposed })
        if (kick) scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
        return { swept: 0, kicked: false, busy: true, busyCount: conservativeBusyCount() }
      }
      throw error
    }
    const busyOpenError = coordDbBusyOpenError(coordDb)
    if (busyOpenError !== undefined) {
      warnPersistenceError(rt, 'runtime coordination reconcile', busyOpenError, { disposed })
      if (kick) scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
      return { swept: 0, kicked: false, busy: true, busyCount: conservativeBusyCount() }
    }
    if (isStopped(coordDb)) return { swept: 0, kicked: false }
    pruneStaleUnarchivingSessions()
    try {
      restoreTransientRetries()
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { swept: 0, kicked: false }
      if (isSqliteBusyError(error)) {
        warnPersistenceError(rt, 'restoring transient retries during scheduler reconcile', error, { disposed })
        if (kick) scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
        return { swept: 0, kicked: false, busy: true, busyCount: conservativeBusyCount() }
      }
      warnPersistenceError(rt, 'restoring transient retries during scheduler reconcile', error, { disposed })
    }
    for (const sessionId of Array.from(heldAdoptions.keys())) {
      try {
        retryHeldAdoptions(sessionId)
      } catch (error) {
        warnPersistenceError(rt, `retrying held adoptions for ${sessionId} during scheduler reconcile`, error, { disposed })
      }
    }
    for (const [workId, owner] of Array.from(adoptionRecoveryClaims.entries())) {
      if (owner?.heldPart !== true) continue
      try {
        verifyHeldPartDeliveryRecovery(workId, owner)
      } catch (error) {
        warnPersistenceError(rt, `verifying held-part recovery for ${workId} during scheduler reconcile`, error, { disposed })
      }
    }
    scanPendingDirectContinuationsSafe()
    let recoveredRunning = 0
    if (pumping === null) {
      let runningWorks = []
      try {
        runningWorks = coordDb.listWorks({ statuses: ['running'], limit: null })
      } catch (error) {
        if (isWriteLeaseLossError(error)) return { swept: recoveredRunning, kicked: false }
        if (isSqliteBusyError(error)) {
          warnPersistenceError(rt, 'listing running works during scheduler reconcile', error, { disposed })
          if (kick) scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
          return { swept: recoveredRunning, kicked: false, busy: true, busyCount: conservativeBusyCount() }
        }
        warnPersistenceError(rt, 'listing running works during scheduler reconcile', error, { disposed })
      }
      for (const work of runningWorks) {
        try {
          const rec = recoverStrandedRunningWork(work.workId, { reason })
          const hasActiveKey = typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== ''
          const hasActiveTurn = Number.isInteger(work.activeTurn)
          const hasForegroundDelivery = work.kind === 'foreground' && (hasActiveKey || hasActiveTurn)
          if (rec?.requeued === true) {
            recoveredRunning += 1
          } else if ((rec?.reason === 'no_unread_waking' || rec?.reason === 'still_blocked')
            && work.kind === 'foreground'
            && !hasActiveKey
            && !hasActiveTurn) {
            const fgRec = recoverStrandedForegroundWork(work.workId, { reason })
            if (fgRec?.action === 'requeue') recoveredRunning += 1
          } else if (((rec?.reason === 'no_unread_waking' || rec?.reason === 'delivery_unverified') && (hasActiveKey || hasForegroundDelivery))
            || (rec?.reason === 'still_blocked' && hasForegroundDelivery)) {
            const claimSid = activeWorkClaims.get(work.workId)
            const candidateSids = deliveryQueryCandidatesForWork(work, claimSid)
            const hasStatusBackend = candidateSids.some(sid => hasDeliveryStatusBackend(sid))
            const hasUnownedParked = hasActiveKey && candidateSids.some(sid => isUnownedIdleOwnDeliveryInInbox(sid, work))
            const hasHeldCheck = hasActiveKey
              && typeof rt.hasHeldPartDelivery === 'function'
              && hasPendingHeldPartForTargets(heldPartTargetsForWork(work, claimSid))
            if (hasStatusBackend || hasUnownedParked || hasHeldCheck) {
              void recoverStrandedRunningWorkAsync(work.workId, { reason, kick }).catch((error) => {
                warnPersistenceError(rt, `recovering stranded running work ${work.workId}`, error, { disposed })
              })
            }
          }
        } catch (error) {
          if (isWriteLeaseLossError(error)) return { swept: recoveredRunning, kicked: false }
          if (isSqliteBusyError(error)) {
            warnPersistenceError(rt, `recovering stranded running work ${work.workId} during scheduler reconcile`, error, { disposed })
            if (kick) scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
            return { swept: recoveredRunning, kicked: false, busy: true, busyCount: conservativeBusyCount() }
          }
          warnPersistenceError(rt, `recovering stranded running work ${work.workId} during scheduler reconcile`, error, { disposed })
        }
      }
      let stoppingWorks = []
      try {
        stoppingWorks = coordDb.listWorks({ statuses: ['stopping'], limit: null })
      } catch (error) {
        if (isWriteLeaseLossError(error)) return { swept: recoveredRunning, kicked: false }
        if (isSqliteBusyError(error)) {
          warnPersistenceError(rt, 'listing stopping works during scheduler reconcile', error, { disposed })
          if (kick) scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
          return { swept: recoveredRunning, kicked: false, busy: true, busyCount: conservativeBusyCount() }
        }
        warnPersistenceError(rt, 'listing stopping works during scheduler reconcile', error, { disposed })
      }
      for (const work of stoppingWorks) {
        if (work.kind !== 'foreground') continue
        try {
          const rec = recoverStrandedForegroundWork(work.workId, { reason: 'stranded_stopping_foreground', allowStopping: true })
          if (rec?.action === 'requeue') {
            recoveredRunning += 1
          } else if (rec?.reason === 'delivery_unverified') {
            const hasActiveKey = typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== ''
            const hasActiveTurn = Number.isInteger(work.activeTurn)
            if (hasActiveKey || hasActiveTurn) {
              const claimSid = activeWorkClaims.get(work.workId)
              const candidateSids = deliveryQueryCandidatesForWork(work, claimSid)
              const hasStatusBackend = candidateSids.some(sid => hasDeliveryStatusBackend(sid))
              const hasUnownedParked = hasActiveKey && candidateSids.some(sid => isUnownedIdleOwnDeliveryInInbox(sid, work))
              const hasHeldCheck = hasActiveKey
                && typeof rt.hasHeldPartDelivery === 'function'
                && hasPendingHeldPartForTargets(heldPartTargetsForWork(work, claimSid))
              if (hasStatusBackend || hasUnownedParked || hasHeldCheck) {
                void recoverStrandedRunningWorkAsync(work.workId, {
                  reason: 'stranded_stopping_foreground',
                  kick,
                  allowStopping: true,
                }).catch((error) => {
                  warnPersistenceError(rt, `recovering stranded stopping foreground work ${work.workId}`, error, { disposed })
                })
              }
            }
          }
        } catch (error) {
          if (isWriteLeaseLossError(error)) return { swept: recoveredRunning, kicked: false }
          if (isSqliteBusyError(error)) {
            warnPersistenceError(rt, `recovering stranded stopping foreground work ${work.workId} during scheduler reconcile`, error, { disposed })
            if (kick) scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
            return { swept: recoveredRunning, kicked: false, busy: true, busyCount: conservativeBusyCount() }
          }
          warnPersistenceError(rt, `recovering stranded stopping foreground work ${work.workId} during scheduler reconcile`, error, { disposed })
        }
      }
    }
    try {
      recoverUnarchivedHeldWorks({ coordDb })
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { swept: recoveredRunning, kicked: false }
      if (isSqliteBusyError(error)) {
        warnPersistenceError(rt, 'recovering unarchived held works during scheduler reconcile', error, { disposed })
        if (kick) scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
        return { swept: recoveredRunning, kicked: false, busy: true, busyCount: conservativeBusyCount() }
      }
      warnPersistenceError(rt, 'recovering unarchived held works during scheduler reconcile', error, { disposed })
    }
    let busySessionIds
    try {
      busySessionIds = collectExternalWaitSessions(coordDb)
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { swept: recoveredRunning, kicked: false }
      if (isSqliteBusyError(error)) {
        warnPersistenceError(rt, 'collecting busy sessions during scheduler reconcile', error, { disposed })
        if (kick) scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
        return { swept: recoveredRunning, kicked: false, busy: true, busyCount: conservativeBusyCount() }
      }
      throw error
    }
    let healed = { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    if (typeof coordDb.reconcileRuntimeInvariants === 'function') {
      try {
        healed = coordDb.reconcileRuntimeInvariants({ reason, busySessionIds })
      } catch (error) {
        if (!disposed && !isWriteLeaseLossError(error)) {
          rt.warn?.('ds-bot: runtime coordination reconcile failed: %s', error?.message ?? error)
        }
        if (isSqliteBusyError(error)) {
          if (kick) scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
          return { swept: recoveredRunning, kicked: false, busy: true, busyCount: busySessionIds.size }
        }
        return { swept: recoveredRunning, kicked: false }
      }
    }
    for (const item of healed.results ?? []) {
      if (item?.action === 'settled_stranded_child' && item.settled === true) {
        emitWorkSettled({ outcome: item.outcome ?? 'stopped', ...item })
      }
    }
    if (recoveredRunning > 0) healed = { ...healed, swept: (healed.swept ?? 0) + recoveredRunning }
    let hasReady = false
    try {
      hasReady = coordDb.peekReady({ limit: 1 }).length > 0
    } catch (error) {
      if (isSqliteBusyError(error)) {
        warnPersistenceError(rt, 'peeking ready coordination work during reconcile', error, { disposed })
        hasReady = true
      } else {
        hasReady = false
        warnPersistenceError(rt, 'checking ready queue during scheduler reconcile', error, { disposed })
      }
    }
    const shouldKick = kick && (healed.swept > 0 || hasReady)
    if (shouldKick) {
      kickSchedulerSafe()
    }
    return { ...healed, hasReady, kicked: shouldKick, busyCount: busySessionIds.size }
  }

  let quietReconcileTicks = 0
  let currentReconcileIntervalMs = SCHEDULER_RECONCILE_INTERVAL_MS
  const scheduleReconcileTick = (baseMs, adaptive) => {
    if (disposed || rt.readOnly?.() !== undefined) return
    clearReconcileTimer()
    const delayMs = adaptive ? currentReconcileIntervalMs : baseMs
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null
      if (disposed) return
      try {
        if (pumping !== null || rt.isAdoptingLiveWork?.() === true) {
          if (adaptive) {
            quietReconcileTicks = 0
            currentReconcileIntervalMs = baseMs
          }
        } else {
          const res = reconcileScheduler({ reason: 'periodic_reconcile' })
          if (adaptive) {
            const quiet = (res?.swept ?? 0) === 0
              && (res?.cancelledWaits ?? 0) === 0
              && (res?.archivedCalls ?? 0) === 0
              && (res?.busyCount ?? 0) === 0
              && res?.hasReady !== true
              && res?.busy !== true
              && activeWorkClaims.size === 0
              && pendingStrandedVerifications.size === 0
              && heldAdoptions.size === 0
              && adoptionRecoveryClaims.size === 0
              && inFlightUnarchivedHeldRecoveries.size === 0
              && activeHeldRecoveryScan === null
              && !hasPendingUnarchivedHeldRetries()
            if (quiet) {
              quietReconcileTicks += 1
              if (quietReconcileTicks >= 3) {
                currentReconcileIntervalMs = Math.min(MAX_IDLE_RECONCILE_INTERVAL_MS, currentReconcileIntervalMs * 2)
              }
            } else {
              quietReconcileTicks = 0
              currentReconcileIntervalMs = baseMs
            }
          }
        }
      } catch (error) {
        warnPersistenceError(rt, 'periodic coordination reconcile', error, { disposed })
      } finally {
        if (!disposed) scheduleReconcileTick(baseMs, adaptive)
      }
    }, delayMs)
    reconcileTimer.unref?.()
  }
  const resetReconcileBackoff = () => {
    quietReconcileTicks = 0
    if (rt.schedulerReconcileIntervalMs === undefined && currentReconcileIntervalMs > SCHEDULER_RECONCILE_INTERVAL_MS) {
      currentReconcileIntervalMs = SCHEDULER_RECONCILE_INTERVAL_MS
      if (reconcileTimer !== null) scheduleReconcileTick(SCHEDULER_RECONCILE_INTERVAL_MS, true)
    }
  }
  const ensureReconcileTimer = () => {
    if (disposed || reconcileTimer !== null || rt.readOnly?.() !== undefined) return
    const configured = rt.schedulerReconcileIntervalMs
    if (configured === 0) return
    const adaptive = configured === undefined
    const baseMs = Math.max(50, Number(configured) || SCHEDULER_RECONCILE_INTERVAL_MS)
    currentReconcileIntervalMs = baseMs
    quietReconcileTicks = 0
    scheduleReconcileTick(baseMs, adaptive)
  }

  const markBatchPairExchangesDelivered = (work, unreadMessages, sessionId) => {
    if (typeof rt.markPairExchangeDelivered !== 'function' || !Array.isArray(unreadMessages)) return
    for (const msg of unreadMessages) {
      try {
        const pe = msg?.payload?.pairExchange
        if (pe && typeof pe.id === 'string' && pe.id !== '' && pe.from && pe.to) {
          void Promise.resolve(rt.markPairExchangeDelivered({
            id: pe.id,
            from: pe.from,
            to: pe.to,
            sessionId,
            work: pe.work ?? (work.kind !== 'foreground' ? work.workId : undefined),
          })).catch((error) => {
            warnPersistenceError(rt, `marking pair exchange ${pe.id} delivered for ${work?.workId ?? sessionId}`, error, { disposed })
          })
        } else if (msg?.kind === 'result' && msg.senderBotId && work?.botId && msg.senderBotId !== work.botId) {
          const replyId = msg.callId ?? msg.payload?.replyTo
          if (typeof replyId === 'string' && replyId !== '') {
            void Promise.resolve(rt.markPairExchangeDelivered({
              id: `reply:${replyId}`,
              from: msg.senderBotId,
              to: work.botId,
              sessionId,
              work: work.workId,
            })).catch((error) => {
              warnPersistenceError(rt, `marking reply pair exchange ${replyId} delivered for ${work.workId}`, error, { disposed })
            })
          }
        }
      } catch (error) {
        warnPersistenceError(rt, `marking pair exchange delivered for ${work?.workId ?? sessionId}`, error, { disposed })
      }
    }
  }

  // Reconciles durable pair-ledger `delivered` marks for inbox rows already committed to a
  // DSH Session (`turn/user-message`, `adoptActiveDelivery`, or post-crash D2 recovery).
  const markWorkDeliveredPairs = (workOrId, throughSeq, sessionId, { consumesInbox, exactSeq } = {}) => {
    if (typeof rt.markPairExchangeDelivered !== 'function') return
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.isClosed?.() || isStopped(coordDb)) return
    const work = typeof workOrId === 'string' ? coordDb.getWork(workOrId) : workOrId
    if (!work) return
    if (consumesInbox === false) return
    const activeDelivery = work.meta?.activeDelivery && typeof work.meta.activeDelivery === 'object'
      ? work.meta.activeDelivery
      : undefined
    const matchesActiveDelivery = typeof work.activeDeliveryKey === 'string'
      && work.activeDeliveryKey !== ''
      && activeDelivery?.idempotencyKey === work.activeDeliveryKey
    if (matchesActiveDelivery && activeDelivery.consumesInbox === false) return
    const resolvedExactSeq = Number.isInteger(exactSeq) && exactSeq > 0
      ? exactSeq
      : (exactSeq === undefined
          && matchesActiveDelivery
          && Number.isInteger(activeDelivery.exactSeq)
          && activeDelivery.exactSeq > 0
          ? activeDelivery.exactSeq
          : null)
    if (resolvedExactSeq !== null) {
      try {
        const rows = coordDb.listInbox(work.workId, { unreadOnly: false, includeNotes: false, limit: 500 })
          .filter(row => row.seq === resolvedExactSeq)
        markBatchPairExchangesDelivered(work, rows, sessionId ?? work.sessionId)
      } catch (error) {
        warnPersistenceError(rt, `marking exact delivered pair exchanges for ${work.workId}`, error, { disposed })
      }
      return
    }
    const bound = Number.isInteger(throughSeq) && throughSeq > 0
      ? throughSeq
      : Math.max(work.lastDeliveredSeq ?? 0, work.claimedInboxSeq ?? 0)
    if (bound <= 0) return
    try {
      const rows = coordDb.listInbox(work.workId, { unreadOnly: false, includeNotes: false, limit: 500 })
        .filter(row => row.seq <= bound)
      markBatchPairExchangesDelivered(work, rows, sessionId ?? work.sessionId)
    } catch (error) {
      warnPersistenceError(rt, `marking delivered pair exchanges through seq ${bound} for ${work.workId}`, error, { disposed })
    }
  }

  async function dispatchClaimedWork(claim, { onError, syncCallerWaiting = false } = {}) {
    const coordDb = rt.coordDb
    const dispatchLease = rt.teamWriteLease?.()
    if (!hasDispatchLease(coordDb, dispatchLease)) return 'stopped'
    const { work, claimToken, claimedRevision, claimedInboxSeq, unreadMessages, notes } = claim
    // Group-relay-managed room_call / room_caller works are orchestrated by `groups.js`, never raw-dispatched.
    if (work.kind === 'room_work' && work.originKind === 'group') {
      coordDb.yieldWork({
        workId: work.workId,
        claimToken,
        nextStatus: 'waiting',
        expectedRevision: claimedRevision,
        expectedInboxSeq: claimedInboxSeq,
        releaseOnConflict: false,
      })
      return 'deferred'
    }
    // Never emit a ghost `(continue work)` turn into a user's foreground chat when no waking inbox message exists.
    if (work.kind === 'foreground' && unreadMessages.length === 0) {
      coordDb.yieldWork({
        workId: work.workId,
        claimToken,
        nextStatus: 'idle',
        expectedRevision: claimedRevision,
        expectedInboxSeq: claimedInboxSeq,
      })
      return 'yielded'
    }
    // Card receipts re-delivered through coordination must run as their own
    // single-message turn ahead of mixed plain batches: DSH ReactLoopInbox
    // claims only one next-turn message per turn, so dispatching a card
    // receipt first with an exact-seq ack ensures it immediately answers a
    // suspended bridged call while leaving earlier/later plain rows unread
    // for the next turn.
    const inboxParts = partitionInboxParts(unreadMessages)
    const isPartialDelivery = inboxParts.length > 1
    const selectedPart = isPartialDelivery
      ? (inboxParts.find(part => part.card) ?? inboxParts.find(part => part.receipt) ?? inboxParts[0])
      : inboxParts[0]
    const partMessages = selectedPart.messages
    const exactSeq = isPartialDelivery && partMessages.length === 1 && Number.isInteger(partMessages[0]?.seq)
      ? partMessages[0].seq
      : null

    // When delivering a single partitioned receipt ahead of mixed unread rows,
    // read explicit session targeting strictly from `partMessages` so an
    // unselected plain message's older `payload.sessionId` never misroutes it.
    const explicitSessionId = work.kind === 'foreground'
      ? (partMessages.find(m => typeof m.payload?.sessionId === 'string' && m.payload.sessionId !== '')?.payload?.sessionId
        ?? (isPartialDelivery ? undefined : unreadMessages.find(m => typeof m.payload?.sessionId === 'string' && m.payload.sessionId !== '')?.payload?.sessionId))
      : undefined
    const sessionId = explicitSessionId || rt.resolveLogicalSession?.(work.logicalAddress) || work.sessionId
    if (!sessionId) {
      const unresolvableErr = Object.assign(
        new Error(`No active session for ${work.logicalAddress}`),
        { code: 'coordination/unresolvable_address' },
      )
      onError?.(work.workId, unresolvableErr)
      if (work.kind !== 'foreground') {
        const notifyParents = !syncCallerWaiting
        const res = coordDb.settleWork({
          workId: work.workId,
          outcome: 'failed',
          force: true,
          notifyParents,
          summary: unresolvableErr.message,
          error: { code: unresolvableErr.code, message: unresolvableErr.message },
        })
        if (res.settled) {
          emitWorkSettled({ outcome: 'failed', notifyParents, ...res })
          for (const wId of [...(res.wokenParents ?? []), ...(res.wokenAskers ?? [])]) pendingWorkIds.add(wId)
        }
      } else {
        coordDb.yieldWork({ workId: work.workId, claimToken, nextStatus: 'idle', expectedRevision: claimedRevision, expectedInboxSeq: claimedInboxSeq })
      }
      return 'settled'
    }

    // Enforce strict 1:1 active claim mutual exclusion on every session (DSH & local CLI alike),
    // never stealing a session already running a user turn. Folder-level locks are intentionally
    // absent so Bots (including multiple local CLI Bots) can work concurrently in a shared folder;
    // file-level safety belongs to per-file locking and CAS version checks in the filesystem layer.
    const cliCap = rt.localAgentCapability?.(work.botId)
    if (isSessionDispatchBlockedBySwitch(sessionId)) {
      coordDb.requeueInterruptedWork(work.workId, { reason: isSessionSamePartStalled(sessionId) ? 'part_switch_stalled' : 'part_switching' })
      return 'deferred'
    }
    if (isSessionKnownArchived(sessionId)) {
      coordDb.requeueInterruptedWork(work.workId, { reason: 'session_archived' })
      return 'deferred'
    }
    if (pruneStaleActiveClaim(sessionId) !== undefined) {
      coordDb.requeueInterruptedWork(work.workId, { reason: cliCap?.serialPerSession ? 'cli_session_busy' : 'session_busy' })
      return 'deferred'
    }

    if (!explicitSessionId && sessionId !== work.sessionId) {
      coordDb.rebindSession(work.workId, sessionId)
    }

    const throughSeq = exactSeq !== null ? 0 : claimedInboxSeq
    const effectiveClaimedInboxSeq = exactSeq !== null ? (work.lastConsumedSeq ?? 0) : claimedInboxSeq
    const { deliveryKey } = coordDb.beginDeliveryAttempt({
      workId: work.workId,
      claimToken,
      throughSeq,
      ...(exactSeq !== null ? { exactSeq } : {}),
      sessionId,
    })

    const claimRecord = {
      workId: work.workId,
      claimToken,
      claimedRevision,
      claimedInboxSeq: effectiveClaimedInboxSeq,
      deliveryKey,
      throughSeq,
      exactSeq,
      logicalAddress: work.logicalAddress,
    }
    const sessionGuard = acquireSessionGeneration(sessionId)
    activeClaims.set(sessionId, claimRecord)
    activeWorkClaims.set(work.workId, sessionId)

    const reconcileRetiredDispatchBeforeSend = () => {
      releaseClaimRecord(sessionId, claimRecord)
      if (!hasDispatchLease(coordDb, dispatchLease)) return 'stopped'
      let latest
      try {
        latest = coordDb.getWork(work.workId)
        const stillOwnsClaim = latest?.status === 'running'
          && latest.claimToken === claimToken
          && latest.activeDeliveryKey === deliveryKey
        if (stillOwnsClaim && !isStopped(coordDb)) {
          coordDb.transaction(() => {
            const current = coordDb.getWork(work.workId)
            if (current?.status === 'running' && current.claimToken === claimToken && current.activeDeliveryKey === deliveryKey) {
              coordDb.reconcileDeliveryStatus({
                workId: work.workId,
                deliveryStatus: { status: 'not_found' },
                expectedClaimToken: claimToken,
                expectedDeliveryKey: deliveryKey,
              })
            }
          })
        }
      } catch (error) {
        if (isStopped(coordDb) || isWriteLeaseLossError(error)) return 'stopped'
        warnPersistenceError(rt, `reconciling delivery status for ${work.workId}`, error, { disposed })
        return 'deferred'
      }
      return latest === undefined || ['done', 'failed', 'stopped'].includes(latest.status) ? 'stopped' : 'deferred'
    }

    let enqueued = false
    let sendAttempted = false
    try {
      await boundedDispatchStage(
        Promise.resolve().then(() => rt.ensureCapabilities?.(sessionId, { activationTimeoutMs: activationTimeoutMs(), activationCancelTimeoutMs: activationCancelTimeoutMs() })),
        'capability check',
        sessionId,
        capabilityCheckTimeoutMs(),
      )
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      if (!sessionGuard.isValid() || isSessionKnownArchived(sessionId)) {
        return reconcileRetiredDispatchBeforeSend()
      }
      const agent = await boundedDispatchStage(
        Promise.resolve().then(() => rt.resolveAgent(sessionId, { activationTimeoutMs: activationTimeoutMs(), activationCancelTimeoutMs: activationCancelTimeoutMs() })),
        'session activation',
        sessionId,
        activationTimeoutMs(),
      )
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      if (!sessionGuard.isValid() || isSessionKnownArchived(sessionId)) {
        return reconcileRetiredDispatchBeforeSend()
      }
      const caps = dshCapabilities(agent)

      if (caps.zeroWakeNote && typeof agent.appendNote === 'function') {
        const claimedNotes = notes.map(note => ({ work, workId: work.workId, note }))
        const sessionNotes = !coordDb.isClosed()
          ? collectUnreadNotesForSession(coordDb, sessionId, { hintWorkId: work.workId })
          : []
        if (sessionNotes.length > 0 || claimedNotes.length > 0) {
          const committedCandidates = []
          appendStoredNotesToAgent(
            agent,
            sessionNotes.length > 0 ? [...sessionNotes, ...claimedNotes] : claimedNotes,
            { sessionId, committedCandidates },
          )
          if (committedCandidates.length > 0) {
            await ackCommittedNotesAfterPersist(sessionId, agent, committedCandidates, { coordDb, dispatchLease })
            if (!hasDispatchLease(coordDb, dispatchLease)) {
              releaseClaimRecord(sessionId, claimRecord)
              return 'stopped'
            }
            if (!sessionGuard.isValid() || isSessionKnownArchived(sessionId)) {
              return reconcileRetiredDispatchBeforeSend()
            }
          }
        }
      }

      // Collect attachments strictly from the part being delivered so plain-message
      // images/files never leak onto a secret card receipt (which would disqualify
      // the receipt from card-answer folding).
      const buildPartMessage = (part, liveWork = work) => {
        const msgs = part.messages
        const body = formatInboxBatch(liveWork, msgs)
        const partImages = msgs.flatMap(m => (Array.isArray(m.payload?.images) ? m.payload.images : []))
        const partFiles = msgs.flatMap(m => [
          ...(Array.isArray(m.payload?.files) ? m.payload.files : []),
          ...(Array.isArray(m.payload?.workMeta?.files) && !Array.isArray(m.payload?.files) ? m.payload.workMeta.files : []),
        ])
        const lastMsg = msgs.at(-1)
        const msgPayload = lastMsg?.payload ?? {}
        const extraSource = msgPayload.source && typeof msgPayload.source === 'object' ? { ...msgPayload.source } : {}
        delete extraSource.imOrigin
        delete extraSource.imOriginMixed
        const resolvedRole = msgPayload.role
          ?? msgPayload.callMeta?.role
          ?? msgPayload.workMeta?.role
          ?? (lastMsg?.kind === 'ask' ? 'ask_back' : lastMsg?.kind === 'answer' ? 'answer' : lastMsg?.kind === 'result' ? 'reply' : 'request')
        const resolvedRoomId = msgPayload.roomId ?? msgPayload.workMeta?.roomId ?? liveWork.roomId
        const workApiMeta = liveWork.apiMeta && typeof liveWork.apiMeta === 'object' ? liveWork.apiMeta : undefined
        const workMeta = liveWork.meta && typeof liveWork.meta === 'object' ? liveWork.meta : undefined
        const isForegroundWork = liveWork.kind === 'foreground'
        let batchMixed = false
        let batchExplicitNull = false
        let batchHasReturn = false
        let batchHasReparentedStripped = false
        let batchReturnOmitsOrigin = false
        let batchReviseOmitsOrigin = false
        const batchReturnRefGroups = []
        let batchOrigin
        let batchEffectiveOrigin
        let batchHasPlain = false
        let batchHasProactive = false
        const lookupMessageCoordInfo = (p, role) => {
          if (role !== 'reply' && role !== 'report') return { origin: undefined, proactive: false }
          const replyTo = typeof p.replyTo === 'string' && p.replyTo !== ''
            ? p.replyTo
            : (typeof p.source?.replyTo === 'string' && p.source.replyTo !== '' ? p.source.replyTo : undefined)
          const reportId = typeof p.reportId === 'string' && p.reportId !== ''
            ? p.reportId
            : (typeof p.source?.reportId === 'string' && p.source.reportId !== '' ? p.source.reportId : undefined)
          const callIds = [...new Set([
            typeof p.coordCallId === 'string' && p.coordCallId !== '' ? p.coordCallId : undefined,
            typeof p.source?.coordCallId === 'string' && p.source.coordCallId !== '' ? p.source.coordCallId : undefined,
            typeof p.callId === 'string' && p.callId !== '' ? p.callId : undefined,
            typeof p.source?.callId === 'string' && p.source.callId !== '' ? p.source.callId : undefined,
          ].filter(Boolean))]
          const check = (candidate) => {
            if (!candidate || typeof candidate !== 'object') return undefined
            return candidate.mixed === true ? { mixed: true } : candidate
          }
          const isCleanProactiveWork = (candidateWork) => {
            if (!candidateWork || candidateWork.meta?.proactiveOrigin !== true) return false
            if (rt.workImOrigin?.(candidateWork.workId)?.mixed === true || rt.coordWorkImOrigin?.(candidateWork.workId)?.mixed === true) return false
            if (candidateWork.apiMeta?.imOriginMixed === true || candidateWork.apiMeta?.imOrigin?.mixed === true) return false
            if (candidateWork.meta?.imOriginMixed === true || candidateWork.meta?.imOrigin?.mixed === true) return false
            return true
          }
          const originsFound = []
          let proactive = false
          const collectOrigin = (raw) => {
            const checked = check(raw)
            if (checked !== undefined) originsFound.push(checked)
          }
          for (const key of [...new Set([replyTo, reportId].filter(Boolean))]) {
            collectOrigin(rt.coordWorkImOrigin?.(key))
            collectOrigin(rt.coordWorkImOrigin?.(`room-report:${key}`))
            collectOrigin(rt.workImOrigin?.(key))
            collectOrigin(rt.workImOrigin?.(`room-report:${key}`))
            collectOrigin(rt.imReplyOrigin?.(key))
            if (!coordDb.isClosed?.()) {
              const directWork = coordDb.getWork?.(key)
              const reportWork = coordDb.getWork?.(`room-report:${key}`)
              if (isCleanProactiveWork(directWork) || isCleanProactiveWork(reportWork)) proactive = true
            }
          }
          for (const callId of callIds) {
            collectOrigin(rt.coordWorkImOrigin?.(callId))
            if (!coordDb.isClosed?.()) {
              const call = coordDb.getCall?.(callId)
              if (call !== undefined && call.childWorkId) {
                collectOrigin(rt.coordWorkImOrigin?.(call.childWorkId))
                collectOrigin(rt.workImOrigin?.(call.childWorkId))
                collectOrigin(rt.imReplyOrigin?.(call.childWorkId))
                if (isCleanProactiveWork(coordDb.getWork?.(call.childWorkId))) proactive = true
              }
            }
          }
          let mergedOrigin
          for (const candidate of originsFound) {
            if (candidate.mixed === true) return { origin: { mixed: true }, proactive: false }
            if (mergedOrigin === undefined) mergedOrigin = candidate
            else if (!sameImOrigin(mergedOrigin, candidate)) return { origin: { mixed: true }, proactive: false }
          }
          if (mergedOrigin !== undefined && proactive) return { origin: { mixed: true }, proactive: false }
          return { origin: mergedOrigin, proactive }
        }
        for (const msg of msgs) {
          const p = msg?.payload ?? {}
          const role = p.role ?? p.callMeta?.role ?? p.workMeta?.role
            ?? (msg?.kind === 'ask' ? 'ask_back' : msg?.kind === 'answer' ? 'answer' : msg?.kind === 'result' ? 'reply' : 'request')
          const mMixed = p.imOrigin?.mixed === true
            || p.workMeta?.imOrigin?.mixed === true
            || p.imOriginMixed === true
            || p.workMeta?.imOriginMixed === true
          if (mMixed) {
            batchMixed = true
            continue
          }
          if (role === 'reply' || role === 'report') {
            batchHasReturn = true
            const refReplyTo = typeof p.replyTo === 'string' && p.replyTo !== ''
              ? p.replyTo
              : (typeof p.source?.replyTo === 'string' && p.source.replyTo !== '' ? p.source.replyTo : undefined)
            const refReportId = typeof p.reportId === 'string' && p.reportId !== ''
              ? p.reportId
              : (typeof p.source?.reportId === 'string' && p.source.reportId !== '' ? p.source.reportId : undefined)
            const refCoordCallId = typeof p.coordCallId === 'string' && p.coordCallId !== ''
              ? p.coordCallId
              : (typeof p.source?.coordCallId === 'string' && p.source.coordCallId !== '' ? p.source.coordCallId : undefined)
            const refCallId = typeof p.callId === 'string' && p.callId !== ''
              ? p.callId
              : (typeof p.source?.callId === 'string' && p.source.callId !== '' ? p.source.callId : undefined)
            batchReturnRefGroups.push([...new Set([
              refCoordCallId,
              refCallId,
              refReplyTo,
              refReportId,
              refReplyTo !== undefined ? `room-report:${refReplyTo}` : undefined,
              refReplyTo !== undefined ? `call:report:${refReplyTo}` : undefined,
              refReportId !== undefined ? `room-report:${refReportId}` : undefined,
              refReportId !== undefined ? `call:report:${refReportId}` : undefined,
            ].filter(Boolean))])
          }
          const reparentedStripped = isForegroundWork
            && typeof p.reparentedFrom === 'string'
            && p.reparentedFrom !== ''
            && !Object.hasOwn(p, 'imOrigin')
          if (reparentedStripped) batchHasReparentedStripped = true
          const mExplicitNull = reparentedStripped
            || (Object.hasOwn(p, 'imOrigin') && p.imOrigin === null)
            || (p.workMeta && typeof p.workMeta === 'object' && Object.hasOwn(p.workMeta, 'imOrigin') && p.workMeta.imOrigin === null)
          if (mExplicitNull) {
            batchExplicitNull = true
            batchHasPlain = true
            continue
          }
          const rawMOrigin = p.imOrigin !== undefined ? p.imOrigin : p.workMeta?.imOrigin
          const cleanInlineOrigin = rawMOrigin && typeof rawMOrigin === 'object' && rawMOrigin.mixed !== true
            ? rawMOrigin
            : undefined
          const coordInfo = msg?.kind !== 'revise' && (role === 'reply' || role === 'report')
            ? lookupMessageCoordInfo(p, role)
            : { origin: undefined, proactive: false }
          const coordMOrigin = coordInfo.origin
          if (coordMOrigin?.mixed === true) {
            batchMixed = true
            continue
          }
          if (
            cleanInlineOrigin !== undefined
            && (coordInfo.proactive || (coordMOrigin !== undefined && !sameImOrigin(cleanInlineOrigin, coordMOrigin)))
          ) {
            batchMixed = true
            continue
          }
          const effectiveMOrigin = cleanInlineOrigin ?? (coordMOrigin && typeof coordMOrigin === 'object' ? coordMOrigin : undefined)
          if (cleanInlineOrigin === undefined && (role === 'report' || role === 'reply' || msg?.kind === 'revise')) {
            batchReturnOmitsOrigin = true
          }
          if (cleanInlineOrigin === undefined && msg?.kind === 'revise') {
            batchReviseOmitsOrigin = true
          }
          if (effectiveMOrigin === undefined) {
            if (coordInfo.proactive || p.proactiveOrigin === true || p.workMeta?.proactiveOrigin === true) {
              batchHasProactive = true
            } else {
              batchHasPlain = true
            }
          } else {
            if (batchEffectiveOrigin === undefined) {
              batchEffectiveOrigin = effectiveMOrigin
            } else if (!sameImOrigin(batchEffectiveOrigin, effectiveMOrigin)) {
              batchMixed = true
            }
            if (cleanInlineOrigin !== undefined) {
              if (batchOrigin === undefined) {
                batchOrigin = cleanInlineOrigin
              } else if (!sameImOrigin(batchOrigin, cleanInlineOrigin)) {
                batchMixed = true
              }
            }
          }
        }
        if (batchEffectiveOrigin !== undefined && (batchHasPlain || batchHasProactive)) {
          batchMixed = true
        }
        if (batchHasProactive && batchHasPlain) {
          batchMixed = true
        }
        const workOriginMixed = !isForegroundWork && (
          workApiMeta?.imOriginMixed === true
          || workApiMeta?.imOrigin?.mixed === true
          || workMeta?.imOriginMixed === true
          || workMeta?.imOrigin?.mixed === true
          || liveWork.imOrigin?.mixed === true
          || rt.workImOrigin?.(liveWork.workId)?.mixed === true
          || rt.coordWorkImOrigin?.(liveWork.workId)?.mixed === true
        )
        const hasApiMetaOrigin = !isForegroundWork && workApiMeta !== undefined && Object.hasOwn(workApiMeta, 'imOrigin')
        const hasMetaOrigin = !isForegroundWork && workMeta !== undefined && Object.hasOwn(workMeta, 'imOrigin')
        const workOriginExplicitNull = hasApiMetaOrigin
          ? workApiMeta.imOrigin === null
          : (hasMetaOrigin && workMeta.imOrigin === null)
        const rawWorkAuthoritative = isForegroundWork
          ? undefined
          : (workOriginMixed
            ? { mixed: true }
            : (hasApiMetaOrigin
              ? (workApiMeta.imOrigin === null ? undefined : workApiMeta.imOrigin)
              : (hasMetaOrigin
                ? (workMeta.imOrigin === null ? undefined : workMeta.imOrigin)
                : liveWork.imOrigin)))
        const workOriginAuthoritative = rawWorkAuthoritative && typeof rawWorkAuthoritative === 'object'
          ? rawWorkAuthoritative
          : undefined
        const workIsProactive = !isForegroundWork && workMeta?.proactiveOrigin === true
        const payloadConflictsWork = batchEffectiveOrigin !== undefined
          && workOriginAuthoritative !== undefined
          && workOriginAuthoritative.mixed !== true
          && !sameImOrigin(batchEffectiveOrigin, workOriginAuthoritative)
        const proactiveConflictsWork = (batchHasProactive
          && workOriginAuthoritative !== undefined
          && workOriginAuthoritative.mixed !== true)
          || (workIsProactive && batchEffectiveOrigin !== undefined)
        const explicitNullConflictsWork = batchExplicitNull
          && ((workOriginAuthoritative !== undefined && workOriginAuthoritative.mixed !== true) || workIsProactive)
        const explicitNullReturn = batchExplicitNull && (batchHasReparentedStripped || batchHasReturn)
        const plainConflictsProactiveWork = workIsProactive && batchHasPlain
        const reviseConflictsWork = batchReviseOmitsOrigin
          && ((workOriginAuthoritative !== undefined && workOriginAuthoritative.mixed !== true) || workIsProactive)
        const resolvedImOrigin = (workOriginMixed || batchMixed || payloadConflictsWork || proactiveConflictsWork || explicitNullConflictsWork || explicitNullReturn || plainConflictsProactiveWork || reviseConflictsWork)
          ? { mixed: true }
          : (workOriginExplicitNull || batchExplicitNull || batchReturnOmitsOrigin
            ? undefined
            : (batchOrigin ?? workOriginAuthoritative))
        const mixedMultiBatch = batchMixed && msgs.length > 1
        const batchReturnRefs = !mixedMultiBatch && batchHasProactive && batchReturnRefGroups.length > 1
          ? batchReturnRefGroups
          : undefined
        if (mixedMultiBatch) {
          delete extraSource.replyTo
          delete extraSource.callId
          delete extraSource.rootCallId
        }
        const resolvedWorkRef = msgPayload.workRef ?? msgPayload.source?.workRef ?? work.workRef
        const resolvedReplyTo = mixedMultiBatch ? undefined : (msgPayload.replyTo ?? msgPayload.source?.replyTo)
        const resolvedSenderName = msgPayload.senderName ?? msgPayload.source?.senderName ?? rt.botOf?.(lastMsg?.senderBotId)?.name
        const resolvedLength = typeof msgPayload.length === 'number'
          ? msgPayload.length
          : (typeof msgPayload.workMeta?.length === 'number' ? msgPayload.workMeta.length : undefined)
        const resolvedDisplayLength = typeof msgPayload.displayLength === 'number'
          ? msgPayload.displayLength
          : (typeof msgPayload.workMeta?.displayLength === 'number' ? msgPayload.workMeta.displayLength : undefined)
        const resolvedWorkField = work.kind !== 'foreground'
          ? work.workId
          : (typeof msgPayload.work === 'string' && !msgPayload.work.startsWith('fg:') ? msgPayload.work : undefined)
        const exchangeId = msgPayload.exchangeId ?? deliveryKey
        const resolvedCallId = mixedMultiBatch ? undefined : (typeof msgPayload.callId === 'string' && msgPayload.callId !== '' ? msgPayload.callId : undefined)
        const resolvedRootCallId = mixedMultiBatch ? undefined : (typeof msgPayload.rootCallId === 'string' && msgPayload.rootCallId !== '' ? msgPayload.rootCallId : undefined)
        return createUserMessage({
          content: [
            { type: 'text', text: body || '(continue work)' },
            ...partImages.map(attachment => ({ type: 'image', attachment })),
            ...partFiles.map(attachment => ({ type: 'file', attachment })),
          ],
          source: {
            ...extraSource,
            kind: SOURCE_KIND,
            form: 'relay',
            role: resolvedRole,
            exchangeId,
            transferId: msgPayload.transferId ?? extraSource.transferId ?? deliveryKey,
            idempotencyKey: deliveryKey,
            coordWorkId: work.workId,
            ...(exactSeq !== null ? { coordExactSeq: exactSeq } : { coordThroughSeq: throughSeq }),
            coordRevision: claimedRevision,
            coordClaimToken: claimToken,
            coordDeliveryKey: deliveryKey,
            ...(resolvedCallId !== undefined ? { callId: resolvedCallId } : {}),
            ...(resolvedRootCallId !== undefined ? { rootCallId: resolvedRootCallId } : {}),
            ...(resolvedWorkField ? { work: resolvedWorkField } : {}),
            ...(resolvedRoomId ? { roomId: resolvedRoomId } : {}),
            ...(resolvedWorkRef ? { workRef: resolvedWorkRef } : {}),
            ...(resolvedReplyTo ? { replyTo: resolvedReplyTo } : {}),
            ...(batchReturnRefs !== undefined ? { batchReturnRefGroups: batchReturnRefs } : {}),
            ...(resolvedSenderName ? { senderName: resolvedSenderName } : {}),
            ...(resolvedImOrigin ? { imOrigin: resolvedImOrigin } : {}),
            ...(resolvedLength !== undefined ? { length: resolvedLength } : {}),
            ...(resolvedDisplayLength !== undefined ? { displayLength: resolvedDisplayLength } : {}),
            ...(lastMsg?.senderBotId ? { senderSessionId: lastMsg.senderBotId } : {}),
          },
        })
      }
      const latestBeforeSend = coordDb.getWork(work.workId)
      const stillOwnsClaim = latestBeforeSend?.status === 'running'
        && latestBeforeSend.claimToken === claimToken
        && latestBeforeSend.activeDeliveryKey === deliveryKey
      const stillValid = stillOwnsClaim && latestBeforeSend.sessionId === sessionId
      if (!stillValid) {
        releaseClaimRecord(sessionId, claimRecord)
        if (stillOwnsClaim && !isStopped(coordDb)) {
          // Session was rebound (e.g. foreground part rollover) while awaiting `resolveAgent`,
          // before anything was sent: release our SQLite claim and requeue for the new session.
          try {
            coordDb.transaction(() => {
              const current = coordDb.getWork(work.workId)
              if (current?.status === 'running' && current.claimToken === claimToken && current.activeDeliveryKey === deliveryKey && current.sessionId !== sessionId) {
                coordDb.reconcileDeliveryStatus({ workId: work.workId, deliveryStatus: { status: 'not_found' } })
              }
            })
          } catch (error) {
            warnPersistenceError(rt, `reconciling delivery status for ${work.workId}`, error, { disposed })
          }
        }
        return latestBeforeSend === undefined || ['done', 'failed', 'stopped'].includes(latestBeforeSend.status) ? 'stopped' : 'deferred'
      }

      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      if (!sessionGuard.isValid() || isSessionKnownArchived(sessionId)) {
        return reconcileRetiredDispatchBeforeSend()
      }
      const partMessage = buildPartMessage(selectedPart, latestBeforeSend)
      const useSteer = (partMessages.at(-1)?.payload ?? {}).steer === true && cliCap?.supportsSteer !== false
      sendAttempted = true
      claimRecord.admitted = true
      claimRecord.verifyingSend = true
      if (useSteer && typeof agent.steer === 'function') {
        agent.steer(partMessage, { idempotencyKey: deliveryKey })
      } else {
        agent.followup(partMessage, { idempotencyKey: deliveryKey })
      }
      enqueued = true
      await boundedDispatchStage(
        Promise.resolve().then(() => ctx.sessions?.flush?.(agent.session)),
        'session flush',
        sessionId,
        flushTimeoutMs(),
      )
      claimRecord.verifyingSend = false
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      if (reconcilePostEnqueueSessionRelease(sessionId, claimRecord, { work, claimToken, deliveryKey })) return 'deferred'
      markBatchPairExchangesDelivered(work, partMessages, sessionId)
      return 'dispatched'
    } catch (error) {
      if (enqueued) {
        claimRecord.verifyingSend = false
        if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
          releaseClaimRecord(sessionId, claimRecord)
          return 'stopped'
        }
        if (reconcilePostEnqueueSessionRelease(sessionId, claimRecord, { work, claimToken, deliveryKey })) {
          rt.warn?.('ds-bot: post-enqueue flush for work %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
          onError?.(work.workId, error)
          return 'deferred'
        }
        // Message was already enqueued into DSH live inbox before flush threw:
        // keep activeClaims & coordDb delivery intact (never drop or double-deliver).
        markBatchPairExchangesDelivered(work, partMessages, sessionId)
        if (error && typeof error === 'object') error.delivered = true
        rt.warn?.('ds-bot: post-enqueue flush for work %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
        onError?.(work.workId, error)
        return 'dispatched'
      }
      if (sendAttempted && error && typeof error === 'object') error.sendAttempted = true
      if (!sendAttempted) {
        claimRecord.verifyingSend = false
        claimRecord.admitted = false
        releaseClaimRecord(sessionId, claimRecord)
      }
      if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
        claimRecord.verifyingSend = false
        claimRecord.admitted = false
        releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      if (!sendAttempted && (!sessionGuard.isValid() || error?.archived === true || isSessionKnownArchived(sessionId))) {
        return reconcileRetiredDispatchBeforeSend()
      }
      rt.warn?.('ds-bot: dispatching work %s to %s failed: %s', work.workId, sessionId, error?.message ?? error)
      onError?.(work.workId, error)

      if (work.kind !== 'foreground' && ((isNotFoundSessionError(error) && error?.archived !== true) || error?.code === 'bot/unknown')) {
        claimRecord.verifyingSend = false
        claimRecord.admitted = false
        releaseClaimRecord(sessionId, claimRecord)
        if (!hasDispatchLease(coordDb, dispatchLease)) return 'stopped'
        const notifyParents = !syncCallerWaiting
        let res
        try {
          res = coordDb.settleWork({
            workId: work.workId,
            outcome: 'failed',
            force: true,
            notifyParents,
            summary: String(error?.message ?? error),
            error: { code: error.code, message: error.message },
          })
        } catch (settleError) {
          if (isStopped(coordDb) || isWriteLeaseLossError(settleError)) return 'stopped'
          throw settleError
        }
        if (res.settled) {
          emitWorkSettled({ outcome: 'failed', notifyParents, ...res })
          for (const wId of [...(res.wokenParents ?? []), ...(res.wokenAskers ?? [])]) pendingWorkIds.add(wId)
        }
        return 'failed'
      }

      const matchesOriginalDelivery = (current) => current !== undefined
        && current.status === 'running'
        && current.claimToken === claimToken
        && current.activeDeliveryKey === deliveryKey
        && current.sessionId === sessionId

      let status
      try {
        status = sendAttempted !== true
          ? { status: 'not_found' }
          : await queryDeliveryStatusCancellable(sessionId, { idempotencyKey: deliveryKey }, activationTimeoutMs())
      } catch (statusError) {
        claimRecord.verifyingSend = false
        claimRecord.admitted = false
        releaseClaimRecord(sessionId, claimRecord)
        if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(statusError)) return 'stopped'
        rt.warn?.('ds-bot: delivery status check after dispatch error for %s failed: %s', work.workId, statusError?.message ?? statusError)
        let pauseResult
        try {
          pauseResult = coordDb.transaction(() => {
            if (!matchesOriginalDelivery(coordDb.getWork(work.workId))) return undefined
            return coordDb.pauseWork(work.workId, {
              status: 'needs_verification',
              reason: 'delivery_status_unreadable',
              detail: {
                sessionId,
                deliveryKey,
                dispatchError: String(error?.message ?? error),
                statusError: String(statusError?.message ?? statusError),
              },
            })
          })
        } catch (pauseError) {
          if (isStopped(coordDb) || isWriteLeaseLossError(pauseError)) return 'stopped'
          throw pauseError
        }
        if (pauseResult?.wokenParents?.length > 0) kickSchedulerSafe()
        return pauseResult === undefined ? 'reconciled' : 'paused'
      } finally {
        claimRecord.verifyingSend = false
      }

      if (!hasDispatchLease(coordDb, dispatchLease)) {
        claimRecord.admitted = false
        releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      if (!matchesOriginalDelivery(coordDb.getWork(work.workId))) {
        claimRecord.admitted = false
        releaseClaimRecord(sessionId, claimRecord)
        return 'reconciled'
      }
      if (status.status === 'running' || status.status === 'queued') {
        if (sessionGuard.isValid() || isDeliveryStillAliveOnLiveAgent(sessionId, claimRecord, status)) {
          claimRecord.admitted = true
          activeClaims.set(sessionId, claimRecord)
          activeWorkClaims.set(work.workId, sessionId)
          seedAdoptedLiveTurnEvidence(sessionId, deliveryKey, status)
          markBatchPairExchangesDelivered(work, partMessages, sessionId)
          if (error && typeof error === 'object') {
            error.delivered = true
            error.adoptedLive = true
          }
          return 'reconciled'
        }
        // Session was permanently released while D2 verified an uncertain send and no live
        // Agent still owns the running/queued delivery: sweep any idle parked inbox copy,
        // release the claim (finalizing deferred release), and fail closed in SQLite so the
        // work never stays stranded in `running`.
        const inboxSweep = await sweepIdleParkedInboxBeforeUncertainPause(
          sessionId,
          claimRecord,
          deliveryKey,
          status,
          `flushing removed parked inbox entry for uncertain dispatch ${work.workId}`,
        )
        claimRecord.admitted = false
        releaseClaimRecord(sessionId, claimRecord)
        if (disposed || !hasDispatchLease(coordDb, dispatchLease)) return 'stopped'
        let pauseResult
        try {
          pauseResult = coordDb.transaction(() => {
            if (!matchesOriginalDelivery(coordDb.getWork(work.workId))) return undefined
            return coordDb.pauseWork(work.workId, {
              status: 'needs_verification',
              reason: 'released_session_delivery_uncertain',
              detail: {
                sessionId,
                deliveryKey,
                deliveryStatus: status.status,
                dispatchError: String(error?.message ?? error),
                ...inboxSweep,
              },
            })
          })
        } catch (pauseError) {
          if (isStopped(coordDb) || isWriteLeaseLossError(pauseError)) return 'stopped'
          throw pauseError
        }
        if (pauseResult?.wokenParents?.length > 0) kickSchedulerSafe()
        return pauseResult === undefined ? 'reconciled' : 'paused'
      } else {
        claimRecord.admitted = false
        try {
          coordDb.transaction(() => {
            if (!matchesOriginalDelivery(coordDb.getWork(work.workId))) return { action: 'stale_snapshot' }
            return coordDb.reconcileDeliveryStatus({
              workId: work.workId,
              deliveryStatus: status,
              expectedClaimToken: claimToken,
              expectedDeliveryKey: deliveryKey,
            })
          })
        } catch (reconcileError) {
          releaseClaimRecord(sessionId, claimRecord)
          if (isStopped(coordDb) || isWriteLeaseLossError(reconcileError)) return 'stopped'
          throw reconcileError
        }
        releaseClaimRecord(sessionId, claimRecord)
      }
      return 'reconciled'
    } finally {
      claimRecord.verifyingSend = false
      sessionGuard.release()
    }
  }

  const dispatchErrorListeners = new Map()

  function kickScheduler({ botId, workId, throwOnError = false, suppressParentNotify = true } = {}) {
    if (disposed || rt.readOnly?.() !== undefined) return Promise.resolve()
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return Promise.resolve()
      if (isSqliteBusyError(error)) {
        warnPersistenceError(rt, 'accessing coordination database in scheduler', error, { disposed })
        scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
        if (throwOnError) return Promise.reject(markLoggedSchedulerError(error))
        return Promise.resolve()
      }
      throw error
    }
    const busyOpenError = coordDbBusyOpenError(coordDb)
    if (busyOpenError !== undefined) {
      warnPersistenceError(rt, 'accessing coordination database in scheduler', busyOpenError, { disposed })
      scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
      if (throwOnError) return Promise.reject(markLoggedSchedulerError(busyOpenError))
      return Promise.resolve()
    }
    if (isStopped(coordDb)) return Promise.resolve()
    try {
      restoreTransientRetries()
    } catch (error) {
      if (isWriteLeaseLossError(error)) return Promise.resolve()
      if (isSqliteBusyError(error)) {
        warnPersistenceError(rt, 'restoring transient retries in scheduler', error, { disposed })
        scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
        if (throwOnError) return Promise.reject(markLoggedSchedulerError(error))
        return Promise.resolve()
      }
      warnPersistenceError(rt, 'restoring transient retries in scheduler', error, { disposed })
    }
    resetReconcileBackoff()
    ensureReconcileTimer()

    if (typeof workId === 'string' && workId !== '') pendingWorkIds.add(workId)
    else if (typeof botId === 'string' && botId !== '') pendingBotIds.add(botId)
    else pendingPumpAll = true

    let capturedError
    let listenerEntry
    if (throwOnError && typeof workId === 'string' && workId !== '') {
      listenerEntry = { fn: (err) => { capturedError = err }, suppressParentNotify: suppressParentNotify !== false }
      let set = dispatchErrorListeners.get(workId)
      if (set === undefined) dispatchErrorListeners.set(workId, set = new Set())
      set.add(listenerEntry)
    }

    if (pumping === null) {
      pumping = (async () => {
        let madeProgress = false
        let sawSqliteBusy = false
        try {
          while (!disposed && !sawSqliteBusy && (pendingPumpAll || pendingWorkIds.size > 0 || pendingBotIds.size > 0)) {
            // Direct user-card continuations are user input, not synthetic `(continue work)`
            // batches: pump them through the same session-claim arbitration before ready work.
            await scanPendingDirectContinuations()
            const runAll = pendingPumpAll
            const runWorkIds = [...pendingWorkIds]
            const runBotIds = [...pendingBotIds]
            pendingPumpAll = false
            pendingWorkIds.clear()
            pendingBotIds.clear()

            const deferredWorkIds = new Set()
            const maxBatch = 64
            let dispatched = 0

            const notifyError = (failedWorkId, err) => {
              const listeners = dispatchErrorListeners.get(failedWorkId)
              if (listeners === undefined) return
              for (const entry of listeners) entry.fn(err)
            }

            const claimAndDispatch = async (filter) => {
              try {
                if (rt.readOnly?.() !== undefined) return false
                const liveCoordDb = rt.coordDb
                const busyOpenError = coordDbBusyOpenError(liveCoordDb)
                if (busyOpenError !== undefined) {
                  sawSqliteBusy = true
                  warnPersistenceError(rt, 'claiming or dispatching coordination work', busyOpenError, { disposed })
                  return false
                }
                if (isStopped(liveCoordDb)) return false
                const claim = liveCoordDb.claimReady({
                  ...filter,
                  excludeWorkIds: deferredWorkIds,
                  excludeSessionIds: collectBusySessions(),
                  candidateFilter: (candidate) => {
                    if (rt.startupDispatchHoldReason?.(candidate) !== undefined) return false
                    if (pendingContinuationRebinds.has(candidate?.workId)) return false
                    const resolvedSid = candidate?.logicalAddress ? rt.resolveLogicalSession?.(candidate.logicalAddress) : undefined
                    const targetSid = resolvedSid ?? candidate?.sessionId
                    if (isSessionDispatchBlockedBySwitch(targetSid)) return false
                    if (isSessionKnownArchived(targetSid)) return false
                    return true
                  },
                })
                if (!claim) return false
                beginWorkDispatch(claim.work.workId)
                let outcome
                try {
                  const listeners = dispatchErrorListeners.get(claim.work.workId)
                  const syncCallerWaiting = listeners !== undefined && [...listeners].some(entry => entry.suppressParentNotify)
                  outcome = await dispatchClaimedWork(claim, {
                    onError: notifyError,
                    syncCallerWaiting,
                  })
                } finally {
                  endWorkDispatch(claim.work.workId)
                }
                if (outcome === 'stopped') return false
                if (outcome === 'deferred' || outcome === 'reconciled') deferredWorkIds.add(claim.work.workId)
                if (outcome === 'dispatched' || outcome === 'settled' || outcome === 'yielded') madeProgress = true
                dispatched += 1
                return true
              } catch (error) {
                if (disposed || isWriteLeaseLossError(error)) return false
                if (isSqliteBusyError(error)) {
                  // Yield the current pump cleanly under transient SQLITE_BUSY / SQLITE_LOCKED
                  // instead of leaking an unhandled rejection that crashes the host; `finally`
                  // schedules bounded exponential backoff while ready rows remain durable in SQLite.
                  sawSqliteBusy = true
                  warnPersistenceError(rt, 'claiming or dispatching coordination work', error, { disposed })
                  return false
                }
                throw error
              }
            }

            for (const targetWorkId of runWorkIds) {
              if (dispatched >= maxBatch || sawSqliteBusy) break
              await claimAndDispatch({ workId: targetWorkId })
            }
            if (!sawSqliteBusy) {
              if (!runAll) {
                for (const targetBotId of runBotIds) {
                  while (dispatched < maxBatch && !sawSqliteBusy) {
                    const more = await claimAndDispatch({ botId: targetBotId })
                    if (!more) break
                  }
                  if (sawSqliteBusy) break
                }
              } else {
                while (dispatched < maxBatch && !sawSqliteBusy) {
                  const more = await claimAndDispatch({})
                  if (!more) break
                }
              }
            }
          }
        } catch (error) {
          if (disposed || isWriteLeaseLossError(error)) {
            // Clean shutdown / write-lease loss: stop without warning.
          } else if (isSqliteBusyError(error)) {
            sawSqliteBusy = true
            warnPersistenceError(rt, 'pumping coordination scheduler', error, { disposed })
          } else {
            warnPersistenceError(rt, 'pumping coordination scheduler', error, { disposed })
            throw markLoggedSchedulerError(error)
          }
        } finally {
          pumping = null
          scanPendingDirectContinuationsSafe()
          scheduleRetryIfReady({ madeProgress, forceRetry: sawSqliteBusy })
        }
      })()
    }

    if (!listenerEntry) return pumping
    return pumping.finally(() => {
      const set = dispatchErrorListeners.get(workId)
      set?.delete(listenerEntry)
      if (set?.size === 0) dispatchErrorListeners.delete(workId)
    }).then(() => {
      if (capturedError !== undefined) throw capturedError
    })
  }

  const isTerminalTurnLifecycleEvent = (type) => (
    type === 'turn/ended' || type === 'turn/yielded' || type === 'turn/failed' || type === 'turn/aborted'
  )

  function hasOpenDirectTurnEvidenceOnLiveAgent(sessionId, endedTurn, { ignoreDeliveryKey } = {}) {
    const byTurn = turnDeliveryEvidence.get(sessionId)
    const claimedByTurn = claimedInboxEvidence.get(sessionId)
    if ((byTurn === undefined || byTurn.size === 0) && (claimedByTurn === undefined || claimedByTurn.size === 0)) return false
    const liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
    if (liveAgent === undefined) return false
    if (liveAgent.status !== 'running' && rt.live?.get?.(sessionId)?.turn === undefined) return false
    const deferredEvicted = deferredEvictedHeldAdoptions.get(sessionId)
    const isDeferredEvictedKey = (keys) => {
      if (deferredEvicted === undefined || deferredEvicted.size === 0) return false
      for (const entry of deferredEvicted.values()) {
        const dk = entry?.work?.activeDeliveryKey
        if (typeof dk === 'string' && dk !== '' && keys.has(dk)) return true
      }
      return false
    }
    if (byTurn !== undefined) {
      for (const [evidenceTurn, keys] of byTurn.entries()) {
        if (evidenceTurn === endedTurn) continue
        if (ignoreDeliveryKey !== undefined && keys.has(ignoreDeliveryKey)) continue
        if (keys.size > 0 && !isDeferredEvictedKey(keys)) return true
      }
    }
    if (claimedByTurn !== undefined) {
      for (const [claimedTurn, keys] of claimedByTurn.entries()) {
        if (claimedTurn === endedTurn) continue
        if (ignoreDeliveryKey !== undefined && keys.has(ignoreDeliveryKey)) continue
        if (keys.size > 0 && !isDeferredEvictedKey(keys)) return true
      }
    }
    return false
  }

  function isDeliveryStillAliveOnLiveAgent(sessionId, claimRecord, deliveryStatus) {
    if (activeClaims.get(sessionId) !== claimRecord) return false
    const liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
    if (liveAgent === undefined) return false
    const liveTurnActive = liveAgent.status === 'running' || rt.live?.get?.(sessionId)?.turn !== undefined
    if (deliveryStatus?.status === 'running') return liveTurnActive
    if (deliveryStatus?.status === 'queued') {
      if (deferredReleaseSessions.has(sessionId) || isSessionKnownArchived(sessionId)) {
        return liveTurnActive
      }
      return liveTurnActive || isDeliveryQueuedInLiveInbox(sessionId, claimRecord, liveAgent)
    }
    return false
  }

  async function sweepIdleParkedInboxBeforeUncertainPause(sessionId, claimRecord, deliveryKey, deliveryStatus, logContext) {
    if (deliveryStatus?.status !== 'queued') return {}
    const liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
    if (liveAgent === undefined || !isDeliveryQueuedInLiveInbox(sessionId, claimRecord, liveAgent)) return {}
    claimRecord.verifyingSend = true
    let inboxRes
    try {
      inboxRes = await removeAndFlushParkedInboxDelivery(sessionId, liveAgent, deliveryKey, {
        claim: claimRecord,
        logContext,
      })
    } finally {
      claimRecord.verifyingSend = false
    }
    if (inboxRes.status === 'removed_and_flushed') return { inboxRemoved: true }
    if (inboxRes.status === 'flush_failed') return { flushFailed: true }
    if (inboxRes.status === 'remove_failed') return { removeFailed: true }
    return {}
  }

  function cleanupTerminalTurnMemoryWithoutDb(event, capturedTurnEvidence, releasedActiveClaim) {
    const sessionId = event?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return
    unwindingCancelledSessions.delete(sessionId)
    clearPreStepAcceptedContinuations(sessionId)
    if (Number.isInteger(event.turn)) {
      const prev = latestObservedTurn.get(sessionId)
      if (prev === undefined || event.turn >= prev.turn) {
        latestObservedTurn.set(sessionId, { turn: event.turn, active: false })
      }
    }
    const fallbackYield = fallbackYieldedSessions.get(sessionId)
    if (fallbackYield !== undefined) {
      fallbackYieldedSessions.delete(sessionId)
      if (Number.isInteger(event.turn)) recentFallbackYieldTurns.set(sessionId, event.turn)
    }
    pendingFallbackNoteAcks.delete(sessionId)
    const turnEvidence = capturedTurnEvidence ?? turnDeliveryEvidence.get(sessionId)?.get(event.turn)
    clearTurnDeliveryEvidence(sessionId, event.turn, event.info?.coordDeliveryKey, { eventType: event.type })
    const active = activeClaims.get(sessionId) ?? releasedActiveClaim
    if (active !== undefined) {
      const exact = exactTurnDeliveryEvidence(sessionId, event, active.deliveryKey, turnEvidence)
      const openedForWork = infoMatchesClaim(event.info, active)
      if (exact || openedForWork) clearTurnDeliveryEvidence(sessionId, event.turn, active.deliveryKey, { eventType: event.type })
      const deliveryStillParked = isDeliveryQueuedInLiveInbox(sessionId, active)
      const deliveryStillRunning = hasOpenTurnDeliveryEvidence(sessionId, active.deliveryKey)
        || hasOpenClaimedInboxEvidence(sessionId, active.deliveryKey)
      const parkedWillNotRedrive = deliveryStillParked
        && deferredReleaseSessions.has(sessionId)
        && (event.type === 'turn/aborted'
          || event.type === 'turn/failed'
          || serviceOf(ctx, 'agents')?.get?.(sessionId)?.status !== 'running')
      if (active === releasedActiveClaim || exact || openedForWork || (active.verifyingSend !== true && !deliveryStillRunning && (!deliveryStillParked || parkedWillNotRedrive))) {
        if (deferredReleaseSessions.has(sessionId)) {
          enqueueDeferredEvictedClaim(sessionId, active, { parkedInLiveInbox: parkedWillNotRedrive })
        } else if (!exact && !openedForWork && active.reconcileOnUnrelatedTurnEnd !== undefined) {
          delete active.reconcileOnUnrelatedTurnEnd
          queueMicrotask(() => kickSchedulerSafe())
        }
        releaseClaimRecord(sessionId, active, { deferFinalize: true })
      }
    }
  }

  // Normalized turn lifecycle handler invoked by `turns.js`.
  function notifyTurnLifecycle(event) {
    const sessionId = event?.sessionId
    const terminal = isTerminalTurnLifecycleEvent(event?.type)
    if (terminal && typeof sessionId === 'string' && sessionId !== '') {
      unwindingCancelledSessions.delete(sessionId)
    }
    const state = { dbWritable: false, completedNormally: false, turnEvidence: undefined, releasedActiveClaim: undefined }
    try {
      notifyTurnLifecycleInner(event, state)
      state.completedNormally = true
    } finally {
      if (terminal && typeof sessionId === 'string' && sessionId !== '') {
        if (!state.dbWritable || !state.completedNormally) {
          try {
            cleanupTerminalTurnMemoryWithoutDb(event, state.turnEvidence, state.releasedActiveClaim)
          } catch (cleanupError) {
            warnPersistenceError(rt, `cleaning terminal turn state for ${sessionId}`, cleanupError, { disposed })
          }
        }
        maybeFinalizeDeferredSessionRelease(sessionId, { endedTurn: event?.turn, deferPostTurnCleanup: true })
      }
    }
  }

  function notifyTurnLifecycleInner(event, state) {
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.readonly || coordDb.isClosed()) return
    if (state) state.dbWritable = true
    hookCoordDbTimerCleanup(coordDb)
    const sessionId = event?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return
    resetReconcileBackoff()
    ensureReconcileTimer()

    if (event.type === 'turn/user-message') {
      const src = event.source
      recordTurnDeliveryEvidence(sessionId, event.turn, src)
      const directClaim = adoptDirectContinuation(sessionId, src)
      if (directClaim !== undefined) {
        if (directClaim.claimRecord !== undefined) directClaim.claimRecord.admitted = true
        if (Number.isInteger(event.turn)) {
          try {
            coordDb.recordActiveTurn(directClaim.workId, event.turn, { claimToken: directClaim.claimToken })
          } catch (error) {
            warnPersistenceError(rt, `recording active turn for ${directClaim.workId}`, error, { disposed })
          }
        }
      }
      if (src?.coordDirectContinuation === true && typeof src.coordWorkId === 'string' && typeof src.idempotencyKey === 'string') {
        retirePendingContinuationAfterFlush(coordDb, sessionId, src)
      }
      retireCommittedNoteCopiesAfterFlush(coordDb, sessionId, src)
      if (src?.coordWorkId && Number.isInteger(src.coordExactSeq)) {
        // Single-row exact direct-message ack (e.g. `deliverToTask` follow-up):
        // NEVER marks earlier unread `result`/`answer`/`note` messages read.
        let acked = false
        try {
          coordDb.ackInboxSeq(src.coordWorkId, src.coordExactSeq, { turn: event.turn })
          acked = true
        } catch (error) {
          warnPersistenceError(rt, `acknowledging exact inbox seq ${src.coordExactSeq} for ${src.coordWorkId}`, error, { disposed })
        }
        if (acked) markWorkDeliveredPairs(src.coordWorkId, 0, sessionId, { exactSeq: src.coordExactSeq })
      }
      if (src?.coordWorkId && Number.isInteger(src.coordThroughSeq)) {
        const ackWork = coordDb.getWork(src.coordWorkId)
        const nonForegroundTarget = ackWork?.kind === 'foreground'
          && typeof rt.chatOf === 'function'
          && rt.chatOf(ackWork.botId) !== sessionId
          && threadOfPart(rt.botOf?.(ackWork.botId), sessionId)?.thread !== 'current'
        // Waking batches never carry `note` rows (notes are delivered and acked individually
        // after their own durable persistence checkpoint), so always exclude notes here.
        let acked = false
        try {
          coordDb.ackInbox(
            src.coordWorkId,
            src.coordThroughSeq,
            nonForegroundTarget ? { includeNotes: false } : { turn: event.turn, includeNotes: false },
          )
          acked = true
        } catch (error) {
          warnPersistenceError(rt, `acknowledging inbox through seq ${src.coordThroughSeq} for ${src.coordWorkId}`, error, { disposed })
        }
        if (acked) markWorkDeliveredPairs(src.coordWorkId, src.coordThroughSeq, sessionId)
      }
      const pendingAck = pendingFallbackNoteAcks.get(sessionId)
      if (pendingAck && src?.coordNoteSeq !== undefined && Array.isArray(pendingAck.entries)) {
        const remaining = pendingAck.entries.filter(e => !(e.workId === src.coordWorkId && e.seq === src.coordNoteSeq))
        if (remaining.length === 0) pendingFallbackNoteAcks.delete(sessionId)
        else pendingAck.entries = remaining
      }
      return
    }

    if (event.type === 'turn/started') {
      // A new turn has started on this session, so any leftover fallback yield marker from
      // an earlier turn (e.g. steer-cut or missed turn/end after `ask_back`) is stale and
      // must never cause this turn to exit early or falsely yield to `idle` (#2947).
      fallbackYieldedSessions.delete(sessionId)
      if (Number.isInteger(event.turn)) {
        const prev = latestObservedTurn.get(sessionId)
        if (prev === undefined || event.turn >= prev.turn) {
          latestObservedTurn.set(sessionId, { turn: event.turn, active: true })
        }
      }
      // A session runs exactly one turn at a time, so a new turn/start proves every earlier
      // turn is over — even when its terminal lifecycle event never arrived (steer-cut turns
      // skip it in turns.js). Any delivery evidence still bound to those earlier turns is
      // stale: clear it NOW so it can never grant ownership or cancellation authority over
      // the NEW turn (e.g. a native user turn B after a steer-cut turn A).
      const staleEvidence = turnDeliveryEvidence.get(sessionId)
      if (staleEvidence !== undefined) {
        for (const evidenceTurn of staleEvidence.keys()) {
          if (evidenceTurn !== event.turn) staleEvidence.delete(evidenceTurn)
        }
        if (staleEvidence.size === 0) turnDeliveryEvidence.delete(sessionId)
      }
      const staleObserved = turnObservedUserMessages.get(sessionId)
      if (staleObserved !== undefined) {
        for (const observedTurn of staleObserved) {
          if (observedTurn !== event.turn) staleObserved.delete(observedTurn)
        }
        if (staleObserved.size === 0) turnObservedUserMessages.delete(sessionId)
      }
      const staleClaimed = claimedInboxEvidence.get(sessionId)
      if (staleClaimed !== undefined && Number.isInteger(event.turn)) {
        for (const claimedTurn of staleClaimed.keys()) {
          if (Number.isInteger(claimedTurn) && claimedTurn >= 0 && claimedTurn !== event.turn) {
            staleClaimed.delete(claimedTurn)
          }
        }
        const unnumbered = staleClaimed.get(-1)
        if (unnumbered !== undefined) {
          let current = staleClaimed.get(event.turn)
          if (current === undefined) staleClaimed.set(event.turn, current = new Set())
          for (const key of unnumbered) current.add(key)
          staleClaimed.delete(-1)
        }
        if (staleClaimed.size === 0) claimedInboxEvidence.delete(sessionId)
      }
      // Record active_turn only — NEVER mark inbox rows read before `user/message` commits!
      const active = activeClaims.get(sessionId)
      if (active && Number.isInteger(event.turn)) {
        if (active.pendingDispatchedTurnBind === true) {
          active.pendingDispatchedTurnBind = false
          recordTurnDeliveryEvidence(sessionId, event.turn, {
            idempotencyKey: active.deliveryKey,
            coordWorkId: active.workId,
            coordClaimToken: active.claimToken,
            coordDeliveryKey: active.deliveryKey,
          })
        }
        try {
          coordDb.recordActiveTurn(active.workId, event.turn, { claimToken: active.claimToken })
        } catch (error) {
          warnPersistenceError(rt, `recording active turn for ${active.workId}`, error, { disposed })
        }
      }
      return
    }

    if (event.type === 'turn/ended' || event.type === 'turn/yielded' || event.type === 'turn/failed' || event.type === 'turn/aborted') {
      clearPreStepAcceptedContinuations(sessionId)
      if (Number.isInteger(event.turn)) {
        const prev = latestObservedTurn.get(sessionId)
        if (prev === undefined || event.turn >= prev.turn) {
          latestObservedTurn.set(sessionId, { turn: event.turn, active: false })
        }
      }
      const fallbackYield = fallbackYieldedSessions.get(sessionId)
      if (fallbackYield !== undefined) {
        fallbackYieldedSessions.delete(sessionId)
        if (Number.isInteger(event.turn)) recentFallbackYieldTurns.set(sessionId, event.turn)
      }
      pendingFallbackNoteAcks.delete(sessionId)

      // Snapshot this turn's committed delivery evidence, then clear it: the turn is over, so
      // its evidence must never grant ownership or cancellation authority for LATER turns.
      // The snapshot still answers ownership questions ABOUT this turn below.
      const turnEvidence = turnDeliveryEvidence.get(sessionId)?.get(event.turn)
      const turnHadObservedUserMessage = Number.isInteger(event.turn)
        && turnObservedUserMessages.get(sessionId)?.has(event.turn) === true
      if (state) state.turnEvidence = turnEvidence
      clearTurnDeliveryEvidence(sessionId, event.turn, event.info?.coordDeliveryKey, { eventType: event.type })

      const initialActive = pruneStaleActiveClaim(sessionId, { turnEnded: true })
      let active = initialActive
      if (active) {
        const exact = exactTurnDeliveryEvidence(sessionId, event, active.deliveryKey, turnEvidence)
        // `info` is the message that OPENED this turn (never a steered/joined one): when it
        // names this exact coordDb work AND matches its claim generation (`coordClaimToken` /
        // `coordDeliveryKey`), the turn belongs to this claim. A delayed stale retry from an
        // earlier claim generation of the same work must never settle the replacement claim.
        const openedForWork = infoMatchesClaim(event.info, active)
        if (!exact && !openedForWork) {
          const turnCommittedAny = event.hadUserMessage === true
            || (turnEvidence !== undefined && turnEvidence.size > 0)
            || turnHadObservedUserMessage
          const deliveryStillParked = isDeliveryQueuedInLiveInbox(sessionId, active)
          const deliveryStillRunning = hasOpenTurnDeliveryEvidence(sessionId, active.deliveryKey)
            || hasOpenClaimedInboxEvidence(sessionId, active.deliveryKey)
          const liveAgentNow = serviceOf(ctx, 'agents')?.get?.(sessionId)
          const parkedWillNotRedrive = deliveryStillParked
            && (event.type === 'turn/aborted' || event.type === 'turn/failed' || liveAgentNow?.status !== 'running')
          let handedOffDeferredReconcile = false
          if (deferredReleaseSessions.has(sessionId)
            && !deliveryStillRunning
            && active.verifyingSend !== true
            && ((!deliveryStillParked && (active.reconcileOnUnrelatedTurnEnd !== undefined || turnCommittedAny))
              || parkedWillNotRedrive)) {
            enqueueDeferredEvictedClaim(sessionId, active, { parkedInLiveInbox: parkedWillNotRedrive, coordDb })
            releaseClaimRecord(sessionId, active, { deferFinalize: true })
            handedOffDeferredReconcile = true
          } else if (!deferredReleaseSessions.has(sessionId)
            && !deliveryStillRunning
            && !deliveryStillParked
            && active.verifyingSend !== true
            && active.reconcileOnUnrelatedTurnEnd !== undefined) {
            const abandonedWorkId = active.workId
            delete active.reconcileOnUnrelatedTurnEnd
            releaseClaimRecord(sessionId, active, { deferFinalize: true })
            handedOffDeferredReconcile = true
            queueMicrotask(() => {
              if (!disposed) void recoverStrandedRunningWorkAsync(abandonedWorkId, { kick: true }).catch(() => {})
            })
          } else if (!turnCommittedAny && !deliveryStillParked && !deliveryStillRunning && active.verifyingSend !== true) {
            // This turn never committed any user/message, carries zero exact delivery evidence,
            // and the active delivery is neither queued in the live inbox nor open on another
            // still-running turn: release the claim immediately so it cannot corrupt
            // `recordActiveTurn` or grant false cancellation authority over a newer unrelated turn.
            const willVerifyFailed = event.type === 'turn/failed' && event.verifiedDeliveryKey === undefined
            if (!willVerifyFailed && deferredReleaseSessions.has(sessionId)) {
              enqueueDeferredEvictedClaim(sessionId, active, { parkedInLiveInbox: false, coordDb })
            }
            releaseClaimRecord(sessionId, active, { deferFinalize: true })
          }
          if (!handedOffDeferredReconcile
            && event.type === 'turn/failed'
            && !turnCommittedAny
            && !deliveryStillParked
            && !deliveryStillRunning
            && active.verifyingSend !== true
            && event.verifiedDeliveryKey === undefined) {
            // A pre-commit failure carries no user/message evidence yet. Prove ownership from D2
            // before attributing it; an unrelated user turn on the same session must never settle this work.
            const activeSnapshot = active
            const verifyEntry = { promise: undefined, sessionId }
            pendingTurnVerifications.set(activeSnapshot.workId, verifyEntry)
            const verifyPromise = (async () => {
              let needsDeferredEviction = true
              let verifiedStatus
              try {
                let status
                try {
                  status = await queryDeliveryStatusCancellable(sessionId, { idempotencyKey: activeSnapshot.deliveryKey }, activationTimeoutMs())
                } catch (error) {
                  if (!disposed) rt.warn?.('ds-bot: delivery ownership check for work %s failed: %s', activeSnapshot.workId, error?.message ?? error)
                  return
                }
                verifiedStatus = status
                // The live claim was already released above: session claims are strictly 1:1, so the entry
                // can only still be `activeSnapshot` (legacy replay) or `undefined` (released). Anything
                // else means another work now owns this session and settlement must not proceed.
                const currentClaim = activeClaims.get(sessionId)
                if (disposed || (currentClaim !== activeSnapshot && currentClaim !== undefined)) {
                  needsDeferredEviction = false
                  return
                }
                let latestDb
                try {
                  latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
                } catch (error) {
                  if (isWriteLeaseLossError(error)) needsDeferredEviction = false
                  return
                }
                if (isStopped(latestDb)) {
                  needsDeferredEviction = false
                  return
                }
                let stillOwnsWork
                try {
                  stillOwnsWork = activeClaimOwnsWork(latestDb, activeSnapshot)
                } catch (error) {
                  if (!isSqliteBusyError(error)) needsDeferredEviction = false
                  return
                }
                if (!stillOwnsWork) {
                  needsDeferredEviction = false
                  releaseClaimRecord(sessionId, activeSnapshot, { deferFinalize: true })
                  return
                }
                const ownsTurn = status?.turn === event.turn && status?.status !== 'not_found' && status?.status !== 'queued'
                if (ownsTurn) {
                  try {
                    notifyTurnLifecycle({
                      ...event,
                      verifiedDeliveryKey: activeSnapshot.deliveryKey,
                      verifiedWorkId: activeSnapshot.workId,
                      verifiedThroughSeq: activeSnapshot.throughSeq,
                      verifiedConsumed: status?.consumed === true,
                      toolCount: event.toolCount ?? status.toolCalls ?? (status?.consumed === false ? 0 : undefined),
                    })
                  } catch (replayError) {
                    if (!isSqliteBusyError(replayError)) {
                      needsDeferredEviction = false
                      if (!disposed && !isWriteLeaseLossError(replayError)) {
                        warnPersistenceError(rt, `replaying verified failure for ${activeSnapshot.workId} on ${sessionId}`, replayError, { disposed })
                      }
                    }
                    return
                  }
                  try {
                    const afterWork = latestDb.getWork(activeSnapshot.workId)
                    if (!afterWork
                      || afterWork.status !== 'running'
                      || afterWork.claimToken !== activeSnapshot.claimToken
                      || afterWork.activeDeliveryKey !== activeSnapshot.deliveryKey) {
                      needsDeferredEviction = false
                    }
                  } catch (error) {
                    if (!isSqliteBusyError(error)) needsDeferredEviction = false
                  }
                } else if (!BLOCKING_CODES.has(event.failure?.code)) {
                  scheduleRetryIfReady()
                }
                // D2 `not_found` is absence of evidence, not proof that this failed turn carried the work.
              } finally {
                if (pendingTurnVerifications.get(activeSnapshot.workId) === verifyEntry) {
                  pendingTurnVerifications.delete(activeSnapshot.workId)
                }
                if (!disposed && deferredReleaseSessions.has(sessionId)) {
                  const claimNow = activeClaims.get(sessionId)
                  if (needsDeferredEviction && (claimNow === undefined || claimNow === activeSnapshot)) {
                    enqueueDeferredEvictedClaim(sessionId, activeSnapshot, {
                      deliveryStatus: verifiedStatus ?? { status: 'queued' },
                      parkedInLiveInbox: isDeliveryQueuedInLiveInbox(sessionId, activeSnapshot),
                    })
                  }
                  maybeFinalizeDeferredSessionRelease(sessionId, { endedTurn: event.turn, deferPostTurnCleanup: true })
                }
              }
            })()
            verifyEntry.promise = verifyPromise
            return
          }
          // Never infer ownership merely from an active claim on the same session,
          // but keep ready/deferred works driven once an unrelated turn completes (#2694).
          if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
            scheduleRetryIfReady()
          }
          return
        }
        if (event.info !== undefined && event.info.coordWorkId !== undefined) {
          if (!infoMatchesClaim(event.info, active)) {
            // An unrelated coordDb work's turn (or a stale claim generation of the same work)
            // ended on this session: do not settle `active`.
            active = undefined
          }
        } else if (!exact && event.verifiedDeliveryKey === undefined) {
          // The turn was opened by a user message or a direct non-coordDb relay (`info`
          // undefined / without coordWorkId) and this delivery was not provably its input:
          // it never carries this work's answer.
          if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
            scheduleRetryIfReady()
          }
          return
        } else if (event.isUserTurn === true && event.verifiedDeliveryKey === undefined) {
          // A user-opened turn. The work's delivery may have been steered in mid-turn and
          // even committed (`exact`), but this turn's answer belongs to the user's message:
          // the joined request is re-asked in a turn of its own (`turns.js` deferred
          // handback), and only that dedicated turn may settle the work. The live claim
          // deliberately survives so the session stays claimed until then.
          if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
            scheduleRetryIfReady()
          }
          return
        }
      }
      if (!active) {
        const infoWorkId = event.info?.coordWorkId !== undefined
          ? (rt.workOf?.(event.info) ?? event.info.coordWorkId)
          : (typeof event.verifiedWorkId === 'string' ? event.verifiedWorkId : undefined)
        const dbWork = infoWorkId !== undefined ? coordDb.getWork(infoWorkId) : undefined
        // D2-verified ownership re-entry (`verifiedWorkId`) is proof by construction, so it
        // bypasses the heuristic kind/origin exclusions (including `foreground` works) that
        // only guard weakly-inferred works.
        const verified = typeof event.verifiedWorkId === 'string' && event.verifiedWorkId === infoWorkId
        const rejectedLiveClaim = initialActive !== undefined && dbWork !== undefined && initialActive.workId === dbWork.workId
        // Allowlist restart-hydration fallback: when `event.info` carries claim evidence,
        // it may settle `dbWork` ONLY if it matches the currently running claim OR (for
        // non-retried original turns) matches the exact `meta.requeuedClaim` allowlisted by
        // startup recovery. Manual pause/resume revokes `requeuedClaim`, so pre-pause turns
        // and stale retries can never force-settle a `queued` work across any number of cycles.
        const hasClaimEvidenceOnInfo = (typeof event.info?.coordClaimToken === 'string' && event.info.coordClaimToken !== '')
          || (typeof event.info?.coordDeliveryKey === 'string' && event.info.coordDeliveryKey !== '')
        const matchesRunningClaim = dbWork?.status === 'running'
          && (typeof event.info?.coordClaimToken !== 'string' || event.info.coordClaimToken === '' || dbWork.claimToken === event.info.coordClaimToken)
          && (typeof event.info?.coordDeliveryKey !== 'string' || event.info.coordDeliveryKey === '' || dbWork.activeDeliveryKey === event.info.coordDeliveryKey)
        const requeuedClaim = dbWork?.meta?.requeuedClaim && typeof dbWork.meta.requeuedClaim === 'object'
          ? dbWork.meta.requeuedClaim
          : undefined
        const matchesRequeuedClaim = event.info?.retried !== true
          && dbWork?.status === 'queued'
          && requeuedClaim !== undefined
          && (typeof event.info?.coordClaimToken !== 'string' || event.info.coordClaimToken === '' || requeuedClaim.claimToken === event.info.coordClaimToken)
          && (typeof event.info?.coordDeliveryKey !== 'string' || event.info.coordDeliveryKey === '' || requeuedClaim.deliveryKey === event.info.coordDeliveryKey)
        const infoMatchesDbWork = dbWork !== undefined
          && infoMatchesClaim(event.info, { workId: dbWork.workId, claimToken: dbWork.claimToken, deliveryKey: dbWork.activeDeliveryKey })
          && (!hasClaimEvidenceOnInfo || matchesRunningClaim || matchesRequeuedClaim)
        if (dbWork
          && !rejectedLiveClaim
          && (verified || (dbWork.kind !== 'foreground' && dbWork.kind !== 'room_work' && !(dbWork.kind === 'task' && dbWork.originKind !== 'bot')))
          && !['done', 'failed', 'stopped', 'paused', 'needs_verification'].includes(dbWork.status)
          && (exactTurnDeliveryEvidence(sessionId, event, dbWork.activeDeliveryKey, turnEvidence)
            || infoMatchesDbWork)) {
          // Turn carrying the work's input completed after a restart/reload before
          // `activeClaims` was hydrated. `info` naming this exact work is proof on its own:
          // it is the message that opened the turn, and the work may have been requeued in
          // the meantime (clearing its durable key) by a sweep that falsely found no delivery.
          const infoExactSeq = Number.isInteger(event.info?.coordExactSeq) && !Number.isInteger(event.info?.coordThroughSeq)
            ? event.info.coordExactSeq
            : null
          const resolvedClaimedRevision = matchesRequeuedClaim && Number.isInteger(requeuedClaim?.claimedRevision)
            ? requeuedClaim.claimedRevision
            : (dbWork.claimedRevision ?? dbWork.revision)
          const resolvedClaimedInboxSeq = infoExactSeq !== null
            ? (dbWork.lastConsumedSeq ?? 0)
            : (matchesRequeuedClaim && Number.isInteger(requeuedClaim?.claimedInboxSeq)
                ? requeuedClaim.claimedInboxSeq
                : (dbWork.claimedInboxSeq ?? dbWork.lastDeliveredSeq ?? 0))
          active = {
            workId: dbWork.workId,
            claimToken: dbWork.claimToken,
            claimedRevision: resolvedClaimedRevision,
            claimedInboxSeq: resolvedClaimedInboxSeq,
            deliveryKey: dbWork.activeDeliveryKey,
            throughSeq: infoExactSeq !== null ? 0 : (event.verifiedThroughSeq ?? event.info?.coordThroughSeq ?? resolvedClaimedInboxSeq),
            exactSeq: infoExactSeq,
            logicalAddress: dbWork.logicalAddress,
            forceSettle: true,
            forceSettleStatus: dbWork.status,
            forceSettlePauseCount: Number.isInteger(dbWork.meta?.pauseCount) ? dbWork.meta.pauseCount : 0,
            ...(matchesRequeuedClaim && requeuedClaim !== undefined
              ? {
                  requeuedClaimSnapshot: {
                    claimToken: requeuedClaim.claimToken,
                    deliveryKey: requeuedClaim.deliveryKey,
                    claimedRevision: resolvedClaimedRevision,
                    claimedInboxSeq: resolvedClaimedInboxSeq,
                  },
                }
              : {}),
          }
        }
      }
      if (!active) {
        // Late reply for an abandoned coordDb work whose active claim was already cleared:
        // deliver `[Late answer: ...]` back to the caller via `answerSender` if it finished cleanly.
        const infoWorkId = event.type === 'turn/ended' && event.info?.coordWorkId !== undefined
          ? rt.workOf?.(event.info)
          : undefined
        if (infoWorkId !== undefined && rt.closedWorkOf?.(infoWorkId)?.status === 'abandoned') {
          const asker = rt.workAsker?.(infoWorkId)
          const senderName = rt.botOf?.(rt.selfOf?.(sessionId))?.name ?? 'The other Bot'
          const replyBody = rt.answerText?.(infoWorkId, event.text ?? '', senderName) ?? (event.text ?? '')
          if (asker?.senderSessionId !== undefined && replyBody !== '') {
            if (replyBody.length > MESSAGE_INLINE_MAX && typeof rt.attachLong === 'function') {
              void rt.attachLong(replyBody, `Answer from ${senderName}.txt`)
                .then(long => answerSender(rt, sessionId, asker, replyBody, long))
                .catch(error => rt.warn?.('ds-bot: late answer from %s not sent: %s', senderName, error))
            } else {
              answerSender(rt, sessionId, asker, replyBody)
            }
          }
        }
        // Any non-coordDb turn (e.g. a user turn) ending frees the session for queued works.
        if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
          const ownBotId = rt.chatOwners?.get?.(sessionId)
          const recoverForeground = () => {
            if (disposed || rt.readOnly?.() !== undefined) return false
            if (ownBotId !== undefined && !rt.taskOwners?.has?.(sessionId)) {
              try {
                const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
                const fg = !isStopped(latestDb) ? latestDb.getForegroundWork?.(ownBotId) : undefined
                if (fg !== undefined && (fg.status === 'running' || fg.status === 'stopping')) {
                  const hasActiveKey = typeof fg.activeDeliveryKey === 'string' && fg.activeDeliveryKey !== ''
                  const hasActiveTurn = Number.isInteger(fg.activeTurn)
                  if (!hasActiveKey && !hasActiveTurn) {
                    const rec = recoverStrandedForegroundWork(fg.workId, { reason: 'user_turn_end', allowStopping: fg.status === 'stopping' })
                    return rec?.action === 'requeue'
                  }
                  void recoverStrandedRunningWorkAsync(fg.workId, {
                    reason: 'user_turn_end',
                    kick: true,
                    allowStopping: fg.status === 'stopping',
                  }).catch(() => {})
                }
              } catch (error) {
                if (!isWriteLeaseLossError(error)) {
                  warnPersistenceError(rt, `recovering stranded foreground for ${ownBotId} after user turn`, error, { disposed })
                }
              }
            }
            return false
          }
          queueMicrotask(() => {
            const liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
            if (liveAgent?.status === 'running' && typeof liveAgent.whenIdle === 'function') {
              kickSchedulerSafe()
              void Promise.resolve(liveAgent.whenIdle()).catch(() => {}).then(() => {
                if (recoverForeground()) kickSchedulerSafe()
              })
              return
            }
            recoverForeground()
            kickSchedulerSafe()
          })
        }
        return
      }
      if (state) state.releasedActiveClaim = active
      clearTurnDeliveryEvidence(sessionId, event.turn, active.deliveryKey, { eventType: event.type })
      activeClaims.delete(sessionId)
      if (activeWorkClaims.get(active.workId) === sessionId) activeWorkClaims.delete(active.workId)
      if (!deferredReleaseSessions.has(sessionId)) retryHeldAdoptions(sessionId)
      scanPendingDirectContinuationsSafe()

      const work = coordDb.getWork(active.workId)
      if (!work) return
      if (event.type === 'turn/aborted' && event.cancelCause === 'disposed') {
        return
      }
      // If a running work was paused/held while its DSH turn was in flight, releasing the
      // session claim above is all that is needed; do not overwrite the pause state.
      if (work.status === 'paused' || work.status === 'needs_verification') {
        queueMicrotask(() => kickSchedulerSafe())
        return
      }
      // Restart/reload recovery actives (`forceSettle`) carry the work's own durable snapshot,
      // not a live claim: the durable row may already have been requeued (claim token and
      // delivery key cleared) by a sweep that found no delivery evidence. The turn still
      // provably carried this work's input, so the settlement must not be dropped —
      // only the terminal check matters. Live-claim actives keep the strict gate.
      if (!active.forceSettle && !activeClaimOwnsWork(coordDb, active, work)) {
        if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
          queueMicrotask(() => kickSchedulerSafe())
        }
        return
      }
      const isYielded = event.type === 'turn/yielded' || fallbackYield !== undefined || event.reasonKind === 'yielded'
      const deliveryCommitted = event.hadUserMessage === true
        || event.verifiedConsumed === true
        || sourceClaimsDeliveryKey(event.info, active.deliveryKey)
        || sourceClaimsDeliveryKey(event.source, active.deliveryKey)
        || turnEvidence?.has(active.deliveryKey) === true
        || infoMatchesClaim(event.info, active)
      if (event.type === 'turn/ended' || event.type === 'turn/yielded') resetTransientRetryCount(coordDb, active.workId)

      const buildResultMeta = (outcome, bodyText, failure, long, targetWork = work) => (
        buildTerminalResultMeta(coordDb, targetWork, outcome, bodyText, failure, long)
      )

      let blockedBotId
      const wokenAfterFailure = []
      const activeAuth = claimAuthFor(active)
      if (isYielded || work.kind === 'foreground') {
        if (work.kind === 'foreground' && event.type === 'turn/failed' && !deliveryCommitted) {
          // Pre-commit foreground failure: never ack the unconsumed result batch.
          // Transient failures enter bounded retry backoff; permanent or exhausted failures
          // hold in `needs_verification` so unread results stay redeliverable without tight-looping.
          const failure = event.failure ?? { code: 'turn/failed', message: 'Turn failed' }
          const transient = isTransientTurnFailure(failure)
          const retryCount = transientRetryCountOf(work) + 1
          const toolCalls = Number.isFinite(event.toolCount) ? Math.max(0, Math.trunc(event.toolCount)) : undefined
          let transientHandled = false
          if (transient && retryCount < TRANSIENT_RETRY_MAX_ATTEMPTS && toolCalls === 0) {
            transientHandled = pauseForTransientRetry(coordDb, work, active, failure, false, retryCount)
          }
          if (!transientHandled && activeAuth) {
            const exhausted = transient && retryCount >= TRANSIENT_RETRY_MAX_ATTEMPTS
            coordDb.yieldWork({
              workId: active.workId,
              ...activeAuth,
              nextStatus: 'needs_verification',
              expectedRevision: active.claimedRevision,
              expectedInboxSeq: active.claimedInboxSeq,
              pauseReason: exhausted
                ? 'transient_failure_exhausted'
                : (transient && toolCalls !== 0 ? 'transient_failure_after_tool_execution' : 'pre_commit_delivery_failed'),
              pauseDetail: {
                failure,
                toolCalls: toolCalls ?? null,
                inputCommitted: false,
                deliveryKey: active.deliveryKey,
                message: 'Foreground delivery failed before input committed; unread results were preserved for retry',
              },
            })
          }
        } else if (activeAuth) {
          if (deliveryCommitted) ackExactDeliveryIfNeeded(coordDb, active, event.turn)
          const yieldHasDispatched = work.kind !== 'foreground' && rt.hasDispatchedSessions?.(sessionId, active.workId) === true
          coordDb.yieldWork({
            workId: active.workId,
            ...activeAuth,
            ...(yieldHasDispatched ? { nextStatus: 'waiting' } : {}),
            expectedRevision: active.claimedRevision,
            expectedInboxSeq: deliveryCommitted ? active.claimedInboxSeq : (work.lastConsumedSeq ?? 0),
            ...(deliveryCommitted && deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deliveryAckThroughSeq(active) } : {}),
          })
        }
        if (event.type === 'turn/failed' && BLOCKING_CODES.has(event.failure?.code) && work.botId) {
          blockedBotId = work.botId
        }
      } else if (event.type === 'turn/failed') {
        const failure = event.failure ?? { code: 'turn/failed', message: 'Turn failed' }
        const transient = isTransientTurnFailure(failure)
        const retryCount = transientRetryCountOf(work) + 1
        const toolCalls = Number.isFinite(event.toolCount) ? Math.max(0, Math.trunc(event.toolCount)) : undefined
        let transientHandled = false
        if (transient) {
          if (toolCalls !== 0) {
            // A transient failure after a tool call has an unknown side-effect boundary. Never
            // blindly re-enter or fall through to conflict-requeuing failure settlement, even
            // after earlier zero-tool retries: always pause for explicit verification instead.
            if (activeAuth) {
              if (deliveryCommitted) ackExactDeliveryIfNeeded(coordDb, active, event.turn)
              const yielded = coordDb.yieldWork({
                workId: active.workId,
                ...activeAuth,
                nextStatus: 'needs_verification',
                expectedRevision: active.claimedRevision,
                expectedInboxSeq: active.claimedInboxSeq,
                ...(deliveryCommitted && deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deliveryAckThroughSeq(active) } : {}),
                pauseReason: 'transient_failure_after_tool_execution',
                pauseDetail: {
                  failure,
                  toolCalls: toolCalls ?? null,
                  toolNames: Array.isArray(event.toolNames) ? event.toolNames.slice(0, 20) : [],
                  evidence: toolCalls === undefined ? 'unavailable' : 'turn_tool_calls',
                  inputCommitted: deliveryCommitted,
                  deliveryKey: active.deliveryKey,
                  message: 'Transient failure happened after tool execution (or tool evidence is unavailable); verify before resuming so side effects are not duplicated',
                },
              })
              transientHandled = yielded.yielded === true || yielded.requeued === true
            }
          } else if (retryCount < TRANSIENT_RETRY_MAX_ATTEMPTS) {
            const openWaits = coordDb.listWaits({ workId: active.workId, status: 'open' })
            const hasDurableWake = openWaits.some(wait => wait.required === true || wait.kind === 'approval' || wait.kind === 'subagent')
              || rt.hasDispatchedSessions?.(sessionId, active.workId) === true
            if (hasDurableWake) {
              if (activeAuth) {
                if (deliveryCommitted) ackExactDeliveryIfNeeded(coordDb, active, event.turn)
                const yielded = coordDb.yieldWork({
                  workId: active.workId,
                  ...activeAuth,
                  nextStatus: 'waiting',
                  expectedRevision: active.claimedRevision,
                  expectedInboxSeq: active.claimedInboxSeq,
                  ...(deliveryCommitted && deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deliveryAckThroughSeq(active) } : {}),
                })
                // A revision/new revise inbox legitimately requeues the work; that is a handled
                // outcome, not a failure to force-settle.
                transientHandled = yielded.yielded === true || yielded.requeued === true
              }
            } else {
              transientHandled = pauseForTransientRetry(coordDb, work, active, failure, deliveryCommitted, retryCount)
            }
          }
        }
        const exhausted = transient && !transientHandled && retryCount >= TRANSIENT_RETRY_MAX_ATTEMPTS
        const effectiveFailure = exhausted
          ? {
              ...failure,
              code: 'TRANSIENT_RETRY_EXHAUSTED',
              message: `Transient failure persisted after ${retryCount} attempts (${failure.code}${failure.message ? `: ${failure.message}` : ''})`,
              transientCode: failure.code,
            }
          : failure
        let res = { settled: false }
        const failureSettleAuth = active.requeuedClaimSnapshot !== undefined
          ? {
              requeuedClaim: active.requeuedClaimSnapshot,
              expectedRevision: active.requeuedClaimSnapshot.claimedRevision,
              expectedInboxSeq: active.requeuedClaimSnapshot.claimedInboxSeq,
            }
          : (active.forceSettle && typeof active.claimToken === 'string' && active.claimToken !== ''
              ? {
                  claimToken: active.claimToken,
                  expectedRevision: active.claimedRevision,
                  expectedInboxSeq: active.claimedInboxSeq,
                  respectConflictOnFailure: true,
                }
              : { force: true })
        if (!transientHandled) {
          res = coordDb.settleWork({
            workId: active.workId,
            outcome: 'failed',
            ...failureSettleAuth,
            error: effectiveFailure,
            resultMeta: buildResultMeta('failed', event.text, effectiveFailure),
          })
        }
        if (res.settled) {
          emitWorkSettled({ outcome: 'failed', ...res })
          wokenAfterFailure.push(...(res.wokenParents ?? []), ...(res.wokenAskers ?? []))
        }
        // When a blocking provider/quota error hits a Bot (e.g. LOCAL_AGENT_QUOTA, AUTH),
        // fail its other queued non-foreground works cleanly instead of dispatching them into
        // the blocked agent and draining waiting user messages.
        if (BLOCKING_CODES.has(failure?.code) && work.botId && !res.conflict) {
          blockedBotId = work.botId
          for (const queued of coordDb.listWorks({ botId: work.botId, statuses: ['queued'], limit: 200 })) {
            if (queued.kind === 'foreground' || queued.workId === active.workId) continue
            const qRes = coordDb.settleWork({
              workId: queued.workId,
              outcome: 'failed',
              force: true,
              error: failure,
              resultMeta: buildResultMeta('failed', '', failure, undefined, queued),
            })
            if (qRes.settled) {
              emitWorkSettled({ outcome: 'failed', ...qRes })
              wokenAfterFailure.push(...(qRes.wokenParents ?? []), ...(qRes.wokenAskers ?? []))
            }
          }
        }
      } else if (event.type === 'turn/aborted') {
        const abortSettleAuth = active.requeuedClaimSnapshot !== undefined
          ? {
              requeuedClaim: active.requeuedClaimSnapshot,
              expectedRevision: active.requeuedClaimSnapshot.claimedRevision,
              expectedInboxSeq: active.requeuedClaimSnapshot.claimedInboxSeq,
            }
          : (active.forceSettle && typeof active.claimToken === 'string' && active.claimToken !== ''
              ? {
                  claimToken: active.claimToken,
                  expectedRevision: active.claimedRevision,
                  expectedInboxSeq: active.claimedInboxSeq,
                  respectConflictOnFailure: true,
                }
              : { force: true })
        const res = coordDb.settleWork({
          workId: active.workId,
          outcome: 'stopped',
          ...abortSettleAuth,
          error: { code: 'turn/aborted', message: event.reason ?? 'Turn aborted' },
          resultMeta: buildResultMeta('stopped', event.text),
        })
        if (res.settled) emitWorkSettled({ outcome: 'stopped', ...res })
      } else {
        const openReqWaits = coordDb.listWaits({ workId: active.workId, status: 'open' }).filter(w => w.required)
        const hasRunningJobs = (rt.runningJobs?.(sessionId)?.length ?? 0) > 0
        const hasPendingApproval = rt.waitsForApproval?.(sessionId) === true
        const hasActiveSubagents = rt.hasSubagents?.(sessionId) === true
        let hasActiveDispatchedSessions = rt.hasDispatchedSessions?.(undefined, active.workId) === true
          || (Array.isArray(work.meta?.dispatchedSessions) && work.meta.dispatchedSessions.length > 0)
        // If durable SQLite meta lists dispatchedSessions that are not yet hydrated in memory
        // (e.g. after a restart/hot-reload or part rollover), rehydrate on demand so live
        // timers/expiration/child tracking are active before deciding yield vs settlement.
        if (hasActiveDispatchedSessions
          && (rt.dispatchedSessionsForWork?.(sessionId, active.workId)?.length ?? 0) === 0
          && (rt.dispatchedSessionsForWork?.(work.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined, active.workId)?.length ?? 0) === 0) {
          rt.hydrateDispatchedSessions?.()
          hasActiveDispatchedSessions = rt.hasDispatchedSessions?.(undefined, active.workId) === true
        }
        if (openReqWaits.length > 0 || hasRunningJobs || hasPendingApproval || hasActiveSubagents || hasActiveDispatchedSessions) {
          if (activeAuth) {
            ackExactDeliveryIfNeeded(coordDb, active, event.turn)
            coordDb.yieldWork({
              workId: active.workId,
              ...activeAuth,
              nextStatus: 'waiting',
              expectedRevision: active.claimedRevision,
              expectedInboxSeq: active.claimedInboxSeq,
              ...(deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deliveryAckThroughSeq(active) } : {}),
            })
          }
        } else {
          const senderName = rt.botOf?.(work.botId)?.name ?? 'The other Bot'
          const fullText = rt.answerText?.(active.workId, event.text ?? '', senderName) ?? (event.text ?? '')
          const parentWork = work.parentWorkId ? coordDb.getWork(work.parentWorkId) : undefined
          const needsResultFile = parentWork !== undefined && parentWork.kind !== 'foreground'
          const origLength = fullText.length > TEXT_KEPT ? fullText.length : undefined
          const finalizeDone = (long, stagedResultRef, stagedResultGen) => {
            if (isStopped(rt.coordDb)) {
              if (stagedResultRef !== undefined) void rt.discardStagedResultFile?.(active.workId, stagedResultRef)
              return
            }
            const forceSettleSnapshotValid = () => {
              const latest = rt.coordDb.getWork(active.workId)
              if (!latest || ['done', 'failed', 'stopped', 'paused', 'needs_verification'].includes(latest.status)) return false
              const latestPauseCount = Number.isInteger(latest.meta?.pauseCount) ? latest.meta.pauseCount : 0
              if (latest.status !== active.forceSettleStatus
                || latest.claimToken !== active.claimToken
                || latest.activeDeliveryKey !== active.deliveryKey
                || latestPauseCount !== active.forceSettlePauseCount) {
                return false
              }
              if (active.requeuedClaimSnapshot !== undefined) {
                const liveRequeued = latest.meta?.requeuedClaim
                if (liveRequeued?.claimToken !== active.requeuedClaimSnapshot.claimToken
                  || liveRequeued?.deliveryKey !== active.requeuedClaimSnapshot.deliveryKey) {
                  return false
                }
              }
              return true
            }
            const settleAuth = active.requeuedClaimSnapshot !== undefined
              ? {
                  requeuedClaim: active.requeuedClaimSnapshot,
                  expectedRevision: active.requeuedClaimSnapshot.claimedRevision,
                  expectedInboxSeq: active.requeuedClaimSnapshot.claimedInboxSeq,
                }
              : (typeof active.claimToken === 'string' && active.claimToken !== ''
                  ? {
                      claimToken: active.claimToken,
                      expectedRevision: active.claimedRevision,
                      expectedInboxSeq: active.claimedInboxSeq,
                    }
                  : { force: true })
            let effectiveResultRef = stagedResultRef
            let effectiveResultGen = stagedResultGen
            let res
            try {
              res = rt.coordDb.transaction(() => {
                if (active.forceSettle ? !forceSettleSnapshotValid() : !activeClaimOwnsWork(rt.coordDb, active)) {
                  return { settled: false }
                }
                if (stagedResultRef !== undefined && typeof rt.ensureStagedResultFile === 'function') {
                  const ensured = rt.ensureStagedResultFile(active.workId, stagedResultRef, fullText, { expectedGen: stagedResultGen })
                  if (ensured !== undefined) {
                    effectiveResultRef = ensured.ref
                    effectiveResultGen = ensured.gen
                  } else {
                    effectiveResultRef = undefined
                    effectiveResultGen = undefined
                    stagedResultRef = undefined
                    stagedResultGen = undefined
                  }
                }
                ackExactDeliveryIfNeeded(rt.coordDb, active, event.turn)
                const settled = rt.coordDb.settleWork({
                  workId: active.workId,
                  outcome: 'done',
                  ...settleAuth,
                  ...(deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deliveryAckThroughSeq(active) } : {}),
                  summary: headOf(fullText, TEXT_KEPT),
                  ...(effectiveResultRef !== undefined ? { resultRef: effectiveResultRef } : {}),
                  resultMeta: {
                    ...buildResultMeta('done', fullText, undefined, long),
                    ...(origLength !== undefined ? { resultLength: origLength } : {}),
                  },
                })
                if (settled.settled && origLength !== undefined) {
                  try {
                    rt.coordDb.updateApiMeta?.(active.workId, { resultLength: origLength })
                  } catch (error) {
                    warnPersistenceError(rt, `updating apiMeta resultLength for ${active.workId}`, error, { disposed })
                  }
                }
                return settled
              })
            } catch (error) {
              if (stagedResultRef !== undefined) void rt.discardStagedResultFile?.(active.workId, stagedResultRef)
              if (isStopped(rt.coordDb) || isWriteLeaseLossError(error)) return
              throw error
            }
            if (res.settled) {
              if (effectiveResultRef !== undefined || needsStageResult) {
                rt.commitStagedResultFile?.(active.workId, effectiveResultRef, fullText, { expectedGen: effectiveResultGen })
              }
              emitWorkSettled({ outcome: 'done', ...res })
            } else if (stagedResultRef !== undefined) {
              void rt.discardStagedResultFile?.(active.workId, stagedResultRef)
            }
            queueMicrotask(() => kickSchedulerSafe())
          }
          const needsAttachLong = fullText.length > MESSAGE_INLINE_MAX && typeof rt.attachLong === 'function'
          const needsStageResult = needsResultFile
            && fullText.length > TEXT_KEPT
            && (typeof rt.keepResultAsync === 'function' || typeof rt.keepResultFile === 'function')
          if (needsAttachLong || needsStageResult) {
            retainPendingAttach(active.workId)
            let released = false
            const releaseOnce = () => {
              if (released) return
              released = true
              releasePendingAttach(active.workId)
            }
            let stagedResultGen
            void Promise.all([
              needsAttachLong
                ? rt.attachLong(fullText, `Answer from ${senderName}.txt`).catch((error) => {
                    rt.warn?.('ds-bot: attaching long answer for %s failed: %s', active.workId, error?.message ?? error)
                    return undefined
                  })
                : undefined,
              needsStageResult
                ? (typeof rt.keepResultAsync === 'function'
                    ? rt.keepResultAsync(active.workId, fullText, {
                        stage: true,
                        onStaged: (gen) => { stagedResultGen = gen },
                      })
                    : Promise.resolve().then(() => rt.keepResultFile(active.workId, fullText))
                  ).catch((error) => {
                    rt.warn?.('ds-bot: staging result file for %s failed: %s', active.workId, error?.message ?? error)
                    return undefined
                  })
                : undefined,
            ]).then(([long, stagedResultRef]) => {
              releaseOnce()
              finalizeDone(long, stagedResultRef, stagedResultGen)
            }).catch((error) => {
              releaseOnce()
              rt.warn?.('ds-bot: settling long answer for %s failed: %s', active.workId, error?.message ?? error)
            })
            return
          }
          finalizeDone(undefined, undefined)
          return
        }
      }

      if (blockedBotId !== undefined) {
        const distinctTargets = [...new Set(wokenAfterFailure)]
        if (distinctTargets.length > 0) {
          queueMicrotask(() => {
            for (const targetWorkId of distinctTargets) {
              try {
                const target = coordDb.getWork(targetWorkId)
                if (target && target.botId !== blockedBotId) {
                  kickSchedulerSafe({ workId: targetWorkId })
                }
              } catch (error) {
                warnPersistenceError(rt, `checking woken target ${targetWorkId} after failure`, error, { disposed })
                if (isSqliteBusyError(error)) {
                  scheduleRetryIfReady({ madeProgress: false, forceRetry: true })
                  break
                }
              }
            }
          })
        }
        return
      }

      queueMicrotask(() => kickSchedulerSafe())
    }
  }

  // `adopt_live` for a confirmed live running turn (D2 reports `running` + `consumed: true`):
  // the input provably committed on a turn that is STILL running, but this process has no
  // memory of the commit (`turnDeliveryEvidence` is process-local). Re-seed the open-turn
  // delivery evidence for the adopted work so `abortWorkExecution` regains cancellation
  // authority over exactly that turn. The seeded evidence is invalidated automatically when
  // the turn's terminal lifecycle event arrives or a new `turn/start` opens on the session.
  const seedAdoptedLiveTurnEvidence = (sessionId, deliveryKey, deliveryStatus, fallbackTurn) => {
    if (deliveryStatus?.status !== 'running' || deliveryStatus?.consumed !== true) return
    if (typeof deliveryKey !== 'string' || deliveryKey === '') return
    const turn = Number.isInteger(deliveryStatus.turn) ? deliveryStatus.turn : fallbackTurn
    if (!Number.isInteger(turn)) return
    // Guard against async D2 staleness: if a newer turn has already started on this
    // session (or this turn already ended) while the D2 query was in flight, never
    // re-seed stale evidence that could cancel the newer turn.
    const latest = latestObservedTurn.get(sessionId)
    if (latest !== undefined && (latest.turn !== turn || !latest.active)) return
    const liveEntry = rt.live?.get?.(sessionId)
    if (Number.isInteger(liveEntry?.turn) && liveEntry.turn >= 0 && liveEntry.turn !== turn) return
    recordTurnDeliveryEvidence(sessionId, turn, { idempotencyKey: deliveryKey })
    if (liveEntry !== undefined && liveEntry.turn === -1) liveEntry.turn = turn
  }

  function claimFromWork(work) {
    const activeDelivery = work.meta?.activeDelivery && typeof work.meta.activeDelivery === 'object'
      && work.meta.activeDelivery.idempotencyKey === work.activeDeliveryKey
      ? work.meta.activeDelivery
      : undefined
    const activeContinuation = work.meta?.activeDirectContinuation && typeof work.meta.activeDirectContinuation === 'object'
      && work.meta.activeDirectContinuation.idempotencyKey === work.activeDeliveryKey
      && work.meta.activeDirectContinuation.claimToken === work.claimToken
      ? work.meta.activeDirectContinuation
      : undefined
    const nonConsumingDelivery = activeDelivery?.consumesInbox === false
    const exactSeq = nonConsumingDelivery ? null : (Number.isInteger(activeDelivery?.exactSeq) ? activeDelivery.exactSeq : null)
    return {
      workId: work.workId,
      claimToken: work.claimToken,
      claimedRevision: work.claimedRevision ?? work.revision,
      claimedInboxSeq: exactSeq !== null ? (work.lastConsumedSeq ?? 0) : (work.claimedInboxSeq ?? work.lastDeliveredSeq ?? 0),
      deliveryKey: work.activeDeliveryKey,
      ...(typeof activeContinuation?.continuationToken === 'string' && activeContinuation.continuationToken !== ''
        ? { continuationToken: activeContinuation.continuationToken }
        : {}),
      throughSeq: nonConsumingDelivery || exactSeq !== null
        ? 0
        : (Number.isInteger(activeDelivery?.throughSeq) ? activeDelivery.throughSeq : (work.lastDeliveredSeq ?? work.claimedInboxSeq ?? 0)),
      exactSeq,
      ...(activeDelivery?.consumesInbox !== undefined ? { consumesInbox: activeDelivery.consumesInbox === true } : {}),
      logicalAddress: work.logicalAddress,
    }
  }

  // Re-attaches an active claim after restart/reload (`adopt_live`) and wakes parked B2a
  // queued deliveries (`status: 'queued'`) in DSH without duplicating inbox entries.
  const adoptionChains = new Map()
  function adoptActiveDelivery(work, sessionId, deliveryStatus) {
    if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve({ adopted: false, woken: false })
    const sessionGuard = acquireSessionGeneration(sessionId)
    const previous = adoptionChains.get(sessionId)
    const run = previous === undefined
      ? adoptActiveDeliveryInner(work, sessionId, deliveryStatus, sessionGuard)
      : previous.then(() => adoptActiveDeliveryInner(work, sessionId, deliveryStatus, sessionGuard))
    const tracked = run.then(
      () => { sessionGuard.release() },
      () => { sessionGuard.release() },
    )
    adoptionChains.set(sessionId, tracked)
    void tracked.then(() => {
      if (adoptionChains.get(sessionId) === tracked) adoptionChains.delete(sessionId)
    })
    return run
  }

  async function adoptActiveDeliveryInner(work, sessionId, deliveryStatus, sessionGuard) {
    if (!work || typeof sessionId !== 'string' || sessionId === '' || !sessionGuard.isValid()) return { adopted: false, woken: false }
    let coordDb
    try {
      coordDb = rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { adopted: false, woken: false }
      throw error
    }
    const dispatchLease = rt.teamWriteLease?.()
    if (!sessionGuard.isValid() || !hasDispatchLease(coordDb, dispatchLease)) return { adopted: false, woken: false }

    const key = work.activeDeliveryKey
    const snapshotStillMatches = () => {
      if (pendingAttachWorks.has(work.workId)) return false
      const current = coordDb.getWork(work.workId)
      if (current === undefined
        || current.status !== 'running'
        || current.claimToken !== work.claimToken
        || current.activeDeliveryKey !== key) {
        return false
      }
      if (typeof current.sessionId === 'string' && current.sessionId !== '' && current.sessionId !== sessionId) {
        return false
      }
      if (!current.sessionId && current.logicalAddress) {
        const resolvedSid = rt.resolveLogicalSession?.(current.logicalAddress)
        if (typeof resolvedSid === 'string' && resolvedSid !== '' && resolvedSid !== sessionId) {
          return false
        }
      }
      return true
    }

    if (!sessionGuard.isValid() || !snapshotStillMatches()) {
      return { adopted: false, woken: false, reconciled: { action: 'stale_snapshot' } }
    }
    const startupHold = rt.startupDispatchHoldReason?.(work)
    if (deliveryStatus?.status === 'queued'
      && (startupHold === 'startup_legacy_task_recovery' || startupHold === 'startup_recovery_classifier_pending')) {
      return { adopted: false, woken: false, startupHeld: true, startupHoldReason: startupHold }
    }
    if (!sessionGuard.isValid()) return { adopted: false, woken: false }
    let claimRecord = claimFromWork(work)
    const occupying = pruneStaleActiveClaim(sessionId)
    if (!sessionGuard.isValid()) return { adopted: false, woken: false }
    const createdClaim = occupying === undefined
    if (occupying !== undefined) {
      const sameDelivery = occupying.workId === work.workId
        && occupying.claimToken === work.claimToken
        && occupying.deliveryKey === key
      if (!sameDelivery) {
        rememberHeldAdoption(sessionId, work, deliveryStatus, { sessionGuard })
        return { adopted: false, woken: false, held: true }
      }
      if (deliveryStatus?.status !== 'queued') {
        occupying.admitted = true
        occupying.preWakeAdoption = false
        seedAdoptedLiveTurnEvidence(sessionId, work.activeDeliveryKey, deliveryStatus, work.activeTurn)
        return { adopted: true, woken: false, alreadyActive: true }
      }
      // A queued adoption of the exact live claim still has to finish the wake path:
      // the in-memory claim alone does not prove DSH's driver has admitted the parked input.
      claimRecord = occupying
      if (isSessionTurnLive(sessionId) || isDeliveryQueuedInLiveInbox(sessionId, occupying)) {
        claimRecord.admitted = true
      }
    } else {
      // Every delivery entering adoption was already reported by DSH as running or queued;
      // mark admitted before awaiting capabilities/hydration so a concurrent permanent release
      // never mistakes an already-running or hydrating adopted turn for an unadmitted dispatch.
      // Tag unwoken `queued` adoptions with `preWakeAdoption = true` so `releaseSessionState`
      // never retains an unwoken claim merely because an unrelated turn is live on `sessionId`.
      claimRecord.admitted = true
      if (deliveryStatus?.status === 'queued') {
        claimRecord.preWakeAdoption = true
      }
      activeClaims.set(sessionId, claimRecord)
      activeWorkClaims.set(work.workId, sessionId)
    }
    seedAdoptedLiveTurnEvidence(sessionId, work.activeDeliveryKey, deliveryStatus, work.activeTurn)

    if (deliveryStatus?.status !== 'queued') {
      markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
      return { adopted: true, woken: false }
    }

    let wakeEnqueued = false
    let sendAttempted = false
    let preWakePhase = true
    let pendingFinalizeAfterDispatch = false
    let pendingBusyReleaseReconcile
    const preWakeRelease = {
      released: false,
      releaseReason: undefined,
      unarchivedAfterRelease: false,
      parkedInLiveInbox: isDeliveryQueuedInLiveInbox(sessionId, claimRecord),
      claimRecord,
    }
    let preWakeSet = inFlightPreWakeAdoptions.get(sessionId)
    if (preWakeSet === undefined) inFlightPreWakeAdoptions.set(sessionId, preWakeSet = new Set())
    preWakeSet.add(preWakeRelease)
    let preWakeRegistered = true
    const clearPreWakeRegistration = () => {
      if (!preWakeRegistered) return false
      preWakeRegistered = false
      preWakeRelease.parkedInLiveInbox = false
      preWakeSet.delete(preWakeRelease)
      if (preWakeSet.size === 0 && inFlightPreWakeAdoptions.get(sessionId) === preWakeSet) {
        inFlightPreWakeAdoptions.delete(sessionId)
      }
      return true
    }

    // Pre-wake permanent release while awaiting capabilities/hydration: retain ONLY when
    // THIS work provably owns a live turn on `sessionId` (committed delivery evidence,
    // claimed inbox turn, or a live pending dispatched turn bind), never merely because an
    // unrelated user turn is running. Before pausing an unwoken queued work to
    // `needs_verification`, remove & flush any parked entry from a still-live Agent's inbox;
    // if removal/flush fails or the live Agent has already started draining it, retain
    // deferred-release ownership instead of pausing live execution into a zombie turn.
    const releasePreWakeClaimAndMaybeFinalize = ({ deferFinalize = false } = {}) => {
      clearPreWakeRegistration()
      if (activeClaims.get(sessionId) === claimRecord) {
        claimRecord.admitted = false
        claimRecord.preWakeAdoption = false
        releaseClaimRecord(sessionId, claimRecord, { deferFinalize })
      } else if (createdClaim) {
        claimRecord.admitted = false
        claimRecord.preWakeAdoption = false
      }
      if (deferFinalize) pendingFinalizeAfterDispatch = true
      else maybeFinalizeDeferredSessionRelease(sessionId)
    }

    const scheduleUnarchivedPreWakeRetry = () => {
      if (isStopped(coordDb) || !hasDispatchLease(coordDb, dispatchLease)) return
      const retryGuard = acquireSessionGeneration(sessionId)
      queueMicrotask(() => {
        try {
          if (disposed || !retryGuard.isValid() || isSessionKnownArchived(sessionId) || isStopped(coordDb) || !hasDispatchLease(coordDb, dispatchLease) || !snapshotStillMatches()) return
          const latest = coordDb.getWork(work.workId)
          if (!latest) return
          void adoptActiveDelivery(latest, sessionId, deliveryStatus).catch((adoptError) => {
            if (!disposed && !isWriteLeaseLossError(adoptError)) {
              warnPersistenceError(rt, `re-adopting work ${work.workId} on unarchived ${sessionId}`, adoptError, { disposed })
            }
          })
        } catch (readError) {
          if (!disposed && !isWriteLeaseLossError(readError) && !isSqliteBusyError(readError)) {
            warnPersistenceError(rt, `re-reading work ${work.workId} on unarchived ${sessionId}`, readError, { disposed })
          }
        } finally {
          retryGuard.release()
        }
      })
    }

    const handlePreWakeSessionRelease = async (prefetchedD2) => {
      preWakePhase = false
      if (disposed) return { adopted: false, woken: false }
      const currentClaimSession = activeWorkClaims.get(work.workId)
      if (currentClaimSession !== undefined && currentClaimSession !== sessionId) {
        return { adopted: false, woken: false }
      }
      const checkSnapshotSafe = () => {
        try {
          return { ok: snapshotStillMatches(), busy: false }
        } catch (readError) {
          if (isSqliteBusyError(readError)) return { ok: false, busy: true }
          if (!isStopped(coordDb) && !isWriteLeaseLossError(readError)) {
            warnPersistenceError(rt, `reading pre-wake work ${work.workId} on ${sessionId}`, readError, { disposed })
          }
          return { ok: false, busy: false }
        }
      }
      const readWorkSafe = () => {
        try {
          return { work: coordDb.getWork(work.workId), busy: false, error: undefined }
        } catch (readError) {
          if (isSqliteBusyError(readError)) return { work: undefined, busy: true, error: readError }
          if (!isStopped(coordDb) && !isWriteLeaseLossError(readError)) {
            warnPersistenceError(rt, `reading pre-wake work ${work.workId} on ${sessionId}`, readError, { disposed })
          }
          return { work: undefined, busy: false, error: readError }
        }
      }
      const routePauseBusy = (entry) => {
        const taggedEntry = preWakeRelease.unarchivedAfterRelease === true
          ? { ...entry, unarchivedAfterRelease: true }
          : entry
        if (deferredReleaseSessions.has(sessionId)) {
          let byWork = deferredEvictedHeldAdoptions.get(sessionId)
          if (byWork === undefined) deferredEvictedHeldAdoptions.set(sessionId, byWork = new Map())
          byWork.set(work.workId, taggedEntry)
          releasePreWakeClaimAndMaybeFinalize({ deferFinalize: true })
        } else {
          releasePreWakeClaimAndMaybeFinalize()
          pendingBusyReleaseReconcile = taggedEntry
        }
      }
      let liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
      const hasLiveTurnEvidence = liveAgent !== undefined
        && (hasOpenTurnDeliveryEvidence(sessionId, claimRecord.deliveryKey)
          || hasOpenClaimedInboxEvidence(sessionId, claimRecord.deliveryKey))
      const ownsLiveTurn = hasLiveTurnEvidence
        || (claimRecord.pendingDispatchedTurnBind === true && liveAgent !== undefined)
      if (ownsLiveTurn) {
        claimRecord.preWakeAdoption = false
        if (activeClaims.get(sessionId) === undefined
          && hasLiveTurnEvidence
          && !isStopped(coordDb)
          && hasDispatchLease(coordDb, dispatchLease)
          && checkSnapshotSafe().ok) {
          claimRecord.admitted = true
          activeClaims.set(sessionId, claimRecord)
          activeWorkClaims.set(work.workId, sessionId)
          if (!preWakeRelease.unarchivedAfterRelease) {
            recordDeferredReleaseSession(sessionId, preWakeRelease.releaseReason ?? 'released')
          }
        }
        return { adopted: false, woken: false }
      }
      if (pendingAttachWorks.has(work.workId)) {
        releasePreWakeClaimAndMaybeFinalize()
        return { adopted: false, woken: false }
      }
      const classifyPreWakeD2 = (status) => {
        const dead = status !== undefined && (
          (status.status === 'not_found' && status.truncated !== true)
          || ((status.status === 'aborted' || status.status === 'failed') && status.consumed === false)
        )
        const terminal = status !== undefined && !dead
          && (status.status === 'completed' || status.status === 'aborted' || status.status === 'failed')
        return { dead, terminal }
      }
      const isArchivedPreWakeRelease = () => (
        isSessionKnownArchived(sessionId)
        || preWakeRelease.releaseReason === 'archived'
        || preWakeRelease.releaseReason === 'task-archived'
      )
      const reconcilePreWakeWithD2 = async (d2Status) => {
        const { dead, terminal } = classifyPreWakeD2(d2Status)
        if (!terminal && !dead) return undefined
        if (dead && isArchivedPreWakeRelease()) return undefined
        if (typeof coordDb.reconcileDeliveryStatus !== 'function') return undefined
        const readSnap = readWorkSafe()
        if (readSnap.busy || (readSnap.error !== undefined && (isStopped(coordDb) || isWriteLeaseLossError(readSnap.error)))) {
          releasePreWakeClaimAndMaybeFinalize()
          return { adopted: false, woken: false }
        }
        const latestSnapshot = readSnap.work ?? work
        let recRes
        try {
          recRes = await reconcileWorkWithD2Status({
            coordDb,
            dispatchLease,
            workId: work.workId,
            workSnapshot: latestSnapshot,
            expectedClaimToken: work.claimToken,
            expectedDeliveryKey: key,
            sessionId,
            status: d2Status,
            isCancelled: () => disposed || (!terminal && preWakeRelease.unarchivedAfterRelease),
            checkInFlightAfterStage: () => (
              pendingAttachWorks.has(work.workId)
              || stoppingWorkIds.has(work.workId)
              || (activeWorkClaims.has(work.workId) && activeWorkClaims.get(work.workId) !== sessionId)
            ),
            validateInTransaction: (db) => {
              if (!snapshotStillMatches()) return { ok: false, result: { action: 'stale_snapshot' } }
              const latest = db.getWork(work.workId)
              if (!latest) return { ok: false, result: { action: 'stale_snapshot' } }
              return { ok: true, work: latest }
            },
          })
        } catch (reconcileError) {
          if (isStopped(coordDb) || isWriteLeaseLossError(reconcileError) || isSqliteBusyError(reconcileError)) {
            releasePreWakeClaimAndMaybeFinalize()
            return { adopted: false, woken: false }
          }
          warnPersistenceError(rt, `reconciling released pre-wake work ${work.workId} on ${sessionId}`, reconcileError, { disposed })
          return undefined
        }
        releasePreWakeClaimAndMaybeFinalize()
        const reconciled = recRes?.reconciled
        if (!reconciled || reconciled.action === 'stale_snapshot' || recRes?.aborted !== undefined) {
          return { adopted: false, woken: false, reconciled }
        }
        clearAdoptionRecovery(work.workId)
        if (reconciled.settled && (reconciled.action === 'settled' || reconciled.action === 'failed' || reconciled.action === 'stopped')) {
          emitWorkSettled({ outcome: reconciled.action === 'settled' ? 'done' : reconciled.action, ...reconciled })
          kickSchedulerSafe()
        } else if ((reconciled.action === 'requeue' || reconciled.work?.status === 'queued') && !isSessionKnownArchived(sessionId)) {
          kickSchedulerSafe({ workId: work.workId })
        } else if (reconciled.action === 'needs_verification') {
          kickSchedulerSafe()
        } else if (reconciled.action === 'yielded') {
          if (hasPendingOtherContinuation(reconciled.work ?? recRes?.work ?? work, key)) {
            scanPendingDirectContinuationsSafe()
          }
        }
        return { adopted: false, woken: false, reconciled }
      }
      if (preWakeRelease.unarchivedAfterRelease) {
        if (classifyPreWakeD2(prefetchedD2).terminal
          && !isStopped(coordDb)
          && hasDispatchLease(coordDb, dispatchLease)
          && checkSnapshotSafe().ok) {
          const recRes = await reconcilePreWakeWithD2(prefetchedD2)
          if (recRes !== undefined) return recRes
        }
        releasePreWakeClaimAndMaybeFinalize()
        scheduleUnarchivedPreWakeRetry()
        return { adopted: false, woken: false }
      }
      const initialSnap = checkSnapshotSafe()
      if (isStopped(coordDb) || !hasDispatchLease(coordDb, dispatchLease) || !initialSnap.ok) {
        if (initialSnap.busy) {
          routePauseBusy({
            work: { ...work },
            deliveryStatus: prefetchedD2 ?? deliveryStatus ?? { status: 'queued' },
            releaseReason: preWakeRelease.releaseReason ?? 'released',
            parkedInLiveInbox: preWakeRelease.parkedInLiveInbox === true,
          })
          return { adopted: false, woken: false }
        }
        releasePreWakeClaimAndMaybeFinalize()
        return { adopted: false, woken: false }
      }

      let d2Recheck = prefetchedD2
      if (classifyPreWakeD2(d2Recheck).terminal) {
        const recRes = await reconcilePreWakeWithD2(d2Recheck)
        if (recRes !== undefined) return recRes
      }

      let inboxRemoved = false
      let flushFailed = false
      let removeFailed = false
      if (liveAgent !== undefined) {
        const wasParkedInLiveInbox = preWakeRelease.parkedInLiveInbox === true
          || isDeliveryQueuedInLiveInbox(sessionId, claimRecord, liveAgent)
        const inboxRes = await removeAndFlushParkedInboxDelivery(sessionId, liveAgent, key, {
          claim: claimRecord,
          isStillValid: () => !preWakeRelease.unarchivedAfterRelease,
          logContext: `flushing removed parked inbox entry for pre-wake work ${work.workId}`,
        })
        if (disposed) return { adopted: false, woken: false }
        const postFlushSession = activeWorkClaims.get(work.workId)
        if (postFlushSession !== undefined && postFlushSession !== sessionId) {
          return { adopted: false, woken: false }
        }
        if (preWakeRelease.unarchivedAfterRelease) {
          if (inboxRes.status === 'flush_failed' || inboxRes.status === 'remove_failed') {
            if (pendingAttachWorks.has(work.workId) || isStopped(coordDb) || !hasDispatchLease(coordDb, dispatchLease)) {
              releasePreWakeClaimAndMaybeFinalize()
              return { adopted: false, woken: false }
            }
            const detailFlag = inboxRes.status === 'flush_failed' ? { flushFailed: true } : { removeFailed: true }
            let paused
            let pauseBusy = false
            try {
              paused = coordDb.transaction(() => {
                if (!snapshotStillMatches()) return undefined
                return coordDb.pauseWork(work.workId, {
                  status: 'needs_verification',
                  reason: 'session_released_while_held',
                  detail: {
                    sessionId,
                    deliveryKey: key,
                    releaseReason: preWakeRelease.releaseReason ?? 'archived',
                    deliveryStatus: deliveryStatus?.status ?? 'queued',
                    ...detailFlag,
                  },
                })
              })
            } catch (pauseError) {
              if (isSqliteBusyError(pauseError)) {
                pauseBusy = true
              } else if (!isStopped(coordDb) && !isWriteLeaseLossError(pauseError)) {
                warnPersistenceError(rt, `pausing released pre-wake work ${work.workId} on ${sessionId}`, pauseError, { disposed })
              }
            }
            if (pauseBusy) {
              routePauseBusy({
                work: { ...work },
                deliveryStatus: deliveryStatus ?? { status: 'queued' },
                releaseReason: preWakeRelease.releaseReason ?? 'archived',
                parkedInLiveInbox: false,
                ...detailFlag,
              })
              return { adopted: false, woken: false }
            }
            releasePreWakeClaimAndMaybeFinalize()
            if (paused !== undefined) {
              clearAdoptionRecovery(work.workId)
              if (paused.wokenParents?.length > 0) kickSchedulerSafe()
              scheduleUnarchivedHeldRetry(sessionId, work.workId)
              return { adopted: false, woken: false, paused }
            }
            return { adopted: false, woken: false }
          }
          releasePreWakeClaimAndMaybeFinalize()
          if (inboxRes.status === 'removed_and_flushed'
            && !isStopped(coordDb)
            && hasDispatchLease(coordDb, dispatchLease)
            && typeof coordDb.reconcileDeliveryStatus === 'function') {
            let requeued
            try {
              requeued = coordDb.transaction(() => {
                if (!snapshotStillMatches()) return { action: 'stale_snapshot' }
                return coordDb.reconcileDeliveryStatus({
                  workId: work.workId,
                  deliveryStatus: { status: 'not_found', consumed: false },
                  autoSettle: true,
                  expectedClaimToken: work.claimToken,
                  expectedDeliveryKey: key,
                })
              })
            } catch (requeueError) {
              if (isStopped(coordDb) || isWriteLeaseLossError(requeueError)) {
                return { adopted: false, woken: false }
              }
              if (isSqliteBusyError(requeueError)) {
                scheduleUnarchivedPreWakeRetry()
                return { adopted: false, woken: false }
              }
              warnPersistenceError(rt, `requeuing unarchived pre-wake work ${work.workId} on ${sessionId}`, requeueError, { disposed })
              return { adopted: false, woken: false }
            }
            if (requeued?.action === 'requeue' || requeued?.work?.status === 'queued') {
              const kickGuard = acquireSessionGeneration(sessionId)
              queueMicrotask(() => {
                try {
                  if (disposed || !kickGuard.isValid() || isSessionKnownArchived(sessionId)) return
                  kickSchedulerSafe({ workId: work.workId })
                } finally {
                  kickGuard.release()
                }
              })
              return { adopted: false, woken: false }
            }
          }
          scheduleUnarchivedPreWakeRetry()
          return { adopted: false, woken: false }
        }
        const postInboxSnap = checkSnapshotSafe()
        if (pendingAttachWorks.has(work.workId) || isStopped(coordDb) || !hasDispatchLease(coordDb, dispatchLease) || !postInboxSnap.ok) {
          if (postInboxSnap.busy) {
            routePauseBusy({
              work: { ...work },
              deliveryStatus: d2Recheck ?? deliveryStatus ?? { status: 'queued' },
              releaseReason: preWakeRelease.releaseReason ?? 'released',
              parkedInLiveInbox: false,
              ...(inboxRes.status === 'removed_and_flushed' ? { inboxRemoved: true } : {}),
              ...(inboxRes.status === 'flush_failed' ? { flushFailed: true } : {}),
              ...(inboxRes.status === 'remove_failed' ? { removeFailed: true } : {}),
            })
            return { adopted: false, woken: false }
          }
          releasePreWakeClaimAndMaybeFinalize()
          return { adopted: false, woken: false }
        }
        if (inboxRes.status === 'removed_and_flushed') {
          inboxRemoved = true
          if (!isArchivedPreWakeRelease()) {
            const recRes = await reconcilePreWakeWithD2({ status: 'not_found', consumed: false })
            if (recRes !== undefined) return recRes
          }
        } else if (inboxRes.status === 'flush_failed') {
          flushFailed = true
        } else if (inboxRes.status === 'remove_failed') {
          liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
          const liveTurnActive = liveAgent !== undefined
            && (liveAgent.status === 'running' || rt.live?.get?.(sessionId)?.turn !== undefined || latestObservedTurn.get(sessionId)?.active === true)
          if (liveTurnActive) {
            const readLatest = readWorkSafe()
            const latestWork = readLatest.busy ? work : readLatest.work
            const snapOk = readLatest.busy || checkSnapshotSafe().ok
            if (latestWork && snapOk) {
              retainDeferredWorkOnLiveAgent(sessionId, latestWork, deliveryStatus, {
                releaseReason: preWakeRelease.releaseReason ?? 'released',
                claimRecord,
                provenRunning: false,
                allowUnrelatedEndReconcile: false,
                parkedInLiveInbox: true,
              })
            }
            return { adopted: false, woken: false }
          }
          removeFailed = true
        } else {
          if (d2Recheck === undefined && hasDeliveryStatusBackend(sessionId)) {
            try {
              d2Recheck = await queryDeliveryStatusCancellable(sessionId, { idempotencyKey: key }, activationTimeoutMs())
            } catch {
              d2Recheck = undefined
            }
            if (disposed) return { adopted: false, woken: false }
            if (preWakeRelease.unarchivedAfterRelease) {
              if (classifyPreWakeD2(d2Recheck).terminal
                && !pendingAttachWorks.has(work.workId)
                && !isStopped(coordDb)
                && hasDispatchLease(coordDb, dispatchLease)
                && checkSnapshotSafe().ok) {
                const recRes = await reconcilePreWakeWithD2(d2Recheck)
                if (recRes !== undefined) return recRes
              }
              releasePreWakeClaimAndMaybeFinalize()
              scheduleUnarchivedPreWakeRetry()
              return { adopted: false, woken: false }
            }
            const postD2Snap = checkSnapshotSafe()
            if (pendingAttachWorks.has(work.workId) || isStopped(coordDb) || !hasDispatchLease(coordDb, dispatchLease) || !postD2Snap.ok) {
              if (postD2Snap.busy) {
                routePauseBusy({
                  work: { ...work },
                  deliveryStatus: d2Recheck ?? deliveryStatus ?? { status: 'queued' },
                  releaseReason: preWakeRelease.releaseReason ?? 'released',
                  parkedInLiveInbox: false,
                })
                return { adopted: false, woken: false }
              }
              releasePreWakeClaimAndMaybeFinalize()
              return { adopted: false, woken: false }
            }
          }
          const recRes = await reconcilePreWakeWithD2(d2Recheck)
          if (recRes !== undefined) return recRes
          liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
          const liveTurnActive = liveAgent !== undefined
            && (liveAgent.status === 'running' || rt.live?.get?.(sessionId)?.turn !== undefined)
          if (liveTurnActive && isLiveAgentDrainingOrRunningDelivery(sessionId, key, liveAgent, d2Recheck, { wasParkedInLiveInbox })) {
            const readLatest = readWorkSafe()
            const latestWork = readLatest.busy ? work : readLatest.work
            const snapOk = readLatest.busy || checkSnapshotSafe().ok
            if (latestWork && snapOk) {
              const provenRunning = hasOpenTurnDeliveryEvidence(sessionId, key)
                || hasOpenClaimedInboxEvidence(sessionId, key)
                || d2Recheck?.status === 'running'
              retainDeferredWorkOnLiveAgent(sessionId, latestWork, d2Recheck ?? deliveryStatus, {
                releaseReason: preWakeRelease.releaseReason ?? 'released',
                claimRecord,
                provenRunning,
                allowUnrelatedEndReconcile: !provenRunning,
                parkedInLiveInbox: false,
              })
            }
            return { adopted: false, woken: false }
          }
        }
      } else {
        if (d2Recheck === undefined && hasDeliveryStatusBackend(sessionId)) {
          try {
            d2Recheck = await queryDeliveryStatusCancellable(sessionId, { idempotencyKey: key }, activationTimeoutMs())
          } catch {
            d2Recheck = undefined
          }
          if (disposed) return { adopted: false, woken: false }
          if (preWakeRelease.unarchivedAfterRelease) {
            if (classifyPreWakeD2(d2Recheck).terminal
              && !pendingAttachWorks.has(work.workId)
              && !isStopped(coordDb)
              && hasDispatchLease(coordDb, dispatchLease)
              && checkSnapshotSafe().ok) {
              const recRes = await reconcilePreWakeWithD2(d2Recheck)
              if (recRes !== undefined) return recRes
            }
            releasePreWakeClaimAndMaybeFinalize()
            scheduleUnarchivedPreWakeRetry()
            return { adopted: false, woken: false }
          }
          const postColdD2Snap = checkSnapshotSafe()
          if (pendingAttachWorks.has(work.workId) || isStopped(coordDb) || !hasDispatchLease(coordDb, dispatchLease) || !postColdD2Snap.ok) {
            if (postColdD2Snap.busy) {
              routePauseBusy({
                work: { ...work },
                deliveryStatus: d2Recheck ?? deliveryStatus ?? { status: 'queued' },
                releaseReason: preWakeRelease.releaseReason ?? 'released',
                parkedInLiveInbox: false,
              })
              return { adopted: false, woken: false }
            }
            releasePreWakeClaimAndMaybeFinalize()
            return { adopted: false, woken: false }
          }
        }
        const recRes = await reconcilePreWakeWithD2(d2Recheck)
        if (recRes !== undefined) return recRes
      }

      const retryEntry = {
        work: { ...work },
        deliveryStatus: d2Recheck ?? deliveryStatus ?? { status: 'queued' },
        releaseReason: preWakeRelease.releaseReason ?? 'released',
        parkedInLiveInbox: false,
        ...(inboxRemoved ? { inboxRemoved: true } : {}),
        ...(flushFailed ? { flushFailed: true } : {}),
        ...(removeFailed ? { removeFailed: true } : {}),
      }
      if (pendingAttachWorks.has(work.workId) || isStopped(coordDb) || !hasDispatchLease(coordDb, dispatchLease)) {
        releasePreWakeClaimAndMaybeFinalize()
        return { adopted: false, woken: false }
      }
      let paused
      let pauseBusy = false
      try {
        paused = coordDb.transaction(() => {
          if (!snapshotStillMatches()) return undefined
          return coordDb.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'session_released_while_held',
            detail: {
              sessionId,
              deliveryKey: key,
              releaseReason: preWakeRelease.releaseReason ?? 'released',
              deliveryStatus: d2Recheck?.status ?? deliveryStatus?.status ?? 'queued',
              ...(inboxRemoved ? { inboxRemoved: true } : {}),
              ...(flushFailed ? { flushFailed: true } : {}),
              ...(removeFailed ? { removeFailed: true } : {}),
            },
          })
        })
      } catch (pauseError) {
        if (isSqliteBusyError(pauseError)) {
          pauseBusy = true
        } else if (!isStopped(coordDb) && !isWriteLeaseLossError(pauseError)) {
          warnPersistenceError(rt, `pausing released pre-wake work ${work.workId} on ${sessionId}`, pauseError, { disposed })
        }
      }
      if (pauseBusy) {
        routePauseBusy(retryEntry)
        return { adopted: false, woken: false }
      }
      releasePreWakeClaimAndMaybeFinalize()
      if (paused !== undefined) {
        clearAdoptionRecovery(work.workId)
        if (paused.wokenParents?.length > 0) kickSchedulerSafe()
        return { adopted: false, woken: false, paused }
      }
      return { adopted: false, woken: false }
    }

    const handleArchivedOrReleasedPreWake = (prefetchedD2) => {
      if (preWakeRelease.releaseReason === undefined) {
        preWakeRelease.releaseReason = deferredReleaseSessions.get(sessionId) ?? 'archived'
      }
      return handlePreWakeSessionRelease(prefetchedD2)
    }

    beginWorkDispatch(work.workId)
    try {
      if (!sessionGuard.isValid() || isSessionKnownArchived(sessionId)) {
        return await handleArchivedOrReleasedPreWake()
      }
      await boundedDispatchStage(
        Promise.resolve().then(() => rt.ensureCapabilities?.(sessionId, { activationTimeoutMs: activationTimeoutMs(), activationCancelTimeoutMs: activationCancelTimeoutMs() })),
        'capability check',
        sessionId,
        capabilityCheckTimeoutMs(),
      )
      if (!sessionGuard.isValid() || isSessionKnownArchived(sessionId)) return await handleArchivedOrReleasedPreWake()
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(sessionId, claimRecord)
        return { adopted: false, woken: false }
      }
      const agent = await boundedDispatchStage(
        Promise.resolve().then(() => rt.resolveAgent(sessionId, { activationTimeoutMs: activationTimeoutMs(), activationCancelTimeoutMs: activationCancelTimeoutMs() })),
        'session activation',
        sessionId,
        activationTimeoutMs(),
      )
      if (!sessionGuard.isValid() || isSessionKnownArchived(sessionId)) return await handleArchivedOrReleasedPreWake()
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        releaseClaimRecord(sessionId, claimRecord)
        return { adopted: false, woken: false }
      }
      if (agent.status === 'running') {
        if (!snapshotStillMatches() || activeClaims.get(sessionId) !== claimRecord) {
          if (createdClaim) releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false, reconciled: { action: 'stale_snapshot' } }
        }
        claimRecord.admitted = true
        claimRecord.preWakeAdoption = false
        markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
        return { adopted: true, woken: false }
      }

      const nextStepHit = (agent.inbox?.nextStep ?? []).find(m => matchesIdempotency(m?.source, key))
      const nextTurnHit = nextStepHit ? undefined : (agent.inbox?.nextTurn ?? []).find(m => matchesIdempotency(m?.source, key))
      const parked = nextStepHit ?? nextTurnHit
      const target = nextStepHit ? 'next-step' : 'next-turn'

      if (parked !== undefined) {
        if (!sessionGuard.isValid() || isSessionKnownArchived(sessionId)) return await handleArchivedOrReleasedPreWake()
        if (!snapshotStillMatches() || activeClaims.get(sessionId) !== claimRecord) {
          if (createdClaim) releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false, reconciled: { action: 'stale_snapshot' } }
        }
        if (!hasDispatchLease(coordDb, dispatchLease)) {
          releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false }
        }
        const msg = createUserMessage({ content: parked.content, source: parked.source })
        const caps = dshCapabilities(agent)
        preWakePhase = false
        clearPreWakeRegistration()
        sendAttempted = true
        claimRecord.admitted = true
        claimRecord.verifyingSend = true
        if (caps.idempotency && typeof agent.send === 'function') {
          agent.send(msg, target, true, { idempotencyKey: key })
        } else {
          agent.inbox?.remove?.(parked.id)
          if (target === 'next-step' && typeof agent.steer === 'function') agent.steer(msg)
          else agent.followup(msg)
        }
        wakeEnqueued = true
        claimRecord.preWakeAdoption = false
        await boundedDispatchStage(
          Promise.resolve().then(() => ctx.sessions?.flush?.(agent.session)),
          'session flush',
          sessionId,
          flushTimeoutMs(),
        )
        claimRecord.verifyingSend = false
        if (!hasDispatchLease(coordDb, dispatchLease)) {
          releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false }
        }
        if (reconcilePostEnqueueSessionRelease(sessionId, claimRecord, { work, claimToken: claimRecord.claimToken, deliveryKey: key })) {
          return { adopted: false, woken: false }
        }
        markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
        return { adopted: true, woken: true }
      }

      // Message already left the inbox between cold read and hydration: release the
      // session claim with `{ deferFinalize: true }` so another work can legally claim the
      // session while D2 runs without prematurely finalizing any deferred sibling release,
      // and keep `preWakePhase = true` across the async D2 query so a permanent release
      // hitting before or during D2 still pauses cleanly via `handleArchivedOrReleasedPreWake`.
      if (!sessionGuard.isValid() || isSessionKnownArchived(sessionId)) return await handleArchivedOrReleasedPreWake()
      releaseClaimRecord(sessionId, claimRecord, { deferFinalize: true })
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        preWakePhase = false
        clearPreWakeRegistration()
        maybeFinalizeDeferredSessionRelease(sessionId)
        return { adopted: false, woken: false }
      }
      const rechecked = await queryDeliveryStatusCancellable(sessionId, { idempotencyKey: key }, activationTimeoutMs())
      if (!sessionGuard.isValid() || isSessionKnownArchived(sessionId)) return await handleArchivedOrReleasedPreWake(rechecked)
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        preWakePhase = false
        clearPreWakeRegistration()
        maybeFinalizeDeferredSessionRelease(sessionId)
        return { adopted: false, woken: false }
      }
      const recheckedDead = rechecked !== undefined && (
        (rechecked.status === 'not_found' && rechecked.truncated !== true)
        || ((rechecked.status === 'aborted' || rechecked.status === 'failed') && rechecked.consumed === false)
      )
      let deadFlushRes
      if (recheckedDead && !isSessionKnownArchived(sessionId) && hasUnflushedRemovedInboxKey(agent, key)) {
        deadFlushRes = await removeAndFlushParkedInboxDelivery(sessionId, agent, key, {
          claim: claimRecord,
          isStillValid: () => sessionGuard.isValid(),
          logContext: `flushing pending inbox removal on ${sessionId} before requeuing ${work.workId}`,
          flushPendingIfMissing: true,
        })
        if (!sessionGuard.isValid() || isSessionKnownArchived(sessionId)) {
          return await handleArchivedOrReleasedPreWake(rechecked)
        }
      }
      preWakePhase = false
      clearPreWakeRegistration()
      if (!hasDispatchLease(coordDb, dispatchLease)) {
        claimRecord.admitted = false
        claimRecord.preWakeAdoption = false
        maybeFinalizeDeferredSessionRelease(sessionId)
        return { adopted: false, woken: false }
      }
      if (deadFlushRes !== undefined && (deadFlushRes.status === 'flush_failed' || deadFlushRes.status === 'remove_failed')) {
        const detailFlag = deadFlushRes.status === 'flush_failed' ? { flushFailed: true } : { removeFailed: true }
        claimRecord.admitted = false
        claimRecord.preWakeAdoption = false
        maybeFinalizeDeferredSessionRelease(sessionId)
        const paused = coordDb.transaction(() => {
          if (!sessionGuard.isValid() || !snapshotStillMatches() || pendingAttachWorks.has(work.workId)) return undefined
          return coordDb.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'session_released_while_held',
            detail: {
              sessionId,
              deliveryKey: key,
              releaseReason: 'archived',
              deliveryStatus: rechecked.status,
              ...detailFlag,
            },
          })
        })
        if (paused === undefined || !sessionGuard.isValid()) return { adopted: false, woken: false }
        clearAdoptionRecovery(work.workId)
        if (paused.wokenParents?.length > 0) kickSchedulerSafe()
        scheduleUnarchivedHeldRetry(sessionId, work.workId)
        return { adopted: false, woken: false, paused }
      }
      // Live agent is idle and the parked message is missing from `agent.inbox`, yet cold D2
      // inspection still reports `queued`. Never re-insert a dead `activeClaims` entry (deadlock)
      // and never mint a fresh delivery key while the original parked entry may still replay
      // (duplicate delivery): fail closed to `needs_verification` and unblock waiting parents (#2808).
      if (rechecked?.status === 'queued' && agent.status !== 'running') {
        claimRecord.admitted = false
        claimRecord.preWakeAdoption = false
        maybeFinalizeDeferredSessionRelease(sessionId)
        const archivedAfterRecheck = isSessionKnownArchived(sessionId)
        const pendingFlushRemoval = hasUnflushedRemovedInboxKey(agent, key)
        const paused = coordDb.transaction(() => {
          if (!sessionGuard.isValid() || !snapshotStillMatches() || pendingAttachWorks.has(work.workId)) return undefined
          return coordDb.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: (archivedAfterRecheck || pendingFlushRemoval) ? 'session_released_while_held' : 'parked_delivery_missing_from_inbox',
            detail: (archivedAfterRecheck || pendingFlushRemoval)
              ? {
                  sessionId,
                  deliveryKey: key,
                  releaseReason: deferredReleaseSessions.get(sessionId) ?? 'archived',
                  deliveryStatus: rechecked.status,
                  ...(pendingFlushRemoval ? { flushFailed: true } : {}),
                }
              : {
                  sessionId,
                  deliveryKey: key,
                  recheckedStatus: rechecked.status,
                  messageId: rechecked.messageId ?? null,
                },
          })
        })
        if (paused === undefined || !sessionGuard.isValid()) return { adopted: false, woken: false }
        clearAdoptionRecovery(work.workId)
        if (paused.wokenParents?.length > 0) kickSchedulerSafe()
        if (pendingFlushRemoval && !archivedAfterRecheck) {
          scheduleUnarchivedHeldRetry(sessionId, work.workId)
        }
        return { adopted: false, woken: false, paused }
      }
      if (recheckedDead && isSessionKnownArchived(sessionId)) {
        claimRecord.admitted = false
        claimRecord.preWakeAdoption = false
        maybeFinalizeDeferredSessionRelease(sessionId)
        const paused = coordDb.transaction(() => {
          if (!sessionGuard.isValid() || !snapshotStillMatches() || pendingAttachWorks.has(work.workId)) return undefined
          return coordDb.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'session_released_while_held',
            detail: {
              sessionId,
              deliveryKey: key,
              releaseReason: deferredReleaseSessions.get(sessionId) ?? 'archived',
              deliveryStatus: rechecked.status,
            },
          })
        })
        if (paused === undefined || !sessionGuard.isValid()) return { adopted: false, woken: false }
        clearAdoptionRecovery(work.workId)
        if (paused.wokenParents?.length > 0) kickSchedulerSafe()
        return { adopted: false, woken: false, paused }
      }
      const reconciled = coordDb.transaction(() => {
        if (!sessionGuard.isValid() || !snapshotStillMatches() || pendingAttachWorks.has(work.workId)) return { action: 'stale_snapshot' }
        return coordDb.reconcileDeliveryStatus({
          workId: work.workId,
          deliveryStatus: rechecked,
          autoSettle: true,
          expectedClaimToken: work.claimToken,
          expectedDeliveryKey: key,
        })
      })
      if (!sessionGuard.isValid() || reconciled.action === 'stale_snapshot') {
        claimRecord.admitted = false
        claimRecord.preWakeAdoption = false
        maybeFinalizeDeferredSessionRelease(sessionId)
        return { adopted: false, woken: false, reconciled }
      }
      if (rechecked?.consumed === true || rechecked?.status === 'running' || rechecked?.status === 'completed') {
        markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
      }
      if (reconciled.action === 'adopt_live') {
        if (!sessionGuard.isValid()) {
          claimRecord.admitted = false
          claimRecord.preWakeAdoption = false
          maybeFinalizeDeferredSessionRelease(sessionId)
          return { adopted: false, woken: false }
        }
        const occupyingAfter = pruneStaleActiveClaim(sessionId)
        if (!sessionGuard.isValid()) {
          claimRecord.admitted = false
          claimRecord.preWakeAdoption = false
          maybeFinalizeDeferredSessionRelease(sessionId)
          return { adopted: false, woken: false }
        }
        const sameDelivery = occupyingAfter !== undefined
          && occupyingAfter.workId === work.workId
          && occupyingAfter.claimToken === work.claimToken
          && occupyingAfter.deliveryKey === key
        if (occupyingAfter !== undefined && !sameDelivery) {
          rememberHeldAdoption(sessionId, reconciled.work ?? work, rechecked, { sessionGuard })
          return { adopted: false, woken: false, held: true, reconciled: { action: 'session_claim_occupied', work: reconciled.work } }
        }
        const adoptedClaim = sameDelivery ? occupyingAfter : claimRecord
        adoptedClaim.admitted = true
        adoptedClaim.preWakeAdoption = false
        activeClaims.set(sessionId, adoptedClaim)
        activeWorkClaims.set(work.workId, sessionId)
        seedAdoptedLiveTurnEvidence(sessionId, key, rechecked, work.activeTurn)
      } else {
        claimRecord.admitted = false
        claimRecord.preWakeAdoption = false
        maybeFinalizeDeferredSessionRelease(sessionId)
        if (reconciled.settled && (reconciled.action === 'settled' || reconciled.action === 'failed' || reconciled.action === 'stopped')) {
          emitWorkSettled({
            outcome: reconciled.action === 'settled' ? 'done' : reconciled.action,
            ...reconciled,
          })
          kickSchedulerSafe()
        } else if ((reconciled.action === 'requeue' || reconciled.work?.status === 'queued') && !isSessionKnownArchived(sessionId)) {
          kickSchedulerSafe({ workId: work.workId })
        } else if (reconciled.action === 'needs_verification') {
          kickSchedulerSafe()
        } else if (reconciled.action === 'yielded' && hasPendingOtherContinuation(reconciled.work ?? work, key)) {
          scanPendingDirectContinuationsSafe()
        }
      }
      return { adopted: reconciled.action === 'adopt_live', woken: false, reconciled }
    } catch (error) {
      if (wakeEnqueued) {
        claimRecord.verifyingSend = false
        if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
          releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false }
        }
        if (reconcilePostEnqueueSessionRelease(sessionId, claimRecord, { work, claimToken: claimRecord.claimToken, deliveryKey: key })) {
          rt.warn?.('ds-bot: post-wake flush for adopted delivery %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
          return { adopted: false, woken: false, flushError: error }
        }
        // The parked input has already been re-admitted to the live Agent. A flush
        // timeout is a durability signal, not a wake failure: the running turn keeps
        // the exact claim it needs for settlement instead of being paused blind.
        markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
        rt.warn?.('ds-bot: post-wake flush for adopted delivery %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
        return { adopted: true, woken: true, flushError: error }
      }
      if (sendAttempted) {
        if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
          claimRecord.verifyingSend = false
          if (createdClaim) {
            claimRecord.admitted = false
            releaseClaimRecord(sessionId, claimRecord)
          }
          return { adopted: false, woken: false }
        }
        let rechecked
        let statusError
        try {
          if (hasDeliveryStatusBackend(sessionId)) {
            try {
              rechecked = await queryDeliveryStatusCancellable(sessionId, { idempotencyKey: key }, activationTimeoutMs())
            } catch (err) {
              statusError = err
            }
          } else {
            const liveAgent = serviceOf(ctx, 'agents')?.get?.(sessionId)
            if (hasOpenTurnDeliveryEvidence(sessionId, key)) {
              rechecked = { status: 'running', consumed: true }
            } else if (isDeliveryQueuedInLiveInbox(sessionId, claimRecord, liveAgent)) {
              rechecked = { status: 'queued', consumed: false }
            } else {
              rechecked = { status: 'not_found', consumed: false }
            }
          }
        } finally {
          claimRecord.verifyingSend = false
        }
        if (statusError !== undefined) {
          if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(statusError)) {
            if (createdClaim) {
              claimRecord.admitted = false
              releaseClaimRecord(sessionId, claimRecord)
            }
            return { adopted: false, woken: false }
          }
          claimRecord.admitted = false
          releaseClaimRecord(sessionId, claimRecord)
          let paused
          try {
            paused = coordDb.transaction(() => {
              if (!snapshotStillMatches()) return undefined
              return coordDb.pauseWork(work.workId, {
                status: 'needs_verification',
                reason: 'delivery_status_unreadable',
                detail: {
                  sessionId,
                  deliveryKey: key,
                  dispatchError: String(error?.message ?? error),
                  statusError: String(statusError?.message ?? statusError),
                },
              })
            })
          } catch (pauseError) {
            if (isStopped(coordDb) || isWriteLeaseLossError(pauseError)) return { adopted: false, woken: false }
            throw pauseError
          }
          if (paused !== undefined) {
            clearAdoptionRecovery(work.workId)
            if (paused.wokenParents?.length > 0) kickSchedulerSafe()
          }
          return { adopted: false, woken: false, paused }
        }
        if (!hasDispatchLease(coordDb, dispatchLease)) {
          if (createdClaim) {
            claimRecord.admitted = false
            releaseClaimRecord(sessionId, claimRecord)
          }
          return { adopted: false, woken: false }
        }
        if (!snapshotStillMatches()) {
          if (createdClaim) {
            claimRecord.admitted = false
            releaseClaimRecord(sessionId, claimRecord)
          }
          return { adopted: false, woken: false, reconciled: { action: 'stale_snapshot' } }
        }
        if (rechecked?.status === 'running' || rechecked?.status === 'queued') {
          if (sessionGuard.isValid() || isDeliveryStillAliveOnLiveAgent(sessionId, claimRecord, rechecked)) {
            claimRecord.admitted = true
            claimRecord.preWakeAdoption = false
            activeClaims.set(sessionId, claimRecord)
            activeWorkClaims.set(work.workId, sessionId)
            seedAdoptedLiveTurnEvidence(sessionId, key, rechecked, work.activeTurn)
            markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
            return { adopted: true, woken: false }
          }
          const inboxSweep = await sweepIdleParkedInboxBeforeUncertainPause(
            sessionId,
            claimRecord,
            key,
            rechecked,
            `flushing removed parked inbox entry for uncertain adopted delivery ${work.workId}`,
          )
          claimRecord.admitted = false
          claimRecord.preWakeAdoption = false
          releaseClaimRecord(sessionId, claimRecord)
          if (disposed || !hasDispatchLease(coordDb, dispatchLease)) return { adopted: false, woken: false }
          let paused
          try {
            paused = coordDb.transaction(() => {
              if (!snapshotStillMatches()) return undefined
              return coordDb.pauseWork(work.workId, {
                status: 'needs_verification',
                reason: 'released_session_delivery_uncertain',
                detail: {
                  sessionId,
                  deliveryKey: key,
                  deliveryStatus: rechecked.status,
                  dispatchError: String(error?.message ?? error),
                  ...inboxSweep,
                },
              })
            })
          } catch (pauseError) {
            if (isStopped(coordDb) || isWriteLeaseLossError(pauseError)) return { adopted: false, woken: false }
            throw pauseError
          }
          if (paused !== undefined) {
            clearAdoptionRecovery(work.workId)
            if (paused.wokenParents?.length > 0) kickSchedulerSafe()
          }
          return { adopted: false, woken: false, paused }
        }
        claimRecord.admitted = false
        let reconciled
        try {
          reconciled = coordDb.transaction(() => {
            if (!snapshotStillMatches()) return { action: 'stale_snapshot' }
            return coordDb.reconcileDeliveryStatus({
              workId: work.workId,
              deliveryStatus: rechecked,
              autoSettle: true,
              expectedClaimToken: work.claimToken,
              expectedDeliveryKey: key,
            })
          })
        } catch (reconcileError) {
          releaseClaimRecord(sessionId, claimRecord)
          if (isStopped(coordDb) || isWriteLeaseLossError(reconcileError)) return { adopted: false, woken: false }
          throw reconcileError
        }
        releaseClaimRecord(sessionId, claimRecord)
        if (reconciled?.action !== 'stale_snapshot') clearAdoptionRecovery(work.workId)
        if (reconciled?.settled && (reconciled.action === 'settled' || reconciled.action === 'failed' || reconciled.action === 'stopped')) {
          emitWorkSettled({ outcome: reconciled.action === 'settled' ? 'done' : reconciled.action, ...reconciled })
        }
        return { adopted: false, woken: false, reconciled }
      }
      if (!sessionGuard.isValid() || isSessionKnownArchived(sessionId) || error?.archived === true) {
        if (preWakePhase) return await handleArchivedOrReleasedPreWake()
        return { adopted: false, woken: false }
      }
      if (!createdClaim && claimRecord.admitted === true && (isSessionTurnLive(sessionId) || isDeliveryQueuedInLiveInbox(sessionId, claimRecord))) {
        return { adopted: true, woken: false }
      }
      claimRecord.admitted = false
      claimRecord.preWakeAdoption = false
      releaseClaimRecord(sessionId, claimRecord)
      if (!hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error) || pendingAttachWorks.has(work.workId)) {
        return { adopted: false, woken: false }
      }
      if (isActivationClassDispatchError(error)) {
        const attempts = (adoptionActivationRetryAttempts.get(work.workId) ?? 0) + 1
        adoptionActivationRetryAttempts.set(work.workId, attempts)
        const retryDelayMs = heldAdoptionRetryDelayMs(work.workId)
        rememberHeldAdoption(sessionId, work, deliveryStatus, { retryAfter: Date.now() + retryDelayMs, sessionGuard })
        scheduleHeldAdoptionRetry(sessionId, retryDelayMs, sessionGuard)
        rt.warn?.('ds-bot: adopting queued delivery for %s on %s hit a transient activation timeout; retrying: %s', work.workId, sessionId, error?.message ?? error)
        return { adopted: false, woken: false, retrying: true, error }
      }
      rt.warn?.('ds-bot: adopting queued delivery for %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
      let outcome
      try {
        outcome = coordDb.transaction(() => {
          if (!sessionGuard.isValid() || !snapshotStillMatches()) return undefined
          if (work.kind !== 'foreground' && isNotFoundSessionError(error) && error?.archived !== true) {
            return {
              kind: 'settled',
              result: coordDb.settleWork({
                workId: work.workId,
                outcome: 'failed',
                force: true,
                error: { code: error.code ?? 'session/not-found', message: String(error?.message ?? error) },
              }),
            }
          }
          coordDb.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'queued_delivery_adopt_failed',
            detail: { sessionId, deliveryKey: work.activeDeliveryKey, message: String(error?.message ?? error) },
          })
          return { kind: 'paused' }
        })
      } catch (fallbackError) {
        if (isStopped(coordDb) || isWriteLeaseLossError(fallbackError)) {
          return { adopted: false, woken: false }
        }
        throw fallbackError
      }
      if (outcome !== undefined && sessionGuard.isValid()) clearAdoptionRecovery(work.workId)
      if (outcome?.kind === 'settled' && outcome.result.settled) {
        emitWorkSettled({ outcome: 'failed', ...outcome.result })
      }
      return { adopted: false, woken: false }
    } finally {
      const wasRegistered = clearPreWakeRegistration()
      claimRecord.verifyingSend = false
      endWorkDispatch(work.workId)
      if ((pendingFinalizeAfterDispatch || wasRegistered) && !disposed && deferredReleaseSessions.has(sessionId)) {
        maybeFinalizeDeferredSessionRelease(sessionId)
      }
      if (pendingBusyReleaseReconcile !== undefined && !disposed) {
        scheduleReleasedHeldAdoptionReconciliation(sessionId, [pendingBusyReleaseReconcile], {
          releaseReason: pendingBusyReleaseReconcile.releaseReason,
        })
      }
    }
  }

  async function abortWorkExecution(workOrId, { reason = 'Stopped', by, cascadeChildren = false } = {}) {
    if (Array.isArray(workOrId?.executionSnapshots)) {
      const results = await Promise.allSettled(workOrId.executionSnapshots.map(work => abortWorkExecution(work, { reason, by })))
      const completed = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
      return {
        stopped: completed.some(result => result.stopped),
        work: results[0]?.value?.work,
        cancelledTurns: completed.flatMap(result => result.cancelledTurns),
      }
    }
    const workId = typeof workOrId === 'string' ? workOrId : (workOrId?.workId ?? workOrId?.id)
    const executionSnapshot = typeof workOrId?.status === 'string' ? workOrId : undefined
    let sessionId = workOrId?.sessionId ?? workOrId?.toSession
    let settledResult
    let childExecutions = []
    const cancelledTurns = []
    if (workId) clearTransientRetryTimer(workId)

    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    const mappedSession = workId ? activeWorkClaims.get(workId) : undefined
    sessionId ??= mappedSession
    let ownsExecutionOnSession = workId === undefined
    let legacyDirectCancel = false
    let ownedDeferredTurn = false
    let cancelledLiveAgent = false
    let cancelledAgentRef
    let cancelledTurn
    let unwindingTrack
    let claimSnapshot
    let directDeliveryKey
    const ownedSubagentChildIds = new Set()
    const collectCoordSubagentChildren = (targetWorkId) => {
      if (!targetWorkId || !coordDb || coordDb.isClosed?.()) return
      try {
        for (const w of coordDb.listWorks?.({ limit: null }) ?? []) {
          if (w.parentWorkId === targetWorkId && typeof w.meta?.child === 'string' && w.meta.child !== '') {
            ownedSubagentChildIds.add(w.meta.child)
          }
        }
        for (const wait of coordDb.listWaits?.({ workId: targetWorkId, kind: 'subagent' }) ?? []) {
          const cid = wait.meta?.childId ?? wait.targetId
          if (typeof cid === 'string' && cid !== '') ownedSubagentChildIds.add(cid)
        }
      } catch { /* best-effort */ }
    }
    if (workId) stoppingWorkIds.set(workId, (stoppingWorkIds.get(workId) ?? 0) + 1)
    try {
      if (workId && coordDb && !coordDb.readonly && !coordDb.isClosed()) {
        hookCoordDbTimerCleanup(coordDb)
        const existing = coordDb.getWork(workId)
        if (existing) {
          const execution = existing.status === 'stopped' ? executionSnapshot ?? existing : existing
          sessionId ??= execution.sessionId ?? rt.resolveLogicalSession?.(execution.logicalAddress)
          collectCoordSubagentChildren(workId)
          let memoryClaim = sessionId ? activeClaims.get(sessionId) : undefined
          const memoryOwnsTurn = memoryClaim?.workId === workId
            && (execution.claimToken == null || memoryClaim.claimToken === execution.claimToken)
            && (execution.activeDeliveryKey == null || memoryClaim.deliveryKey === execution.activeDeliveryKey)
          // A nested group synthesis can own a ready-queue token without being a scheduler claim.
          const groupDispatch = execution.kind === 'room_work' && execution.claimOwner === 'groups:round'
          if ((execution.status === 'running' || execution.status === 'waiting')
            && sessionId === execution.sessionId
            && (execution.claimToken == null || groupDispatch)
            && execution.meta?.activeDelivery?.idempotencyKey === execution.activeDeliveryKey
            && typeof execution.activeDeliveryKey === 'string' && execution.activeDeliveryKey !== '') {
            directDeliveryKey = execution.activeDeliveryKey
          }
          const durableOwnsTurn = execution.status === 'running'
            && execution.sessionId === sessionId
            && !groupDispatch
            && typeof execution.claimToken === 'string'
            && typeof execution.activeDeliveryKey === 'string'
            && Number.isInteger(execution.activeTurn)
          ownsExecutionOnSession = memoryClaim !== undefined ? memoryOwnsTurn : durableOwnsTurn
          if (!memoryClaim && durableOwnsTurn
            && (hasOpenTurnDeliveryEvidence(sessionId, execution.activeDeliveryKey)
              || hasOpenClaimedInboxEvidence(sessionId, execution.activeDeliveryKey))) {
            memoryClaim = {
              workId,
              claimToken: execution.claimToken,
              claimedRevision: execution.claimedRevision ?? execution.revision,
              claimedInboxSeq: execution.claimedInboxSeq ?? execution.lastDeliveredSeq ?? 0,
              deliveryKey: execution.activeDeliveryKey,
              throughSeq: execution.lastDeliveredSeq ?? execution.claimedInboxSeq ?? 0,
              logicalAddress: execution.logicalAddress,
            }
            activeClaims.set(sessionId, memoryClaim)
            activeWorkClaims.set(workId, sessionId)
          }
          claimSnapshot = ownsExecutionOnSession && memoryClaim !== undefined
            ? memoryClaim
            : undefined
          const { executionSnapshots, ...result } = coordDb.stopWork(workId, {
            reason, by, cascadeChildren, captureExecution: cascadeChildren,
          })
          clearUnarchivedHeldRetry(workId)
          settledResult = result
          childExecutions = executionSnapshots?.filter(child => child.workId !== workId) ?? []
          if (result.settled) emitWorkSettled({ outcome: 'stopped', ...result })
        } else {
          // Legacy pre-coordination snapshots carry no SQLite row.
          legacyDirectCancel = executionSnapshot === undefined
        }
      }

      if (typeof sessionId === 'string' && sessionId !== '') {
        // An open turn must prove the exact delivery; a durable row only records the attempt.
        const directAuthority = workId === undefined || legacyDirectCancel
        const ownsLiveCommittedTurn = () => {
          const claim = activeClaims.get(sessionId)
          if (claimSnapshot !== undefined && claim === claimSnapshot) {
            return hasOpenTurnDeliveryEvidence(sessionId, claimSnapshot.deliveryKey)
              || hasOpenClaimedInboxEvidence(sessionId, claimSnapshot.deliveryKey)
          }
          return claim === undefined
            && (hasOpenTurnDeliveryEvidence(sessionId, directDeliveryKey)
              || hasOpenClaimedInboxEvidence(sessionId, directDeliveryKey))
        }
        // Verify ownership BEFORE touching subagents: when this work owns the live turn, stop
        // the session's subagents; otherwise (e.g. parent turn finished and work is `waiting`
        // on its background helper), stop ONLY subagents provably owned by this work so
        // helpers belonging to another turn are never interrupted.
        const preAuthorized = directAuthority || ownsLiveCommittedTurn()
        if (claimSnapshot !== undefined || (preAuthorized && directDeliveryKey !== undefined)) {
          ownedDeferredTurn = true
        }
        if (preAuthorized) {
          await rt.stopSubagents?.(sessionId).catch((error) => {
            warnPersistenceError(rt, `stopping subagents for ${sessionId}`, error, { disposed })
          })
          await rt.stopDispatchedSessions?.(sessionId, workId ? { workId } : undefined).catch((error) => {
            warnPersistenceError(rt, `stopping dispatched sessions for ${sessionId}`, error, { disposed })
          })
        } else if (workId) {
          for (const childId of rt.subagentsForWork?.(sessionId, workId) ?? []) {
            ownedSubagentChildIds.add(childId)
          }
          if (ownedSubagentChildIds.size > 0) {
            await rt.stopSubagents?.(sessionId, { workId, childIds: [...ownedSubagentChildIds] }).catch((error) => {
              warnPersistenceError(rt, `stopping subagents for ${sessionId} (${workId})`, error, { disposed })
            })
          }
          await rt.stopDispatchedSessions?.(sessionId, { workId }).catch((error) => {
            warnPersistenceError(rt, `stopping dispatched sessions for ${sessionId} (${workId})`, error, { disposed })
          })
        }
        const matchesWorkInput = msg => workId && (
          msg?.source?.coordWorkId === workId || msg?.source?.exchangeId === workId
          || (directDeliveryKey !== undefined && matchesIdempotency(msg?.source, directDeliveryKey))
        )
        const postAuthorized = directAuthority || ownsLiveCommittedTurn()
        let agent = ctx.get?.('agents')?.get?.(sessionId)
        let matchingQueuedInput = false
        if (agent === undefined && !postAuthorized && workId) {
          // Inspect durable input without loading an unrelated cold session.
          const inbox = await rt.readSessionInbox?.(sessionId, { allowHydration: false }).catch(() => undefined)
          agent = inbox?.agent ?? ctx.get?.('agents')?.get?.(sessionId)
          matchingQueuedInput = [...(inbox?.nextStep ?? []), ...(inbox?.nextTurn ?? [])].some(matchesWorkInput)
        }
        let hydrated = false
        const hydrationAuthorized = directAuthority || ownsLiveCommittedTurn()
        if (agent === undefined && (hydrationAuthorized || matchingQueuedInput)) {
          agent = await rt.resolveAgent?.(sessionId).catch(() => undefined)
          hydrated = agent !== undefined
        }
        if (agent) {
          // A turn can commit or be replaced while subagents stop or the session loads.
          const stillOwnsExecutionOnSession = directAuthority || ownsLiveCommittedTurn()
          let cancelledAgent = false
          if (stillOwnsExecutionOnSession && agent.status === 'running' && typeof agent.cancel === 'function') {
            const turn = rt.live?.get?.(sessionId)?.turn
            try {
              agent.cancel({ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true })
              cancelledAgent = true
              cancelledLiveAgent = true
              cancelledAgentRef = agent
              ownedDeferredTurn = true
              if (typeof agent.whenIdle === 'function') {
                let tokens = unwindingCancelledSessions.get(sessionId)
                if (tokens === undefined) unwindingCancelledSessions.set(sessionId, tokens = new Set())
                const token = {}
                tokens.add(token)
                unwindingTrack = { sessionId, token }
              }
              if (Number.isInteger(turn)) {
                cancelledTurn = turn
                cancelledTurns.push({ sessionId, turn })
              } else {
                const observed = latestObservedTurn.get(sessionId)
                if (observed?.active === true && Number.isInteger(observed.turn)) {
                  cancelledTurn = observed.turn
                } else {
                  const openTurns = turnDeliveryEvidence.get(sessionId)
                  if (openTurns?.size === 1) {
                    const onlyTurn = openTurns.keys().next().value
                    if (Number.isInteger(onlyTurn)) cancelledTurn = onlyTurn
                  }
                }
              }
            } catch (error) {
              warnPersistenceError(rt, `cancelling running agent for ${sessionId}`, error, { disposed })
            }
          }
          try {
            let removed = false
            for (const msg of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
              if (!matchesWorkInput(msg)) continue
              try {
                removed = agent.inbox?.remove?.(msg.id) === true || removed
              } catch (error) {
                warnPersistenceError(rt, `removing queued inbox message ${msg.id} for ${sessionId}`, error, { disposed })
              }
            }
            if (hydrated && removed) await ctx.sessions?.flush?.(agent.session)
          } catch (error) {
            warnPersistenceError(rt, `sweeping queued inbox for ${sessionId}`, error, { disposed })
          }
          if (cancelledAgent && typeof rt.redriveInbox === 'function'
            && !(typeof by === 'string' && by.startsWith('roster:'))
            && !deferredReleaseSessions.has(sessionId)
            && !isSessionKnownArchived(sessionId)
            && ((agent.inbox?.nextTurn?.length ?? 0) > 0 || (agent.inbox?.nextStep?.length ?? 0) > 0)) {
            const redrive = rt.redriveInbox
            void agent.whenIdle?.().then(() => {
              if (disposed || deferredReleaseSessions.has(sessionId) || isSessionKnownArchived(sessionId)) return
              redrive(agent)
            }).catch((error) => {
              warnPersistenceError(rt, `redriving inbox for ${sessionId}`, error, { disposed })
            })
          }
        }
      }
    } finally {
      // Neither an inbox sweep error nor any other failure above may strand the claim or stall the
      // scheduler: release them in `finally` so queued works behind this one always keep flowing.
      if (workId) {
        try {
          const currentMappedSession = activeWorkClaims.get(workId)
          if (currentMappedSession) {
            activeWorkClaims.delete(workId)
            if (activeClaims.get(currentMappedSession)?.workId === workId) activeClaims.delete(currentMappedSession)
          }
        } catch (error) {
          warnPersistenceError(rt, `releasing active claim for ${workId}`, error, { disposed })
        }
        const holds = (stoppingWorkIds.get(workId) ?? 1) - 1
        if (holds > 0) stoppingWorkIds.set(workId, holds)
        else stoppingWorkIds.delete(workId)
      }
      const releaseUnwindingHold = () => {
        if (unwindingTrack === undefined) return
        const tokens = unwindingCancelledSessions.get(unwindingTrack.sessionId)
        if (tokens !== undefined) {
          tokens.delete(unwindingTrack.token)
          if (tokens.size === 0) unwindingCancelledSessions.delete(unwindingTrack.sessionId)
        }
        unwindingTrack = undefined
      }
      const ignoreKey = cancelledLiveAgent ? (claimSnapshot?.deliveryKey ?? directDeliveryKey) : undefined
      const endedTurn = workId === undefined && cancelledLiveAgent ? cancelledTurn : undefined
      const finishDeferredRelease = () => {
        releaseUnwindingHold()
        if (disposed || !ownedDeferredTurn || typeof sessionId !== 'string' || sessionId === '') return
        if (!deferredReleaseSessions.has(sessionId) || activeClaims.get(sessionId) !== undefined) return
        maybeFinalizeDeferredSessionRelease(sessionId, {
          ...(ignoreKey !== undefined ? { ignoreDeliveryKey: ignoreKey } : {}),
          ...(endedTurn !== undefined ? { endedTurn } : {}),
        })
      }
      if (cancelledLiveAgent && typeof cancelledAgentRef?.whenIdle === 'function' && unwindingTrack !== undefined) {
        void Promise.resolve(cancelledAgentRef.whenIdle()).catch(() => {}).then(finishDeferredRelease)
      } else {
        finishDeferredRelease()
      }
      queueMicrotask(() => kickSchedulerSafe())
    }

    if (childExecutions.length > 0) {
      const children = await abortWorkExecution({ executionSnapshots: childExecutions }, { reason, by })
      cancelledTurns.push(...children.cancelledTurns)
    }
    return { stopped: Boolean(settledResult?.settled || sessionId), work: settledResult?.work, cancelledTurns }
  }

  // Single-flight coalescing for cold `sessionQuery.observeSession` reads. DSH's
  // `SessionObservationReader` has a small LRU cache (5 entries) and does not coalesce
  // concurrent cold misses; sharing an in-flight read avoids parallel full-log parses of
  // the same cold `.jsonl` file while still honoring each caller's independent AbortSignal.
  const inFlightColdObservations = new Map() // sessionId -> { query, controller, waiters, done, promise }

  ctx.effect?.(() => () => {
    disposed = true
    offAdopted?.()
    offSessionReleased?.()
    offSessionUnarchiving?.()
    offInboxClaimed?.()
    offAgentStatus?.()
    offAgentDisposed?.()
    offNoteCacheArchived?.()
    sessionNoteCacheById.clear()
    deferredReleaseSessions.clear()
    unwindingCancelledSessions.clear()
    pendingDeferredEvictionSweeps.clear()
    deferredEvictedHeldAdoptions.clear()
    inFlightPreWakeAdoptions.clear()
    unarchivingSessions.clear()
    inFlightUnarchivedHeldRecoveries.clear()
    if (activeHeldRecoveryScan !== null) {
      const staleScan = activeHeldRecoveryScan
      activeHeldRecoveryScan = null
      while (staleScan.queue.length > 0) {
        staleScan.queue.shift()?.onDone(undefined)
      }
    }
    for (const entry of unarchivedHeldRetryState.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
    }
    unarchivedHeldRetryState.clear()
    for (const tokens of pendingReleaseReconciles.values()) {
      for (const token of tokens) {
        token.cancelled = true
        if (token.timer !== undefined) clearTimeout(token.timer)
      }
    }
    pendingReleaseReconciles.clear()
    clearRetryTimer()
    clearReconcileTimer()
    idleWatchers.clear()
    activeClaims.clear()
    activeWorkClaims.clear()
    for (const byWork of heldAdoptions.values()) byWork.clear()
    heldAdoptions.clear()
    adoptionRecoveryClaims.clear()
    adoptionActivationRetryAttempts.clear()
    for (const state of activeSessionGenerations.values()) state.gen += 1
    activeSessionGenerations.clear()
    for (const timer of heldAdoptionRetryTimers.values()) clearTimeout(timer)
    heldAdoptionRetryTimers.clear()
    clearPendingContinuationRetryTimer()
    stoppingWorkIds.clear()
    fallbackYieldedSessions.clear()
    recentFallbackYieldTurns.clear()
    pendingFallbackNoteAcks.clear()
    turnDeliveryEvidence.clear()
    claimedInboxEvidence.clear()
    turnObservedUserMessages.clear()
    preStepAcceptedContinuations.clear()
    pendingContinuationFlushes.clear()
    pendingCommittedNoteFlushes.clear()
    latestObservedTurn.clear()
    pendingBotIds.clear()
    pendingWorkIds.clear()
    pendingPumpAll = false
    pendingAttachWorks.clear()
    pendingTurnVerifications.clear()
    pendingStrandedVerifications.clear()
    for (const workId of transientRetryTimers.keys()) clearTransientRetryTimer(workId)
    for (const off of coordDbUnsubscribers.splice(0)) {
      try { off() } catch { /* best-effort listener cleanup during disposal */ }
    }
    dispatchErrorListeners.clear()
    workSettledListeners.clear()
    for (const flight of inFlightColdObservations.values()) {
      flight.done = true
      try { flight.controller.abort() } catch { /* ignore abort errors during plugin dispose */ }
    }
    inFlightColdObservations.clear()
  }, 'ds-bot: dsh adapter')

  function abortedObservationResult(signal) {
    return {
      status: 'error',
      error: Object.assign(new Error('session observation was aborted'), {
        code: 'SESSION_QUERY_ABORTED',
        cause: signal?.reason,
      }),
    }
  }

  function awaitColdObservationFlight(sessionId, flight, signal) {
    if (signal?.aborted) return Promise.resolve(abortedObservationResult(signal))
    flight.waiters += 1
    return new Promise((resolve) => {
      let settled = false
      const release = () => {
        if (settled) return
        settled = true
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        flight.waiters -= 1
        if (flight.waiters <= 0 && !flight.done) {
          flight.done = true
          if (inFlightColdObservations.get(sessionId) === flight) inFlightColdObservations.delete(sessionId)
          try { flight.controller.abort(signal?.reason) } catch { /* ignore abort errors when last waiter cancels */ }
        }
      }
      const onAbort = signal ? () => {
        release()
        resolve(abortedObservationResult(signal))
      } : null
      if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true })
      flight.promise.then((result) => {
        if (settled) return
        release()
        resolve(result)
      })
    })
  }

  // Shared durable session evidence reader used by `bot-tasks.js` and `channel.js`.
  // Works on official DSH (`sessionQuery.observeSession` / `inspectSession` / `readSession`,
  // `sessionPersistence.open`, `sessionController.inspect` / `page`), live loaded sessions,
  // distinguishing missing sessions from I/O failures so recovery fails closed on errors,
  // and reporting `persisted: true` ONLY when events are proven to come from persisted
  // storage (never from a live-preferred switch or unflushed in-memory Session).
  async function readSessionEvidence(sessionId, signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS), options = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { status: 'not_found', events: [], persisted: true, source: 'persisted' }
    }
    const preferPersisted = options?.preferPersisted === true
    const agentsSvc = serviceOf(ctx, 'agents')
    const sessionsSvc = serviceOf(ctx, 'sessions')
    const getLiveSession = () => (
      (typeof agentsSvc?.get === 'function' ? agentsSvc.get(sessionId)?.session : undefined)
      ?? (typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined)
    )
    const liveSession = preferPersisted ? undefined : getLiveSession()
    const liveEvents = typeof liveSession?.snapshotEvents === 'function' ? liveSession.snapshotEvents() : undefined

    const preferLiveIfNewer = (result) => {
      if (!preferPersisted && Array.isArray(liveEvents) && liveEvents.length > 0) {
        if (result.status === 'not_found') return { status: 'ok', events: liveEvents, persisted: false, source: 'live' }
        if (result.status === 'ok' && liveEvents.length > result.events.length) {
          return { status: 'ok', events: liveEvents, persisted: false, source: 'live' }
        }
      }
      return result
    }

    const query = serviceOf(ctx, 'sessionQuery')
    // Prefer point observation (`observeSession`) over `inspectSession` and `readSession`:
    // `observeSession` avoids `readSession`'s full-corpus `list()` preflight AND exposes
    // `obs.source` ('prepared' vs 'live') so durability callers never mistake a mid-read
    // live-preferred switch for persisted disk evidence.
    if (typeof query?.observeSession === 'function') {
      if (getLiveSession() === undefined && !signal?.aborted) {
        let flight = inFlightColdObservations.get(sessionId)
        if (flight === undefined || flight.query !== query || flight.done) {
          const controller = new AbortController()
          flight = { query, controller, waiters: 0, done: false, promise: null }
          inFlightColdObservations.set(sessionId, flight)
          const currentFlight = flight
          currentFlight.promise = (async () => {
            let obs
            try {
              obs = await query.observeSession(sessionId, { projectionMode: 'none', signal: controller.signal })
              const events = Array.isArray(obs?.events) ? [...obs.events] : []
              const isPrepared = obs?.source === 'prepared'
              const source = isPrepared ? 'persisted' : (obs?.source === 'live' ? 'live' : 'unknown')
              return { status: 'ok', events, persisted: isPrepared, source }
            } catch (error) {
              if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
                return { status: 'not_found', events: [], persisted: true, source: 'persisted' }
              }
              return { status: 'error', error }
            } finally {
              currentFlight.done = true
              if (inFlightColdObservations.get(sessionId) === currentFlight) {
                inFlightColdObservations.delete(sessionId)
              }
              try { obs?.[Symbol.dispose]?.() } catch { /* best-effort dispose of cold observation handle */ }
            }
          })()
        }
        const shared = await awaitColdObservationFlight(sessionId, flight, signal)
        if (shared.status === 'ok') {
          return preferLiveIfNewer({ ...shared, events: [...shared.events] })
        }
        if (shared.status === 'not_found') {
          return preferLiveIfNewer({ ...shared, events: [] })
        }
        return shared
      }
      let obs
      try {
        obs = await query.observeSession(sessionId, { projectionMode: 'none', signal })
        const events = Array.isArray(obs?.events) ? [...obs.events] : []
        const isPrepared = obs?.source === 'prepared'
        const source = isPrepared ? 'persisted' : (obs?.source === 'live' ? 'live' : 'unknown')
        return preferLiveIfNewer({ status: 'ok', events, persisted: isPrepared, source })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: true, source: 'persisted' })
        }
        return { status: 'error', error }
      } finally {
        try { obs?.[Symbol.dispose]?.() } catch { /* best-effort observer disposal */ }
      }
    }
    const persistence = serviceOf(ctx, 'sessionPersistence')
    if (typeof persistence?.open === 'function' && getLiveSession() === undefined) {
      let handle
      try {
        handle = await persistence.open(sessionId, 'read', signal ? { signal } : undefined)
        const read = await handle.read(0, undefined, signal ? { signal } : undefined)
        const events = Array.isArray(read?.events) ? [...read.events] : []
        const stayedCold = getLiveSession() === undefined
        return preferLiveIfNewer({
          status: 'ok',
          events,
          persisted: stayedCold,
          source: stayedCold ? 'persisted' : 'unknown',
        })
      } catch (error) {
        if (error?.name === 'SessionPersistenceNotFoundError' || isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: true, source: 'persisted' })
        }
        return { status: 'error', error }
      } finally {
        try { await handle?.close?.() } catch { /* best-effort handle cleanup */ }
      }
    }
    if (typeof query?.inspectSession === 'function') {
      try {
        const events = await query.inspectSession(sessionId, session => session?.snapshotEvents?.() ?? [], signal)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(events) ? events : [], persisted: false, source: 'unknown' })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return { status: 'error', error }
      }
    }
    if (typeof query?.readSession === 'function') {
      try {
        const seen = await query.readSession(sessionId)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(seen?.events) ? seen.events : [], persisted: false, source: 'unknown' })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return { status: 'error', error }
      }
    }
    const controller = ctx.sessionController
    if (typeof controller?.inspect === 'function') {
      try {
        const seen = await controller.inspect(sessionId, signal)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(seen?.events) ? seen.events : [], persisted: false, source: 'unknown' })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return { status: 'error', error }
      }
    }
    if (hasSessionEventsReader(ctx.sessionController) && typeof rt.eventsBackwards === 'function') {
      try {
        const collected = []
        const read = {}
        for await (const event of rt.eventsBackwards(sessionId, signal, 50, read)) {
          collected.push(event)
        }
        collected.reverse()
        if (collected.length === 0 && read.complete) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return preferLiveIfNewer({ status: 'ok', events: collected, persisted: false, source: 'unknown' })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return { status: 'error', error }
      }
    }
    if (!preferPersisted && Array.isArray(liveEvents)) {
      return { status: 'ok', events: liveEvents, persisted: false, source: 'live' }
    }
    return { status: 'unavailable' }
  }

  // Rebinds any SQLite works attached to `fromSessionId` onto `toSessionId` so unread
  // zero-wake notes survive part switches and missing-session recovery (#2004).
  const moveSilentNotes = async (fromSessionId, toSessionId) => {
    if (typeof fromSessionId !== 'string' || fromSessionId === '' || typeof toSessionId !== 'string' || toSessionId === '' || fromSessionId === toSessionId) return
    invalidateSessionNoteEventCache(fromSessionId)
    invalidateSessionNoteEventCache(toSessionId)
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.readonly || coordDb.isClosed()) return
    try {
      const works = coordDb.listWorks({ limit: 500 }).filter(w => w.sessionId === fromSessionId)
      for (const w of works) {
        try {
          if (typeof coordDb.transaction === 'function') {
            coordDb.transaction(() => {
              coordDb.rebindSession(w.workId, toSessionId)
            })
          } else {
            coordDb.rebindSession(w.workId, toSessionId)
          }
        } catch (error) {
          if (isWriteLeaseLossError(error)) throw error
          warnPersistenceError(rt, `rebinding silent notes for ${w.workId} from ${fromSessionId} to ${toSessionId}`, error, { disposed })
          if (isSqliteBusyError(error)) break
        }
      }
    } catch (error) {
      warnPersistenceError(rt, `moving silent notes from ${fromSessionId} to ${toSessionId}`, error, { disposed })
    }
    rt.moveDispatchedSessions?.(fromSessionId, toSessionId)
  }

  function retireForegroundNotes(botId, freshId) {
    invalidateSessionNoteEventCache(freshId)
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.readonly || coordDb.isClosed()) return
    const work = coordDb.getForegroundWork(botId)
    if (work === undefined) return
    coordDb.transaction(() => {
      for (const note of coordDb.listInbox(work.workId, { unreadOnly: true, kind: 'note', limit: Infinity })) {
        if (note.kind === 'note' && !currentNote(work, note)) coordDb.ackInboxSeq(work.workId, note.seq)
      }
      coordDb.rebindSession(work.workId, freshId)
    })
  }

  function rotateCoordRetryDelivery({ sessionId, workId, claimToken, expectedDeliveryKey, nextDeliveryKey }) {
    if (typeof workId !== 'string' || workId === '' || typeof nextDeliveryKey !== 'string' || nextDeliveryKey === '') {
      return false
    }
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb) || typeof coordDb.rotateDeliveryKey !== 'function') return false
    const active = typeof sessionId === 'string' && sessionId !== '' ? activeClaims.get(sessionId) : undefined
    if (active !== undefined) {
      if (active.workId !== workId) return false
      if (typeof claimToken === 'string' && claimToken !== '' && active.claimToken !== claimToken) return false
      if (typeof expectedDeliveryKey === 'string' && expectedDeliveryKey !== '' && active.deliveryKey !== expectedDeliveryKey) return false
    }
    const res = coordDb.rotateDeliveryKey({ workId, claimToken, expectedDeliveryKey, nextDeliveryKey })
    if (res?.rotated !== true) return false
    if (active !== undefined && active.workId === workId) {
      active.deliveryKey = nextDeliveryKey
    }
    return true
  }

  Object.assign(rt, {
    dshCapabilities,
    kickScheduler,
    reconcileScheduler,
    recoverUnarchivedHeldWorks,
    isSessionReleaseDeferred: sessionId => typeof sessionId === 'string' && deferredReleaseSessions.has(sessionId),
    recoverStrandedForegroundWork,
    recoverStrandedRunningWork,
    recoverStrandedRunningWorkAsync,
    isPendingAttachWork: workId => pendingAttachWorks.has(workId),
    isWorkDispatching: workId => typeof workId === 'string' && isWorkDispatching(workId),
    isWorkStopping: workId => typeof workId === 'string' && stoppingWorkIds.has(workId),
    awaitPendingTurnVerification: async (workId) => {
      if (typeof workId !== 'string' || workId === '') return
      const pending = pendingTurnVerifications.get(workId)
      if (pending !== undefined) await pending.promise?.catch(() => {})
    },
    dispatchNote,
    drainPendingNotes,
    moveSilentNotes,
    movePartDeliveryClaim,
    noteHeldPartDeliveryRecovery,
    retireForegroundNotes,
    queryDeliveryStatus,
    readSessionEvidence,
    registerPromptGate,
    yieldToolTurn,
    wasFallbackYielded,
    abortWorkExecution,
    markWorkDeliveredPairs,
    hasActiveWorkClaim(workId, claimToken) {
      if (typeof workId !== 'string' || workId === '') return false
      const sid = activeWorkClaims.get(workId)
      if (sid === undefined) return false
      const claim = activeClaims.get(sid)
      if (claim === undefined || claim.workId !== workId) return false
      return claimToken === undefined || claim.claimToken === claimToken
    },
    hasActiveSessionClaim(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      return pruneStaleActiveClaim(sessionId) !== undefined
    },
    activeWorkIdOf(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return undefined
      return pruneStaleActiveClaim(sessionId)?.workId
    },
    adoptActiveDelivery,
    seedAdoptedLiveTurnEvidence,
    adoptDirectContinuation,
    adoptDispatchedSessionContinuation,
    onDispatchedSessionEnded,
    releaseAdoptedDispatchedContinuation,
    rotateCoordRetryDelivery,
    sendDirectContinuation,
    scanPendingDirectContinuations,
    adoptQueuedDelivery: (work, sessionId) => adoptActiveDelivery(work, sessionId, { status: 'queued' }),
    onWorkSettled,
    emitWorkSettled,
    settleUnadmittedDelivery(sessionId, turn, info, failure, { toolCount } = {}) {
      const active = activeClaims.get(sessionId)
      if (active !== undefined && !infoMatchesClaim(info, active)) return false
      notifyTurnLifecycle({
        type: failure === undefined ? 'turn/aborted' : 'turn/failed', sessionId, turn, info,
        reasonKind: failure === undefined ? 'aborted' : 'error',
        isUserTurn: false, hadUserMessage: false,
        ...(Number.isFinite(toolCount) ? { toolCount } : {}),
        ...(failure === undefined ? {} : { failure }),
      })
      return true
    },
    notifyTurnLifecycle,
  })
  const initialCoordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
  if (initialCoordDb && !initialCoordDb.isClosed?.()) hookCoordDbTimerCleanup(initialCoordDb)
}
