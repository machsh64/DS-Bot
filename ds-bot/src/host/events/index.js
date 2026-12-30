// Unified Event-Driven Watch Engine host module (`ds-bot/src/host/events/`).
//
// Combines:
//   - Canonical EventEnvelope with explicit trust boundaries (`internal` | `external_untrusted`)
//   - Monthly sharded event ledger (`events-YYYY-MM` + `events-priv-<botId>-YYYY-MM`)
//   - Unified persistent Watch store (`watches.json`) + Fast Path guardrails + DLQ replay
//   - External polling engines (`github`, `http`/RSS, `folder`, `mail`)
//   - Internal zero-token watchers (`session`, `work`, `room`, `watchdog`)
//   - Bot native tools (`watch`, `unwatch`, `list_watches`, `read_event`)
//   - Silent next-turn `agent/pre-step` context injection (`mode: 'context'`)
//   - Frozen local channel endpoints + `POST /v1/events` ingestor (`rt.eventsIngest`)
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { canWatchReceiveEvent, mergeCausalChains, normalizeTrust } from './envelope.js'
import { createInternalWatchRunner, INTERNAL_WATCH_KINDS } from './internal.js'
import { createEventLedger, MAX_EVENT_PAYLOAD_BYTES, normalizeEventPayload, sliceUtf8 } from './ledger.js'
import { getsThrough } from './only.js'
import { createProbeRunner, EXTERNAL_WATCH_KINDS } from './probes.js'
import { createEventRouter, normalizeAlertTargets, normalizeMode, shouldDismissAlertItem, WATCH_KIND_SET } from './router.js'
import { registerWatchTools } from './tools.js'
import { headOf } from '../text.js'

const LOCK_SYNC_MS = 5_000
const RECOVERY_RETRY_BASE_MS = 2_000
const RECOVERY_RETRY_MAX_MS = 60_000
const STALE_RECOVERY_UNWIND_MS = 5_000
const PAUSE_ALERTS_MAX = 40
const ACTIVE_AGENT_STATUSES = new Set(['running', 'thinking', 'working'])
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const forbidden = message => Object.assign(new Error(message), { code: 'bot/refused' })

function createLeaseFence(rt) {
  let generation = 0
  let activeKey = null
  let activeLease = undefined
  const onTakeoverListeners = []
  const onLostListeners = []

  function currentLeaseSnapshot() {
    if (rt.readOnly?.() !== undefined) return null
    if (typeof rt.teamWriteLease === 'function') {
      const lease = rt.teamWriteLease()
      if (!lease) return null
      return { key: `${lease.access}:${lease.epoch}:${lease.serial}`, lease }
    }
    return { key: 'writable', lease: undefined }
  }

  function sync({ forceReload = false } = {}) {
    const snap = currentLeaseSnapshot()
    if (snap === null) {
      if (activeKey !== null) {
        generation += 1
        activeKey = null
        activeLease = undefined
        for (const fn of onLostListeners) fn(generation)
      }
      return null
    }
    if (forceReload || snap.key !== activeKey) {
      generation += 1
      activeKey = snap.key
      activeLease = snap.lease
      const token = Object.freeze({ generation, key: activeKey, lease: activeLease })
      for (const fn of onTakeoverListeners) fn(token)
      return token
    }
    return Object.freeze({ generation, key: activeKey, lease: activeLease })
  }

  function capture() {
    const token = sync()
    if (!token) {
      throw Object.assign(new Error(rt.readOnly?.() || 'Host is read-only'), { code: 'bot/read-only' })
    }
    return token
  }

  function tryCapture() {
    return sync()
  }

  function isCurrent(token) {
    if (!token) return false
    const snap = currentLeaseSnapshot()
    return snap !== null && token.generation === generation && snap.key === activeKey && token.key === activeKey
  }

  function assertCurrent(token, context = 'events') {
    if (!isCurrent(token)) {
      throw Object.assign(new Error(`ds-bot lost the state lock (${context})`), { code: 'ELOCKLOST' })
    }
  }

  return {
    sync,
    capture,
    tryCapture,
    isCurrent,
    assertCurrent,
    generation: () => generation,
    isWritable: () => currentLeaseSnapshot() !== null,
    onTakeover: (fn) => { onTakeoverListeners.push(fn) },
    onLost: (fn) => { onLostListeners.push(fn) },
  }
}

export function install(rt) {
  const { ctx } = rt
  const eventLedger = createEventLedger(rt)
  const leaseFence = createLeaseFence(rt)
  const pauseAlerts = []
  const activeSessionCausal = new Map() // sessionId -> { chain, botId, roomId }
  const activeBotCausal = new Map() // botId -> { sessionId, roomId, chain }
  const activeAgentSessions = new Set() // sessionIds currently in a non-terminal agent/status
  let recoveryInFlight = null
  let recoveryInFlightGen = null
  let activeRecoveryExecution = null
  let recoveryRetryRequestedWhileInFlight = false
  let recoveredGeneration = null
  let recoveryRetryTimer = null
  let cancelStaleUnwindWait = null
  let recoveryRetryAttempt = 0
  let nextRecoveryRetryAt = 0
  let effectDisposed = false

  function clearRecoveryRetryTimer() {
    if (recoveryRetryTimer !== null) {
      clearTimeout(recoveryRetryTimer)
      recoveryRetryTimer = null
    }
    if (cancelStaleUnwindWait !== null) {
      const cancel = cancelStaleUnwindWait
      cancelStaleUnwindWait = null
      cancel()
    }
  }

  function clearSessionCausal(sessionId, { botId } = {}) {
    if (!sessionId) return
    const existing = activeSessionCausal.get(sessionId)
    activeSessionCausal.delete(sessionId)
    const resolvedBotId = botId ?? existing?.botId ?? rt.selfOf?.(sessionId) ?? rt.chatOwners?.get(sessionId)
    if (resolvedBotId && activeBotCausal.get(resolvedBotId)?.sessionId === sessionId) {
      activeBotCausal.delete(resolvedBotId)
    } else {
      for (const [bid, entry] of activeBotCausal.entries()) {
        if (entry?.sessionId === sessionId) activeBotCausal.delete(bid)
      }
    }
  }

  function scheduleClearSessionCausal(sessionId) {
    if (!sessionId) return
    const expectedSessionEntry = activeSessionCausal.get(sessionId)
    const expectedBotEntries = []
    for (const [bid, entry] of activeBotCausal.entries()) {
      if (entry?.sessionId === sessionId) expectedBotEntries.push([bid, entry])
    }
    if (expectedSessionEntry === undefined && expectedBotEntries.length === 0) return
    queueMicrotask(() => {
      if (expectedSessionEntry !== undefined && activeSessionCausal.get(sessionId) === expectedSessionEntry) {
        activeSessionCausal.delete(sessionId)
      }
      for (const [bid, entry] of expectedBotEntries) {
        if (activeBotCausal.get(bid) === entry) {
          activeBotCausal.delete(bid)
        }
      }
    })
  }

  function clearBotCausal(botId) {
    if (!botId) return
    const entry = activeBotCausal.get(botId)
    if (entry?.sessionId) {
      activeSessionCausal.delete(entry.sessionId)
      activeAgentSessions.delete(entry.sessionId)
    }
    activeBotCausal.delete(botId)
    activeAgentSessions.delete(botId)
    for (const [sid, meta] of Array.from(activeSessionCausal.entries())) {
      const owner = meta?.botId ?? rt.selfOf?.(sid) ?? rt.chatOwners?.get(sid)
      if (owner === botId || sid === botId) {
        activeSessionCausal.delete(sid)
        activeAgentSessions.delete(sid)
      }
    }
    for (const sid of Array.from(activeAgentSessions)) {
      const owner = rt.selfOf?.(sid) ?? rt.chatOwners?.get(sid)
      if (owner === botId || sid === botId) activeAgentSessions.delete(sid)
    }
  }

  function clearRoomCausal(roomId) {
    if (!roomId) return
    for (const [sid, meta] of Array.from(activeSessionCausal.entries())) {
      if (meta?.roomId === roomId || rt.groupOwners?.get(sid)?.roomId === roomId || rt.roomOwners?.get?.(sid) === roomId || sid === roomId) {
        activeAgentSessions.delete(sid)
        clearSessionCausal(sid, { botId: meta?.botId ?? undefined })
      }
    }
    for (const [bid, entry] of Array.from(activeBotCausal.entries())) {
      if (entry?.roomId === roomId) {
        if (entry.sessionId) activeAgentSessions.delete(entry.sessionId)
        activeBotCausal.delete(bid)
      }
    }
    for (const sid of Array.from(activeAgentSessions)) {
      if (rt.groupOwners?.get(sid)?.roomId === roomId || rt.roomOwners?.get?.(sid) === roomId || sid === roomId) {
        activeAgentSessions.delete(sid)
      }
    }
  }

  const clearPauseAlerts = (predicate) => {
    let removed = 0
    for (let i = pauseAlerts.length - 1; i >= 0; i -= 1) {
      if (predicate(pauseAlerts[i])) {
        pauseAlerts.splice(i, 1)
        removed += 1
      }
    }
    if (removed > 0) rt.inboxChanged?.()
    return removed
  }

  const pushPauseAlert = async (watch, reason) => {
    const label = watch?.name || watch?.id || 'watch'
    const botId = watch?.target?.kind === 'bot' ? watch.target.botId : undefined
    const roomId = watch?.target?.kind === 'room' ? watch.target.roomId : undefined
    pauseAlerts.unshift({
      kind: 'event-alert',
      group: 'fix',
      ref: watch?.id ?? `alert:${Date.now()}`,
      at: Date.now(),
      ...(botId ? { botId, sessionId: rt.chatOf?.(botId) } : {}),
      ...(roomId ? { roomId, sessionId: rt.roomOf?.(roomId) ? rt.sessionOfRoom?.(rt.roomOf(roomId)) : undefined } : {}),
      text: `Watch "${label}" paused: ${reason}`,
    })
    if (pauseAlerts.length > PAUSE_ALERTS_MAX) pauseAlerts.length = PAUSE_ALERTS_MAX
    rt.inboxChanged?.()
    if (rt.readOnly?.() === undefined) {
      const privateBotId = privateBotIdForTarget(watch?.target, watch?.createdBy, null, watch?.config?.botId)
      await eventLedger.recordEvent({
        watchId: watch?.id ?? null,
        source: { kind: 'host', id: watch?.id ?? 'events', name: label },
        trust: 'internal',
        eventType: 'events.probe_paused',
        threadKey: `watch:${watch?.id ?? 'unknown'}`,
        entityKey: `watch:${watch?.id ?? 'unknown'}`,
        title: `Watch "${label}" paused`,
        summary: `Watch "${label}" paused: ${reason}`,
        body: String(reason),
        target: watch?.target ?? null,
        auditOnly: true,
      }, { privateBotId }).catch(() => {})
    }
  }

  let probes = null
  let internal = null

  const router = createEventRouter(rt, eventLedger, {
    leaseFence,
    verifyWatchEnable: (watch, enableCtx) => {
      probes?.verifyWatchEnable?.(watch, enableCtx)
    },
    onCircuitBreak: async (watch, _event, reason) => {
      await pushPauseAlert(watch, reason)
    },
    onWatchChanged: (watch, action) => {
      if (watch?.id && (
        action === 'resumed'
        || action === 'deleted'
        || (action === 'toggled' && watch.status !== 'paused')
        || (action === 'updated' && watch.enabled === true && watch.status === 'active')
      )) {
        clearPauseAlerts(a => a.ref === watch.id)
      }
      probes?.onWatchChanged(watch, action)
      internal?.onWatchChanged(watch, action)
    },
    onWatchResume: (watch) => {
      if (watch?.id) clearPauseAlerts(a => a.ref === watch.id)
      probes?.onWatchResume(watch)
    },
    onRecoveryNeeded: (token) => {
      notifyRecoveryNeeded(token)
    },
    onRecoverySettled: (token) => {
      notifyRecoverySettled(token)
    },
  })

  function notifyRecoverySettled(token) {
    if (effectDisposed || !token || !leaseFence.isCurrent(token)) return
    if (recoveryInFlight && recoveryInFlightGen === token.generation) return
    clearRecoveryRetryTimer()
    recoveryRetryRequestedWhileInFlight = false
    recoveredGeneration = token.generation
    recoveryRetryAttempt = 0
    nextRecoveryRetryAt = 0
  }

  function notifyRecoveryNeeded(token) {
    if (effectDisposed || !token || !leaseFence.isCurrent(token)) return
    if (rt.hasLoaded?.() === false) return
    if (recoveryInFlight && recoveryInFlightGen === token.generation) {
      recoveryRetryRequestedWhileInFlight = true
      return
    }
    if (recoveredGeneration === token.generation) {
      recoveredGeneration = null
      recoveryRetryAttempt = 0
      nextRecoveryRetryAt = 0
    }
    if (recoveryRetryTimer === null) {
      scheduleRecoveryRetry(token)
    }
  }

  function scheduleRecoveryRetry(token) {
    if (effectDisposed || !token || !leaseFence.isCurrent(token)) return
    const rawBase = Number(rt.config?.events?.recoveryRetryMs)
    const baseMs = Number.isFinite(rawBase) && rawBase >= 10
      ? Math.min(RECOVERY_RETRY_MAX_MS, Math.round(rawBase))
      : RECOVERY_RETRY_BASE_MS
    const delayMs = Math.min(RECOVERY_RETRY_MAX_MS, baseMs * (2 ** Math.min(recoveryRetryAttempt, 5)))
    recoveryRetryAttempt += 1
    nextRecoveryRetryAt = Date.now() + delayMs
    clearRecoveryRetryTimer()
    recoveryRetryTimer = setTimeout(() => {
      recoveryRetryTimer = null
      if (effectDisposed || !leaseFence.isCurrent(token)) return
      if (recoveredGeneration !== token.generation) {
        schedulePendingRecovery(token, { force: true })
      }
    }, delayMs)
    recoveryRetryTimer.unref?.()
  }

  function schedulePendingRecovery(token, { force = false } = {}) {
    if (effectDisposed || !token || !leaseFence.isCurrent(token)) return null
    if (rt.hasLoaded?.() === false) return null
    if (recoveredGeneration === token.generation) {
      return recoveryInFlightGen === token.generation ? recoveryInFlight : null
    }
    if (recoveryInFlight && recoveryInFlightGen === token.generation) {
      return recoveryInFlight
    }
    if (!force && nextRecoveryRetryAt > Date.now()) return null
    clearRecoveryRetryTimer()
    const prevExec = activeRecoveryExecution
    const gen = token.generation
    let waitForPrev = Promise.resolve()
    if (prevExec) {
      const rawUnwind = Number(rt.config?.events?.staleRecoveryUnwindMs)
      const unwindMs = Number.isFinite(rawUnwind) && rawUnwind >= 10
        ? Math.round(rawUnwind)
        : STALE_RECOVERY_UNWIND_MS
      let unwindTimer = null
      let resolveUnwind = null
      const unwindCap = new Promise((resolve) => {
        resolveUnwind = resolve
        unwindTimer = setTimeout(() => {
          unwindTimer = null
          if (cancelStaleUnwindWait === cancelThisWait) cancelStaleUnwindWait = null
          if (!effectDisposed && leaseFence.isCurrent(token)) {
            rt.warn?.('ds-bot: previous-generation recovery did not unwind within %dms; proceeding with generation %d', unwindMs, gen)
          }
          resolve(null)
        }, unwindMs)
        unwindTimer.unref?.()
      })
      const cancelThisWait = () => {
        if (unwindTimer !== null) {
          clearTimeout(unwindTimer)
          unwindTimer = null
        }
        resolveUnwind?.(null)
      }
      cancelStaleUnwindWait = cancelThisWait
      waitForPrev = Promise.race([
        prevExec.catch(() => null),
        unwindCap,
      ]).finally(() => {
        if (unwindTimer !== null) {
          clearTimeout(unwindTimer)
          unwindTimer = null
        }
        if (cancelStaleUnwindWait === cancelThisWait) cancelStaleUnwindWait = null
      })
    }
    const run = waitForPrev.then(async () => {
      if (effectDisposed || !leaseFence.isCurrent(token)) {
        return { recovered: 0, pruned: 0, deferred: 0, remaining: 0 }
      }
      recoveryRetryRequestedWhileInFlight = false
      const execPromise = Promise.resolve().then(() => router.recoverPendingDeliveries({ token }))
      activeRecoveryExecution = execPromise
      let res
      try {
        res = await execPromise
      } finally {
        if (activeRecoveryExecution === execPromise) {
          activeRecoveryExecution = null
        }
      }
      if (effectDisposed || !leaseFence.isCurrent(token)) {
        return res ?? { recovered: 0, pruned: 0, deferred: 0, remaining: 0 }
      }
      const unresolved = (res?.deferred ?? 0) + (res?.remaining ?? 0)
      if (unresolved > 0 || recoveryRetryRequestedWhileInFlight) {
        recoveryRetryRequestedWhileInFlight = false
        scheduleRecoveryRetry(token)
      } else {
        recoveredGeneration = gen
        recoveryRetryAttempt = 0
        nextRecoveryRetryAt = 0
      }
      return res
    }).catch((err) => {
      if (err?.code !== 'ELOCKLOST' && err?.code !== 'bot/read-only' && leaseFence.isCurrent(token)) {
        rt.warn?.('ds-bot: pending event recovery failed: %s', err)
      }
      if (!effectDisposed && leaseFence.isCurrent(token)) {
        scheduleRecoveryRetry(token)
      }
      return { recovered: 0, pruned: 0, deferred: 1, remaining: 0 }
    }).finally(() => {
      if (recoveryInFlight === run) {
        recoveryInFlight = null
        recoveryInFlightGen = null
      }
    })
    recoveryInFlight = run
    recoveryInFlightGen = gen
    return run
  }

  // On lock acquisition or reclaim: reload all durable state from disk BEFORE
  // any write or timer fires, then recover any pending deliveries.
  leaseFence.onTakeover((token) => {
    clearRecoveryRetryTimer()
    recoveryRetryRequestedWhileInFlight = false
    recoveryRetryAttempt = 0
    nextRecoveryRetryAt = 0
    activeSessionCausal.clear()
    activeBotCausal.clear()
    activeAgentSessions.clear()
    router.reloadForLease(token)
    probes?.reloadForLease(token)
    internal?.reloadForLease(token)
    schedulePendingRecovery(token, { force: true })
  })
  leaseFence.onLost(() => {
    clearRecoveryRetryTimer()
    recoveryRetryRequestedWhileInFlight = false
    recoveredGeneration = null
    recoveryRetryAttempt = 0
    nextRecoveryRetryAt = 0
    activeSessionCausal.clear()
    activeBotCausal.clear()
    activeAgentSessions.clear()
    probes?.stopForLostLease()
    internal?.stopForLostLease()
    router.stopForLostLease()
  })

  function getActiveCausalChain({ sessionId, botId } = {}) {
    const chains = []
    if (sessionId && activeSessionCausal.has(sessionId)) {
      chains.push(activeSessionCausal.get(sessionId)?.chain)
    }
    if (botId && activeBotCausal.has(botId)) {
      chains.push(activeBotCausal.get(botId)?.chain)
    }
    return mergeCausalChains(chains)
  }

  function privateBotIdForTarget(target, createdBy, sourceScope, configBotId) {
    if (target?.kind === 'bot' && rt.botOf?.(target.botId)?.private === true) {
      return target.botId
    }
    if (createdBy && createdBy !== 'user' && rt.botOf?.(createdBy)?.private === true) {
      return createdBy
    }
    const scopeBotId = sourceScope?.botId
    if (
      scopeBotId
      && (sourceScope?.private === true || rt.botOf?.(scopeBotId)?.private === true)
      && (target == null || (target.kind === 'bot' && target.botId === scopeBotId))
    ) {
      return scopeBotId
    }
    if (
      configBotId
      && rt.botOf?.(configBotId)?.private === true
      && (target == null || (target.kind === 'bot' && target.botId === configBotId))
    ) {
      return configBotId
    }
    return undefined
  }

  function apiInvalid(message) {
    return Object.assign(new Error(message), { status: 400, code: 'api/invalid' })
  }

  function resolveRoomAccess(principal, roomId) {
    if (typeof principal?.canAccessRoom === 'function') return principal.canAccessRoom(roomId)
    if (typeof principal?.canAccessGroup === 'function') return principal.canAccessGroup(roomId)
    return true
  }

  function canPrincipalAccessTarget(principal, target, canAccessTarget) {
    if (!target) return true
    if (typeof canAccessTarget === 'function' && !canAccessTarget(target)) return false
    if (!principal) return true
    if (target.kind === 'bot' && typeof principal.canAccessBot === 'function') return principal.canAccessBot(target.botId)
    if (target.kind === 'room') return resolveRoomAccess(principal, target.roomId)
    return true
  }

  function assertPrincipalCanAccessTarget(principal, target, canAccessTarget) {
    if (!target) return
    if (canPrincipalAccessTarget(principal, target, canAccessTarget)) return
    if (target.kind === 'bot') {
      const bot = rt.botOf?.(target.botId)
      if (!bot || bot.private === true) {
        throw Object.assign(new Error('Bot not found'), { status: 404, code: 'bot/not-found' })
      }
      throw Object.assign(new Error('Token is not authorized to deliver events to this Bot'), { status: 403, code: 'api/target-forbidden' })
    }
    throw Object.assign(new Error('Token is not authorized to deliver events to this group chat'), { status: 403, code: 'api/target-forbidden' })
  }

  async function dispatchRecordedEvent(record, {
    watch,
    directTarget,
    principal,
    canAccessTarget,
    privateBotId,
    nowMs = Date.now(),
    expectedVersion,
    mode,
    deliveryPlan,
    token,
  } = {}) {
    const allowedTarget = t => canPrincipalAccessTarget(principal, t, canAccessTarget)
    const plan = Array.isArray(deliveryPlan)
      ? deliveryPlan
      : router.planEventDeliveries(record, {
          watch,
          directTarget,
          canAccessTarget: allowedTarget,
          privateBotId,
          expectedVersion,
          mode,
        })
    return await router.executeDeliveryPlan(record, plan, {
      nowMs,
      token,
      canAccessTarget: allowedTarget,
      privateBotId,
      recordNoMatchIfEmpty: true,
    })
  }

  async function acceptEvent(input, {
    watch,
    directTarget,
    principal,
    canAccessTarget,
    privateBotId: explicitPrivateBotId,
    expectedVersion,
    token: explicitToken,
    nowMs = Date.now(),
  } = {}) {
    const token = explicitToken ? (leaseFence.assertCurrent(explicitToken, 'acceptEvent'), explicitToken) : leaseFence.capture()
    const target = directTarget ?? watch?.target ?? input.target ?? null
    if (target) assertPrincipalCanAccessTarget(principal, target, canAccessTarget)

    const sourceKind = String(input.source?.kind ?? watch?.kind ?? 'external')
    const trust = normalizeTrust(input.trust, sourceKind)
    const privateBotId = explicitPrivateBotId ?? privateBotIdForTarget(target, watch?.createdBy, input.sourceScope, watch?.config?.botId)

    const effectiveDedupeKey = input.dryRun === true ? '' : input.dedupeKey

    const guardRes = await eventLedger.withDedupeGuard(effectiveDedupeKey, { privateBotId, nowMs }, async () => {
      const eventId = input.id || eventLedger.newEventId()
      const title = String(input.title ?? input.summary ?? input.eventType ?? 'event').slice(0, 240)
      const summary = String(input.summary ?? title).slice(0, 500)
      const meta = principal
        ? {
            ...(input.meta && typeof input.meta === 'object' ? input.meta : {}),
            principalScoped: true,
            ...(typeof principal.keyId === 'string' && principal.keyId.trim() !== '' && !(input.meta?.keyId)
              ? { keyId: principal.keyId.trim() }
              : {}),
          }
        : input.meta
      const eventPreview = {
        id: eventId,
        watchId: input.watchId ?? watch?.id ?? null,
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
        entityKey: String(input.entityKey ?? input.threadKey ?? eventId),
        title,
        summary,
        body: String(input.body ?? ''),
        target,
        ...(input.sourceScope ? { sourceScope: input.sourceScope } : {}),
        ...(input.causalChain ? { causalChain: input.causalChain } : {}),
        ...(input.payload !== undefined ? { payload: input.payload } : {}),
        ...(privateBotId ? { privateBotId } : {}),
        ...(meta !== undefined ? { meta } : {}),
      }

      // Compute and persist the complete authorized target delivery plan BEFORE
      // ledger append so crashes between ledger append and target A/B dispatch
      // recover strictly per-target and preserve principalScoped authorization (P1-1 & P1-2).
      const deliveryPlan = input.dryRun === true
        ? undefined
        : router.planEventDeliveries(eventPreview, {
            watch,
            directTarget,
            canAccessTarget: t => canPrincipalAccessTarget(principal, t, canAccessTarget),
            privateBotId,
            expectedVersion,
            mode: input.mode,
          })

      const record = await eventLedger.recordEvent({
        ...input,
        id: eventId,
        watchId: input.watchId ?? watch?.id ?? null,
        dedupeKey: effectiveDedupeKey,
        trust,
        target,
        ...(deliveryPlan !== undefined ? { deliveryPlan } : {}),
        ...(meta !== undefined ? { meta } : {}),
      }, { privateBotId, nowMs })

      if (input.dryRun === true) {
        await eventLedger.recordDecision({
          eventId: record.id,
          ...(watch?.id ? { watchId: watch.id } : {}),
          outcome: 'dry_run',
        }, { privateBotId, nowMs })
        return { eventId: record.id, record, decisions: [{ outcome: 'dry_run' }] }
      }

      const decisions = await dispatchRecordedEvent(record, {
        watch,
        directTarget,
        principal,
        canAccessTarget,
        privateBotId,
        nowMs,
        expectedVersion,
        mode: input.mode,
        deliveryPlan,
        token,
      })
      return { eventId: record.id, record, decisions }
    })

    if (guardRes.deduplicated) {
      // Per-target recovery on idempotent retry (P1-1 & P1-2): never treat one
      // target's decision as proof that every target finished. Resume ONLY targets
      // lacking a terminal decision that are not already in-flight or scheduled.
      if (!guardRes.inFlightDeduplicated && input.dryRun !== true) {
        const existingEv = eventLedger.readEvent(guardRes.eventId, { privateBotId, includeShared: !privateBotId })
        if (existingEv && existingEv.dryRun !== true && existingEv.auditOnly !== true) {
          const pendingList = router.listPendingDeliveries()
          const scheduledKeys = new Set()
          for (const p of pendingList) {
            if (p.kind === 'coalescing' || p.kind === 'deferred') {
              if (p.deliveryKey) scheduledKeys.add(p.deliveryKey)
              if (Array.isArray(p.foldedDeliveryKeys)) {
                for (const fk of p.foldedDeliveryKeys) scheduledKeys.add(fk)
              }
            }
          }

          if (Array.isArray(existingEv.deliveryPlan)) {
            if (existingEv.deliveryPlan.length === 0) {
              if (!eventLedger.hasAnyTerminalDecision?.(existingEv.id, { privateBotId, nowMs })) {
                const recoveredDecisions = await dispatchRecordedEvent(existingEv, {
                  watch,
                  directTarget,
                  principal,
                  canAccessTarget,
                  privateBotId,
                  nowMs,
                  expectedVersion,
                  mode: input.mode,
                  deliveryPlan: [],
                  token,
                })
                return {
                  status: 'accepted',
                  recovered: true,
                  ledgerEventId: existingEv.id,
                  event: existingEv,
                  decisions: recoveredDecisions,
                  matchedSubscriptions: [],
                }
              }
            } else {
              const remaining = existingEv.deliveryPlan.filter((entry) => {
                if (!entry?.deliveryKey) return false
                if (router.isDeliveryInFlight?.(entry.deliveryKey)) return false
                if (scheduledKeys.has(entry.deliveryKey)) return false
                return !eventLedger.hasTerminalDecision?.(entry.deliveryKey, {
                  eventId: existingEv.id,
                  watchId: entry.watchId,
                  targetKey: entry.targetKey,
                  privateBotId: entry.privateBotId ?? privateBotId,
                  nowMs,
                })
              })
              if (remaining.length > 0) {
                const recoveredDecisions = await router.executeDeliveryPlan(existingEv, remaining, {
                  nowMs,
                  token,
                  canAccessTarget: t => canPrincipalAccessTarget(principal, t, canAccessTarget),
                  privateBotId,
                  recordNoMatchIfEmpty: false,
                })
                const matchedSubscriptions = recoveredDecisions
                  .filter(d => typeof d.subId === 'string' && !d.subId.startsWith('direct:'))
                  .map(d => d.subId)
                return {
                  status: 'accepted',
                  recovered: true,
                  ledgerEventId: existingEv.id,
                  event: existingEv,
                  decisions: recoveredDecisions,
                  matchedSubscriptions,
                }
              }
            }
          } else {
            const hasDecision = eventLedger.eventHasAnyDecision?.(guardRes.eventId, { privateBotId, nowMs })
            const hasPending = pendingList.some(p => p.eventId === guardRes.eventId)
            if (!hasDecision && !hasPending) {
              const recoveredDecisions = await dispatchRecordedEvent(existingEv, {
                watch,
                directTarget,
                principal,
                canAccessTarget,
                privateBotId,
                nowMs,
                expectedVersion,
                mode: input.mode,
                token,
              })
              const matchedSubscriptions = recoveredDecisions
                .filter(d => typeof d.subId === 'string' && !d.subId.startsWith('direct:'))
                .map(d => d.subId)
              return {
                status: 'accepted',
                recovered: true,
                ledgerEventId: existingEv.id,
                event: existingEv,
                decisions: recoveredDecisions,
                matchedSubscriptions,
              }
            }
          }
        }
      }
      return { status: 'duplicate', ledgerEventId: guardRes.eventId, decisions: [], matchedSubscriptions: [] }
    }
    const matchedSubscriptions = (guardRes.decisions ?? [])
      .filter(d => typeof d.subId === 'string' && !d.subId.startsWith('direct:'))
      .map(d => d.subId)
    return {
      status: input.dryRun === true ? 'dry_run' : 'accepted',
      ledgerEventId: guardRes.eventId,
      event: guardRes.record,
      decisions: guardRes.decisions,
      matchedSubscriptions,
    }
  }

  probes = createProbeRunner(rt, router, {
    leaseFence,
    onEvent: async (ev, watchObj, opts) => {
      return await acceptEvent(ev, {
        watch: watchObj,
        nowMs: opts?.nowMs,
        expectedVersion: opts?.expectedVersion,
        token: opts?.token,
      })
    },
    onPausedTrailingEvent: async (ev, watchObj, opts) => {
      const token = opts?.token
        ? (leaseFence.assertCurrent(opts.token, 'onPausedTrailingEvent'), opts.token)
        : leaseFence.capture()
      const nowMs = opts?.nowMs ?? Date.now()
      const pauseReason = opts?.pauseReason || 'rate_limit'
      const reason = opts?.reason || `Watch paused (${pauseReason})`
      const target = watchObj?.target ?? ev.target ?? null
      const sourceKind = String(ev.source?.kind ?? watchObj?.kind ?? 'external')
      const trust = normalizeTrust(ev.trust, sourceKind)
      const privateBotId = privateBotIdForTarget(target, watchObj?.createdBy, ev.sourceScope, watchObj?.config?.botId)
      const accessProbeEvent = {
        ...ev,
        watchId: ev.watchId ?? watchObj?.id ?? null,
        source: {
          kind: sourceKind,
          id: String(ev.source?.id ?? ''),
          name: String(ev.source?.name ?? ev.source?.id ?? sourceKind),
          actor: ev.source?.actor ? String(ev.source.actor) : '',
          actorTrusted: Boolean(ev.source?.actorTrusted),
        },
        trust,
        target,
        ...(privateBotId ? { privateBotId } : {}),
      }
      const primaryAccess = watchObj ? canWatchReceiveEvent(rt, watchObj, accessProbeEvent) : { allowed: true }
      const passesPrimaryOnly = primaryAccess.allowed && getsThrough(watchObj?.only, ev)
      const shouldDlq = primaryAccess.allowed && passesPrimaryOnly && pauseReason !== 'causal_loop'
      const outcome = !primaryAccess.allowed
        ? 'denied_source_scope'
        : (!passesPrimaryOnly
          ? 'filtered_only'
          : (pauseReason === 'causal_loop'
            ? 'blocked_causal_loop'
            : (pauseReason === 'context_queue_full' ? 'paused_context_queue_full' : 'paused_rate_limit')))
      const primaryReason = !primaryAccess.allowed
        ? (primaryAccess.reason || 'Watch is not permitted to receive this event')
        : (passesPrimaryOnly ? reason : 'Held back by watch only filter')
      const tKey = router.targetKey(target)

      const guardRes = await eventLedger.withDedupeGuard(ev.dedupeKey, { privateBotId, nowMs }, async () => {
        const eventId = ev.id || eventLedger.newEventId()
        const eventPreview = {
          ...ev,
          id: eventId,
          watchId: ev.watchId ?? watchObj?.id ?? null,
          source: {
            kind: sourceKind,
            id: String(ev.source?.id ?? ''),
            name: String(ev.source?.name ?? ev.source?.id ?? sourceKind),
            actor: ev.source?.actor ? String(ev.source.actor) : '',
            actorTrusted: Boolean(ev.source?.actorTrusted),
          },
          trust,
          target,
          ...(privateBotId ? { privateBotId } : {}),
        }
        const dKey = router.deliveryKeyOf(eventId, watchObj.id, tKey)
        const primaryExpectedVersion = watchObj.status === 'paused'
          ? (Number.isInteger(watchObj.circuitBreakFromVersion) && watchObj.circuitBreakFromVersion >= 1
            ? watchObj.circuitBreakFromVersion
            : (Number.isInteger(watchObj.version) && watchObj.version > 1 ? watchObj.version - 1 : null))
          : (watchObj.version ?? null)
        // Always persist the primary watch in `deliveryPlan` even when `!passesPrimaryOnly`:
        // if a crash or write error occurs between `recordEvent` and `recordAside`/`recordDecision`,
        // both cold-start recovery and post-resume `acceptEvent` deduplication can re-evaluate
        // `getsThrough(liveWatch.only, ev)` to restore `watch.aside` + `filtered_only` (or deliver
        // if `only` was removed/broadened before resume) instead of sealing `no_match`.
        const primaryPlanEntry = watchObj?.id
          ? {
              deliveryKey: dKey,
              watchId: watchObj.id,
              watchVersion: primaryExpectedVersion,
              target,
              targetKey: tKey,
              mode: watchObj.mode === 'context' || watchObj.mode === 'notify' ? watchObj.mode : 'wake',
              isVirtual: false,
              privateBotId: privateBotId ?? null,
              isPrimaryWatch: true,
              pausedTrailing: true,
              ...(pauseReason ? { pausedReason: pauseReason } : {}),
              ...(primaryAccess.allowed && !passesPrimaryOnly ? { onlyFiltered: true } : {}),
            }
          : null
        const fanoutPlan = router.planEventDeliveries(eventPreview, {
          privateBotId,
          excludeWatchId: watchObj?.id,
          excludeTargetKey: primaryAccess.allowed && passesPrimaryOnly && target ? tKey : null,
        })
        const persistedDeliveryPlan = primaryPlanEntry ? [primaryPlanEntry, ...fanoutPlan] : fanoutPlan

        const record = await eventLedger.recordEvent({
          ...ev,
          id: eventId,
          watchId: ev.watchId ?? watchObj?.id ?? null,
          trust,
          target,
          deliveryPlan: persistedDeliveryPlan,
        }, { privateBotId, nowMs })
        try {
          if (persistedDeliveryPlan.length > 0) {
            router.stagePlannedDeliveries?.(record, persistedDeliveryPlan, { nowMs, token })
          }
          const dlqEntry = shouldDlq
            ? router.recordDeadLetter(record, watchObj, {
                privateBotId,
                deliveryKey: dKey,
                reason,
                pauseReason,
                nowMs,
                token,
              })
            : null
          if (primaryAccess.allowed && !passesPrimaryOnly) {
            // Persist primary watch `aside` BEFORE committing terminal `filtered_only` so a
            // crash or write error never seals the decision while losing the aside title.
            router.recordAside?.(watchObj.id, record, { token, throwOnError: true })
          }
          await eventLedger.recordDecision({
            eventId: record.id,
            deliveryKey: dKey,
            watchId: watchObj.id,
            subId: watchObj.id,
            outcome,
            reason: primaryReason,
            target,
          }, { privateBotId, nowMs })
          if (primaryPlanEntry?.deliveryKey) {
            try {
              router.removePendingKeys?.([primaryPlanEntry.deliveryKey], token)
            } catch (remErr) {
              if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && leaseFence.isCurrent(token)) {
                rt.warn?.('ds-bot: failed to remove staged primary pending entry %s: %s', primaryPlanEntry.deliveryKey, remErr?.message ?? remErr)
                notifyRecoveryNeeded(token)
              }
            }
          }
          const fanoutDecisions = await router.executeDeliveryPlan(record, fanoutPlan, {
            nowMs,
            token,
            privateBotId,
            recordNoMatchIfEmpty: false,
          })
          return { eventId: record.id, record, dlqEntry, outcome, decisions: fanoutDecisions }
        } catch (trailingErr) {
          if (trailingErr?.code !== 'ELOCKLOST' && trailingErr?.code !== 'bot/read-only' && leaseFence.isCurrent(token)) {
            notifyRecoveryNeeded(token)
          }
          throw trailingErr
        }
      })

      if (guardRes?.deduplicated) {
        let existingEv = null
        let recoveredDlqEntry = null
        let recoveredDecisions = []
        if (!guardRes.inFlightDeduplicated && guardRes.eventId) {
          existingEv = eventLedger.readEvent(guardRes.eventId, { privateBotId, includeShared: !privateBotId })
          if (existingEv) {
            try {
              const dKey = router.deliveryKeyOf(existingEv.id, watchObj.id, tKey)
              if (!eventLedger.hasTerminalDecision?.(dKey, {
                eventId: existingEv.id,
                watchId: watchObj.id,
                targetKey: tKey,
                privateBotId,
                nowMs,
              })) {
                if (primaryAccess.allowed) {
                  if (passesPrimaryOnly) {
                    if (shouldDlq) {
                      recoveredDlqEntry = router.recordDeadLetter(existingEv, watchObj, {
                        privateBotId,
                        deliveryKey: dKey,
                        reason,
                        pauseReason,
                        nowMs,
                        token,
                      })
                    }
                  } else {
                    router.recordAside?.(watchObj.id, existingEv, { token, throwOnError: true })
                  }
                }
                await eventLedger.recordDecision({
                  eventId: existingEv.id,
                  deliveryKey: dKey,
                  watchId: watchObj.id,
                  subId: watchObj.id,
                  outcome,
                  reason: primaryReason,
                  target,
                }, { privateBotId, nowMs })
                try {
                  router.removePendingKeys?.([dKey], token)
                } catch (remErr) {
                  if (remErr?.code !== 'ELOCKLOST' && remErr?.code !== 'bot/read-only' && leaseFence.isCurrent(token)) {
                    rt.warn?.('ds-bot: failed to remove staged primary pending entry %s on dedupe recovery: %s', dKey, remErr?.message ?? remErr)
                    notifyRecoveryNeeded(token)
                  }
                }
              }
              if (Array.isArray(existingEv.deliveryPlan) && existingEv.deliveryPlan.length > 0) {
                const pendingList = router.listPendingDeliveries()
                const scheduledKeys = new Set()
                for (const p of pendingList) {
                  if (p.kind === 'coalescing' || p.kind === 'deferred') {
                    if (p.deliveryKey) scheduledKeys.add(p.deliveryKey)
                    if (Array.isArray(p.foldedDeliveryKeys)) {
                      for (const fk of p.foldedDeliveryKeys) scheduledKeys.add(fk)
                    }
                  }
                }
                const remainingFanout = existingEv.deliveryPlan.filter((entry) => {
                  if (!entry?.deliveryKey || entry.watchId === watchObj.id) return false
                  if (router.isDeliveryInFlight?.(entry.deliveryKey)) return false
                  if (scheduledKeys.has(entry.deliveryKey)) return false
                  return !eventLedger.hasTerminalDecision?.(entry.deliveryKey, {
                    eventId: existingEv.id,
                    watchId: entry.watchId,
                    targetKey: entry.targetKey,
                    privateBotId: entry.privateBotId ?? privateBotId,
                    nowMs,
                  })
                })
                if (remainingFanout.length > 0) {
                  recoveredDecisions = await router.executeDeliveryPlan(existingEv, remainingFanout, {
                    nowMs,
                    token,
                    privateBotId,
                    recordNoMatchIfEmpty: false,
                  })
                }
              }
            } catch (dedupeErr) {
              if (dedupeErr?.code !== 'ELOCKLOST' && dedupeErr?.code !== 'bot/read-only' && leaseFence.isCurrent(token)) {
                notifyRecoveryNeeded(token)
              }
              throw dedupeErr
            }
          }
        }
        return {
          status: 'duplicate',
          deduplicated: true,
          eventId: guardRes.eventId,
          record: existingEv,
          dlqEntry: recoveredDlqEntry,
          outcome,
          decisions: recoveredDecisions,
        }
      }
      return {
        status: 'accepted',
        eventId: guardRes.eventId,
        record: guardRes.record,
        dlqEntry: guardRes.dlqEntry,
        outcome: guardRes.outcome,
        decisions: guardRes.decisions,
      }
    },
    onPauseAlert: async (watchObj, reason) => {
      await pushPauseAlert(watchObj, reason)
    },
  })

  internal = createInternalWatchRunner(rt, router, {
    leaseFence,
    getActiveCausalChain,
    onPartSwitch: ({ botId, previousSessionId }) => {
      if (previousSessionId) {
        activeAgentSessions.delete(previousSessionId)
        router.clearHandedOffContextFlightsForSession?.(previousSessionId)
      }
      clearSessionCausal(previousSessionId, { botId })
    },
    onEvent: async (ev, watchObj, opts) => {
      return await acceptEvent(ev, {
        watch: watchObj,
        nowMs: opts?.nowMs,
        expectedVersion: opts?.expectedVersion,
        token: opts?.token,
      })
    },
  })

  async function saveWatch(input, { isUser = true, callerBotId, beforeSave } = {}) {
    const token = leaseFence.capture()
    if (!input || typeof input !== 'object') throw invalid('Watch payload must be an object')
    const existing = input.id ? router.getWatch(input.id) : null
    if (existing && !isUser && existing.createdBy !== callerBotId) {
      throw forbidden('You can only modify watches that you created')
    }
    const kind = String(input.kind ?? existing?.kind ?? '').trim()
    if (!WATCH_KIND_SET.has(kind)) throw invalid(`Unsupported watch kind "${kind}"`)
    if (existing && existing.kind !== kind) {
      throw invalid('Cannot change the kind of an existing watch')
    }

    const mode = normalizeMode(input.mode, existing?.mode ?? 'wake')
    const rawConfig = input.config !== undefined ? input.config : (existing?.config ?? {})
    const rawTarget = input.target !== undefined ? input.target : existing?.target
    const normalizedTarget = router.validateTarget(rawTarget, { required: mode !== 'notify', isUser, callerBotId })
    const rawInterval = input.intervalSec ?? input.interval_sec ?? existing?.intervalSec

    let validatedConfig = rawConfig
    let validatedInterval = rawInterval
    if (EXTERNAL_WATCH_KINDS.has(kind)) {
      const v = await probes.validateConfig(kind, rawConfig, {
        isUser,
        callerBotId,
        target: normalizedTarget,
        intervalSec: rawInterval,
        existing,
      })
      validatedConfig = v.config
      validatedInterval = v.intervalSec
    } else if (INTERNAL_WATCH_KINDS.has(kind)) {
      const v = internal.validateConfig(kind, rawConfig, {
        isUser,
        callerBotId,
        target: normalizedTarget,
        intervalSec: rawInterval,
        existing,
      })
      validatedConfig = v.config
      validatedInterval = v.intervalSec
    }

    beforeSave?.()
    // Read again: it can have been switched while the config was checked.
    const wasEnabled = existing !== null && router.getWatch(existing.id)?.enabled === true
    const saved = router.saveWatch({
      ...input,
      kind,
      mode,
      target: normalizedTarget,
      config: validatedConfig,
      intervalSec: validatedInterval,
    }, { isUser, callerBotId, token })

    // Reset runtime cursor when the external watch source identity, signals, mode, or filters changed
    // so newly enabled signals/modes/filters re-baseline instead of flooding historical items.
    if (existing && EXTERNAL_WATCH_KINDS.has(kind)) {
      const sortedKey = list => JSON.stringify(Array.isArray(list) ? [...list].map(String).sort() : [])
      const sourceChanged = (kind === 'github' && (
        existing.config?.repo !== saved.config?.repo
        || existing.config?.apiBase !== saved.config?.apiBase
        || sortedKey(existing.config?.watch) !== sortedKey(saved.config?.watch)
        || sortedKey(existing.config?.prNumbers) !== sortedKey(saved.config?.prNumbers)
      ))
        || (kind === 'http' && (
          existing.config?.url !== saved.config?.url
          || existing.config?.mode !== saved.config?.mode
          || existing.config?.method !== saved.config?.method
        ))
        || (kind === 'folder' && (
          existing.config?.path !== saved.config?.path
          || sortedKey(existing.config?.extensions) !== sortedKey(saved.config?.extensions)
          || sortedKey(existing.config?.ignore) !== sortedKey(saved.config?.ignore)
          || existing.config?.maxDepth !== saved.config?.maxDepth
          || existing.config?.maxFiles !== saved.config?.maxFiles
        ))
        || (kind === 'mail' && (
          existing.config?.folder !== saved.config?.folder
          || existing.config?.account !== saved.config?.account
          || (existing.config?.from ?? '') !== (saved.config?.from ?? '')
          || (existing.config?.subject ?? '') !== (saved.config?.subject ?? '')
          || (existing.config?.unreadOnly !== false) !== (saved.config?.unreadOnly !== false)
        ))
      if (sourceChanged) probes.clearRuntime(saved.id)
      else if (!wasEnabled && saved.enabled) probes.onWatchResume(saved)
    }

    return saved
  }

  function deleteWatch(id, opts) {
    return router.deleteWatch(id, opts)
  }

  async function pollWatch(id, opts = {}) {
    const token = leaseFence.capture()
    const watch = router.getWatch(id)
    if (!watch) throw invalid(`Unknown watch "${id}"`)
    if (EXTERNAL_WATCH_KINDS.has(watch.kind)) return await probes.pollWatch(id, { ...opts, token })
    if (INTERNAL_WATCH_KINDS.has(watch.kind)) return await internal.pollWatch(id, { ...opts, token })
    router.recordWatchCheck(id, { nowMs: opts.nowMs ?? Date.now(), expectedVersion: watch.version, token })
    return { ok: true, emitted: 0, watch: router.getWatch(id) }
  }

  // --- External HTTP API ingestor (`POST /v1/events`) ---
  async function eventsIngest(payload, { keyId, tokenName, principal } = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw apiInvalid('Event body must be a JSON object')
    }
    const sourceId = String(payload.sourceId ?? payload.source ?? '').trim().slice(0, 120)
    if (sourceId === '') throw apiInvalid('sourceId is required')
    const eventType = String(payload.eventType ?? payload.type ?? 'event').trim().slice(0, 120)
    if (eventType === '') throw apiInvalid('eventType is required')

    const hasRawBody = payload.body !== undefined && payload.body !== null && (typeof payload.body !== 'string' || payload.body.trim() !== '')
    const hasStructuredPayload = payload.payload !== undefined
    let normalizedPayload = { hasPayload: false, payload: undefined, serialized: '', truncated: false, originalBytes: 0 }
    if (hasStructuredPayload) {
      try {
        normalizedPayload = normalizeEventPayload(payload.payload, { maxBytes: MAX_EVENT_PAYLOAD_BYTES })
      } catch {
        throw apiInvalid('payload must be JSON-serializable')
      }
    }
    let body = ''
    if (typeof payload.body === 'string') {
      body = sliceUtf8(payload.body, MAX_EVENT_PAYLOAD_BYTES)
    } else if (payload.body !== undefined && payload.body !== null) {
      try {
        body = sliceUtf8(JSON.stringify(payload.body), MAX_EVENT_PAYLOAD_BYTES)
      } catch {
        throw apiInvalid('body must be JSON-serializable')
      }
    } else {
      body = normalizedPayload.serialized
    }

    let summary = String(payload.summary ?? payload.title ?? '').trim().slice(0, 500)
    if (summary === '') {
      if (!hasRawBody && !hasStructuredPayload) {
        throw apiInvalid('Event requires title, summary, body, or payload')
      }
      const firstLine = body.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? ''
      summary = (firstLine || eventType).slice(0, 200)
    }
    const threadKey = String(payload.threadKey ?? '').trim().slice(0, 200)
    const entityKey = String(payload.entityKey ?? threadKey).trim().slice(0, 200)
    const eventId = typeof payload.eventId === 'string' && payload.eventId.trim() !== ''
      ? payload.eventId.trim().slice(0, 200)
      : ''
    const dryRun = payload.dryRun === true
    // Strictly isolate external API idempotency keys by principal.keyId (P2-9).
    // Dry-run probes must never occupy production idempotency dedupeKeys.
    const principalKeyId = String(principal?.keyId ?? keyId ?? '').trim() || 'anon'
    const dedupeKey = !dryRun && eventId !== '' ? `api:${JSON.stringify([principalKeyId, sourceId, eventId])}` : ''

    const hasTargetObj = payload.target !== undefined && payload.target !== null
    const hasBotField = payload.botId !== undefined && payload.botId !== null && String(payload.botId).trim() !== ''
    const hasGroupField = payload.groupId !== undefined && payload.groupId !== null && String(payload.groupId).trim() !== ''
    const hasRoomField = payload.roomId !== undefined && payload.roomId !== null && String(payload.roomId).trim() !== ''
    const specifiedCount = (hasTargetObj ? 1 : 0) + (hasBotField ? 1 : 0) + (hasGroupField ? 1 : 0) + (hasRoomField ? 1 : 0)
    if (specifiedCount > 1) {
      throw apiInvalid('Specify at most one direct target: target, botId, groupId, or roomId')
    }

    let directTarget = null
    if (hasTargetObj) {
      if (typeof payload.target !== 'object' || Array.isArray(payload.target)) {
        throw apiInvalid('target must be an object with { kind, id }')
      }
      const kind = String(payload.target.kind ?? '').trim()
      if (kind === 'bot') {
        const rawBot = String(payload.target.botId ?? payload.target.id ?? '').trim()
        if (!rawBot) throw apiInvalid('target.botId is required')
        const bot = rt.botOf(rawBot) ?? rt.findBot?.(rawBot)
        if (!bot) throw Object.assign(new Error('Bot not found'), { status: 404, code: 'bot/not-found' })
        directTarget = { kind: 'bot', botId: bot.id }
      } else if (kind === 'room' || kind === 'group') {
        const rawRoom = String(payload.target.roomId ?? payload.target.groupId ?? payload.target.id ?? '').trim()
        if (!rawRoom) throw apiInvalid('target.roomId is required')
        const room = rt.roomOf(rawRoom) ?? rt.findRooms?.(rawRoom)?.[0]
        if (!room) throw Object.assign(new Error('Group chat not found'), { status: 404, code: 'bot/not-found' })
        directTarget = { kind: 'room', roomId: room.id }
      } else {
        throw apiInvalid('target.kind must be "bot" or "group"')
      }
    } else if (hasBotField) {
      const rawBot = String(payload.botId).trim()
      const bot = rt.botOf(rawBot) ?? rt.findBot?.(rawBot)
      if (!bot) throw Object.assign(new Error('Bot not found'), { status: 404, code: 'bot/not-found' })
      directTarget = { kind: 'bot', botId: bot.id }
    } else if (hasGroupField || hasRoomField) {
      const rawGroupId = String(hasGroupField ? payload.groupId : payload.roomId).trim()
      const room = rt.roomOf(rawGroupId) ?? rt.findRooms?.(rawGroupId)?.[0]
      if (!room) throw Object.assign(new Error('Group chat not found'), { status: 404, code: 'bot/not-found' })
      directTarget = { kind: 'room', roomId: room.id }
    }

    let normalizedUrl = ''
    if (payload.url !== undefined && payload.url !== null) {
      if (typeof payload.url !== 'string') throw apiInvalid('url must be a string')
      const trimmedUrl = payload.url.trim()
      if (trimmedUrl !== '') {
        for (let i = 0; i < trimmedUrl.length; i += 1) {
          const code = trimmedUrl.charCodeAt(i)
          if (code <= 0x1f || code === 0x7f) {
            throw apiInvalid('url must not contain control characters')
          }
        }
        let parsedUrl
        try {
          parsedUrl = new URL(trimmedUrl)
        } catch {
          throw apiInvalid('url must be a valid http(s) URL')
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          throw apiInvalid('url must use http: or https: scheme')
        }
        normalizedUrl = trimmedUrl.slice(0, 500)
      }
    }

    return await acceptEvent({
      source: {
        kind: 'api',
        id: sourceId,
        name: String(payload.sourceName ?? tokenName ?? sourceId).slice(0, 100),
        actor: String(payload.actor ?? tokenName ?? keyId ?? '').slice(0, 100),
        actorTrusted: false,
      },
      trust: 'external_untrusted',
      eventType,
      threadKey,
      entityKey: entityKey || threadKey || sourceId,
      dedupeKey,
      title: String(payload.title || summary).slice(0, 240),
      summary,
      body,
      ...(normalizedPayload.hasPayload ? { payload: normalizedPayload.payload } : {}),
      meta: {
        ...(normalizedUrl !== '' ? { url: normalizedUrl } : {}),
        ...(principal?.keyId || keyId ? { keyId: String(principal?.keyId ?? keyId).trim() } : {}),
      },
      dryRun,
    }, { directTarget, principal })
  }

  // --- Silent next-turn context injection (`mode: 'context'`) ---
  // Two-phase durable claim + confirm (P1-3 & P2-1):
  //   Phase 1 (before `next()`): persist a per-session `staged` claim in
  //     `context-queue.json` WITHOUT deleting the item or mutating `consumedBy`.
  //     A crash during `await next()` leaves the item intact on disk for restart
  //     recovery, and a reject/abort rolls back ONLY this session's claim.
  //   Phase 2a (after `next()` succeeds): transition this session's claim to
  //     `handed_off` and attach a deterministic `idempotencyKey` + `contextClaimId`.
  //   Phase 2b (on `session/event` `user/message` commit, or cold-restart session-log
  //     reconciliation): confirm removal / `consumedBy` if committed, else release.
  // Invoked from time-context.js's agent/pre-step hook so parts.js stays the outermost
  // pre-step listener in real Cordis (same pattern as browser-plugins.js & im/index.js).
  const scheduleSessionContextReconcile = (sessionId) => {
    if (!sessionId || !router.hasReconcilableContextClaims?.(sessionId)) return
    void router.reconcileContextClaims({ sessionId }).catch((err) => {
      if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only') return
      rt.warn?.('ds-bot: runtime context claim reconciliation failed for %s: %s', sessionId, err)
    })
  }

  const preStepCausalUndo = new WeakMap()

  rt.eventsPreStep = async ({ agent, signal }, next) => {
    const sid = agent?.id
    if (!signal?.aborted) {
      try {
        await rt.load?.()
      } catch (err) {
        if (signal?.aborted) throw err
        rt.warn?.('ds-bot: pre-step load failed for %s: %s', sid, err)
      }
    }
    if (!signal?.aborted && sid) {
      router.clearHandedOffContextFlightsForSession?.(sid)
      if (router.hasReconcilableContextClaims?.(sid)) {
        try {
          await router.reconcileContextClaims({ sessionId: sid })
        } catch (err) {
          if (err?.code !== 'ELOCKLOST' && err?.code !== 'bot/read-only') {
            rt.warn?.('ds-bot: pre-step context claim reconciliation failed for %s: %s', sid, err)
          }
        }
      }
    }
    let claim = { claimId: null, sessionId: sid ?? null, items: [] }
    if (!signal?.aborted) {
      try {
        claim = router.claimContextForSession(sid)
      } catch {
        claim = { claimId: null, sessionId: sid ?? null, items: [] }
      }
    }
    const stagedIds = claim.items.map(item => item.id)
    const releaseStaged = () => {
      if (!claim.claimId || stagedIds.length === 0) return
      try { router.releaseContextClaim(claim.sessionId, claim.claimId, stagedIds) } catch { /* best effort */ }
      claim = { claimId: null, sessionId: sid ?? null, items: [] }
    }
    let decision
    try {
      decision = await next()
    } catch (error) {
      releaseStaged()
      throw error
    }
    if (decision?.kind === 'reject' || signal?.aborted || !Array.isArray(decision?.messages)) {
      releaseStaged()
      return decision
    }
    const botId = sid ? (rt.selfOf?.(sid) ?? rt.chatOwners?.get(sid)) : undefined
    const roomId = sid ? (rt.groupOwners?.get(sid)?.roomId ?? rt.roomOwners?.get?.(sid) ?? null) : null
    const isSyntheticPreStepMessage = (msg) => {
      const src = msg?.source
      if (!src || typeof src !== 'object') return false
      if (src.form === 'snapshot') return true
      if (src.internal === true || src.silent === true) return true
      if (src.kind === 'ds-bot-time-context' || src.kind === 'time-context') return true
      return false
    }
    const hasSubstantiveIncoming = decision.messages.some(m => !isSyntheticPreStepMessage(m))
    const msgChains = decision.messages.map(m => m?.source?.causalChain).filter(Boolean)
    const priorChain = !hasSubstantiveIncoming && sid ? activeSessionCausal.get(sid)?.chain : null
    const baseChain = mergeCausalChains([priorChain, ...msgChains])
    const applyActiveCausal = (chain, targetDecision) => {
      if (!sid) return
      const prevSessionEntry = activeSessionCausal.get(sid)
      const prevBotEntry = botId ? activeBotCausal.get(botId) : undefined
      let mutatedSession = false
      let appliedSessionEntry = prevSessionEntry
      let mutatedBot = false
      let appliedBotEntry = prevBotEntry
      if (chain) {
        appliedSessionEntry = { chain, botId: botId ?? null, roomId }
        activeSessionCausal.set(sid, appliedSessionEntry)
        mutatedSession = true
        if (botId) {
          appliedBotEntry = { sessionId: sid, roomId, chain }
          activeBotCausal.set(botId, appliedBotEntry)
          mutatedBot = true
        }
      } else if (hasSubstantiveIncoming) {
        if (prevSessionEntry !== undefined) {
          activeSessionCausal.delete(sid)
          appliedSessionEntry = undefined
          mutatedSession = true
        }
        if (botId && prevBotEntry?.sessionId === sid) {
          activeBotCausal.delete(botId)
          appliedBotEntry = undefined
          mutatedBot = true
        }
      }
      if ((mutatedSession || mutatedBot) && targetDecision && typeof targetDecision === 'object') {
        preStepCausalUndo.set(targetDecision, {
          sessionId: sid,
          botId: botId ?? null,
          mutatedSession,
          appliedSessionEntry,
          prevSessionEntry,
          mutatedBot,
          appliedBotEntry,
          prevBotEntry,
        })
      }
    }
    if (claim.items.length === 0) {
      applyActiveCausal(baseChain, decision)
      return decision
    }
    const confirmedIds = new Set()
    const handedOff = router.markContextHandedOff(claim.sessionId, claim.claimId, stagedIds, { confirmedIds })
    const confirmedItems = handedOff
      ? claim.items.filter(item => confirmedIds.has(item.id))
      : []
    if (confirmedItems.length === 0) {
      releaseStaged()
      applyActiveCausal(baseChain, decision)
      return decision
    }
    const stagedChains = confirmedItems.map(item => item?.sourceMeta?.causalChain).filter(Boolean)
    const injected = confirmedItems.map(item => createUserMessage({
      content: [
        { type: 'text', text: item.text },
        ...(Array.isArray(item.files) ? item.files.map(attachment => ({ type: 'file', attachment })) : []),
      ],
      source: {
        ...item.sourceMeta,
        ...(item.idempotencyKey ? { idempotencyKey: item.idempotencyKey } : {}),
        contextId: item.id,
        contextClaimId: item.claimId ?? claim.claimId,
      },
    }))
    const handedOffDecision = {
      ...decision,
      messages: [...decision.messages, ...injected],
    }
    applyActiveCausal(mergeCausalChains([baseChain, ...stagedChains]), handedOffDecision)
    return handedOffDecision
  }

  // Invoked by time-context.js if an abort or error occurs AFTER rt.eventsPreStep
  // already marked context items as `handed_off` or recorded pre-step causal entries,
  // so both claims and activeSessionCausal/activeBotCausal roll back immediately
  // instead of leaking into subsequent internal signals or waiting for host restart.
  rt.rollbackEventsPreStep = (sessionId, decision) => {
    if (!sessionId) return
    if (decision && typeof decision === 'object') {
      const undo = preStepCausalUndo.get(decision)
      if (undo && undo.sessionId === sessionId) {
        preStepCausalUndo.delete(decision)
        if (undo.mutatedSession && activeSessionCausal.get(sessionId) === undo.appliedSessionEntry) {
          if (undo.prevSessionEntry !== undefined) activeSessionCausal.set(sessionId, undo.prevSessionEntry)
          else activeSessionCausal.delete(sessionId)
        }
        if (undo.mutatedBot && undo.botId && activeBotCausal.get(undo.botId) === undo.appliedBotEntry) {
          if (undo.prevBotEntry !== undefined) activeBotCausal.set(undo.botId, undo.prevBotEntry)
          else activeBotCausal.delete(undo.botId)
        }
      }
    }
    if (!Array.isArray(decision?.messages)) return
    for (const msg of decision.messages) {
      const src = msg?.source
      if (src && typeof src === 'object' && src.contextClaimId && src.contextId) {
        try { router.releaseContextClaim(sessionId, src.contextClaimId, [src.contextId]) } catch { /* best effort */ }
      }
    }
  }

  // --- Internal session / stream / status hooks ---
  ctx.on('session/event', (session, event) => {
    const isTurnEnd = event?.type === 'turn/end' || event?.type === 'turn_end'
    if (event?.type === 'user/message' && session?.id) {
      const src = event.data?.source
      if (src && typeof src === 'object' && (src.contextId || src.contextClaimId || (src.role === 'event' && src.silent === true))) {
        try {
          router.confirmContextDelivery(session.id, {
            contextId: src.contextId,
            claimId: src.contextClaimId,
            deliveryKey: src.deliveryKey,
            idempotencyKey: src.idempotencyKey,
          })
        } catch { /* best effort; cold restart reconciliation will settle */ }
      }
    } else if (isTurnEnd && session?.id) {
      router.clearHandedOffContextFlightsForSession?.(session.id)
      scheduleSessionContextReconcile(session.id)
    }
    internal.onSessionEvent({ session, event })
    if (isTurnEnd && session?.id && !activeAgentSessions.has(session.id)) {
      scheduleClearSessionCausal(session.id)
    }
  })
  ctx.on('agent/status', ({ agent, status } = {}) => {
    const sid = agent?.id ?? agent?.session?.id
    const isTerminalStatus = status === 'idle' || status === 'error' || status === 'aborted' || status === 'stopped'
    if (sid) {
      if (ACTIVE_AGENT_STATUSES.has(status)) activeAgentSessions.add(sid)
      else activeAgentSessions.delete(sid)
    }
    if (sid && isTerminalStatus) {
      router.clearHandedOffContextFlightsForSession?.(sid)
      scheduleSessionContextReconcile(sid)
    }
    internal.onAgentStatus({ agent, status })
    if (sid && isTerminalStatus) {
      clearSessionCausal(sid)
    }
  })
  ctx.on('agent/assistant-stream', ({ agent } = {}) => {
    internal.onAssistantStream({ agent })
  })
  ctx.on('agent/disposed', ({ agent } = {}) => {
    const sid = agent?.id ?? agent?.session?.id
    if (!sid) return
    const live = ctx.get?.('agents')?.get?.(sid)
    if (live !== undefined && live !== agent) return
    activeAgentSessions.delete(sid)
    router.clearHandedOffContextFlightsForSession?.(sid)
    scheduleSessionContextReconcile(sid)
    clearSessionCausal(sid)
    internal.onSessionReleased(sid)
  })
  function dismissEventAlert(input) {
    const token = leaseFence.capture()
    const targets = normalizeAlertTargets(input)
    if (targets.size === 0) return { dismissed: [] }

    const dismissedSet = new Set()
    const routerRes = router.dismissAlerts(
      [...targets.entries()].map(([ref, at]) => (at === null ? { ref } : { ref, at })),
      { token },
    )
    for (const ref of routerRes.dismissed ?? []) dismissedSet.add(ref)

    clearPauseAlerts((alert) => {
      if (!shouldDismissAlertItem(alert, targets)) return false
      dismissedSet.add(alert.ref)
      return true
    })

    return { dismissed: [...dismissedSet] }
  }
  rt.addInboxSource?.(() => [...pauseAlerts, ...router.inboxItems()])

  // --- Register Bot native tools (`watch`, `unwatch`, `list_watches`, `read_event`) ---
  registerWatchTools(rt, { saveWatch, deleteWatch, router, eventLedger })

  // --- Frozen Local Channel Endpoints (via `rt.registerChannelRoutes`) ---
  const requireLocal = (remote) => {
    if (remote) {
      throw Object.assign(new Error('Events management is available on the host desktop only'), { code: 'bot/refused' })
    }
  }

  const userToggles = (id, enabled) => router.toggleWatch(id, enabled, { isUser: true, release: true })
  const loadSecretsForWatch = async (id) => {
    const existing = router.getWatch?.(id)
    if (existing && (existing.kind === 'github' || existing.kind === 'http')) {
      await rt.loadSecrets?.()
    }
  }

  const eventsRoutes = () => ({
    // 1. Canonical Unified Watch API (frozen frontend contract)
    'events-watches-list': {
      readOnly: true,
      handler: ({ body, remote }) => {
        requireLocal(remote)
        const data = body ?? {}
        let targetKeyFilter = typeof data.targetKey === 'string' && data.targetKey !== '' ? data.targetKey : undefined
        if (!targetKeyFilter && data.target) {
          if (typeof data.target === 'string') targetKeyFilter = data.target
          else if (typeof data.target === 'object') {
            if (data.target.kind === 'bot' && data.target.botId) targetKeyFilter = `bot:${data.target.botId}`
            else if (data.target.kind === 'room' && data.target.roomId) targetKeyFilter = `room:${data.target.roomId}`
            else if (data.target.kind === 'user') targetKeyFilter = 'user'
          }
        }
        const watches = router.listWatches({
          isUser: true,
          kind: data.kind,
          status: data.status,
          targetKey: targetKeyFilter,
        })
        return { watches, summary: router.summarizeWatches(watches) }
      },
    },
    'events-watch-save': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const payload = body?.watch && typeof body.watch === 'object' && !Array.isArray(body.watch)
          ? body.watch
          : (body ?? {})
        const watch = await saveWatch(payload, { isUser: true })
        return { watch }
      },
    },
    'events-watch-toggle': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const id = String(body?.id ?? '')
        const enabled = Boolean(body?.enabled)
        if (enabled) await loadSecretsForWatch(id)
        const watch = userToggles(id, enabled)
        return { watch }
      },
    },
    'events-watch-resume': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const id = String(body?.id ?? '')
        await loadSecretsForWatch(id)
        const watch = router.resumeWatch(id, { isUser: true })
        return { watch }
      },
    },
    'events-watch-delete': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        return deleteWatch(String(body?.id ?? ''), { isUser: true })
      },
    },
    'events-watch-poll': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        return await pollWatch(String(body?.id ?? ''), { manual: true })
      },
    },
    'events-list': {
      readOnly: true,
      handler: ({ body, remote }) => {
        requireLocal(remote)
        const data = body ?? {}
        const events = eventLedger.listEvents({
          limit: data.limit,
          kind: data.kind,
          watchId: data.watchId,
          sourceId: typeof data.sourceId === 'string' && data.sourceId !== '' ? data.sourceId : undefined,
          threadKey: typeof data.threadKey === 'string' && data.threadKey !== '' ? data.threadKey : undefined,
          eventType: typeof data.eventType === 'string' && data.eventType !== '' ? data.eventType : undefined,
          privateBotId: typeof data.privateBotId === 'string' && data.privateBotId !== '' ? data.privateBotId : undefined,
          includeShared: data.includeShared !== false,
        })
        return { events }
      },
    },
    'events-read': {
      readOnly: true,
      handler: ({ body, remote }) => {
        requireLocal(remote)
        const id = String(body?.id ?? '').trim()
        if (!id) throw invalid('Event id is required')
        const event = eventLedger.readEvent(id, {
          privateBotId: typeof body?.privateBotId === 'string' && body.privateBotId !== '' ? body.privateBotId : undefined,
          includeShared: body?.includeShared !== false,
        })
        if (!event) throw Object.assign(new Error('Event not found'), { code: 'bot/not-found' })
        return { event }
      },
    },
    'events-dlq-list': {
      readOnly: true,
      handler: ({ body, remote }) => {
        requireLocal(remote)
        const items = router.listDeadLetters({ limit: body?.limit, offset: body?.offset })
        return { items }
      },
    },
    'events-dlq-replay': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const res = await router.replayDeadLetter(String(body?.id ?? ''))
        const replayed = res.outcome === 'delivered' || res.outcome === 'context_queued' || res.outcome === 'notified'
        return { ok: true, replayed, outcome: res.outcome }
      },
    },

    // 2. Legacy compatibility aliases (`events-probes-*`, `events-subs-*`)
    'events-probes-list': {
      readOnly: true,
      handler: ({ remote }) => {
        requireLocal(remote)
        return router.listWatches({ isUser: true })
          .filter(w => EXTERNAL_WATCH_KINDS.has(w.kind))
          .map(w => ({ ...w, runtime: probes.readRuntime(w.id) }))
      },
    },
    'events-probe-save': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const watch = await saveWatch(body ?? {}, { isUser: true })
        return { ...watch, runtime: probes.readRuntime(watch.id) }
      },
    },
    'events-probe-toggle': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const id = String(body?.id ?? '')
        const enabled = Boolean(body?.enabled)
        if (enabled) await loadSecretsForWatch(id)
        const watch = userToggles(id, enabled)
        return { ...watch, runtime: probes.readRuntime(watch.id) }
      },
    },
    'events-probe-delete': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        deleteWatch(String(body?.id ?? ''), { isUser: true })
        return { ok: true, id: String(body?.id ?? '') }
      },
    },
    'events-probe-poll': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        const res = await pollWatch(String(body?.id ?? ''), { manual: true })
        return { ...res, eventsEmitted: res.emitted ?? 0 }
      },
    },
    'events-subs-list': {
      readOnly: true,
      handler: ({ remote }) => {
        requireLocal(remote)
        return router.listSubscriptions({ isUser: true })
      },
    },
    'events-sub-save': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        return router.saveSubscription(body ?? {}, { isUser: true })
      },
    },
    'events-sub-delete': {
      readOnly: false,
      handler: async ({ body, remote }) => {
        requireLocal(remote)
        await rt.load?.()
        return router.deleteSubscription(String(body?.id ?? ''), { isUser: true })
      },
    },
  })

  rt.registerChannelRoutes?.('events', eventsRoutes())
  if (typeof rt.imProactiveRoutes === 'function') {
    rt.registerChannelRoutes?.('im-proactive', rt.imProactiveRoutes())
  }

  // --- Host lock lifecycle effect ---
  ctx.effect(() => {
    effectDisposed = false
    let pendingForceReload = false
    const sync = () => {
      if (effectDisposed || rt.hasLoaded?.() === false) return
      const forceReload = pendingForceReload
      pendingForceReload = false
      const token = leaseFence.sync(forceReload ? { forceReload: true } : undefined)
      if (token) {
        probes.reconcile(token)
        internal.reconcile(token)
        if (recoveredGeneration !== token.generation) {
          schedulePendingRecovery(token)
        }
      }
    }
    const offAdopted = rt.onAdopted?.(() => {
      if (effectDisposed) return
      if (rt.hasLoaded?.() === false) {
        pendingForceReload = true
        queueMicrotask(() => {
          if (!effectDisposed) sync()
        })
        return
      }
      pendingForceReload = false
      leaseFence.sync({ forceReload: true })
    })
    const offLoad = rt.onLoad?.(() => {
      if (!effectDisposed) sync()
    })
    const offSaved = rt.onSaved?.(() => {
      if (effectDisposed) return
      void internal.onStateSaved().catch((err) => {
        if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only') return
        rt.warn?.('ds-bot: state watch diff failed: %s', err)
      })
    })
    const offSessionReleased = rt.onSessionReleased?.((sessionId) => {
      if (effectDisposed) return
      activeAgentSessions.delete(sessionId)
      router.clearHandedOffContextFlightsForSession?.(sessionId)
      scheduleSessionContextReconcile(sessionId)
      clearSessionCausal(sessionId)
      internal.onSessionReleased(sessionId)
    })
    const offBotDelete = rt.onBotDelete?.((id) => {
      if (effectDisposed) return
      clearBotCausal(id)
      internal.onEntityDeleted('bot', id)
      router.handleTargetRemoved('bot', id)
      clearPauseAlerts(a => (a.botId === id && a.roomId === undefined) || (a.ref && router.getWatch(a.ref)?.pauseReason === 'bot_deleted'))
    })
    const offRoomDelete = rt.onRoomDelete?.((id) => {
      if (effectDisposed) return
      clearRoomCausal(id)
      internal.onEntityDeleted('room', id)
      router.handleTargetRemoved('room', id)
      clearPauseAlerts(a => a.roomId === id || (a.ref && router.getWatch(a.ref)?.pauseReason === 'room_deleted'))
    })
    const timer = setInterval(sync, LOCK_SYNC_MS)
    timer.unref?.()
    if (rt.hasLoaded?.() !== false) {
      const token = leaseFence.sync()
      if (token && recoveredGeneration !== token.generation) {
        schedulePendingRecovery(token)
      }
    }
    return () => {
      effectDisposed = true
      clearInterval(timer)
      clearRecoveryRetryTimer()
      offLoad?.()
      offAdopted?.()
      offSaved?.()
      offSessionReleased?.()
      offBotDelete?.()
      offRoomDelete?.()
      recoveredGeneration = null
      recoveryRetryAttempt = 0
      nextRecoveryRetryAt = 0
      activeSessionCausal.clear()
      activeBotCausal.clear()
      activeAgentSessions.clear()
      probes.dispose()
      internal.dispose()
      router.dispose()
    }
  }, 'ds-bot: events')

  const runSignalHandler = (fn, signal, label) => {
    try {
      return Promise.resolve(fn(signal)).catch((err) => {
        if (err?.code !== 'ELOCKLOST' && err?.code !== 'bot/read-only') {
          rt.warn?.(`ds-bot: ${label} watch dispatch failed: %s`, err)
        }
        return 0
      })
    } catch (err) {
      if (err?.code !== 'ELOCKLOST' && err?.code !== 'bot/read-only') {
        rt.warn?.(`ds-bot: ${label} watch dispatch failed: %s`, err)
      }
      return Promise.resolve(0)
    }
  }

  // The watches a Bot set for what it takes care of by itself go on, rest, or end with that.
  // `pace.resting` names those that rest for it: one the user switched off themselves stays off.
  async function dutyWatches(bot, state) {
    if (rt.readOnly?.() !== undefined) return
    const pace = bot.pace ??= {}
    const own = router.listWatches({ isUser: true }).filter(watch => watch.duty === bot.id)
    // Read again each time: the user can switch once more while a secret is loaded.
    const rests = id => pace.resting?.includes(id) === true
    const keep = (ids) => { if (ids.length > 0) pace.resting = ids; else delete pace.resting }
    keep((pace.resting ?? []).filter(id => own.some(watch => watch.id === id)))
    for (const { id, enabled } of own) {
      try {
        if (state === 'drop') deleteWatch(id, { isUser: true })
        else if (state === 'off' && enabled) {
          router.toggleWatch(id, false, { isUser: true })
          if (!rests(id)) keep([...pace.resting ?? [], id])
        } else if (state === 'on' && rests(id)) {
          await loadSecretsForWatch(id)
          // Stopped, switched off again or deleted meanwhile.
          if (rt.botOf(bot.id) !== bot || bot.duty?.on !== true || bot.duty.text === '' || pace.look?.held === true) return
          if (!rests(id)) continue
          router.toggleWatch(id, true, { isUser: true })
          keep(pace.resting.filter(other => other !== id))
        }
      } catch (error) {
        rt.warn('ds-bot: the watch %s of %s was not switched: %s', id, bot.id, error?.message ?? error)
      }
    }
    if (state === 'drop') delete pace.resting
    if (state === 'on') void rt.save().catch(() => {})
  }

  // What is set to wake a Bot in its chat, by name. `fails`: why it cannot at the moment. `aside`:
  // what came in without waking it (only.js), from those that can. One that was switched off, has
  // done its one time, or only tells the user or waits for the next turn, is left out.
  const watchesFor = botId => router.listWatches({ targetKey: `bot:${botId}` }).filter(watch => watch.mode === 'wake' && !['disabled', 'completed', 'claimed'].includes(watch.status)).map((watch) => {
    const fails = watch.status === 'active' ? (watch.kind === 'mail' ? probes.mailBlocked(watch) : undefined) : headOf(watch.lastError || watch.pauseReason || watch.status, 140)
    return { id: watch.id, name: `${watch.name} (${watch.kind}${watch.only === undefined ? '' : `, only ${watch.only.join(' / ')}`})`, ...(fails === undefined ? { aside: router.asideFor(watch) } : { fails }) }
  })

  Object.assign(rt, {
    dismissEventAlert,
    eventsIngest,
    dutyWatches,
    watchesFor,
    watchesTold: list => list.forEach(watch => router.asideTold(watch.id, watch.aside)),
    eventsOnSessionSignal: signal => runSignalHandler(internal.onSessionSignal, signal, 'session'),
    eventsOnRoomSignal: signal => runSignalHandler(internal.onRoomSignal, signal, 'room'),
    events: {
      ledger: eventLedger,
      router,
      probes,
      internal,
      leaseFence,
      acceptEvent,
      saveWatch,
      deleteWatch,
      pollWatch,
      pauseAlerts,
      dismissAlert: dismissEventAlert,
      syncLease: (opts) => {
        const token = leaseFence.sync(opts)
        if (token && rt.hasLoaded?.() !== false && recoveredGeneration !== token.generation) {
          schedulePendingRecovery(token, { force: true })
        }
        return token
      },
      leaseGeneration: () => leaseFence.generation(),
      waitForRecovery: async () => {
        let last = null
        while (recoveryInFlight) {
          const current = recoveryInFlight
          last = await current
          if (recoveryInFlight === current) break
        }
        return last
      },
      recoverPending: async (opts) => {
        while (recoveryInFlight) await recoveryInFlight
        return await router.recoverPendingDeliveries(opts)
      },
      getActiveCausalChain,
      isReadOnly: () => rt.readOnly?.() !== undefined,
    },
  })
}
