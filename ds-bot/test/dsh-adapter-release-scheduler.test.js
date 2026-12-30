import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { MESSAGE_INLINE_MAX, SOURCE_KIND, TEXT_KEPT } from '../src/host/constants.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { install as installSessionLifecycle } from '../src/host/session-lifecycle.js'
import { install as installSessionPool } from '../src/host/session-pool.js'
import { fakeContext } from './fake-ctx.js'

// Waits in 5 ms steps. When a slow disk blocks the event loop, one long timer is already due and
// fires before the work it waits for; each step lets that work run another turn.
async function settle(ms) {
  for (let left = ms; left > 0; left -= 5) await new Promise(resolve => setTimeout(resolve, 5))
}

const tempDirs = []
const disposers = []

afterEach(() => {
  while (disposers.length > 0) {
    try { disposers.pop()() } catch { /* ignore test cleanup errors */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function makeHome() {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-adapter-rel-sched-'))
  tempDirs.push(dir)
  return dir
}

function makeFakeAgent(sessionId, { status = 'idle', log = [], capabilities = {}, appendNote, queueInInbox = false } = {}) {
  const followups = []
  const steers = []
  const cancelled = []
  const session = {
    id: sessionId,
    get seq() { return log.length },
    eventAt(index) { return log[index] },
  }
  const inbox = {
    nextStep: [],
    nextTurn: [],
    remove(id) {
      for (const list of [this.nextStep, this.nextTurn]) {
        const at = list.findIndex(m => m.id === id)
        if (at !== -1) {
          list.splice(at, 1)
          return true
        }
      }
      return false
    },
  }
  return {
    id: sessionId,
    status,
    session,
    log,
    inbox,
    capabilities,
    ...(typeof appendNote === 'function' ? { appendNote } : {}),
    followup(msg, opts) {
      followups.push({ msg, opts })
      if (queueInInbox) {
        inbox.nextTurn.push({ id: `inbox-turn-${followups.length}`, content: msg?.content, source: msg?.source })
      }
    },
    steer(msg, opts) {
      steers.push({ msg, opts })
      if (queueInInbox) {
        inbox.nextStep.push({ id: `inbox-step-${steers.length}`, content: msg?.content, source: msg?.source })
      }
    },
    followups,
    steers,
    cancelled,
    cancel(reason) { cancelled.push(reason) },
  }
}

function makeHarness({ agents = new Map(), overrides = {} } = {}) {
  const home = makeHome()
  const listeners = new Map()
  const cleanups = []
  const warnings = []

  const ctx = {
    sessionController: { capabilities: {} },
    sessions: { async flush() {} },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        const arr = listeners.get(event)
        const at = arr?.indexOf(handler) ?? -1
        if (at !== -1) arr.splice(at, 1)
      }
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') {
        return {
          get: id => agents.get(id),
          list: () => [...agents.values()],
        }
      }
      return undefined
    },
    async runHook(event, payload, terminalNext) {
      const handlers = listeners.get(event) ?? []
      let idx = 0
      const next = async () => {
        if (idx < handlers.length) return handlers[idx++](payload, next)
        return terminalNext()
      }
      return next()
    },
    emit(event, payload) {
      const snapshot = (listeners.get(event) ?? []).slice()
      for (const handler of snapshot) handler(payload)
    },
    async emitAsync(event, payload) {
      const snapshot = (listeners.get(event) ?? []).slice()
      for (const handler of snapshot) await handler(payload)
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()()
    },
  }

  const rt = {
    ctx,
    home,
    schedulerReconcileIntervalMs: 0,
    readOnly: () => undefined,
    warn(fmt, ...args) {
      let i = 0
      const rendered = typeof fmt === 'string'
        ? fmt.replace(/%[sdj]/g, () => String(args[i++]))
        : [fmt, ...args].map(String).join(' ')
      warnings.push(rendered)
    },
    resolveAgent: async id => agents.get(id),
    botOf: id => ({ id, name: `Bot-${id}` }),
    ...overrides,
  }

  installSessionLifecycle(rt)
  installCoordDb(rt)
  installAdapter(rt)
  disposers.push(() => {
    ctx.dispose()
    if (rt.coordDb && !rt.coordDb.isClosed()) rt.coordDb.close()
  })

  return { home, ctx, rt, agents, warnings }
}

function createStrandedRunningWork(coordDb, { botId, sessionId, logicalAddress, deliveryKey = `dk-${botId}`, claimToken = `ct-${botId}`, withUnreadFollowUp = true }) {
  const { work } = coordDb.createWork({
    botId,
    kind: 'task',
    sessionId,
    logicalAddress,
    priority: 'interactive',
  })
  coordDb.receiveMessage({
    workId: work.workId,
    kind: 'request',
    bodyPreview: 'initial prompt',
    payload: { text: 'initial prompt' },
    wake: true,
  })
  const claim = coordDb.claimReady({ workId: work.workId })
  assert.ok(claim, `expected ready claim for ${work.workId}`)
  coordDb.beginDeliveryAttempt({
    workId: work.workId,
    claimToken: claim.claimToken,
    idempotencyKey: deliveryKey,
    sessionId,
  })
  if (withUnreadFollowUp) {
    // Newer unread waking input arriving after the claimed watermark lets
    // `recoverStrandedRunningWork` synchronously requeue an idle stranded work.
    coordDb.receiveMessage({
      workId: work.workId,
      kind: 'request',
      bodyPreview: 'follow-up answer',
      payload: { text: 'follow-up answer' },
      wake: true,
    })
  }
  const row = coordDb.getWork(work.workId)
  assert.equal(row.status, 'running')
  return { work: row, claimToken: claim.claimToken ?? claimToken, deliveryKey }
}

describe('dsh-adapter rt.onSessionReleased cleanup', () => {
  it('preserves active claims, fallback yields, and adoption recovery on idle-unload while invalidating note cache', async () => {
    const logA = [{ seq: 0, type: 'assistant/message', data: {} }]
    const agentA = makeFakeAgent('sess-a', { status: 'running', log: logA })
    const agentB = makeFakeAgent('sess-b', { status: 'idle' })
    const agents = new Map([
      ['sess-a', agentA],
      ['sess-b', agentB],
    ])
    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        chatOwners: new Map([['sess-a', 'bot-a']]),
        chatOf: botId => (botId === 'bot-a' ? 'sess-a' : undefined),
      },
    })

    // 1. Seed fallbackYieldedSessions -> recentFallbackYieldTurns via turn/ended on turn 1.
    rt.yieldToolTurn({ sessionId: 'sess-a' }, 'ask_back')
    assert.equal(rt.wasFallbackYielded('sess-a', 1), true)
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-a', turn: 1, reasonKind: 'completed' })
    assert.equal(rt.wasFallbackYielded('sess-a', 1), true)

    // 2. Seed an active claim on sess-a via adoptActiveDelivery.
    const { work: workA } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-a',
      sessionId: 'sess-a',
      deliveryKey: 'dk-a',
    })
    const adoptRes = await rt.adoptActiveDelivery(workA, 'sess-a', { status: 'running', consumed: true, turn: 2 })
    assert.equal(adoptRes.adopted, true)
    assert.equal(rt.hasActiveSessionClaim('sess-a'), true)
    assert.equal(rt.hasActiveWorkClaim(workA.workId), true)

    // 3. Seed adoptionRecoveryClaims targeting sess-a via noteHeldPartDeliveryRecovery.
    const { work: workHeld } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-held',
      sessionId: 'sess-a',
      deliveryKey: 'dk-held',
    })
    assert.equal(rt.noteHeldPartDeliveryRecovery(workHeld, 'sess-a'), true)
    assert.equal(rt.recoverStrandedRunningWork(workHeld.workId).reason, 'in_flight')

    // 4. Populate sessionNoteEventCache via agent/pre-step on sess-a.
    const { work: fgWork } = rt.coordDb.createWork({
      botId: 'bot-a',
      kind: 'foreground',
      sessionId: 'sess-a',
    })
    rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'note-idle-1',
      dshIdempotencyKey: 'note-idle-1',
      bodyPreview: 'Silent note',
      payload: { renderedText: 'Silent note' },
      wake: false,
    })
    logA.push({ seq: 1, type: 'assistant/message', data: {} })
    await ctx.runHook('agent/pre-step', { agent: agentA, step: 1, messages: [] }, async () => ({ messages: [] }))
    // Mutate middle entry after cursor advanced; only cache invalidation can see it.
    logA[0] = { seq: 0, type: 'user/message', data: { source: { kind: 'bot', form: 'relay', role: 'note', silent: true, idempotencyKey: 'note-idle-1' } } }

    // Fire idle-unload.
    assert.equal(rt.releaseSession('sess-a', { reason: 'idle-unload', force: true }), true)

    // Must preserve active claim, fallback yield turn marker, and adoption recovery claim.
    assert.equal(rt.hasActiveSessionClaim('sess-a'), true, 'idle-unload must not clear activeClaims')
    assert.equal(rt.hasActiveWorkClaim(workA.workId), true, 'idle-unload must not clear activeWorkClaims')
    assert.equal(rt.wasFallbackYielded('sess-a', 1), true, 'idle-unload must not clear recentFallbackYieldTurns')
    assert.equal(rt.recoverStrandedRunningWork(workHeld.workId).reason, 'in_flight', 'idle-unload must not clear adoptionRecoveryClaims')

    // Note event cache MUST have been invalidated so pre-step sees the mutated log and skips duplicating the note.
    const afterIdlePreStep = await ctx.runHook('agent/pre-step', { agent: agentA, step: 1, messages: [] }, async () => ({ messages: [] }))
    assert.equal(afterIdlePreStep.messages.length, 0, 'idle-unload must invalidate sessionNoteEventCache')
  })

  it('clears all session-indexed maps on permanent release without disturbing other sessions or moved part claims', async () => {
    const agentOld = makeFakeAgent('sess-old', { status: 'running' })
    const agentNew = makeFakeAgent('sess-new', { status: 'running' })
    const agentOther = makeFakeAgent('sess-other', { status: 'running' })
    const agents = new Map([
      ['sess-old', agentOld],
      ['sess-new', agentNew],
      ['sess-other', agentOther],
    ])
    const { rt } = makeHarness({ agents })

    // Work 1 stays bound to sess-old (will be cleaned up on permanent release).
    const { work: workOld } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-old',
      sessionId: 'sess-old',
      deliveryKey: 'dk-old',
    })
    await rt.adoptActiveDelivery(workOld, 'sess-old', { status: 'running', consumed: true, turn: 3 })
    assert.equal(rt.hasActiveSessionClaim('sess-old'), true)
    assert.equal(rt.hasActiveWorkClaim(workOld.workId), true)

    // Work 2 lives on sess-other (must remain untouched).
    const { work: workOther } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-other',
      sessionId: 'sess-other',
      deliveryKey: 'dk-other',
    })
    await rt.adoptActiveDelivery(workOther, 'sess-other', { status: 'running', consumed: true, turn: 1 })

    // Seed fallback yield markers on both sess-old and sess-other.
    rt.yieldToolTurn({ sessionId: 'sess-old' }, 'ask_back')
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-old', turn: 3, reasonKind: 'completed' })
    rt.yieldToolTurn({ sessionId: 'sess-old' }, 'ask_back')
    rt.yieldToolTurn({ sessionId: 'sess-other' }, 'ask_back')
    assert.equal(rt.wasFallbackYielded('sess-old', 3), true)
    assert.equal(rt.wasFallbackYielded('sess-other', 1), true)

    // Re-attach workOld claim on sess-old and open turn 4 evidence + latestObservedTurn.
    const latestWorkOld = rt.coordDb.getWork(workOld.workId)
    await rt.adoptActiveDelivery(latestWorkOld, 'sess-old', { status: 'running', consumed: true, turn: 4 })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-old', turn: 4 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-old',
      turn: 4,
      source: { idempotencyKey: 'dk-old' },
    })

    // Seed adoptionRecoveryClaims targeting sess-old (via noteHeldPartDeliveryRecovery).
    const { work: workHeldOld } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-held-old',
      sessionId: 'sess-old',
      deliveryKey: 'dk-held-old',
    })
    assert.equal(rt.noteHeldPartDeliveryRecovery(workHeldOld, 'sess-old'), true)
    assert.equal(rt.recoverStrandedRunningWork(workHeldOld.workId).reason, 'in_flight')

    // Permanently release sess-old.
    assert.equal(rt.releaseSession('sess-old', { reason: 'archived', force: true }), true)

    assert.equal(rt.hasActiveSessionClaim('sess-old'), false, 'permanent release must clear activeClaims')
    assert.equal(rt.hasActiveWorkClaim(workOld.workId), false, 'permanent release must clear activeWorkClaims')
    assert.equal(rt.wasFallbackYielded('sess-old', 3), false, 'permanent release must clear fallbackYieldedSessions and recentFallbackYieldTurns')

    // adoptionRecoveryClaims for sess-old must be cleared so workHeldOld is no longer stuck in_flight.
    agentOld.status = 'idle'
    const postReleaseRecovery = rt.recoverStrandedRunningWork(workHeldOld.workId)
    assert.notEqual(postReleaseRecovery.reason, 'in_flight', 'permanent release must clear adoptionRecoveryClaims for released session')

    // latestObservedTurn for sess-old must be cleared: previously turn 4 was active/recorded,
    // after permanent release seeding evidence for an older turn (e.g. turn 2) is no longer blocked
    // by stale latestObservedTurn.
    const liveEntry = { turn: -1 }
    rt.live = new Map([['sess-old', liveEntry]])
    rt.seedAdoptedLiveTurnEvidence('sess-old', 'dk-fresh', { status: 'running', consumed: true, turn: 2 })
    assert.equal(liveEntry.turn, 2, 'permanent release must clear latestObservedTurn')

    // Unrelated session sess-other must be completely intact.
    assert.equal(rt.hasActiveSessionClaim('sess-other'), true)
    assert.equal(rt.hasActiveWorkClaim(workOther.workId), true)
    assert.equal(rt.wasFallbackYielded('sess-other', 1), true)

    // Verify part-switched release does NOT clear a claim already moved to the successor part.
    const { work: workMoved, claimToken: movedToken } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-moved',
      sessionId: 'sess-old',
      deliveryKey: 'dk-moved',
    })
    await rt.adoptActiveDelivery(workMoved, 'sess-old', { status: 'running', consumed: true, turn: 5 })
    rt.movePartDeliveryClaim(
      {
        id: 'msg-move-1',
        source: {
          kind: SOURCE_KIND,
          coordWorkId: workMoved.workId,
          idempotencyKey: 'dk-moved',
          coordClaimToken: movedToken,
          coordDeliveryKey: 'dk-moved',
        },
      },
      'sess-new',
      'sess-old',
    )
    assert.equal(rt.hasActiveSessionClaim('sess-new'), true)
    assert.equal(rt.hasActiveWorkClaim(workMoved.workId), true)

    assert.equal(rt.releaseSession('sess-old', { reason: 'part-switched', force: true }), true)
    assert.equal(rt.hasActiveSessionClaim('sess-new'), true, 'releasing old part must not drop claim moved to new part')
    assert.equal(rt.hasActiveWorkClaim(workMoved.workId), true, 'releasing old part must not drop activeWorkClaims pointing to new part')
  })

  it('cancels heldAdoptionRetryTimers and clears heldAdoptions on permanent release', async () => {
    let resolveAttempts = 0
    const agents = new Map()
    const { rt } = makeHarness({
      agents,
      overrides: {
        schedulerRetryInitialMs: 25,
        schedulerRetryMaxMs: 25,
        async resolveAgent() {
          resolveAttempts += 1
          throw Object.assign(new Error('activation timed out'), { code: 'session/activation-timeout' })
        },
      },
    })

    // Queued delivery whose agent is currently missing triggers held-adoption retry timer.
    const { work } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-retry',
      sessionId: 'sess-retry',
      deliveryKey: 'dk-retry',
    })
    const res = await rt.adoptActiveDelivery(work, 'sess-retry', { status: 'queued', consumed: false })
    assert.equal(res.retrying, true, 'missing agent should schedule a held-adoption retry timer')
    const attemptsBeforeRelease = resolveAttempts

    // Idle-unload must keep the held-adoption retry state intact.
    assert.equal(rt.releaseSession('sess-retry', { reason: 'idle-unload', force: true }), true)
    assert.equal(rt.recoverStrandedRunningWork(work.workId).reason, 'in_flight', 'idle-unload must preserve held adoption recovery')

    // Permanent release must cancel the retry timer and drop heldAdoptions / adoptionRecoveryClaims.
    assert.equal(rt.releaseSession('sess-retry', { reason: 'task-archived', force: true }), true)
    await settle(60)
    assert.equal(resolveAttempts, attemptsBeforeRelease, 'permanent release must cancel heldAdoptionRetryTimers so no delayed retry fires')
    assert.notEqual(rt.recoverStrandedRunningWork(work.workId).reason, 'in_flight', 'permanent release must clear held adoption recovery')
  })

  it('does not resurrect timers or adopt when a queued retryHeldAdoptions microtask crosses permanent release', async () => {
    const resolveCallsBySession = new Map()
    const agent = makeFakeAgent('sess-qrace', { status: 'idle' })
    const agents = new Map([['sess-qrace', agent]])
    const { rt, warnings } = makeHarness({
      agents,
      overrides: {
        schedulerRetryInitialMs: 20,
        schedulerRetryMaxMs: 20,
        async resolveAgent(id) {
          resolveCallsBySession.set(id, (resolveCallsBySession.get(id) ?? 0) + 1)
          return agents.get(id)
        },
      },
    })

    // 1. Queued retryHeldAdoptions microtask triggered by turn/ended crosses permanent release.
    const { work: wOcc } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-occ',
      sessionId: 'sess-qrace',
      deliveryKey: 'dk-qrace-occ',
      withUnreadFollowUp: false,
    })
    const { work: wHeld } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-held',
      sessionId: 'sess-qrace',
      deliveryKey: 'dk-qrace-held',
    })
    assert.equal((await rt.adoptActiveDelivery(wOcc, 'sess-qrace', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    const heldRes = await rt.adoptActiveDelivery(wHeld, 'sess-qrace', { status: 'queued', consumed: false })
    assert.equal(heldRes.held, true)

    // turn/ended synchronously deletes activeClaims and queues retryHeldAdoptions('sess-qrace') microtask.
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-qrace', turn: 1, reasonKind: 'completed' })
    // Permanently release BEFORE the microtask drains.
    assert.equal(rt.releaseSession('sess-qrace', { reason: 'archived', force: true }), true)

    await settle(60)
    assert.equal(resolveCallsBySession.get('sess-qrace') ?? 0, 0, 'queued retryHeldAdoptions microtask must not call adoptActiveDelivery after permanent release')
    assert.equal(rt.hasActiveSessionClaim('sess-qrace'), false)
    assert.equal(rt.hasActiveWorkClaim(wHeld.workId), false)

    // 2. Queued retryHeldAdoptions microtask hitting SQLITE_BUSY must not arm heldAdoptionRetryTimers after permanent release.
    const agentBusy = makeFakeAgent('sess-qrace-busy', { status: 'idle' })
    agents.set('sess-qrace-busy', agentBusy)
    const { work: wOcc2 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-occ-2',
      sessionId: 'sess-qrace-busy',
      deliveryKey: 'dk-qrace-occ-2',
      withUnreadFollowUp: false,
    })
    const { work: wHeld2 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-held-2',
      sessionId: 'sess-qrace-busy',
      deliveryKey: 'dk-qrace-held-2',
    })
    assert.equal((await rt.adoptActiveDelivery(wOcc2, 'sess-qrace-busy', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    assert.equal((await rt.adoptActiveDelivery(wHeld2, 'sess-qrace-busy', { status: 'queued', consumed: false })).held, true)

    let busyGetWork = true
    const origGetWork = rt.coordDb.getWork.bind(rt.coordDb)
    rt.coordDb.getWork = (id) => {
      if (busyGetWork && id === wHeld2.workId) {
        throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
      }
      return origGetWork(id)
    }

    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-qrace-busy', turn: 1, reasonKind: 'completed' })
    assert.equal(rt.releaseSession('sess-qrace-busy', { reason: 'archived', force: true }), true)

    await settle(40)
    busyGetWork = false
    rt.coordDb.getWork = origGetWork
    await settle(60)

    assert.equal(resolveCallsBySession.get('sess-qrace-busy') ?? 0, 0, 'no retry timer may be armed by a released microtask')
    assert.equal(rt.hasActiveSessionClaim('sess-qrace-busy'), false)
    assert.equal(rt.hasActiveWorkClaim(wHeld2.workId), false)
    assert.notEqual(rt.recoverStrandedRunningWork(wHeld.workId).reason, 'in_flight', 'adoptionRecoveryClaims must remain empty for sess-qrace')
    assert.notEqual(rt.recoverStrandedRunningWork(wHeld2.workId).reason, 'in_flight', 'adoptionRecoveryClaims must remain empty for sess-qrace-busy')
    assert.equal(warnings.length, 0, `expected zero warnings from retired microtask, got: ${JSON.stringify(warnings)}`)
  })

  it('does not re-arm held-adoption timers when an in-flight retryHeldAdoptions adoption rejects across permanent release', async () => {
    const resolveCallsBySession = new Map()
    let resolveDeferred
    let rejectDeferred
    let armFallbackTxCrash = false
    const agents = new Map()
    const { rt, warnings } = makeHarness({
      agents,
      overrides: {
        schedulerRetryInitialMs: 20,
        schedulerRetryMaxMs: 20,
        resolveAgent(id) {
          resolveCallsBySession.set(id, (resolveCallsBySession.get(id) ?? 0) + 1)
          if (id === 'sess-inflight-act') {
            return new Promise((resolve, reject) => {
              resolveDeferred = resolve
              rejectDeferred = reject
            })
          }
          if (id === 'sess-inflight-catch') {
            armFallbackTxCrash = true
            return Promise.reject(new Error('agent hydration crashed'))
          }
          return Promise.resolve(agents.get(id))
        },
      },
    })

    // Case A: in-flight activation timeout crossing permanent release.
    const { work: wOccA } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-occ-a',
      sessionId: 'sess-inflight-act',
      deliveryKey: 'dk-act-occ',
      withUnreadFollowUp: false,
    })
    const { work: wHeldA } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-held-a',
      sessionId: 'sess-inflight-act',
      deliveryKey: 'dk-act-held',
    })
    assert.equal((await rt.adoptActiveDelivery(wOccA, 'sess-inflight-act', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    assert.equal((await rt.adoptActiveDelivery(wHeldA, 'sess-inflight-act', { status: 'queued', consumed: false })).held, true)

    // Free session so retryHeldAdoptions spawns adoptActiveDelivery and parks on resolveAgent.
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-inflight-act', turn: 1, reasonKind: 'completed' })
    await settle(10)
    assert.equal(resolveCallsBySession.get('sess-inflight-act'), 1, 'retryHeldAdoptions should have started adoptActiveDelivery')
    assert.equal(typeof rejectDeferred, 'function')

    // Permanently release while resolveAgent is in flight, then reject with activation timeout.
    assert.equal(rt.releaseSession('sess-inflight-act', { reason: 'task-archived', force: true }), true)
    rejectDeferred(Object.assign(new Error('activation timed out'), { code: 'session/activation-timeout' }))
    void resolveDeferred

    await settle(60)
    assert.equal(resolveCallsBySession.get('sess-inflight-act'), 1, 'activation-timeout rejection after permanent release must not re-arm heldAdoptionRetryTimers')
    assert.equal(rt.hasActiveSessionClaim('sess-inflight-act'), false)
    assert.equal(rt.hasActiveWorkClaim(wHeldA.workId), false)
    assert.equal(warnings.length, 0, `expected zero warnings after permanent release, got: ${JSON.stringify(warnings)}`)

    // Case B: unhandled rejection reaching retryHeldAdoptions .catch(...) after permanent release.
    const { work: wOccB } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-occ-b',
      sessionId: 'sess-inflight-catch',
      deliveryKey: 'dk-catch-occ',
      withUnreadFollowUp: false,
    })
    const { work: wHeldB } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-held-b',
      sessionId: 'sess-inflight-catch',
      deliveryKey: 'dk-catch-held',
    })
    assert.equal((await rt.adoptActiveDelivery(wOccB, 'sess-inflight-catch', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    assert.equal((await rt.adoptActiveDelivery(wHeldB, 'sess-inflight-catch', { status: 'queued', consumed: false })).held, true)

    const origTx = rt.coordDb.transaction.bind(rt.coordDb)
    let injectedRelease = false
    rt.coordDb.transaction = (fn) => {
      if (armFallbackTxCrash && !injectedRelease) {
        injectedRelease = true
        // Permanently release right before the fallback transaction rejects into retryHeldAdoptions .catch(...).
        rt.releaseSession('sess-inflight-catch', { reason: 'archived', force: true })
        throw new Error('fallback tx crashed')
      }
      return origTx(fn)
    }

    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-inflight-catch', turn: 1, reasonKind: 'completed' })
    await settle(60)
    rt.coordDb.transaction = origTx

    assert.equal(injectedRelease, true, 'fallback transaction hook should have run')
    assert.equal(resolveCallsBySession.get('sess-inflight-catch'), 1, 'retryHeldAdoptions .catch(...) after permanent release must not re-arm retry timers')
    assert.equal(rt.hasActiveSessionClaim('sess-inflight-catch'), false)
    assert.equal(rt.hasActiveWorkClaim(wHeldB.workId), false)
    assert.notEqual(rt.recoverStrandedRunningWork(wHeldA.workId).reason, 'in_flight', 'adoptionRecoveryClaims must stay empty for sess-inflight-act')
    assert.notEqual(rt.recoverStrandedRunningWork(wHeldB.workId).reason, 'in_flight', 'adoptionRecoveryClaims must stay empty after .catch')
    assert.equal(
      warnings.some(msg => msg.includes('adopting held delivery')),
      false,
      `retired session .catch must bail without logging or re-arming, got: ${JSON.stringify(warnings)}`,
    )
  })

  it('does not reinsert activeClaims or activeWorkClaims when adoptActiveDeliveryInner awaits queryDeliveryStatus across permanent release', async () => {
    const agentPerm = makeFakeAgent('sess-d2-perm', { status: 'idle' })
    const agentIdle = makeFakeAgent('sess-d2-idle', { status: 'idle' })
    const agents = new Map([
      ['sess-d2-perm', agentPerm],
      ['sess-d2-idle', agentIdle],
    ])
    const pendingStatus = new Map()
    const { ctx, rt } = makeHarness({ agents })
    ctx.sessionController.deliveryStatus = ({ sessionId }) => new Promise((resolve) => {
      pendingStatus.set(sessionId, resolve)
    })

    // 1. Permanent release while queryDeliveryStatusCancellable is in flight must block adopt_live reinsertion.
    const { work: workPerm } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-d2-perm',
      sessionId: 'sess-d2-perm',
      deliveryKey: 'dk-d2-perm',
    })
    const permPromise = rt.adoptActiveDelivery(workPerm, 'sess-d2-perm', { status: 'queued', consumed: false })
    const permDeadline = Date.now() + 2000
    while (!pendingStatus.has('sess-d2-perm') && Date.now() < permDeadline) {
      await settle(5)
    }
    assert.equal(pendingStatus.has('sess-d2-perm'), true, 'deliveryStatus query should be in flight for sess-d2-perm')

    assert.equal(rt.releaseSession('sess-d2-perm', { reason: 'archived', force: true }), true)
    pendingStatus.get('sess-d2-perm')({ status: 'running', consumed: true, turn: 7 })
    const permRes = await permPromise

    assert.equal(permRes.adopted, false, 'permanent release during queryDeliveryStatus must abort adopt_live')
    assert.equal(permRes.woken, false)
    assert.equal(rt.hasActiveSessionClaim('sess-d2-perm'), false, 'permanent release must not reinsert activeClaims')
    assert.equal(rt.hasActiveWorkClaim(workPerm.workId), false, 'permanent release must not reinsert activeWorkClaims')
    assert.equal(rt.coordDb.getWork(workPerm.workId).status, 'needs_verification', 'permanent release during parked===undefined D2 recheck must pause cleanly instead of stranding running')
    assert.equal(rt.coordDb.getWork(workPerm.workId).pauseReason, 'session_released_while_held')

    // 2. Subsequent new adoption after unarchive/reactivation of the same sessionId still works cleanly.
    const { work: workPermFresh } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-d2-perm-2',
      sessionId: 'sess-d2-perm',
      deliveryKey: 'dk-d2-perm-2',
    })
    const postUnarchive = await rt.adoptActiveDelivery(rt.coordDb.getWork(workPermFresh.workId), 'sess-d2-perm', { status: 'running', consumed: true, turn: 9 })
    assert.equal(postUnarchive.adopted, true, 'fresh adoption after permanent release / unarchive must not be permanently blocked')
    assert.equal(rt.hasActiveSessionClaim('sess-d2-perm'), true)
    assert.equal(rt.hasActiveWorkClaim(workPermFresh.workId), true)

    // 3. Recoverable idle-unload during queryDeliveryStatus must still allow adopt_live to reattach claims.
    const { work: workIdle } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-d2-idle',
      sessionId: 'sess-d2-idle',
      deliveryKey: 'dk-d2-idle',
    })
    const idlePromise = rt.adoptActiveDelivery(workIdle, 'sess-d2-idle', { status: 'queued', consumed: false })
    const idleDeadline = Date.now() + 2000
    while (!pendingStatus.has('sess-d2-idle') && Date.now() < idleDeadline) {
      await settle(5)
    }
    assert.equal(pendingStatus.has('sess-d2-idle'), true, 'deliveryStatus query should be in flight for sess-d2-idle')

    assert.equal(rt.releaseSession('sess-d2-idle', { reason: 'idle-unload', force: true }), true)
    pendingStatus.get('sess-d2-idle')({ status: 'running', consumed: true, turn: 8 })
    const idleRes = await idlePromise

    assert.equal(idleRes.adopted, true, 'idle-unload must not invalidate in-flight adopt_live recovery')
    assert.equal(rt.hasActiveSessionClaim('sess-d2-idle'), true)
    assert.equal(rt.hasActiveWorkClaim(workIdle.workId), true)
  })

  it('fences dispatchClaimedWork against permanent release across ensureCapabilities, resolveAgent, and ackCommittedNotesAfterPersist', async () => {
    const capGates = new Map()
    const resolveGates = new Map()
    const flushGates = new Map()
    const resolveCalls = new Map()

    const agentCap = makeFakeAgent('sess-disp-cap', { status: 'idle' })
    const agentRes = makeFakeAgent('sess-disp-res', { status: 'idle' })
    const agentNote = makeFakeAgent('sess-disp-note', {
      status: 'idle',
      capabilities: { zeroWakeNote: true },
      log: [{
        seq: 0,
        type: 'user/message',
        data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'note-disp-race-1' } },
      }],
      appendNote() { return { alreadyDelivered: true } },
    })
    const agentStop = makeFakeAgent('sess-disp-stop', { status: 'idle' })
    const agentIdleOk = makeFakeAgent('sess-disp-idle-ok', { status: 'idle' })
    const agents = new Map([
      ['sess-disp-cap', agentCap],
      ['sess-disp-res', agentRes],
      ['sess-disp-note', agentNote],
      ['sess-disp-stop', agentStop],
      ['sess-disp-idle-ok', agentIdleOk],
    ])

    const makeGate = () => {
      let release
      let enteredResolve
      const entered = new Promise(resolve => { enteredResolve = resolve })
      const promise = new Promise(resolve => { release = resolve })
      return {
        entered,
        enter() { enteredResolve(); return promise },
        release,
      }
    }

    capGates.set('sess-disp-cap', makeGate())
    resolveGates.set('sess-disp-res', makeGate())
    resolveGates.set('sess-disp-stop', makeGate())
    resolveGates.set('sess-disp-idle-ok', makeGate())
    flushGates.set('sess-disp-note', makeGate())

    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async ensureCapabilities(sid) {
          const gate = capGates.get(sid)
          if (gate) await gate.enter()
        },
        async resolveAgent(sid) {
          resolveCalls.set(sid, (resolveCalls.get(sid) ?? 0) + 1)
          const gate = resolveGates.get(sid)
          if (gate) await gate.enter()
          return agents.get(sid)
        },
      },
    })
    ctx.sessions.flush = async (session) => {
      const gate = flushGates.get(session?.id)
      if (gate) await gate.enter()
      return true
    }

    const enqueueTaskWork = (botId, sessionId, payload) => {
      const { work } = rt.coordDb.createWork({ botId, kind: 'task', sessionId, priority: 'interactive' })
      rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        bodyPreview: payload.text,
        payload,
        wake: true,
      })
      return work
    }

    // 1. Permanent release during ensureCapabilities: must never resolveAgent or followup/steer, and must reconcile unsent claim.
    const wCap = enqueueTaskWork('b-cap', 'sess-disp-cap', { text: 'cap race' })
    const pCap = rt.kickScheduler({ workId: wCap.workId })
    await capGates.get('sess-disp-cap').entered
    assert.equal(rt.coordDb.getWork(wCap.workId).status, 'running')
    assert.equal(rt.releaseSession('sess-disp-cap', { reason: 'archived', force: true }), true)
    capGates.get('sess-disp-cap').release()
    await pCap

    assert.equal(resolveCalls.get('sess-disp-cap') ?? 0, 0, 'release during ensureCapabilities must not call resolveAgent')
    assert.equal(agentCap.followups.length, 0, 'release during ensureCapabilities must not call agent.followup')
    assert.equal(agentCap.steers.length, 0, 'release during ensureCapabilities must not call agent.steer')
    assert.equal(rt.hasActiveSessionClaim('sess-disp-cap'), false)
    assert.equal(rt.hasActiveWorkClaim(wCap.workId), false)
    const afterCap = rt.coordDb.getWork(wCap.workId)
    assert.equal(afterCap.status, 'queued', 'unsent claim must be reconciled back to queued')
    assert.equal(afterCap.claimToken, null)
    assert.equal(afterCap.activeDeliveryKey, null)

    // 2. Permanent release during resolveAgent (with steer: true): must never call agent.steer/followup, and must reconcile unsent claim.
    const wRes = enqueueTaskWork('b-res', 'sess-disp-res', { text: 'steer race', steer: true })
    const pRes = rt.kickScheduler({ workId: wRes.workId })
    await resolveGates.get('sess-disp-res').entered
    assert.equal(rt.releaseSession('sess-disp-res', { reason: 'part-switched', force: true }), true)
    resolveGates.get('sess-disp-res').release()
    await pRes

    assert.equal(agentRes.steers.length, 0, 'release during resolveAgent must not call agent.steer')
    assert.equal(agentRes.followups.length, 0, 'release during resolveAgent must not call agent.followup')
    assert.equal(rt.hasActiveSessionClaim('sess-disp-res'), false)
    assert.equal(rt.hasActiveWorkClaim(wRes.workId), false)
    const afterRes = rt.coordDb.getWork(wRes.workId)
    assert.equal(afterRes.status, 'queued', 'unsent claim must be reconciled back to queued after resolveAgent release')
    assert.equal(afterRes.claimToken, null)
    assert.equal(afterRes.activeDeliveryKey, null)

    // 3. Permanent release during ackCommittedNotesAfterPersist: must never call agent.followup/steer, and must reconcile unsent claim.
    const wNote = enqueueTaskWork('b-note', 'sess-disp-note', { text: 'note ack race' })
    rt.coordDb.receiveMessage({
      workId: wNote.workId,
      kind: 'note',
      dedupKey: 'note-disp-race-1',
      dshIdempotencyKey: 'note-disp-race-1',
      bodyPreview: 'Already committed note',
      payload: { renderedText: 'Already committed note' },
      wake: false,
    })
    const pNote = rt.kickScheduler({ workId: wNote.workId })
    await flushGates.get('sess-disp-note').entered
    assert.equal(rt.releaseSession('sess-disp-note', { reason: 'archived', force: true }), true)
    flushGates.get('sess-disp-note').release()
    await pNote

    assert.equal(agentNote.followups.length, 0, 'release during ackCommittedNotesAfterPersist must not call agent.followup')
    assert.equal(agentNote.steers.length, 0, 'release during ackCommittedNotesAfterPersist must not call agent.steer')
    assert.equal(rt.hasActiveSessionClaim('sess-disp-note'), false)
    assert.equal(rt.hasActiveWorkClaim(wNote.workId), false)
    const afterNote = rt.coordDb.getWork(wNote.workId)
    assert.equal(afterNote.status, 'queued', 'unsent claim must be reconciled back to queued after ackCommittedNotesAfterPersist release')
    assert.equal(afterNote.claimToken, null)
    assert.equal(afterNote.activeDeliveryKey, null)

    // 4. Work already stopped when permanent release fires during resolveAgent stays stopped (never requeued, never dispatched).
    const wStop = enqueueTaskWork('b-stop', 'sess-disp-stop', { text: 'stop race' })
    const pStop = rt.kickScheduler({ workId: wStop.workId })
    await resolveGates.get('sess-disp-stop').entered
    rt.coordDb.stopWork(wStop.workId, { reason: 'cancelled' })
    assert.equal(rt.releaseSession('sess-disp-stop', { reason: 'task-archived', force: true }), true)
    resolveGates.get('sess-disp-stop').release()
    await pStop

    assert.equal(agentStop.followups.length, 0)
    assert.equal(rt.coordDb.getWork(wStop.workId).status, 'stopped', 'stopped work must stay stopped')
    assert.equal(rt.hasActiveSessionClaim('sess-disp-stop'), false)
    assert.equal(rt.hasActiveWorkClaim(wStop.workId), false)

    // 5. Recoverable idle-unload during resolveAgent does NOT block dispatch.
    const wIdleOk = enqueueTaskWork('b-idle-ok', 'sess-disp-idle-ok', { text: 'idle unload ok' })
    const pIdleOk = rt.kickScheduler({ workId: wIdleOk.workId })
    await resolveGates.get('sess-disp-idle-ok').entered
    assert.equal(rt.releaseSession('sess-disp-idle-ok', { reason: 'idle-unload', force: true }), true)
    resolveGates.get('sess-disp-idle-ok').release()
    await pIdleOk

    assert.equal(agentIdleOk.followups.length, 1, 'idle-unload must not abort in-flight dispatchClaimedWork')
    assert.equal(rt.hasActiveSessionClaim('sess-disp-idle-ok'), true)
    assert.equal(rt.hasActiveWorkClaim(wIdleOk.workId), true)
  })

  it('preserves cancellation authority for a live committed turn across external workspace/session-archived and cleans up all maps on abort or turn end', async () => {
    const agentLive = makeFakeAgent('sess-task-live', { status: 'running' })
    const agentFinish = makeFakeAgent('sess-task-finish', { status: 'running' })
    const agentDisp = makeFakeAgent('sess-task-disp', { status: 'running' })
    const agentIdle = makeFakeAgent('sess-task-idle', { status: 'idle' })
    const agentMidAbort = makeFakeAgent('sess-task-mid', { status: 'running' })
    const agents = new Map([
      ['sess-task-live', agentLive],
      ['sess-task-finish', agentFinish],
      ['sess-task-disp', agentDisp],
      ['sess-task-idle', agentIdle],
      ['sess-task-mid', agentMidAbort],
    ])

    let midStopEnteredResolve
    const midStopEntered = new Promise(resolve => { midStopEnteredResolve = resolve })
    let releaseMidStop
    const midStopGate = new Promise(resolve => { releaseMidStop = resolve })

    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async stopSubagents(sid) {
          if (sid === 'sess-task-mid') {
            midStopEnteredResolve()
            await midStopGate
          }
        },
      },
    })

    // Helper: probe whether `turnDeliveryEvidence` still retains `(sessionId, deliveryKey)`
    // by checking whether a durable-only running work with that key can authorize `agent.cancel()`.
    const probeHasOpenEvidence = async (sessionId, deliveryKey, turn, agent) => {
      const cancelsBefore = agent.cancelled.length
      const { work: probe } = createStrandedRunningWork(rt.coordDb, {
        botId: `probe-${sessionId}-${Date.now()}`,
        sessionId,
        deliveryKey,
        withUnreadFollowUp: false,
      })
      rt.coordDb.recordActiveTurn(probe.workId, turn, { claimToken: probe.claimToken })
      await rt.abortWorkExecution(probe.workId, { reason: 'evidence-probe' })
      return agent.cancelled.length > cancelsBefore
    }

    // 1. Live committed task turn hit by external workspace/session-archived -> abortWorkExecution
    //    MUST still preserve ownsLiveCommittedTurn() === true and call agent.cancel(), then leave zero leaks.
    const { work: wLive } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-live',
      sessionId: 'sess-task-live',
      deliveryKey: 'dk-task-live',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wLive, 'sess-task-live', { status: 'running', consumed: true, turn: 4 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-task-live', turn: 4 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-task-live',
      turn: 4,
      source: { idempotencyKey: 'dk-task-live' },
    })

    // Also attach a held adoption on the same session: it MUST be cleared immediately on archive
    // and reconciled cleanly (never left stranded in running) once the deferred release finalizes.
    const { work: wHeld } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-held',
      sessionId: 'sess-task-live',
      deliveryKey: 'dk-task-held',
    })
    assert.equal((await rt.adoptActiveDelivery(wHeld, 'sess-task-live', { status: 'queued', consumed: false })).held, true)

    // Emit external workspace/session-archived (task sessions are not in chatOwners/groupOwners/roomOwners).
    ctx.emit('workspace/session-archived', { sessionId: 'sess-task-live' })

    // Live committed turn retains minimal claim & open evidence while held adoptions are cleared immediately.
    assert.equal(rt.hasActiveSessionClaim('sess-task-live'), true, 'live committed turn claim must survive external archive until abort/turn end')
    assert.equal(rt.hasActiveWorkClaim(wLive.workId), true, 'live committed work claim must survive external archive until abort/turn end')
    assert.notEqual(rt.recoverStrandedRunningWork(wHeld.workId).reason, 'in_flight', 'held adoptions must still clear immediately on archive')

    // Subsequent abortWorkExecution MUST see ownsLiveCommittedTurn() === true and cancel the live Agent!
    await rt.abortWorkExecution(wLive.workId, { reason: 'User stopped' })
    assert.equal(agentLive.cancelled.length, 1, 'abortWorkExecution must cancel live running Agent after external archive')
    assert.equal(rt.coordDb.getWork(wLive.workId).status, 'stopped')
    assert.equal(rt.hasActiveSessionClaim('sess-task-live'), false, 'activeClaims must be completely cleared after abort')
    assert.equal(rt.hasActiveWorkClaim(wLive.workId), false, 'activeWorkClaims must be completely cleared after abort')
    // Wait for deferred-release eviction reconciliation microtask to settle wHeld out of `running`.
    await settle(25)
    const settledHeld = rt.coordDb.getWork(wHeld.workId)
    assert.equal(settledHeld.status, 'needs_verification', 'evicted held work must fail closed out of running once deferred release finalizes')
    assert.equal(settledHeld.pauseReason, 'session_released_while_held')
    assert.equal(
      await probeHasOpenEvidence('sess-task-live', 'dk-task-live', 4, agentLive),
      false,
      'turnDeliveryEvidence must be completely cleared after abort with zero leaks',
    )

    // 2. Live committed task turn hit by external workspace/session-archived -> completes via turn/ended
    //    -> settles work AND cleans up activeClaims, activeWorkClaims, turnDeliveryEvidence, latestObservedTurn.
    const { work: wFinish } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-finish',
      sessionId: 'sess-task-finish',
      deliveryKey: 'dk-task-finish',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wFinish, 'sess-task-finish', { status: 'running', consumed: true, turn: 6 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-task-finish', turn: 6 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-task-finish',
      turn: 6,
      source: { idempotencyKey: 'dk-task-finish' },
    })

    ctx.emit('workspace/session-archived', { sessionId: 'sess-task-finish' })
    assert.equal(rt.hasActiveSessionClaim('sess-task-finish'), true)
    assert.equal(rt.hasActiveWorkClaim(wFinish.workId), true)

    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-task-finish',
      turn: 6,
      reasonKind: 'completed',
      text: 'completed answer',
    })
    assert.equal(rt.coordDb.getWork(wFinish.workId).status, 'done', 'live committed turn should settle cleanly on turn/ended')
    assert.equal(rt.hasActiveSessionClaim('sess-task-finish'), false, 'activeClaims must clear synchronously on turn/ended')
    assert.equal(rt.hasActiveWorkClaim(wFinish.workId), false, 'activeWorkClaims must clear synchronously on turn/ended')
    assert.equal(
      await probeHasOpenEvidence('sess-task-finish', 'dk-task-finish', 6, agentFinish),
      false,
      'turnDeliveryEvidence must clear synchronously on turn/ended with zero leaks',
    )
    const liveEntry = { turn: -1 }
    rt.live = new Map([['sess-task-finish', liveEntry]])
    rt.seedAdoptedLiveTurnEvidence('sess-task-finish', 'dk-after-end', { status: 'running', consumed: true, turn: 2 })
    assert.equal(liveEntry.turn, 2, 'latestObservedTurn must also be cleared by deferred-release finalization on turn/ended')

    // 3. Hard agent/disposed on a deferred-release session cleans up all maps with zero leaks even without turn/ended.
    const { work: wDisp } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-disp',
      sessionId: 'sess-task-disp',
      deliveryKey: 'dk-task-disp',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wDisp, 'sess-task-disp', { status: 'running', consumed: true, turn: 5 })).adopted, true)
    ctx.emit('workspace/session-archived', { sessionId: 'sess-task-disp' })
    assert.equal(rt.hasActiveSessionClaim('sess-task-disp'), true)
    ctx.emit('agent/disposed', { agent: agentDisp })
    assert.equal(rt.hasActiveSessionClaim('sess-task-disp'), false, 'agent/disposed must clean deferred activeClaims')
    assert.equal(rt.hasActiveWorkClaim(wDisp.workId), false, 'agent/disposed must clean deferred activeWorkClaims')
    assert.equal(
      await probeHasOpenEvidence('sess-task-disp', 'dk-task-disp', 5, agentDisp),
      false,
      'agent/disposed must clean deferred turnDeliveryEvidence',
    )

    // 4. Already-idle archived session clears everything synchronously as before.
    const { work: wIdle } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-idle',
      sessionId: 'sess-task-idle',
      deliveryKey: 'dk-task-idle',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wIdle, 'sess-task-idle', { status: 'running', consumed: true, turn: 2 })).adopted, true)
    ctx.emit('workspace/session-archived', { sessionId: 'sess-task-idle' })
    assert.equal(rt.hasActiveSessionClaim('sess-task-idle'), false, 'idle archived session must clear activeClaims synchronously')
    assert.equal(rt.hasActiveWorkClaim(wIdle.workId), false, 'idle archived session must clear activeWorkClaims synchronously')
    agentIdle.status = 'running'
    assert.equal(
      await probeHasOpenEvidence('sess-task-idle', 'dk-task-idle', 2, agentIdle),
      false,
      'idle archived session must clear turnDeliveryEvidence synchronously',
    )

    // 5. External archive firing mid-abortWorkExecution (after coordDb.stopWork but before agent.cancel)
    //    must still keep stoppingWorkIds-protected cancellation authority and clean up in finally.
    const { work: wMid } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-mid',
      sessionId: 'sess-task-mid',
      deliveryKey: 'dk-task-mid',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wMid, 'sess-task-mid', { status: 'running', consumed: true, turn: 7 })).adopted, true)
    const abortMidPromise = rt.abortWorkExecution(wMid.workId, { reason: 'mid-abort stop' })
    await midStopEntered
    assert.equal(rt.coordDb.getWork(wMid.workId).status, 'stopped', 'stopWork has already run before stopSubagents resolves')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-task-mid' })
    releaseMidStop()
    await abortMidPromise

    assert.equal(agentMidAbort.cancelled.length, 1, 'archive mid-abort must not strip cancel authority before agent.cancel')
    assert.equal(rt.hasActiveSessionClaim('sess-task-mid'), false)
    assert.equal(rt.hasActiveWorkClaim(wMid.workId), false)
    assert.equal(
      await probeHasOpenEvidence('sess-task-mid', 'dk-task-mid', 7, agentMidAbort),
      false,
      'mid-abort archive must leave zero turnDeliveryEvidence leaks',
    )

    // 6. Unarchiving before a live turn finishes cancels deferred release so normal lifecycle state stays intact.
    const agentUnarch = makeFakeAgent('sess-task-unarch', { status: 'running' })
    agents.set('sess-task-unarch', agentUnarch)
    const { work: wUnarch } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-unarch',
      sessionId: 'sess-task-unarch',
      deliveryKey: 'dk-task-unarch',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wUnarch, 'sess-task-unarch', { status: 'running', consumed: true, turn: 8 })).adopted, true)
    ctx.emit('workspace/session-archived', { sessionId: 'sess-task-unarch' })
    assert.equal(rt.hasActiveSessionClaim('sess-task-unarch'), true)
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-task-unarch' })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-task-unarch',
      turn: 8,
      reasonKind: 'completed',
      text: 'unarchived answer',
    })
    assert.equal(rt.coordDb.getWork(wUnarch.workId).status, 'done')
    const unarchLiveEntry = { turn: -1 }
    rt.live = new Map([['sess-task-unarch', unarchLiveEntry]])
    // Because unarchiving cancelled deferred release, latestObservedTurn(8, active: false) remains recorded
    // and blocks stale turn-2 seeding.
    rt.seedAdoptedLiveTurnEvidence('sess-task-unarch', 'dk-stale-after-unarch', { status: 'running', consumed: true, turn: 2 })
    assert.equal(unarchLiveEntry.turn, -1, 'unarchiving before turn/ended must cancel deferred release so latestObservedTurn stays intact')
  })

  it('preserves deferred activeClaims and direct turnDeliveryEvidence across unrelated or user Turn 1 end until Turn 2 finalizes', async () => {
    const agentParked = makeFakeAgent('sess-p1-parked', { status: 'running', queueInInbox: true })
    const agentHandback = makeFakeAgent('sess-p1-handback', { status: 'running', queueInInbox: true })
    const agentDirectLive = makeFakeAgent('sess-p1-direct-live', { status: 'running' })
    const agentDirectTerm = makeFakeAgent('sess-p1-direct-term', { status: 'running' })
    const agents = new Map([
      ['sess-p1-parked', agentParked],
      ['sess-p1-handback', agentHandback],
      ['sess-p1-direct-live', agentDirectLive],
      ['sess-p1-direct-term', agentDirectTerm],
    ])
    const { ctx, rt } = makeHarness({ agents })

    const probeHasOpenEvidence = async (sessionId, deliveryKey, turn, agent) => {
      const cancelsBefore = agent.cancelled.length
      const { work: probe } = createStrandedRunningWork(rt.coordDb, {
        botId: `probe-${sessionId}-${Date.now()}-${Math.random()}`,
        sessionId,
        deliveryKey,
        withUnreadFollowUp: false,
      })
      rt.coordDb.recordActiveTurn(probe.workId, turn, { claimToken: probe.claimToken })
      await rt.abortWorkExecution(probe.workId, { reason: 'evidence-probe' })
      return agent.cancelled.length > cancelsBefore
    }

    const enqueueTaskWork = (botId, sessionId, payload) => {
      const { work } = rt.coordDb.createWork({ botId, kind: 'task', sessionId, priority: 'interactive' })
      rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        bodyPreview: payload.text,
        payload,
        wake: true,
      })
      return work
    }

    // 1. W1 parked in live inbox while User Turn 1 ends (deliveryStillParked === true):
    //    activeClaims / activeWorkClaims survive Turn 1 turn/ended, then settle & finalize cleanly on Turn 2 turn/ended.
    const wParked = enqueueTaskWork('b-p1-parked', 'sess-p1-parked', { text: 'parked for turn 2' })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-parked', turn: 1 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p1-parked',
      turn: 1,
      source: { kind: 'user', rpcId: 'user-turn-1' },
    })
    await rt.kickScheduler({ workId: wParked.workId })
    assert.equal(agentParked.inbox.nextTurn.length, 1, 'W1 should be parked in live inbox')
    const parkedMsg = agentParked.inbox.nextTurn[0]

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p1-parked' })
    assert.equal(rt.hasActiveSessionClaim('sess-p1-parked'), true)
    assert.equal(rt.hasActiveWorkClaim(wParked.workId), true)

    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p1-parked',
      turn: 1,
      reasonKind: 'completed',
      isUserTurn: true,
      hadUserMessage: true,
    })
    assert.equal(rt.coordDb.getWork(wParked.workId).status, 'running', 'User Turn 1 end must not settle parked W1')
    assert.equal(rt.hasActiveSessionClaim('sess-p1-parked'), true, 'activeClaims must survive User Turn 1 end while W1 is parked')
    assert.equal(rt.hasActiveWorkClaim(wParked.workId), true, 'activeWorkClaims must survive User Turn 1 end while W1 is parked')

    // Turn 2 consumes W1 from inbox and completes.
    agentParked.inbox.remove(parkedMsg.id)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-parked', turn: 2 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p1-parked',
      turn: 2,
      source: parkedMsg.source,
    })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p1-parked',
      turn: 2,
      reasonKind: 'completed',
      isUserTurn: false,
      hadUserMessage: true,
      text: 'parked W1 completed',
    })
    assert.equal(rt.coordDb.getWork(wParked.workId).status, 'done', 'W1 should settle cleanly on Turn 2')
    assert.equal(rt.hasActiveSessionClaim('sess-p1-parked'), false, 'activeClaims must finalize after Turn 2')
    assert.equal(rt.hasActiveWorkClaim(wParked.workId), false, 'activeWorkClaims must finalize after Turn 2')
    assert.equal(
      await probeHasOpenEvidence('sess-p1-parked', parkedMsg.source.idempotencyKey, 2, agentParked),
      false,
      'turnDeliveryEvidence must be cleared after Turn 2 finalization',
    )
    const parkedLive = { turn: -1 }
    rt.live = new Map([['sess-p1-parked', parkedLive]])
    rt.seedAdoptedLiveTurnEvidence('sess-p1-parked', 'dk-after-parked', { status: 'running', consumed: true, turn: 1 })
    assert.equal(parkedLive.turn, 1, 'latestObservedTurn must be cleared after Turn 2 finalization')
    rt.live = undefined

    // 2. W1 steered into User Turn 1 and handed back for Turn 2 (event.isUserTurn === true):
    //    claim survives User Turn 1 end, keeps Turn 2 ownership/cancel authority, and finalizes cleanly on Turn 2 end.
    const wHandback = enqueueTaskWork('b-p1-handback', 'sess-p1-handback', { text: 'steered handback', steer: true })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-handback', turn: 1 })
    await rt.kickScheduler({ workId: wHandback.workId })
    assert.equal(agentHandback.steers.length, 1)
    const steeredMsg = agentHandback.steers[0].msg
    agentHandback.inbox.nextStep.length = 0
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p1-handback',
      turn: 1,
      source: steeredMsg.source,
    })

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p1-handback' })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p1-handback',
      turn: 1,
      reasonKind: 'completed',
      isUserTurn: true,
      hadUserMessage: true,
    })
    assert.equal(rt.coordDb.getWork(wHandback.workId).status, 'running', 'User Turn 1 handback must leave W1 running for Turn 2')
    assert.equal(rt.hasActiveSessionClaim('sess-p1-handback'), true, 'activeClaims must survive isUserTurn handback')
    assert.equal(rt.hasActiveWorkClaim(wHandback.workId), true, 'activeWorkClaims must survive isUserTurn handback')

    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-handback', turn: 2 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p1-handback',
      turn: 2,
      source: steeredMsg.source,
    })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p1-handback',
      turn: 2,
      reasonKind: 'completed',
      isUserTurn: false,
      hadUserMessage: true,
      text: 'handback W1 completed',
    })
    assert.equal(rt.coordDb.getWork(wHandback.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-p1-handback'), false)
    assert.equal(rt.hasActiveWorkClaim(wHandback.workId), false)
    assert.equal(
      await probeHasOpenEvidence('sess-p1-handback', steeredMsg.source.idempotencyKey, 2, agentHandback),
      false,
      'handback turnDeliveryEvidence must clear after Turn 2 finalization',
    )

    // 3. Direct/group-dispatch turnDeliveryEvidence (no activeClaim):
    //    unrelated Turn 5 end preserves live Turn 6 evidence on a running agent, while a terminated agent finalizes cleanly.
    const { work: wDirectLive } = rt.coordDb.createWork({
      botId: 'b-direct-live',
      kind: 'room_work',
      sessionId: 'sess-p1-direct-live',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wDirectLive.workId,
      idempotencyKey: 'dk-direct-live-6',
      sessionId: 'sess-p1-direct-live',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-direct-live', turn: 6 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p1-direct-live',
      turn: 6,
      source: { idempotencyKey: 'dk-direct-live-6' },
    })
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p1-direct-live' })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-p1-direct-live', turn: 5, reasonKind: 'completed' })

    // Turn 6 direct evidence must still authorize cancellation on the running agent.
    await rt.abortWorkExecution(wDirectLive.workId, { reason: 'stop live direct work' })
    assert.equal(agentDirectLive.cancelled.length, 1, 'unrelated Turn 5 end must not wipe active Turn 6 direct turnDeliveryEvidence')
    assert.equal(
      await probeHasOpenEvidence('sess-p1-direct-live', 'dk-direct-live-6', 6, agentDirectLive),
      false,
      'abortWorkExecution must finalize deferred direct turnDeliveryEvidence cleanly',
    )

    const { work: wDirectTerm } = rt.coordDb.createWork({
      botId: 'b-direct-term',
      kind: 'room_work',
      sessionId: 'sess-p1-direct-term',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wDirectTerm.workId,
      idempotencyKey: 'dk-direct-term-6',
      sessionId: 'sess-p1-direct-term',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-direct-term', turn: 6 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p1-direct-term',
      turn: 6,
      source: { idempotencyKey: 'dk-direct-term-6' },
    })
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p1-direct-term' })
    agentDirectTerm.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-p1-direct-term', turn: 5, reasonKind: 'completed' })
    agentDirectTerm.status = 'running'
    assert.equal(
      await probeHasOpenEvidence('sess-p1-direct-term', 'dk-direct-term-6', 6, agentDirectTerm),
      false,
      'terminated agent must finalize deferred direct turnDeliveryEvidence without leaking',
    )
  })

  it('preserves live-turn auxiliary maps across deferred release through turn/ended and wipes them on finalization', async () => {
    const agentYield = makeFakeAgent('sess-p12-yield', { status: 'running' })
    const agentObs = makeFakeAgent('sess-p12-obs', { status: 'running' })
    const agents = new Map([
      ['sess-p12-yield', agentYield],
      ['sess-p12-obs', agentObs],
    ])
    const { ctx, rt } = makeHarness({ agents })

    // 1. fallbackYieldedSessions + latestObservedTurn survive deferred release while scheduling state clears immediately.
    const { work: wYield } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p12-yield',
      sessionId: 'sess-p12-yield',
      deliveryKey: 'dk-p12-yield',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wYield, 'sess-p12-yield', { status: 'running', consumed: true, turn: 4 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p12-yield', turn: 4 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p12-yield',
      turn: 4,
      source: { idempotencyKey: 'dk-p12-yield' },
    })
    const { work: wHeld } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p12-held',
      sessionId: 'sess-p12-yield',
      deliveryKey: 'dk-p12-held',
    })
    assert.equal((await rt.adoptActiveDelivery(wHeld, 'sess-p12-yield', { status: 'queued', consumed: false })).held, true)

    rt.yieldToolTurn({ sessionId: 'sess-p12-yield' }, 'ask_back')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p12-yield' })

    // Scheduling state must clear immediately, while live-turn auxiliary maps stay intact during the running turn.
    assert.notEqual(rt.recoverStrandedRunningWork(wHeld.workId).reason, 'in_flight', 'held adoptions must clear immediately on deferred release')
    assert.equal(rt.wasFallbackYielded('sess-p12-yield', 4), true, 'fallbackYieldedSessions must survive deferred release while turn is running')
    const preStepMidTurn = await ctx.runHook(
      'agent/pre-step',
      { agent: agentYield, step: 2, messages: [{ role: 'user', content: 'continue' }] },
      async () => ({ kind: 'continue', messages: [{ role: 'user', content: 'continue' }] }),
    )
    assert.deepEqual(preStepMidTurn, { kind: 'enter', messages: [] }, 'pre-step D4 yield guard must stay active during deferred release')

    const midLive = { turn: -1 }
    rt.live = new Map([['sess-p12-yield', midLive]])
    rt.seedAdoptedLiveTurnEvidence('sess-p12-yield', 'dk-stale-mid', { status: 'running', consumed: true, turn: 2 })
    assert.equal(midLive.turn, -1, 'latestObservedTurn must survive deferred release to block stale turn-2 seeding mid-turn')
    rt.live = undefined

    // Finishing turn 4 must settle wYield as yielded (NOT done), keep same-tick
    // recentFallbackYieldTurns readable for downstream turn/end observers (e.g. groups.js),
    // and wipe all post-turn auxiliary state on microtask drain.
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p12-yield',
      turn: 4,
      reasonKind: 'completed',
      text: 'asked user a clarifying question',
    })
    assert.equal(rt.coordDb.getWork(wYield.workId).status, 'idle', 'D4 fallback yield must settle work as yielded (idle), NOT done')
    assert.equal(rt.hasActiveSessionClaim('sess-p12-yield'), false)
    assert.equal(rt.hasActiveWorkClaim(wYield.workId), false)
    assert.equal(rt.wasFallbackYielded('sess-p12-yield', 4), true, 'same-tick turn/end observers must still see recentFallbackYieldTurns')
    assert.equal(rt.wasFallbackYielded('sess-p12-yield', 5), false, 'fallbackYieldedSessions must clear synchronously on finalization')

    // Wait for wHeld's async eviction sweep to complete and finalize the deferred release.
    await settle(40)
    assert.equal(rt.isSessionReleaseDeferred('sess-p12-yield'), false)
    assert.equal(rt.wasFallbackYielded('sess-p12-yield', 4), false, 'finalization must clear recentFallbackYieldTurns with zero leaks')

    const postLive = { turn: -1 }
    rt.live = new Map([['sess-p12-yield', postLive]])
    rt.seedAdoptedLiveTurnEvidence('sess-p12-yield', 'dk-after-yield-final', { status: 'running', consumed: true, turn: 2 })
    assert.equal(postLive.turn, 2, 'finalization must clear latestObservedTurn cleanly after microtask drain')
    rt.live = undefined

    // 2. turnObservedUserMessages survives deferred release so an unrelated user turn ending without
    //    hadUserMessage still recognizes a committed user message and does not prematurely release W1.
    const { work: wObs } = rt.coordDb.createWork({
      botId: 'b-p12-obs',
      kind: 'task',
      sessionId: 'sess-p12-obs',
      priority: 'interactive',
    })
    rt.coordDb.receiveMessage({
      workId: wObs.workId,
      kind: 'request',
      bodyPreview: 'obs work',
      payload: { text: 'obs work' },
      wake: true,
    })
    await rt.kickScheduler({ workId: wObs.workId })
    const obsSentSource = agentObs.followups[0].msg.source
    // Plain user message with no idempotencyKey populates ONLY turnObservedUserMessages (not turnDeliveryEvidence).
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p12-obs', turn: 3 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p12-obs',
      turn: 3,
      source: { kind: 'user' },
    })

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p12-obs' })
    // Unarchive before Turn 3 ends: turnObservedUserMessages survived deferred release, so Turn 3 ending
    // with hadUserMessage omitted/false and empty inbox still recognizes a committed user message and keeps W1 alive.
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-p12-obs' })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p12-obs',
      turn: 3,
      reasonKind: 'completed',
      isUserTurn: true,
      hadUserMessage: false,
    })
    assert.equal(rt.hasActiveSessionClaim('sess-p12-obs'), true, 'turnObservedUserMessages must survive deferred release and protect W1 on Turn 3 end')
    assert.equal(rt.hasActiveWorkClaim(wObs.workId), true)

    // W1 then runs on Turn 4 and finalizes cleanly.
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p12-obs', turn: 4 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p12-obs',
      turn: 4,
      source: obsSentSource,
    })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p12-obs',
      turn: 4,
      reasonKind: 'completed',
      isUserTurn: false,
      hadUserMessage: true,
      text: 'obs work done',
    })
    assert.equal(rt.coordDb.getWork(wObs.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-p12-obs'), false)
    assert.equal(rt.hasActiveWorkClaim(wObs.workId), false)
  })

  it('retains admitted queued and pending-dispatched claims on running live agents across permanent release while clearing truly idle sessions immediately', async () => {
    const agentQueuedAbort = makeFakeAgent('sess-p13-queued-abort', { status: 'idle', queueInInbox: true })
    const agentQueuedSettle = makeFakeAgent('sess-p13-queued-settle', { status: 'idle', queueInInbox: true })
    const agentPendingBind = makeFakeAgent('sess-p13-pending-bind', { status: 'running' })
    const agentPendingDispose = makeFakeAgent('sess-p13-pending-disp', { status: 'running' })
    const agentTrulyIdle = makeFakeAgent('sess-p13-truly-idle', { status: 'idle', queueInInbox: false })
    const agents = new Map([
      ['sess-p13-queued-abort', agentQueuedAbort],
      ['sess-p13-queued-settle', agentQueuedSettle],
      ['sess-p13-pending-bind', agentPendingBind],
      ['sess-p13-pending-disp', agentPendingDispose],
      ['sess-p13-truly-idle', agentTrulyIdle],
    ])
    const { ctx, rt } = makeHarness({ agents })

    const enqueueTaskWork = (botId, sessionId, text) => {
      const { work } = rt.coordDb.createWork({ botId, kind: 'task', sessionId, priority: 'interactive' })
      rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        bodyPreview: text,
        payload: { text },
        wake: true,
      })
      return work
    }

    // 1. Admitted & queued in live inbox on a running driver (DSH `followup()` flips status to `'running'` synchronously) -> retained so abortWorkExecution can cancel once committed.
    const wQueuedAbort = enqueueTaskWork('b-p13-qa', 'sess-p13-queued-abort', 'queued abort')
    await rt.kickScheduler({ workId: wQueuedAbort.workId })
    agentQueuedAbort.status = 'running'
    assert.equal(agentQueuedAbort.inbox.nextTurn.length, 1)
    const qaMsg = agentQueuedAbort.inbox.nextTurn[0]

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-queued-abort' })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-queued-abort'), true, 'admitted queued delivery on running live agent must be retained')
    assert.equal(rt.hasActiveWorkClaim(wQueuedAbort.workId), true)

    // Agent commits the queued turn; abortWorkExecution must cancel it and finalize cleanly.
    agentQueuedAbort.inbox.remove(qaMsg.id)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p13-queued-abort', turn: 1 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p13-queued-abort',
      turn: 1,
      source: qaMsg.source,
    })
    await rt.abortWorkExecution(wQueuedAbort.workId, { reason: 'cancel admitted queued turn' })
    assert.equal(agentQueuedAbort.cancelled.length, 1, 'abortWorkExecution must cancel retained admitted queued turn')
    assert.equal(rt.coordDb.getWork(wQueuedAbort.workId).status, 'stopped')
    assert.equal(rt.hasActiveSessionClaim('sess-p13-queued-abort'), false)
    assert.equal(rt.hasActiveWorkClaim(wQueuedAbort.workId), false)

    // 2. Admitted & queued in live inbox on a running driver -> subsequent turn runs and settles cleanly.
    const wQueuedSettle = enqueueTaskWork('b-p13-qs', 'sess-p13-queued-settle', 'queued settle')
    await rt.kickScheduler({ workId: wQueuedSettle.workId })
    agentQueuedSettle.status = 'running'
    assert.equal(agentQueuedSettle.inbox.nextTurn.length, 1)
    const qsMsg = agentQueuedSettle.inbox.nextTurn[0]

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-queued-settle' })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-queued-settle'), true)
    assert.equal(rt.hasActiveWorkClaim(wQueuedSettle.workId), true)

    agentQueuedSettle.inbox.remove(qsMsg.id)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p13-queued-settle', turn: 1 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p13-queued-settle',
      turn: 1,
      source: qsMsg.source,
    })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p13-queued-settle',
      turn: 1,
      reasonKind: 'completed',
      isUserTurn: false,
      hadUserMessage: true,
      text: 'queued turn done',
    })
    assert.equal(rt.coordDb.getWork(wQueuedSettle.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-p13-queued-settle'), false)
    assert.equal(rt.hasActiveWorkClaim(wQueuedSettle.workId), false)

    // 3. pendingDispatchedTurnBind === true on idle live agent -> retained until turn binds & settles (or agent disposes).
    const makeWaitingWork = (botId, sessionId) => {
      const { work } = rt.coordDb.createWork({ botId, kind: 'task', sessionId, priority: 'interactive' })
      rt.coordDb.parkWaiting(work.workId)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'waiting')
      return work
    }
    const wPendingBind = makeWaitingWork('b-p13-pb', 'sess-p13-pending-bind')
    const pendingClaim = rt.adoptDispatchedSessionContinuation('sess-p13-pending-bind', {
      workId: wPendingBind.workId,
      childSessionId: 'child-sess-1',
    })
    assert.ok(pendingClaim)
    assert.equal(pendingClaim.pendingDispatchedTurnBind, true)

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-pending-bind' })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-pending-bind'), true, 'pendingDispatchedTurnBind claim on idle live agent must be retained')
    assert.equal(rt.hasActiveWorkClaim(wPendingBind.workId), true)

    agentPendingBind.status = 'running'
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p13-pending-bind', turn: 3 })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p13-pending-bind',
      turn: 3,
      reasonKind: 'completed',
      isUserTurn: false,
      hadUserMessage: true,
      text: 'dispatched receipt done',
    })
    assert.equal(rt.coordDb.getWork(wPendingBind.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-p13-pending-bind'), false)
    assert.equal(rt.hasActiveWorkClaim(wPendingBind.workId), false)

    // Disposing the idle live agent before turn start cleans up deferred pendingDispatchedTurnBind claim.
    const wPendingDisp = makeWaitingWork('b-p13-pd', 'sess-p13-pending-disp')
    assert.ok(rt.adoptDispatchedSessionContinuation('sess-p13-pending-disp', {
      workId: wPendingDisp.workId,
      childSessionId: 'child-sess-2',
    }))
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-pending-disp' })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-pending-disp'), true)
    ctx.emit('agent/disposed', { agent: agentPendingDispose })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-pending-disp'), false)
    assert.equal(rt.hasActiveWorkClaim(wPendingDisp.workId), false)

    // 4. Truly idle archived session with NO queued delivery in inbox clears immediately.
    const wTrulyIdle = enqueueTaskWork('b-p13-idle', 'sess-p13-truly-idle', 'already drained')
    await rt.kickScheduler({ workId: wTrulyIdle.workId })
    assert.equal(agentTrulyIdle.status, 'idle')
    assert.equal(agentTrulyIdle.inbox.nextTurn.length, 0)
    assert.equal(agentTrulyIdle.inbox.nextStep.length, 0)
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-truly-idle' })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-truly-idle'), false, 'truly idle session with empty inbox must clear activeClaims immediately')
    assert.equal(rt.hasActiveWorkClaim(wTrulyIdle.workId), false, 'truly idle session with empty inbox must clear activeWorkClaims immediately')
  })

  it('fails closed and retains live direct turnDeliveryEvidence when coordDb cannot be opened during permanent release', async () => {
    const agentThrow = makeFakeAgent('sess-p2-db-throw', { status: 'running' })
    const agentNull = makeFakeAgent('sess-p2-db-null', { status: 'running' })
    const agents = new Map([
      ['sess-p2-db-throw', agentThrow],
      ['sess-p2-db-null', agentNull],
    ])
    const { ctx, rt } = makeHarness({ agents })

    // 1. existingCoordDb() throws a transient DB-open error during workspace/session-archived.
    const { work: wThrow } = rt.coordDb.createWork({
      botId: 'b-p2-throw',
      kind: 'room_work',
      sessionId: 'sess-p2-db-throw',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wThrow.workId,
      idempotencyKey: 'dk-p2-throw',
      sessionId: 'sess-p2-db-throw',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p2-db-throw', turn: 5 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p2-db-throw',
      turn: 5,
      source: { idempotencyKey: 'dk-p2-throw' },
    })

    const origExisting = rt.existingCoordDb
    rt.existingCoordDb = () => {
      throw Object.assign(new Error('SQLITE_BUSY: unable to open database'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
    }
    try {
      ctx.emit('workspace/session-archived', { sessionId: 'sess-p2-db-throw' })
    } finally {
      rt.existingCoordDb = origExisting
    }

    await rt.abortWorkExecution(wThrow.workId, { reason: 'stop after db-open throw' })
    assert.equal(agentThrow.cancelled.length, 1, 'DB-open throw must fail closed and retain live turnDeliveryEvidence')
    assert.equal(rt.coordDb.getWork(wThrow.workId).status, 'stopped')

    // 2. existingCoordDb() returns null (openHandle({ propagateFatal: false }) open failure) during archive.
    const { work: wNull } = rt.coordDb.createWork({
      botId: 'b-p2-null',
      kind: 'room_work',
      sessionId: 'sess-p2-db-null',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wNull.workId,
      idempotencyKey: 'dk-p2-null',
      sessionId: 'sess-p2-db-null',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p2-db-null', turn: 7 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p2-db-null',
      turn: 7,
      source: { idempotencyKey: 'dk-p2-null' },
    })

    rt.existingCoordDb = () => null
    try {
      ctx.emit('workspace/session-archived', { sessionId: 'sess-p2-db-null' })
    } finally {
      rt.existingCoordDb = origExisting
    }

    await rt.abortWorkExecution(wNull.workId, { reason: 'stop after null db handle' })
    assert.equal(agentNull.cancelled.length, 1, 'unreadable/null coordDb must fail closed and retain live turnDeliveryEvidence')
    assert.equal(rt.coordDb.getWork(wNull.workId).status, 'stopped')
  })
})

describe('dsh-adapter reconcileScheduler and recovery loop error isolation', () => {
  it('recovers remaining running works and logs a warning when the first work throws in reconcileScheduler', () => {
    const agent1 = makeFakeAgent('sess-1', { status: 'idle' })
    const agent2 = makeFakeAgent('sess-2', { status: 'idle' })
    const agent3 = makeFakeAgent('sess-3', { status: 'idle' })
    const agents = new Map([
      ['sess-1', agent1],
      ['sess-2', agent2],
      ['sess-3', agent3],
    ])
    const { rt, warnings } = makeHarness({ agents })

    const { work: w1 } = createStrandedRunningWork(rt.coordDb, { botId: 'b1', sessionId: 'sess-1', deliveryKey: 'dk-1' })
    const { work: w2 } = createStrandedRunningWork(rt.coordDb, { botId: 'b2', sessionId: 'sess-2', deliveryKey: 'dk-2' })
    const { work: w3 } = createStrandedRunningWork(rt.coordDb, { botId: 'b3', sessionId: 'sess-3', deliveryKey: 'dk-3' })

    const origRequeue = rt.coordDb.requeueStrandedRunningWork.bind(rt.coordDb)
    rt.coordDb.requeueStrandedRunningWork = (workId, opts) => {
      if (workId === w1.workId) throw new Error('corrupted work row for w1')
      return origRequeue(workId, opts)
    }

    const res = rt.reconcileScheduler({ reason: 'test_isolation', kick: false })
    assert.equal(rt.coordDb.getWork(w1.workId).status, 'running', 'failing work stays running')
    assert.equal(rt.coordDb.getWork(w2.workId).status, 'queued', 'second work must still be recovered')
    assert.equal(rt.coordDb.getWork(w3.workId).status, 'queued', 'third work must still be recovered')
    assert.ok(res.swept >= 2, `expected swept >= 2, got ${res.swept}`)
    assert.ok(
      warnings.some(msg => msg.includes(w1.workId) && msg.includes('corrupted work row for w1')),
      `expected diagnostic warning for ${w1.workId}, got: ${JSON.stringify(warnings)}`,
    )
  })

  it('aborts running-work recovery loop silently on write-lease loss without spamming warnings', () => {
    const agent1 = makeFakeAgent('sess-1', { status: 'idle' })
    const agent2 = makeFakeAgent('sess-2', { status: 'idle' })
    const agents = new Map([['sess-1', agent1], ['sess-2', agent2]])
    const { rt, warnings } = makeHarness({ agents })

    const { work: w1 } = createStrandedRunningWork(rt.coordDb, { botId: 'b1', sessionId: 'sess-1', deliveryKey: 'dk-1' })
    const { work: w2 } = createStrandedRunningWork(rt.coordDb, { botId: 'b2', sessionId: 'sess-2', deliveryKey: 'dk-2' })

    let callCount = 0
    let invariantsCalled = 0
    const origGetWork = rt.coordDb.getWork.bind(rt.coordDb)
    rt.coordDb.getWork = () => {
      callCount += 1
      throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
    }
    rt.coordDb.reconcileRuntimeInvariants = () => {
      invariantsCalled += 1
      return { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    }

    const res = rt.reconcileScheduler({ reason: 'test_lease_loss', kick: false })
    rt.coordDb.getWork = origGetWork
    assert.deepEqual(res, { swept: 0, kicked: false })
    assert.equal(rt.coordDb.getWork(w1.workId).status, 'running')
    assert.equal(rt.coordDb.getWork(w2.workId).status, 'running')
    assert.equal(callCount, 1, 'ELOCKLOST must return early out of the running-work recovery loop immediately')
    assert.equal(invariantsCalled, 0, 'ELOCKLOST must not fall through to reconcileRuntimeInvariants')
    assert.equal(warnings.length, 0, `expected zero warnings on write-lease loss, got: ${JSON.stringify(warnings)}`)
  })

  it('isolates per-work errors in collectExternalWaitSessions so remaining busy sessions are still protected', () => {
    const agents = new Map()
    const { rt, warnings } = makeHarness({
      agents,
      overrides: {
        runningJobs(sid) {
          if (sid === 'sess-bad') throw new Error('job table corrupted')
          if (sid === 'sess-busy') return [{ id: 'job-1' }]
          return []
        },
      },
    })

    const { work: badWork } = rt.coordDb.createWork({
      botId: 'b-bad',
      kind: 'task',
      sessionId: 'sess-bad',
    })
    rt.coordDb.createWork({
      botId: 'b-busy',
      kind: 'task',
      sessionId: 'sess-busy',
    })

    let observedBusy = null
    rt.coordDb.reconcileRuntimeInvariants = ({ busySessionIds }) => {
      observedBusy = new Set(busySessionIds)
      return { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    }

    rt.reconcileScheduler({ reason: 'test_busy_isolation', kick: false })
    assert.ok(observedBusy?.has('sess-bad'), 'failing external-wait check must fail closed and mark session busy')
    assert.ok(observedBusy?.has('sess-busy'), 'busy session after failing work must still be recorded')
    assert.ok(
      warnings.some(msg => msg.includes(badWork.workId) && msg.includes('job table corrupted')),
      `expected warning for bad waiting work, got: ${JSON.stringify(warnings)}`,
    )
  })

  it('fails closed on SQLITE_BUSY and check errors in collectExternalWaitSessions while continuing remaining works', () => {
    const { rt, warnings } = makeHarness({
      overrides: {
        state: {
          questions: {
            'sess-sqlite-busy': { id: 'q-busy', sessionId: 'sess-sqlite-busy' },
          },
          views: {},
        },
        runningJobs(sid) {
          if (sid === 'sess-check-err') throw new Error('external probe failed')
          if (sid === 'sess-still-checked') return [{ id: 'job-2' }]
          return []
        },
      },
    })

    const { work: busyWork } = rt.coordDb.createWork({
      botId: 'b-sql-busy',
      kind: 'task',
      sessionId: 'sess-sqlite-busy',
    })
    const { work: errWork } = rt.coordDb.createWork({
      botId: 'b-check-err',
      kind: 'task',
      sessionId: 'sess-check-err',
    })
    rt.coordDb.createWork({
      botId: 'b-still-checked',
      kind: 'task',
      sessionId: 'sess-still-checked',
    })
    rt.coordDb.createWork({
      botId: 'b-idle-ok',
      kind: 'task',
      sessionId: 'sess-idle-ok',
    })

    const origListWaits = rt.coordDb.listWaits.bind(rt.coordDb)
    rt.coordDb.listWaits = (opts) => {
      if (opts?.kind === 'user_question') {
        throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
      }
      return origListWaits(opts)
    }

    let observedBusy = null
    rt.coordDb.reconcileRuntimeInvariants = ({ busySessionIds }) => {
      observedBusy = new Set(busySessionIds)
      return { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    }

    rt.reconcileScheduler({ reason: 'test_ext_wait_fail_closed', kick: false })
    rt.coordDb.listWaits = origListWaits

    assert.equal(observedBusy?.has('sess-sqlite-busy'), true, 'SQLITE_BUSY while checking external waits must fail closed')
    assert.equal(observedBusy?.has('sess-check-err'), true, 'generic check error while checking external waits must fail closed')
    assert.equal(observedBusy?.has('sess-still-checked'), true, 'remaining works after errors must still be processed')
    assert.equal(observedBusy?.has('sess-idle-ok'), false, 'clean idle session without waits must not be marked busy')
    assert.ok(
      warnings.some(msg => msg.includes(busyWork.workId) && msg.includes('database is locked')),
      `expected SQLITE_BUSY warning for ${busyWork.workId}, got: ${JSON.stringify(warnings)}`,
    )
    assert.ok(
      warnings.some(msg => msg.includes(errWork.workId) && msg.includes('external probe failed')),
      `expected check-error warning for ${errWork.workId}, got: ${JSON.stringify(warnings)}`,
    )
  })

  it('propagates write-lease loss out of collectExternalWaitSessions so reconcileScheduler aborts before invariants', () => {
    const inspected = []
    const { rt, warnings } = makeHarness({
      overrides: {
        runningJobs(sid) {
          inspected.push(sid)
          if (inspected.length === 1) {
            throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
          }
          return [{ id: 'job-2' }]
        },
      },
    })

    rt.coordDb.createWork({ botId: 'b-lease-1', kind: 'task', sessionId: 'sess-lease-1' })
    rt.coordDb.createWork({ botId: 'b-lease-2', kind: 'task', sessionId: 'sess-lease-2' })

    let invariantsCalled = 0
    rt.coordDb.reconcileRuntimeInvariants = () => {
      invariantsCalled += 1
      return { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    }

    // 1. Write-lease loss during per-work external wait check propagates out of collectExternalWaitSessions.
    const res1 = rt.reconcileScheduler({ reason: 'test_ext_wait_lease_loss', kick: false })
    assert.deepEqual(res1, { swept: 0, kicked: false })
    assert.equal(inspected.length, 1, `ELOCKLOST must abort external-wait loop immediately without inspecting remaining works, got: ${JSON.stringify(inspected)}`)
    assert.equal(invariantsCalled, 0, 'ELOCKLOST in collectExternalWaitSessions must not fall through to reconcileRuntimeInvariants')
    assert.equal(warnings.length, 0, `expected zero warnings on write-lease loss, got: ${JSON.stringify(warnings)}`)

    // 2. Write-lease loss while listing waiting/idle works also propagates and skips reconcileRuntimeInvariants.
    const origListWorks = rt.coordDb.listWorks.bind(rt.coordDb)
    rt.coordDb.listWorks = (opts) => {
      if (opts?.statuses?.includes('waiting')) {
        throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
      }
      return origListWorks(opts)
    }

    const res2 = rt.reconcileScheduler({ reason: 'test_ext_wait_list_lease_loss', kick: false })
    rt.coordDb.listWorks = origListWorks
    assert.deepEqual(res2, { swept: 0, kicked: false })
    assert.equal(invariantsCalled, 0, 'ELOCKLOST in listWorks must not fall through to reconcileRuntimeInvariants')
    assert.equal(warnings.length, 0, `expected zero warnings on listWorks lease loss, got: ${JSON.stringify(warnings)}`)
  })

  it('isolates per-work rebind errors in moveSilentNotes and logs warnings', async () => {
    const { rt, warnings } = makeHarness()
    const { work: w1 } = rt.coordDb.createWork({ botId: 'b1', kind: 'foreground', sessionId: 'sess-from' })
    const { work: w2 } = rt.coordDb.createWork({ botId: 'b2', kind: 'foreground', sessionId: 'sess-from' })

    const origRebind = rt.coordDb.rebindSession.bind(rt.coordDb)
    rt.coordDb.rebindSession = (workId, toSid) => {
      if (workId === w1.workId) throw new Error('rebind failed for w1')
      return origRebind(workId, toSid)
    }

    await rt.moveSilentNotes('sess-from', 'sess-to')
    assert.equal(rt.coordDb.getWork(w1.workId).sessionId, 'sess-from')
    assert.equal(rt.coordDb.getWork(w2.workId).sessionId, 'sess-to', 'second work must still be rebound')
    assert.ok(
      warnings.some(msg => msg.includes(w1.workId) && msg.includes('rebind failed for w1')),
      `expected warning for failed rebind, got: ${JSON.stringify(warnings)}`,
    )
  })

  it('isolates per-message errors in markWorkDeliveredPairs and logs diagnostics', async () => {
    const delivered = []
    const { rt, warnings } = makeHarness({
      overrides: {
        markPairExchangeDelivered(entry) {
          if (entry.id === 'pe-1') throw new Error('sync pair failure')
          if (entry.id === 'pe-2') return Promise.reject(new Error('async pair failure'))
          delivered.push(entry.id)
          return Promise.resolve()
        },
      },
    })

    const { work } = rt.coordDb.createWork({ botId: 'b1', kind: 'task', sessionId: 'sess-p' })
    for (const id of ['pe-1', 'pe-2', 'pe-3']) {
      rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        bodyPreview: id,
        payload: { text: id, pairExchange: { id, from: 'b0', to: 'b1' } },
        wake: true,
      })
    }

    rt.markWorkDeliveredPairs(work.workId, 10, 'sess-p')
    await settle(20)

    assert.deepEqual(delivered, ['pe-3'], 'third pair exchange must still be marked delivered')
    assert.ok(warnings.some(msg => msg.includes('sync pair failure')), `missing sync warning: ${JSON.stringify(warnings)}`)
    assert.ok(warnings.some(msg => msg.includes('async pair failure')), `missing async warning: ${JSON.stringify(warnings)}`)
  })
})

describe('dsh-adapter PR #4660 review P1/P2 regressions', () => {
  it('P1-1: marks adopted live running claims admitted across all branches and preserves reused occupying claim on catch rollback', async () => {
    const agentPreCommit = makeFakeAgent('sess-p11-precommit', { status: 'running' })
    const agentHydrateRun = makeFakeAgent('sess-p11-hydrate-run', { status: 'running' })
    const agentAdoptLive = makeFakeAgent('sess-p11-adopt-live', { status: 'idle' })
    const agentReuse = makeFakeAgent('sess-p11-reuse', { status: 'running' })
    const agents = new Map([
      ['sess-p11-precommit', agentPreCommit],
      ['sess-p11-hydrate-run', agentHydrateRun],
      ['sess-p11-adopt-live', agentAdoptLive],
      ['sess-p11-reuse', agentReuse],
    ])

    let rejectReuseResolve
    let reuseResolveEnteredResolve
    const reuseResolveEntered = new Promise(resolve => { reuseResolveEnteredResolve = resolve })

    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        resolveAgent(sid) {
          if (sid === 'sess-p11-reuse') {
            reuseResolveEnteredResolve()
            return new Promise((_, reject) => { rejectReuseResolve = reject })
          }
          return Promise.resolve(agents.get(sid))
        },
      },
    })

    // 1. Pre-commit running delivery ({ status: 'running', consumed: false }) — no turnDeliveryEvidence yet.
    const { work: wPre } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p11-pre',
      sessionId: 'sess-p11-precommit',
      deliveryKey: 'dk-p11-pre',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wPre, 'sess-p11-precommit', { status: 'running', consumed: false })).adopted, true)
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p11-precommit' })
    assert.equal(rt.hasActiveSessionClaim('sess-p11-precommit'), true, 'adopted pre-commit running claim must survive archive')
    assert.equal(rt.hasActiveWorkClaim(wPre.workId), true)

    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p11-precommit',
      turn: 2,
      source: { idempotencyKey: 'dk-p11-pre' },
    })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p11-precommit',
      turn: 2,
      reasonKind: 'completed',
      text: 'pre-commit done',
    })
    assert.equal(rt.coordDb.getWork(wPre.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-p11-precommit'), false)

    // 2. Queued adoption whose agent is already running after hydration (foreground work excluded from fallback).
    const { work: fgHyd } = rt.coordDb.createWork({
      botId: 'b-p11-fg',
      kind: 'foreground',
      sessionId: 'sess-p11-hydrate-run',
    })
    rt.coordDb.receiveMessage({ workId: fgHyd.workId, kind: 'request', bodyPreview: 'fg req', payload: { text: 'fg req' }, wake: true })
    const fgClaim = rt.coordDb.claimReady({ workId: fgHyd.workId })
    rt.coordDb.beginDeliveryAttempt({
      workId: fgHyd.workId,
      claimToken: fgClaim.claimToken,
      idempotencyKey: 'dk-p11-hyd',
      sessionId: 'sess-p11-hydrate-run',
    })
    const fgRunning = rt.coordDb.getWork(fgHyd.workId)
    assert.equal((await rt.adoptActiveDelivery(fgRunning, 'sess-p11-hydrate-run', { status: 'queued', consumed: false })).adopted, true)
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p11-hydrate-run' })
    assert.equal(rt.hasActiveSessionClaim('sess-p11-hydrate-run'), true, 'queued->running hydrated claim must stay admitted across archive')
    assert.equal(rt.hasActiveWorkClaim(fgHyd.workId), true)
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p11-hydrate-run',
      turn: 3,
      source: { idempotencyKey: 'dk-p11-hyd' },
    })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p11-hydrate-run',
      turn: 3,
      reasonKind: 'completed',
      text: 'fg settled',
    })
    assert.equal(rt.coordDb.getWork(fgHyd.workId).status, 'idle')
    assert.equal(rt.hasActiveSessionClaim('sess-p11-hydrate-run'), false)

    // 3. Message left inbox between cold read & hydration -> D2 recheck returns adopt_live (running, consumed: false).
    ctx.sessionController.deliveryStatus = async ({ sessionId }) => (
      sessionId === 'sess-p11-adopt-live'
        ? { status: 'running', consumed: false, turn: 4 }
        : { status: 'not_found', consumed: false }
    )
    const { work: wRec } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p11-rec',
      sessionId: 'sess-p11-adopt-live',
      deliveryKey: 'dk-p11-rec',
      withUnreadFollowUp: false,
    })
    const recAdopt = await rt.adoptActiveDelivery(wRec, 'sess-p11-adopt-live', { status: 'queued', consumed: false })
    assert.equal(recAdopt.adopted, true)
    agentAdoptLive.status = 'running'
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p11-adopt-live' })
    assert.equal(rt.hasActiveSessionClaim('sess-p11-adopt-live'), true, 'reconciled adopt_live claim must stay admitted across archive')
    assert.equal(rt.hasActiveWorkClaim(wRec.workId), true)
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p11-adopt-live',
      turn: 4,
      source: { idempotencyKey: 'dk-p11-rec' },
    })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p11-adopt-live',
      turn: 4,
      reasonKind: 'completed',
      text: 'adopt_live done',
    })
    assert.equal(rt.coordDb.getWork(wRec.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-p11-adopt-live'), false)

    // 4. Path B: Reused occupying claim must NEVER be mutated or wiped if resolveAgent rejects after permanent release.
    const { work: wReuse } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p11-reuse',
      sessionId: 'sess-p11-reuse',
      deliveryKey: 'dk-p11-reuse',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wReuse, 'sess-p11-reuse', { status: 'running', consumed: true, turn: 5 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p11-reuse', turn: 5 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p11-reuse',
      turn: 5,
      source: { idempotencyKey: 'dk-p11-reuse' },
    })

    // Start a queued adoption of the exact same live claim (reuses occupying), archive while awaiting resolveAgent, then reject.
    const reuseAdoptPromise = rt.adoptActiveDelivery(rt.coordDb.getWork(wReuse.workId), 'sess-p11-reuse', { status: 'queued', consumed: false })
    await reuseResolveEntered
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p11-reuse' })
    rejectReuseResolve(new Error('hydration aborted after archive'))
    const reuseRes = await reuseAdoptPromise
    assert.equal(reuseRes.adopted, false)

    // Retained occupying claim & cancel authority MUST remain completely intact!
    assert.equal(rt.hasActiveSessionClaim('sess-p11-reuse'), true, 'catch rollback must never wipe a reused occupying claim')
    assert.equal(rt.hasActiveWorkClaim(wReuse.workId), true)
    await rt.abortWorkExecution(wReuse.workId, { reason: 'cancel retained reused claim' })
    assert.equal(agentReuse.cancelled.length, 1, 'abortWorkExecution must retain cancel authority on reused claim')
    assert.equal(rt.coordDb.getWork(wReuse.workId).status, 'stopped')
    assert.equal(rt.hasActiveSessionClaim('sess-p11-reuse'), false)
  })

  it('P1-2: preserves ownership and reconciles explicitly when permanent release races with post-send D2 verification', async () => {
    const agentLiveRun = makeFakeAgent('sess-p12-d2-run', { status: 'idle' })
    const agentLiveQueued = makeFakeAgent('sess-p12-d2-queued', { status: 'idle', queueInInbox: true })
    const agentDeadUncertain = makeFakeAgent('sess-p12-d2-dead', { status: 'idle' })
    const agentNotFound = makeFakeAgent('sess-p12-d2-notfound', { status: 'idle' })
    const agents = new Map([
      ['sess-p12-d2-run', agentLiveRun],
      ['sess-p12-d2-queued', agentLiveQueued],
      ['sess-p12-d2-dead', agentDeadUncertain],
      ['sess-p12-d2-notfound', agentNotFound],
    ])

    // All four agents throw during followup after varying levels of DSH side effects.
    agentLiveRun.followup = () => {
      agentLiveRun.status = 'running'
      throw new Error('post-admit transport error')
    }
    agentLiveQueued.followup = (msg) => {
      agentLiveQueued.status = 'running'
      agentLiveQueued.inbox.nextTurn.push({ id: 'queued-after-throw', content: msg.content, source: msg.source })
      throw new Error('post-enqueue transport error')
    }
    agentDeadUncertain.followup = () => {
      throw new Error('uncertain send error on disposed agent')
    }
    agentNotFound.followup = () => {
      throw new Error('rejected before inbox enqueue')
    }

    const d2Resolvers = new Map()
    const d2Entered = new Map()
    const makeD2Wait = (sid) => {
      let resolveEntered
      const entered = new Promise(resolve => { resolveEntered = resolve })
      d2Entered.set(sid, { entered, mark: resolveEntered })
    }
    for (const sid of agents.keys()) makeD2Wait(sid)

    const { ctx, rt } = makeHarness({ agents })
    ctx.sessionController.deliveryStatus = ({ sessionId }) => new Promise((resolve) => {
      d2Resolvers.set(sessionId, resolve)
      d2Entered.get(sessionId)?.mark()
    })

    const enqueueTask = (botId, sessionId, text) => {
      const { work } = rt.coordDb.createWork({ botId, kind: 'task', sessionId, priority: 'interactive' })
      rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: text, payload: { text }, wake: true })
      return work
    }

    // 1. Archive during D2 -> D2 returns running + consumed on live running Agent -> retains deferred ownership & cancel authority!
    const wRun = enqueueTask('b-d2-run', 'sess-p12-d2-run', 'run race')
    const pRun = rt.kickScheduler({ workId: wRun.workId })
    await d2Entered.get('sess-p12-d2-run').entered
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p12-d2-run' })
    assert.equal(rt.hasActiveSessionClaim('sess-p12-d2-run'), true, 'pending D2 verification must retain claim across archive')
    d2Resolvers.get('sess-p12-d2-run')({ status: 'running', consumed: true, turn: 7 })
    await pRun

    assert.equal(rt.coordDb.getWork(wRun.workId).status, 'running')
    assert.equal(rt.hasActiveSessionClaim('sess-p12-d2-run'), true, 'D2 running on live agent must preserve deferred ownership')
    assert.equal(rt.hasActiveWorkClaim(wRun.workId), true)
    await rt.abortWorkExecution(wRun.workId, { reason: 'cancel uncertain live turn' })
    assert.equal(agentLiveRun.cancelled.length, 1, 'abortWorkExecution must cancel D2-verified live turn after archive')
    assert.equal(rt.coordDb.getWork(wRun.workId).status, 'stopped')
    assert.equal(rt.hasActiveSessionClaim('sess-p12-d2-run'), false)

    // 2. Archive during D2 -> D2 returns queued with message still in liveAgent.inbox -> retains deferred ownership until Turn settles!
    const wQueued = enqueueTask('b-d2-queued', 'sess-p12-d2-queued', 'queued race')
    const pQueued = rt.kickScheduler({ workId: wQueued.workId })
    await d2Entered.get('sess-p12-d2-queued').entered
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p12-d2-queued' })
    d2Resolvers.get('sess-p12-d2-queued')({ status: 'queued', consumed: false })
    await pQueued

    assert.equal(rt.coordDb.getWork(wQueued.workId).status, 'running')
    assert.equal(rt.hasActiveSessionClaim('sess-p12-d2-queued'), true, 'D2 queued in live inbox must preserve deferred ownership')
    const queuedMsg = agentLiveQueued.inbox.nextTurn[0]
    agentLiveQueued.inbox.remove(queuedMsg.id)
    agentLiveQueued.status = 'running'
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p12-d2-queued', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-p12-d2-queued', turn: 1, source: queuedMsg.source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-p12-d2-queued', turn: 1, reasonKind: 'completed', text: 'queued settled' })
    assert.equal(rt.coordDb.getWork(wQueued.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-p12-d2-queued'), false)

    // 3. Archive + agent disposed during D2 -> D2 returns running/queued with no live agent -> fail closed to needs_verification!
    const wDead = enqueueTask('b-d2-dead', 'sess-p12-d2-dead', 'dead race')
    const pDead = rt.kickScheduler({ workId: wDead.workId })
    await d2Entered.get('sess-p12-d2-dead').entered
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p12-d2-dead' })
    ctx.emit('agent/disposed', { agent: agentDeadUncertain })
    agents.delete('sess-p12-d2-dead')
    d2Resolvers.get('sess-p12-d2-dead')({ status: 'running', consumed: true, turn: 2 })
    await pDead

    const afterDead = rt.coordDb.getWork(wDead.workId)
    assert.equal(afterDead.status, 'needs_verification', 'unrecoverable D2 running/queued after release must fail closed to needs_verification, never stay running')
    assert.equal(afterDead.pauseReason, 'released_session_delivery_uncertain')
    assert.equal(rt.hasActiveSessionClaim('sess-p12-d2-dead'), false)
    assert.equal(rt.hasActiveWorkClaim(wDead.workId), false)

    // 4. Archive during D2 -> D2 proves not_found -> cleanly requeues SQLite work and finalizes deferred release!
    const wNotFound = enqueueTask('b-d2-notfound', 'sess-p12-d2-notfound', 'notfound race')
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p12-d2-notfound', turn: 9 })
    const pNotFound = rt.kickScheduler({ workId: wNotFound.workId })
    await d2Entered.get('sess-p12-d2-notfound').entered
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p12-d2-notfound' })
    assert.equal(rt.hasActiveSessionClaim('sess-p12-d2-notfound'), true)
    d2Resolvers.get('sess-p12-d2-notfound')({ status: 'not_found', consumed: false })
    await pNotFound

    const afterNotFound = rt.coordDb.getWork(wNotFound.workId)
    assert.equal(afterNotFound.status, 'queued', 'D2 not_found after archive must reconcile SQLite back to queued')
    assert.equal(afterNotFound.claimToken, null)
    assert.equal(rt.hasActiveSessionClaim('sess-p12-d2-notfound'), false)
    assert.equal(rt.hasActiveWorkClaim(wNotFound.workId), false)
    const nfLive = { turn: -1 }
    rt.live = new Map([['sess-p12-d2-notfound', nfLive]])
    rt.seedAdoptedLiveTurnEvidence('sess-p12-d2-notfound', 'dk-after-nf', { status: 'running', consumed: true, turn: 2 })
    assert.equal(nfLive.turn, 2, 'D2 not_found must finalize deferred release and wipe latestObservedTurn')
    rt.live = undefined

    // 5. Symmetric protection on pumpDirectContinuation & adoptActiveDeliveryInner when followup throws and archive races during D2.
    const agentContLive = makeFakeAgent('sess-p12-cont-live', { status: 'idle' })
    const agentContDead = makeFakeAgent('sess-p12-cont-dead', { status: 'idle' })
    const agentAdoptDead = makeFakeAgent('sess-p12-adopt-dead', { status: 'idle' })
    agents.set('sess-p12-cont-live', agentContLive)
    agents.set('sess-p12-cont-dead', agentContDead)
    agents.set('sess-p12-adopt-dead', agentAdoptDead)
    for (const sid of ['sess-p12-cont-live', 'sess-p12-cont-dead', 'sess-p12-adopt-dead']) makeD2Wait(sid)

    agentContLive.followup = () => {
      agentContLive.status = 'running'
      throw new Error('continuation post-admit throw')
    }
    agentContDead.followup = () => {
      throw new Error('continuation dead throw')
    }
    agentAdoptDead.followup = () => {
      throw new Error('adopt wake dead throw')
    }

    const { work: wContLive } = rt.coordDb.createWork({ botId: 'b-cont-live', kind: 'task', sessionId: 'sess-p12-cont-live' })
    rt.coordDb.parkWaiting(wContLive.workId)
    const pContLive = rt.sendDirectContinuation({
      sessionId: 'sess-p12-cont-live',
      workId: wContLive.workId,
      content: [{ type: 'text', text: 'card yes' }],
      source: {},
      idempotencyKey: 'dk-cont-live',
    })
    await d2Entered.get('sess-p12-cont-live').entered
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p12-cont-live' })
    assert.equal(rt.hasActiveSessionClaim('sess-p12-cont-live'), true, 'pumpDirectContinuation pending D2 must survive archive')
    d2Resolvers.get('sess-p12-cont-live')({ status: 'running', consumed: true, turn: 4 })
    await pContLive
    assert.equal(rt.hasActiveSessionClaim('sess-p12-cont-live'), true)
    await rt.abortWorkExecution(wContLive.workId, { reason: 'cancel continuation live turn' })
    assert.equal(agentContLive.cancelled.length, 1, 'abortWorkExecution must cancel D2-verified continuation turn after archive')
    assert.equal(rt.hasActiveSessionClaim('sess-p12-cont-live'), false)

    const { work: wContDead } = rt.coordDb.createWork({ botId: 'b-cont-dead', kind: 'task', sessionId: 'sess-p12-cont-dead' })
    rt.coordDb.parkWaiting(wContDead.workId)
    const pContDead = rt.sendDirectContinuation({
      sessionId: 'sess-p12-cont-dead',
      workId: wContDead.workId,
      content: [{ type: 'text', text: 'card no' }],
      source: {},
      idempotencyKey: 'dk-cont-dead',
    })
    await d2Entered.get('sess-p12-cont-dead').entered
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p12-cont-dead' })
    ctx.emit('agent/disposed', { agent: agentContDead })
    agents.delete('sess-p12-cont-dead')
    d2Resolvers.get('sess-p12-cont-dead')({ status: 'running', consumed: true, turn: 2 })
    await pContDead
    assert.equal(rt.coordDb.getWork(wContDead.workId).status, 'needs_verification')
    assert.equal(rt.coordDb.getWork(wContDead.workId).pauseReason, 'released_session_delivery_uncertain')

    const { work: wAdoptDead } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-adopt-dead',
      sessionId: 'sess-p12-adopt-dead',
      deliveryKey: 'dk-adopt-dead',
      withUnreadFollowUp: false,
    })
    agentAdoptDead.inbox.nextTurn.push({
      id: 'parked-adopt-dead',
      content: [{ type: 'text', text: 'parked wake' }],
      source: { kind: SOURCE_KIND, coordWorkId: wAdoptDead.workId, idempotencyKey: 'dk-adopt-dead', coordClaimToken: wAdoptDead.claimToken, coordDeliveryKey: 'dk-adopt-dead' },
    })
    const pAdoptDead = rt.adoptActiveDelivery(wAdoptDead, 'sess-p12-adopt-dead', { status: 'queued', consumed: false })
    await d2Entered.get('sess-p12-adopt-dead').entered
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p12-adopt-dead' })
    ctx.emit('agent/disposed', { agent: agentAdoptDead })
    agents.delete('sess-p12-adopt-dead')
    d2Resolvers.get('sess-p12-adopt-dead')({ status: 'running', consumed: true, turn: 1 })
    await pAdoptDead
    assert.equal(rt.coordDb.getWork(wAdoptDead.workId).status, 'needs_verification')
    assert.equal(rt.coordDb.getWork(wAdoptDead.workId).pauseReason, 'released_session_delivery_uncertain')
  })

  it('P1-3 & P2-4: recovers held queued adoptions on unarchive (before or after active turn ends) and reconciles orphaned D2=queued works', async () => {
    // Scenario A: Archive while A runs and B is held (parked in inbox, D2=queued) -> unarchive while A still runs -> A ends -> B wakes & settles done!
    const agentA = makeFakeAgent('sess-p13-unarch-early', { status: 'running', queueInInbox: true })
    // Scenario B: Archive while A runs and B is held -> A ends while archived (B fails closed to needs_verification) -> later unarchive -> B resumes & dispatches cleanly without duplicates!
    const agentB = makeFakeAgent('sess-p13-unarch-late', { status: 'running', queueInInbox: true })
    // Scenario C: Orphaned running work with D2=queued on an idle live agent (no activeClaims / no heldAdoptions) -> recoverStrandedRunningWorkAsync wakes it instead of spinning!
    const agentC = makeFakeAgent('sess-p13-orphan-queued', { status: 'idle', queueInInbox: true })
    const agents = new Map([
      ['sess-p13-unarch-early', agentA],
      ['sess-p13-unarch-late', agentB],
      ['sess-p13-orphan-queued', agentC],
    ])
    const { ctx, rt } = makeHarness({ agents })
    ctx.sessionController.deliveryStatus = async ({ sessionId, idempotencyKey }) => {
      const ag = agents.get(sessionId)
      const inInbox = ag && [...ag.inbox.nextStep, ...ag.inbox.nextTurn].some(m => m?.source?.idempotencyKey === idempotencyKey)
      return inInbox ? { status: 'queued', consumed: false } : { status: 'not_found', consumed: false }
    }

    // --- Scenario A ---
    const { work: wA1 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p13-a1',
      sessionId: 'sess-p13-unarch-early',
      deliveryKey: 'dk-p13-a1',
      withUnreadFollowUp: false,
    })
    const { work: wB1 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p13-b1',
      sessionId: 'sess-p13-unarch-early',
      deliveryKey: 'dk-p13-b1',
      withUnreadFollowUp: false,
    })
    agentA.inbox.nextTurn.push({
      id: 'parked-b1',
      content: [{ type: 'text', text: 'held work B1' }],
      source: { kind: SOURCE_KIND, coordWorkId: wB1.workId, idempotencyKey: 'dk-p13-b1', coordClaimToken: wB1.claimToken, coordDeliveryKey: 'dk-p13-b1' },
    })
    assert.equal((await rt.adoptActiveDelivery(wA1, 'sess-p13-unarch-early', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    assert.equal((await rt.adoptActiveDelivery(wB1, 'sess-p13-unarch-early', { status: 'queued', consumed: false })).held, true)

    // Archive evicts heldAdoptions, then unarchive happens while A1 is still running.
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-unarch-early' })
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-p13-unarch-early' })
    await settle(25)

    // Now A1 finishes -> agent flips idle -> retryHeldAdoptions must wake B1 cleanly!
    agentA.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-p13-unarch-early', turn: 1, reasonKind: 'completed', text: 'A1 done' })
    await settle(40)

    assert.equal(rt.coordDb.getWork(wA1.workId).status, 'done')
    assert.equal(agentA.followups.length, 1, 'unarchiving before A1 ended must restore held adoption so B1 wakes on A1 turn/ended')
    assert.equal(rt.hasActiveWorkClaim(wB1.workId), true)
    const wokenB1Source = agentA.followups[0].msg.source
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p13-unarch-early', turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-p13-unarch-early', turn: 2, source: wokenB1Source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-p13-unarch-early', turn: 2, reasonKind: 'completed', text: 'B1 done' })
    assert.equal(rt.coordDb.getWork(wB1.workId).status, 'done', 'B1 must settle end-to-end after unarchive recovery')

    // --- Scenario B ---
    const { work: wA2 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p13-a2',
      sessionId: 'sess-p13-unarch-late',
      deliveryKey: 'dk-p13-a2',
      withUnreadFollowUp: false,
    })
    const { work: wB2 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p13-b2',
      sessionId: 'sess-p13-unarch-late',
      deliveryKey: 'dk-p13-b2',
      withUnreadFollowUp: false,
    })
    agentB.inbox.nextTurn.push({
      id: 'parked-b2',
      content: [{ type: 'text', text: 'held work B2' }],
      source: { kind: SOURCE_KIND, coordWorkId: wB2.workId, idempotencyKey: 'dk-p13-b2', coordClaimToken: wB2.claimToken, coordDeliveryKey: 'dk-p13-b2' },
    })
    assert.equal((await rt.adoptActiveDelivery(wA2, 'sess-p13-unarch-late', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    assert.equal((await rt.adoptActiveDelivery(wB2, 'sess-p13-unarch-late', { status: 'queued', consumed: false })).held, true)

    // Archive, then A2 finishes while session is STILL archived -> B2 fails closed out of running.
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-unarch-late' })
    agentB.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-p13-unarch-late', turn: 1, reasonKind: 'completed', text: 'A2 done' })
    await settle(35)

    assert.equal(rt.coordDb.getWork(wA2.workId).status, 'done')
    assert.equal(rt.coordDb.getWork(wB2.workId).status, 'needs_verification', 'held work B2 must not stay stranded in running after deferred release finalizes')
    assert.equal(rt.coordDb.getWork(wB2.workId).pauseReason, 'session_released_while_held')

    // Later unarchive -> removes stale parked copy from inbox, resumes B2, and dispatches exactly once!
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-p13-unarch-late' })
    await settle(50)

    assert.equal(agentB.followups.length, 1, 'late unarchive must resume and dispatch B2 cleanly')
    assert.equal(agentB.inbox.nextTurn.length, 1, 'stale parked copy must be removed before re-dispatch so inbox has zero duplicates')
    assert.equal(rt.coordDb.getWork(wB2.workId).status, 'running')
    const dispatchedB2Source = agentB.followups[0].msg.source
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p13-unarch-late', turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-p13-unarch-late', turn: 2, source: dispatchedB2Source })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-p13-unarch-late', turn: 2, reasonKind: 'completed', text: 'B2 done' })
    assert.equal(rt.coordDb.getWork(wB2.workId).status, 'done')

    // --- Scenario C ---
    const { work: wOrphan } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p13-orphan',
      sessionId: 'sess-p13-orphan-queued',
      deliveryKey: 'dk-p13-orphan',
      withUnreadFollowUp: false,
    })
    agentC.inbox.nextTurn.push({
      id: 'parked-orphan',
      content: [{ type: 'text', text: 'orphaned queued work' }],
      source: { kind: SOURCE_KIND, coordWorkId: wOrphan.workId, idempotencyKey: 'dk-p13-orphan', coordClaimToken: wOrphan.claimToken, coordDeliveryKey: 'dk-p13-orphan' },
    })
    const syncOrphan = rt.recoverStrandedRunningWork(wOrphan.workId)
    assert.equal(syncOrphan.reason, 'delivery_unverified', 'unowned parked delivery on idle live agent must not spin in session_active')
    const asyncOrphan = await rt.recoverStrandedRunningWorkAsync(wOrphan.workId, { reason: 'periodic_reconcile', kick: true })
    assert.equal(asyncOrphan.woken, true, 'recoverStrandedRunningWorkAsync must wake orphaned D2=queued work on idle live agent')
    assert.equal(agentC.followups.length, 1)
    assert.equal(rt.hasActiveWorkClaim(wOrphan.workId), true)
  })

  it('P2-1: onDispatchedSessionEnded isolates scheduler pump failures via kickSchedulerSafe with zero unhandled rejections', async () => {
    const unhandled = []
    const onUnhandled = (err) => { unhandled.push(err) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const { rt, warnings } = makeHarness()
      rt.coordDb.claimReady = () => {
        throw new Error('corrupted scheduler claim query')
      }

      const { work: fgWork } = rt.coordDb.createWork({ botId: 'b-fg', kind: 'foreground', sessionId: 'sess-disp-err' })
      const { work: doneWork } = rt.coordDb.createWork({ botId: 'b-done', kind: 'task', sessionId: 'sess-disp-err' })
      rt.coordDb.settleWork({ workId: doneWork.workId, outcome: 'done', force: true, summary: 'done' })
      const { work: waitWork } = rt.coordDb.createWork({ botId: 'b-wait', kind: 'task', sessionId: 'sess-disp-err' })
      rt.coordDb.parkWaiting(waitWork.workId)

      // Exercise all 4 kick branches in onDispatchedSessionEnded.
      rt.onDispatchedSessionEnded('sess-disp-err', { kick: true })
      rt.onDispatchedSessionEnded('sess-disp-err', { workId: fgWork.workId, kick: true })
      rt.onDispatchedSessionEnded('sess-disp-err', { workId: doneWork.workId, kick: true })
      rt.onDispatchedSessionEnded('sess-disp-err', { workId: waitWork.workId, childSessionId: 'child-1', outcome: 'receipt', receiptText: 'ok', kick: true })

      await settle(40)
      assert.equal(unhandled.length, 0, `expected zero unhandled promise rejections, got: ${unhandled.map(e => e?.message)}`)
      assert.ok(
        warnings.some(msg => msg.includes('corrupted scheduler claim query')),
        `expected logged scheduler warning, got: ${JSON.stringify(warnings)}`,
      )
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('P2-2: movePartDeliveryClaim finalizes archived source session on commit and preserves it on rollback', async () => {
    const agentOldCommit = makeFakeAgent('sess-p22-old-commit', { status: 'idle', queueInInbox: true })
    const agentNewCommit = makeFakeAgent('sess-p22-new-commit', { status: 'idle', queueInInbox: true })
    const agentOldRoll = makeFakeAgent('sess-p22-old-roll', { status: 'idle', queueInInbox: true })
    const agentNewRoll = makeFakeAgent('sess-p22-new-roll', { status: 'idle', queueInInbox: true })
    const agents = new Map([
      ['sess-p22-old-commit', agentOldCommit],
      ['sess-p22-new-commit', agentNewCommit],
      ['sess-p22-old-roll', agentOldRoll],
      ['sess-p22-new-roll', agentNewRoll],
    ])
    const { ctx, rt } = makeHarness({ agents })

    const setupArchivedParked = async (botId, oldSid) => {
      const { work } = rt.coordDb.createWork({ botId, kind: 'task', sessionId: oldSid, priority: 'interactive' })
      rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'part move', payload: { text: 'part move' }, wake: true })
      await rt.kickScheduler({ workId: work.workId })
      agents.get(oldSid).status = 'running'
      const msg = agents.get(oldSid).inbox.nextTurn[0]
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: oldSid, turn: 8 })
      rt.yieldToolTurn({ sessionId: oldSid }, 'ask_back')
      ctx.emit('workspace/session-archived', { sessionId: oldSid })
      assert.equal(rt.hasActiveSessionClaim(oldSid), true)
      return { work: rt.coordDb.getWork(work.workId), msg }
    }

    // 1. Committed movePartDeliveryClaim finalizes archived source session after commit microtask.
    const { work: wCommit, msg: msgCommit } = await setupArchivedParked('b-p22-commit', 'sess-p22-old-commit')
    const restoreCommit = rt.movePartDeliveryClaim(msgCommit, 'sess-p22-new-commit')
    assert.equal(typeof restoreCommit, 'function')
    assert.equal(rt.hasActiveSessionClaim('sess-p22-new-commit'), true)
    assert.equal(rt.hasActiveSessionClaim('sess-p22-old-commit'), false)

    await settle(20)
    assert.equal(rt.wasFallbackYielded('sess-p22-old-commit', 8), false, 'committed movePartDeliveryClaim must finalize archived source auxiliary maps')
    const commitLive = { turn: -1 }
    rt.live = new Map([['sess-p22-old-commit', commitLive]])
    rt.seedAdoptedLiveTurnEvidence('sess-p22-old-commit', 'dk-after-move', { status: 'running', consumed: true, turn: 2 })
    assert.equal(commitLive.turn, 2, 'committed movePartDeliveryClaim must clear archived source latestObservedTurn')
    rt.live = undefined
    assert.equal(rt.hasActiveSessionClaim('sess-p22-new-commit'), true)
    assert.equal(rt.hasActiveWorkClaim(wCommit.workId), true)

    // 2. Rolled-back movePartDeliveryClaim must NOT finalize archived source session!
    const { work: wRoll, msg: msgRoll } = await setupArchivedParked('b-p22-roll', 'sess-p22-old-roll')
    const restoreRoll = rt.movePartDeliveryClaim(msgRoll, 'sess-p22-new-roll')
    restoreRoll()

    await settle(20)
    assert.equal(rt.hasActiveSessionClaim('sess-p22-old-roll'), true, 'rolled-back move must restore claim on archived source')
    assert.equal(rt.hasActiveWorkClaim(wRoll.workId), true)
    assert.equal(rt.wasFallbackYielded('sess-p22-old-roll', 8), true, 'rolled-back move must preserve archived source auxiliary maps')
    const rollLive = { turn: -1 }
    rt.live = new Map([['sess-p22-old-roll', rollLive]])
    rt.seedAdoptedLiveTurnEvidence('sess-p22-old-roll', 'dk-after-roll', { status: 'running', consumed: true, turn: 2 })
    assert.equal(rollLive.turn, -1, 'rolled-back move must preserve archived source latestObservedTurn')
    rt.live = undefined
  })

  it('P2-3: collectBusySessions isolates non-busy per-session errors during reconcileScheduler while still propagating write-lease loss', async () => {
    const agentBad = makeFakeAgent('sess-p23-bad', { status: 'running' })
    const agentGood = makeFakeAgent('sess-p23-good', { status: 'running' })
    const agents = new Map([
      ['sess-p23-bad', agentBad],
      ['sess-p23-good', agentGood],
    ])
    const { rt, warnings } = makeHarness({ agents })

    const { work: wBad } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p23-bad',
      sessionId: 'sess-p23-bad',
      deliveryKey: 'dk-p23-bad',
      withUnreadFollowUp: false,
    })
    const { work: wGood } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p23-good',
      sessionId: 'sess-p23-good',
      deliveryKey: 'dk-p23-good',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wBad, 'sess-p23-bad', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    assert.equal((await rt.adoptActiveDelivery(wGood, 'sess-p23-good', { status: 'running', consumed: true, turn: 1 })).adopted, true)

    const origGetWork = rt.coordDb.getWork.bind(rt.coordDb)
    rt.coordDb.getWork = (id) => {
      if (id === wBad.workId) throw new Error('corrupted active claim row')
      return origGetWork(id)
    }

    let observedBusy = null
    rt.coordDb.reconcileRuntimeInvariants = ({ busySessionIds }) => {
      observedBusy = new Set(busySessionIds)
      return { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    }

    rt.reconcileScheduler({ reason: 'test_p23_busy_isolation', kick: false })
    assert.equal(observedBusy?.has('sess-p23-bad'), true, 'broken active claim check must conservatively mark session busy')
    assert.equal(observedBusy?.has('sess-p23-good'), true, 'healthy active claims after broken session must still be scanned')
    assert.ok(
      warnings.some(msg => msg.includes('sess-p23-bad') && msg.includes('corrupted active claim row')),
      `expected warning for broken active claim check, got: ${JSON.stringify(warnings)}`,
    )

    // Write-lease loss must still abort reconcileScheduler before reconcileRuntimeInvariants.
    warnings.length = 0
    let invariantsOnLeaseLoss = 0
    rt.coordDb.getWork = (id) => {
      if (id === wBad.workId) throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
      return origGetWork(id)
    }
    rt.coordDb.reconcileRuntimeInvariants = () => {
      invariantsOnLeaseLoss += 1
      return { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    }
    const leaseRes = rt.reconcileScheduler({ reason: 'test_p23_lease_loss', kick: false })
    rt.coordDb.getWork = origGetWork
    assert.deepEqual(leaseRes, { swept: 0, kicked: false })
    assert.equal(invariantsOnLeaseLoss, 0)
    assert.equal(warnings.length, 0)
  })

  it('P1 pre-wake: permanent release during ensureCapabilities/resolveAgent on idle live agent releases claims, finalizes deferred release, pauses work, wakes parent, and recovers on unarchive', async () => {
    const capGates = new Map()
    const resolveGates = new Map()
    const agents = new Map()

    const makeGate = () => {
      let resolve
      let reject
      let enteredResolve
      const entered = new Promise(r => { enteredResolve = r })
      const promise = new Promise((res, rej) => {
        resolve = res
        reject = rej
      })
      return {
        entered,
        enter() {
          enteredResolve()
          return promise
        },
        resolve,
        reject,
      }
    }

    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async ensureCapabilities(sid) {
          const gate = capGates.get(sid)
          if (gate) {
            capGates.delete(sid)
            await gate.enter()
          }
        },
        async resolveAgent(sid) {
          const gate = resolveGates.get(sid)
          if (gate) {
            resolveGates.delete(sid)
            await gate.enter()
          }
          return agents.get(sid)
        },
      },
    })

    const waitUntil = async (predicate, timeoutMs = 1000) => {
      const deadline = Date.now() + timeoutMs
      while (!predicate() && Date.now() < deadline) {
        await settle(10)
      }
    }

    const setupWaitingParent = (suffix) => {
      const parentSid = `sess-parent-${suffix}`
      const parentAgent = makeFakeAgent(parentSid, { status: 'idle', queueInInbox: true })
      agents.set(parentSid, parentAgent)
      const parent = rt.coordDb.createWork({
        botId: `bot-parent-${suffix}`,
        kind: 'task',
        sessionId: parentSid,
        logicalAddress: `task:parent-${suffix}`,
        status: 'waiting',
      }).work
      const sibling = rt.coordDb.createWork({
        botId: `bot-sib-${suffix}`,
        kind: 'task',
        sessionId: `sess-sib-${suffix}`,
        logicalAddress: `task:sib-${suffix}`,
        parentWorkId: parent.workId,
      }).work
      rt.coordDb.createCall({
        callId: `call-sib-${suffix}`,
        parentWorkId: parent.workId,
        childWorkId: sibling.workId,
        callerBotId: parent.botId,
        calleeBotId: sibling.botId,
        returnAddress: parent.logicalAddress,
      })
      return { parent, parentAgent, sibling }
    }

    const assertDeferredFinalized = (sid, turn) => {
      assert.equal(rt.hasActiveSessionClaim(sid), false, `${sid}: activeClaims must be empty`)
      assert.equal(rt.wasFallbackYielded(sid, turn), false, `${sid}: deferred release must clear fallbackYieldedSessions`)
      const probeLive = { turn: -1 }
      rt.live = new Map([[sid, probeLive]])
      rt.seedAdoptedLiveTurnEvidence(sid, `dk-probe-${sid}`, { status: 'running', consumed: true, turn: 2 })
      assert.equal(probeLive.turn, 2, `${sid}: deferred release must clear latestObservedTurn`)
      rt.live = undefined
    }

    const cases = [
      { name: 'createdClaim-cap-resolve', reuseClaim: false, gateKind: 'cap', rejectAwait: false },
      { name: 'createdClaim-resolve-reject', reuseClaim: false, gateKind: 'resolve', rejectAwait: true },
      { name: 'reusedClaim-resolve-resolve', reuseClaim: true, gateKind: 'resolve', rejectAwait: false },
      { name: 'reusedClaim-resolve-reject', reuseClaim: true, gateKind: 'resolve', rejectAwait: true },
    ]

    for (const tc of cases) {
      const sid = `sess-prewake-${tc.name}`
      const agent = makeFakeAgent(sid, { status: 'idle', queueInInbox: true })
      agents.set(sid, agent)
      const { parent, parentAgent, sibling } = setupWaitingParent(tc.name)

      let childWork
      if (tc.reuseClaim) {
        // Real contract for an existing occupying claim on an idle live Agent with parked inbox entry:
        // kickScheduler enqueues into the idle mock agent's inbox and keeps activeClaims populated.
        childWork = rt.coordDb.createWork({
          botId: `bot-child-${tc.name}`,
          kind: 'task',
          sessionId: sid,
          logicalAddress: `task:child-${tc.name}`,
          parentWorkId: parent.workId,
          priority: 'interactive',
        }).work
        rt.coordDb.createCall({
          callId: `call-child-${tc.name}`,
          parentWorkId: parent.workId,
          childWorkId: childWork.workId,
          callerBotId: parent.botId,
          calleeBotId: childWork.botId,
          returnAddress: parent.logicalAddress,
        })
        rt.coordDb.receiveMessage({
          workId: childWork.workId,
          kind: 'request',
          bodyPreview: `work for ${tc.name}`,
          payload: { text: `work for ${tc.name}` },
          wake: true,
        })
        await rt.kickScheduler({ workId: childWork.workId })
        childWork = rt.coordDb.getWork(childWork.workId)
        assert.equal(childWork.status, 'running')
        assert.equal(agent.status, 'idle')
        assert.equal(agent.inbox.nextTurn.length, 1)
        assert.equal(rt.hasActiveSessionClaim(sid), true, `${tc.name}: occupying claim must exist before adopt`)
      } else {
        childWork = rt.coordDb.createWork({
          botId: `bot-child-${tc.name}`,
          kind: 'task',
          sessionId: sid,
          logicalAddress: `task:child-${tc.name}`,
          parentWorkId: parent.workId,
          priority: 'interactive',
        }).work
        rt.coordDb.createCall({
          callId: `call-child-${tc.name}`,
          parentWorkId: parent.workId,
          childWorkId: childWork.workId,
          callerBotId: parent.botId,
          calleeBotId: childWork.botId,
          returnAddress: parent.logicalAddress,
        })
        rt.coordDb.receiveMessage({
          workId: childWork.workId,
          kind: 'request',
          bodyPreview: `work for ${tc.name}`,
          payload: { text: `work for ${tc.name}` },
          wake: true,
        })
        const claim = rt.coordDb.claimReady({ workId: childWork.workId })
        const deliveryKey = `dk-${tc.name}`
        rt.coordDb.beginDeliveryAttempt({
          workId: childWork.workId,
          claimToken: claim.claimToken,
          idempotencyKey: deliveryKey,
          sessionId: sid,
        })
        childWork = rt.coordDb.getWork(childWork.workId)
        agent.inbox.nextTurn.push({
          id: `parked-${tc.name}`,
          content: [{ type: 'text', text: `parked ${tc.name}` }],
          source: {
            kind: SOURCE_KIND,
            coordWorkId: childWork.workId,
            idempotencyKey: deliveryKey,
            coordClaimToken: childWork.claimToken,
            coordDeliveryKey: deliveryKey,
          },
        })
      }

      // Sibling finishes while childWork is still live -> parent waits on childWork holding sibling result.
      const sibSettle = rt.coordDb.settleWork({ workId: sibling.workId, outcome: 'done', force: true, summary: `sib-${tc.name} done` })
      assert.deepEqual(sibSettle.wokenParents, [])
      assert.equal(rt.coordDb.getWork(parent.workId).status, 'waiting')

      // Seed live-turn auxiliary maps (turn 9 + fallback yield) to prove deferredReleaseSessions actually finalizes.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 9 })
      rt.yieldToolTurn({ sessionId: sid }, 'ask_back')

      const followupsBeforeAdopt = agent.followups.length
      const gate = makeGate()
      if (tc.gateKind === 'cap') capGates.set(sid, gate)
      else resolveGates.set(sid, gate)

      const adoptPromise = rt.adoptActiveDelivery(childWork, sid, { status: 'queued', consumed: false })
      await gate.entered

      // Fire permanent release while awaiting ensureCapabilities / resolveAgent.
      ctx.emit('workspace/session-archived', { sessionId: sid })
      // On an idle live Agent (`status === 'idle'`), neither a reused parked claim nor an
      // unwoken pre-wake claim may stay pinned in `activeClaims` across permanent release.
      assert.equal(rt.hasActiveSessionClaim(sid), false, `${tc.name}: permanent release must not retain parked claim on idle live agent`)
      assert.equal(rt.hasActiveWorkClaim(childWork.workId), false)

      if (tc.rejectAwait) gate.reject(new Error(`pre-wake aborted (${tc.name})`))
      else gate.resolve()

      const res = await adoptPromise
      assert.equal(res.adopted, false, `${tc.name}: pre-wake release must not report adopted`)
      assert.equal(res.woken, false, `${tc.name}: pre-wake release must not wake archived idle agent`)
      assert.equal(agent.followups.length, followupsBeforeAdopt, `${tc.name}: archived idle agent must not receive a new wake followup`)

      // Zero leaks across activeClaims, activeWorkClaims, deferredReleaseSessions, and auxiliary maps.
      assert.equal(rt.hasActiveWorkClaim(childWork.workId), false, `${tc.name}: activeWorkClaims must be cleared`)
      assertDeferredFinalized(sid, 9)

      // Child work is paused cleanly out of `running`, and waiting parent is woken and dispatched!
      const pausedRow = rt.coordDb.getWork(childWork.workId)
      assert.equal(pausedRow.status, 'needs_verification', `${tc.name}: child work must pause out of running`)
      assert.equal(pausedRow.pauseReason, 'session_released_while_held')
      assert.equal(pausedRow.pauseDetail?.sessionId, sid)
      assert.equal(pausedRow.pauseDetail?.deliveryKey, childWork.activeDeliveryKey)

      await waitUntil(() => parentAgent.followups.length === 1)
      assert.equal(parentAgent.followups.length, 1, `${tc.name}: parent holding sibling result must be woken and dispatched`)
      assert.equal(rt.coordDb.getWork(parent.workId).status, 'running')

      // Subsequent unarchive removes stale parked inbox entry, resumes childWork, and dispatches cleanly without duplicates!
      await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
      await waitUntil(() => agent.followups.length === followupsBeforeAdopt + 1)

      assert.equal(agent.followups.length, followupsBeforeAdopt + 1, `${tc.name}: unarchive must resume and dispatch childWork once`)
      assert.equal(agent.inbox.nextTurn.length, 1, `${tc.name}: stale parked copy must be removed so inbox has zero duplicates`)
      assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running')
      const dispatchedSource = agent.followups.at(-1).msg.source
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 10 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 10, source: dispatchedSource })
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sid, turn: 10, reasonKind: 'completed', text: `${tc.name} done` })
      assert.equal(rt.coordDb.getWork(childWork.workId).status, 'done', `${tc.name}: recovered childWork must settle done`)
    }

    // Rapid unarchive firing DURING pre-wake await (after archive, before resolveAgent settles)
    // must re-adopt cleanly instead of leaving the work paused on an already-unarchived session.
    const rapidSid = 'sess-prewake-rapid-unarch'
    const rapidAgent = makeFakeAgent(rapidSid, { status: 'idle', queueInInbox: true })
    agents.set(rapidSid, rapidAgent)
    const { work: rapidWork } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-rapid',
      sessionId: rapidSid,
      deliveryKey: 'dk-rapid',
      withUnreadFollowUp: false,
    })
    rapidAgent.inbox.nextTurn.push({
      id: 'parked-rapid',
      content: [{ type: 'text', text: 'rapid unarchive work' }],
      source: {
        kind: SOURCE_KIND,
        coordWorkId: rapidWork.workId,
        idempotencyKey: 'dk-rapid',
        coordClaimToken: rapidWork.claimToken,
        coordDeliveryKey: 'dk-rapid',
      },
    })
    const rapidGate = makeGate()
    resolveGates.set(rapidSid, rapidGate)
    const rapidPromise = rt.adoptActiveDelivery(rapidWork, rapidSid, { status: 'queued', consumed: false })
    await rapidGate.entered
    ctx.emit('workspace/session-archived', { sessionId: rapidSid })
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: rapidSid })
    rapidGate.resolve()
    await rapidPromise
    await waitUntil(() => rapidAgent.followups.length === 1)
    assert.equal(rapidAgent.followups.length, 1, 'rapid unarchive during pre-wake await must re-adopt and wake the unarchived agent')
    assert.equal(rt.coordDb.getWork(rapidWork.workId).status, 'running')
    assert.equal(rt.hasActiveWorkClaim(rapidWork.workId), true)
  })

  it('P1 pre-wake symmetric guard: preserves live claim and deferred release when live agent is genuinely running during adoptActiveDeliveryInner', async () => {
    const resolveGates = new Map()
    const makeGate = () => {
      let resolve
      let reject
      let enteredResolve
      const entered = new Promise(r => { enteredResolve = r })
      const promise = new Promise((res, rej) => {
        resolve = res
        reject = rej
      })
      return { entered, enter() { enteredResolve(); return promise }, resolve, reject }
    }

    const agentCreatedLive = makeFakeAgent('sess-prewake-live-created', { status: 'idle', queueInInbox: true })
    const agentReusedLive = makeFakeAgent('sess-prewake-live-reused', { status: 'running' })
    const agentRtLiveTurn = makeFakeAgent('sess-prewake-live-rtturn', { status: 'idle', queueInInbox: true })
    const agents = new Map([
      ['sess-prewake-live-created', agentCreatedLive],
      ['sess-prewake-live-reused', agentReusedLive],
      ['sess-prewake-live-rtturn', agentRtLiveTurn],
    ])

    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async resolveAgent(sid) {
          const gate = resolveGates.get(sid)
          if (gate) {
            resolveGates.delete(sid)
            await gate.enter()
          }
          return agents.get(sid)
        },
      },
    })

    // 1. createdClaim === true, idle agent transitions to genuinely `running` while awaiting resolveAgent,
    //    and permanent release fires: claim & deferredReleaseSessions must stay intact until turn/ended.
    const { work: wCreated } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-live-created',
      sessionId: 'sess-prewake-live-created',
      deliveryKey: 'dk-live-created',
      withUnreadFollowUp: false,
    })
    agentCreatedLive.inbox.nextTurn.push({
      id: 'parked-live-created',
      content: [{ type: 'text', text: 'starts running mid-await' }],
      source: {
        kind: SOURCE_KIND,
        coordWorkId: wCreated.workId,
        idempotencyKey: 'dk-live-created',
        coordClaimToken: wCreated.claimToken,
        coordDeliveryKey: 'dk-live-created',
      },
    })
    const gateCreated = makeGate()
    resolveGates.set('sess-prewake-live-created', gateCreated)
    const pCreated = rt.adoptActiveDelivery(wCreated, 'sess-prewake-live-created', { status: 'queued', consumed: false })
    await gateCreated.entered

    // Live turn starts executing before permanent release fires.
    agentCreatedLive.status = 'running'
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-prewake-live-created', turn: 5 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-prewake-live-created',
      turn: 5,
      source: { idempotencyKey: 'dk-live-created' },
    })
    ctx.emit('workspace/session-archived', { sessionId: 'sess-prewake-live-created' })
    gateCreated.resolve()
    const resCreated = await pCreated
    assert.equal(resCreated.adopted, false)
    assert.equal(rt.coordDb.getWork(wCreated.workId).status, 'running', 'genuinely running work must NOT be paused by pre-wake release')
    assert.equal(rt.hasActiveSessionClaim('sess-prewake-live-created'), true, 'live running claim must be preserved')
    assert.equal(rt.hasActiveWorkClaim(wCreated.workId), true)

    // Turn completion settles work cleanly and finalizes deferred release maps.
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-prewake-live-created',
      turn: 5,
      reasonKind: 'completed',
      text: 'live turn finished',
    })
    assert.equal(rt.coordDb.getWork(wCreated.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-prewake-live-created'), false)
    assert.equal(rt.hasActiveWorkClaim(wCreated.workId), false)

    // 2. Reused occupying claim on an already-running Agent with normal resolve after permanent release:
    //    claim & cancel authority must stay intact until abortWorkExecution.
    const { work: wReused } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-live-reused',
      sessionId: 'sess-prewake-live-reused',
      deliveryKey: 'dk-live-reused',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wReused, 'sess-prewake-live-reused', { status: 'running', consumed: true, turn: 6 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-prewake-live-reused', turn: 6 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-prewake-live-reused',
      turn: 6,
      source: { idempotencyKey: 'dk-live-reused' },
    })
    const gateReused = makeGate()
    resolveGates.set('sess-prewake-live-reused', gateReused)
    const pReused = rt.adoptActiveDelivery(rt.coordDb.getWork(wReused.workId), 'sess-prewake-live-reused', { status: 'queued', consumed: false })
    await gateReused.entered
    ctx.emit('workspace/session-archived', { sessionId: 'sess-prewake-live-reused' })
    gateReused.resolve()
    const resReused = await pReused
    assert.equal(resReused.adopted, false)
    assert.equal(rt.coordDb.getWork(wReused.workId).status, 'running', 'running occupying work must stay running')
    assert.equal(rt.hasActiveSessionClaim('sess-prewake-live-reused'), true)
    assert.equal(rt.hasActiveWorkClaim(wReused.workId), true)

    await rt.abortWorkExecution(wReused.workId, { reason: 'cancel retained running turn' })
    assert.equal(agentReusedLive.cancelled.length, 1, 'abortWorkExecution must retain cancel authority on live running turn')
    assert.equal(rt.coordDb.getWork(wReused.workId).status, 'stopped')
    assert.equal(rt.hasActiveSessionClaim('sess-prewake-live-reused'), false)
    assert.equal(rt.hasActiveWorkClaim(wReused.workId), false)

    // 3. Live turn indicated via rt.live.get(sid).turn !== undefined (even while agent.status is still 'idle'):
    //    isSessionTurnLive must protect the live turn until turn/ended.
    const { work: wRtTurn } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-live-rtturn',
      sessionId: 'sess-prewake-live-rtturn',
      deliveryKey: 'dk-live-rtturn',
      withUnreadFollowUp: false,
    })
    agentRtLiveTurn.inbox.nextTurn.push({
      id: 'parked-live-rtturn',
      content: [{ type: 'text', text: 'rt.live turn active' }],
      source: {
        kind: SOURCE_KIND,
        coordWorkId: wRtTurn.workId,
        idempotencyKey: 'dk-live-rtturn',
        coordClaimToken: wRtTurn.claimToken,
        coordDeliveryKey: 'dk-live-rtturn',
      },
    })
    const gateRtTurn = makeGate()
    resolveGates.set('sess-prewake-live-rtturn', gateRtTurn)
    const pRtTurn = rt.adoptActiveDelivery(wRtTurn, 'sess-prewake-live-rtturn', { status: 'queued', consumed: false })
    await gateRtTurn.entered
    rt.live = new Map([['sess-prewake-live-rtturn', { turn: 4 }]])
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-prewake-live-rtturn', turn: 4 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-prewake-live-rtturn',
      turn: 4,
      source: { idempotencyKey: 'dk-live-rtturn' },
    })
    ctx.emit('workspace/session-archived', { sessionId: 'sess-prewake-live-rtturn' })
    gateRtTurn.resolve()
    await pRtTurn
    assert.equal(rt.coordDb.getWork(wRtTurn.workId).status, 'running', 'active rt.live turn must protect work from pre-wake pause')
    assert.equal(rt.hasActiveSessionClaim('sess-prewake-live-rtturn'), true)
    assert.equal(rt.hasActiveWorkClaim(wRtTurn.workId), true)

    rt.live = undefined
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-prewake-live-rtturn',
      turn: 4,
      reasonKind: 'completed',
      text: 'rt.live turn done',
    })
    assert.equal(rt.coordDb.getWork(wRtTurn.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-prewake-live-rtturn'), false)
    assert.equal(rt.hasActiveWorkClaim(wRtTurn.workId), false)
  })

  it('Slot A P1 #1: pre-wake queued adoption does not mistake an unrelated running user turn for its own live turn or strand evicted held adoptions', async () => {
    const capGates = new Map()
    const agents = new Map()
    const makeGate = () => {
      let resolve
      let enteredResolve
      const entered = new Promise(r => { enteredResolve = r })
      const promise = new Promise(r => { resolve = r })
      return { entered, enter() { enteredResolve(); return promise }, resolve }
    }

    const agentUserTurn = makeFakeAgent('sess-unrel-user', { status: 'running', queueInInbox: true })
    const agentDirectAndPrewake = makeFakeAgent('sess-unrel-direct', { status: 'running', queueInInbox: true })
    agents.set('sess-unrel-user', agentUserTurn)
    agents.set('sess-unrel-direct', agentDirectAndPrewake)

    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async ensureCapabilities(sid) {
          const gate = capGates.get(sid)
          if (gate) {
            capGates.delete(sid)
            await gate.enter()
          }
        },
      },
    })
    ctx.sessionController.deliveryStatus = async ({ sessionId, idempotencyKey }) => {
      const ag = agents.get(sessionId)
      const inInbox = ag && [...ag.inbox.nextStep, ...ag.inbox.nextTurn].some(m => m?.source?.idempotencyKey === idempotencyKey)
      return inInbox ? { status: 'queued', consumed: false } : { status: 'not_found', consumed: false }
    }

    // Scenario 1: Unrelated running user turn + parked queued adoption + held adoption waiting on S.
    // Permanent release while awaiting ensureCapabilities must NOT retain the unwoken pre-wake claim
    // and must NOT wedge deferredReleaseSessions or strand evicted held adoptions.
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-unrel-user', turn: 1 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-unrel-user',
      turn: 1,
      source: { kind: 'user' },
    })

    const { work: wPre } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-unrel-pre',
      sessionId: 'sess-unrel-user',
      deliveryKey: 'dk-unrel-pre',
      withUnreadFollowUp: false,
    })
    agentUserTurn.inbox.nextTurn.push({
      id: 'parked-unrel-pre',
      content: [{ type: 'text', text: 'parked pre-wake' }],
      source: {
        kind: SOURCE_KIND,
        coordWorkId: wPre.workId,
        idempotencyKey: 'dk-unrel-pre',
        coordClaimToken: wPre.claimToken,
        coordDeliveryKey: 'dk-unrel-pre',
      },
    })
    const { work: wHeld } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-unrel-held',
      sessionId: 'sess-unrel-user',
      deliveryKey: 'dk-unrel-held',
      withUnreadFollowUp: false,
    })
    agentUserTurn.inbox.nextTurn.push({
      id: 'parked-unrel-held',
      content: [{ type: 'text', text: 'parked held' }],
      source: {
        kind: SOURCE_KIND,
        coordWorkId: wHeld.workId,
        idempotencyKey: 'dk-unrel-held',
        coordClaimToken: wHeld.claimToken,
        coordDeliveryKey: 'dk-unrel-held',
      },
    })

    // First populate heldAdoptions with wHeld via an activation timeout retry (so activeClaims is empty
    // while heldAdoptions holds wHeld with a retry timer), matching Slot A's trigger trace verbatim.
    let failFirstResolve = true
    const origResolve = rt.resolveAgent
    rt.resolveAgent = async (sid, opts) => {
      if (sid === 'sess-unrel-user' && failFirstResolve) {
        failFirstResolve = false
        throw Object.assign(new Error('transient activation timeout'), { code: 'session/activation-timeout' })
      }
      return origResolve(sid, opts)
    }
    const heldRetryRes = await rt.adoptActiveDelivery(wHeld, 'sess-unrel-user', { status: 'queued', consumed: false })
    assert.equal(heldRetryRes.retrying, true, 'wHeld must enter heldAdoptions with backoff timer')
    assert.equal(rt.hasActiveSessionClaim('sess-unrel-user'), false)
    rt.resolveAgent = origResolve

    const gateUser = makeGate()
    capGates.set('sess-unrel-user', gateUser)
    const adoptPrePromise = rt.adoptActiveDelivery(wPre, 'sess-unrel-user', { status: 'queued', consumed: false })
    await gateUser.entered

    ctx.emit('workspace/session-archived', { sessionId: 'sess-unrel-user' })
    assert.equal(rt.hasActiveSessionClaim('sess-unrel-user'), false, 'releaseSessionState must not retain unwoken preWakeAdoption claim due to unrelated user turn')
    assert.equal(rt.hasActiveWorkClaim(wPre.workId), false)

    gateUser.resolve()
    const preRes = await adoptPrePromise
    assert.equal(preRes.adopted, false)
    assert.equal(preRes.woken, false)
    assert.equal(rt.coordDb.getWork(wPre.workId).status, 'needs_verification', 'unwoken pre-wake work must pause out of running even when unrelated user turn is running')
    assert.equal(rt.coordDb.getWork(wPre.workId).pauseReason, 'session_released_while_held')

    // End the unrelated user turn; zero leaks remain and evicted wHeld MUST reconcile out of running!
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-unrel-user',
      turn: 1,
      reasonKind: 'completed',
      isUserTurn: true,
      hadUserMessage: true,
      text: 'unrelated user answer',
    })
    await settle(40)
    assert.equal(rt.hasActiveSessionClaim('sess-unrel-user'), false)
    assert.equal(rt.hasActiveWorkClaim(wPre.workId), false)
    assert.equal(rt.coordDb.getWork(wHeld.workId).status, 'needs_verification', 'evicted held adoption wHeld must be reconciled instead of stranded in deferredEvictedHeldAdoptions')
    assert.equal(rt.coordDb.getWork(wHeld.workId).pauseReason, 'session_released_while_held')

    // Scenario 2: Reused occupying claim on a session with an unrelated running user turn + evicted held adoption.
    // Archive during ensureCapabilities -> handlePreWakeSessionRelease must release the reused claim because
    // THIS work has no open turn delivery evidence, allowing deferred release & evicted held reconciliation to complete.
    const { work: wDirect } = rt.coordDb.createWork({
      botId: 'b-unrel-dir',
      kind: 'room_work',
      sessionId: 'sess-unrel-direct',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wDirect.workId,
      idempotencyKey: 'dk-unrel-dir-2',
      sessionId: 'sess-unrel-direct',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-unrel-direct', turn: 2 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-unrel-direct',
      turn: 2,
      source: { idempotencyKey: 'dk-unrel-dir-2' },
    })

    const { work: wPre2 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-unrel-pre2',
      sessionId: 'sess-unrel-direct',
      deliveryKey: 'dk-unrel-pre2',
      withUnreadFollowUp: false,
    })
    const { work: wHeld2 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-unrel-held2',
      sessionId: 'sess-unrel-direct',
      deliveryKey: 'dk-unrel-held2',
      withUnreadFollowUp: false,
    })
    agentDirectAndPrewake.inbox.nextTurn.push({
      id: 'parked-unrel-held2',
      content: [{ type: 'text', text: 'held behind direct turn' }],
      source: {
        kind: SOURCE_KIND,
        coordWorkId: wHeld2.workId,
        idempotencyKey: 'dk-unrel-held2',
        coordClaimToken: wHeld2.claimToken,
        coordDeliveryKey: 'dk-unrel-held2',
      },
    })
    // First give wPre2 a non-preWake claim so wHeld2 parks in heldAdoptions, then trigger queued re-adopt on wPre2.
    assert.equal((await rt.adoptActiveDelivery(wPre2, 'sess-unrel-direct', { status: 'running', consumed: false })).adopted, true)
    assert.equal((await rt.adoptActiveDelivery(wHeld2, 'sess-unrel-direct', { status: 'queued', consumed: false })).held, true)

    const gateDirect = makeGate()
    capGates.set('sess-unrel-direct', gateDirect)
    const adoptPre2 = rt.adoptActiveDelivery(rt.coordDb.getWork(wPre2.workId), 'sess-unrel-direct', { status: 'queued', consumed: false })
    await gateDirect.entered

    ctx.emit('workspace/session-archived', { sessionId: 'sess-unrel-direct' })
    gateDirect.resolve()
    await adoptPre2

    // wPre2 does NOT own live turn 2 (wDirect owns it), so wPre2's claim must be released and wPre2 paused,
    // while wDirect's open direct turnDeliveryEvidence remains protected until turn 2 ends!
    assert.equal(rt.hasActiveSessionClaim('sess-unrel-direct'), false, 'reused pre-wake claim without live turn evidence must release')
    assert.equal(rt.hasActiveWorkClaim(wPre2.workId), false)
    assert.equal(rt.coordDb.getWork(wPre2.workId).status, 'needs_verification')

    // Ending wDirect's turn 2 must now finalize deferredReleaseSessions AND reconcile evicted wHeld2!
    agentDirectAndPrewake.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-unrel-direct', turn: 2, reasonKind: 'completed' })
    await settle(40)

    assert.equal(rt.coordDb.getWork(wHeld2.workId).status, 'needs_verification', 'evicted held adoption must reconcile cleanly once live turn ends')
    assert.equal(rt.coordDb.getWork(wHeld2.workId).pauseReason, 'session_released_while_held')
  })

  it('Slot A P1 #2: pruneStaleActiveClaim preserves open direct-turn evidence on a live Agent during deferred release', async () => {
    const agent = makeFakeAgent('sess-prune-direct', { status: 'running' })
    const agents = new Map([['sess-prune-direct', agent]])
    const { ctx, rt } = makeHarness({ agents })

    // Direct/group-dispatch turn T with open turnDeliveryEvidence K2 on live running Agent.
    const { work: wDirect } = rt.coordDb.createWork({
      botId: 'b-prune-direct',
      kind: 'room_work',
      sessionId: 'sess-prune-direct',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wDirect.workId,
      idempotencyKey: 'dk-prune-direct-k2',
      sessionId: 'sess-prune-direct',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-prune-direct', turn: 7 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-prune-direct',
      turn: 7,
      source: { idempotencyKey: 'dk-prune-direct-k2' },
    })

    // Separate activeClaims entry C1 for work W1 on the same session.
    const { work: w1 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-prune-w1',
      sessionId: 'sess-prune-direct',
      deliveryKey: 'dk-prune-w1',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(w1, 'sess-prune-direct', { status: 'running', consumed: false })).adopted, true)
    assert.equal(rt.hasActiveSessionClaim('sess-prune-direct'), true)

    // Permanently release session -> enters deferredReleaseSessions.
    ctx.emit('workspace/session-archived', { sessionId: 'sess-prune-direct' })

    // W1 becomes terminal externally (outside stoppingWorkIds) while direct turn T is still running.
    rt.coordDb.settleWork({ workId: w1.workId, outcome: 'done', force: true, summary: 'w1 done externally' })

    // Trigger pruneStaleActiveClaim(S) with turnEnded: false (via hasActiveSessionClaim and reconcileScheduler/collectBusySessions).
    assert.equal(rt.hasActiveSessionClaim('sess-prune-direct'), false, 'terminal W1 claim must be pruned')
    assert.equal(rt.hasActiveWorkClaim(w1.workId), false)
    rt.reconcileScheduler({ reason: 'test_prune_stale_direct_evidence', kick: false })

    // Open direct turnDeliveryEvidence K2 on live Agent MUST still authorize abortWorkExecution!
    await rt.abortWorkExecution(wDirect.workId, { reason: 'cancel live direct turn after W1 pruned' })
    assert.equal(agent.cancelled.length, 1, 'pruneStaleActiveClaim must not wipe open direct turnDeliveryEvidence on a live running Agent')
    assert.equal(rt.coordDb.getWork(wDirect.workId).status, 'stopped')
  })

  it('Devin Review: archiving during queued recovery never pauses a work whose completed answer is staging in finalizeDone', async () => {
    const capGates = new Map()
    const agents = new Map()
    const makeGate = () => {
      let resolve
      let enteredResolve
      const entered = new Promise(r => { enteredResolve = r })
      const promise = new Promise(r => { resolve = r })
      return { entered, enter() { enteredResolve(); return promise }, resolve }
    }

    const agentChild = makeFakeAgent('sess-stage-child', { status: 'running', queueInInbox: true })
    const agentParent = makeFakeAgent('sess-stage-parent', { status: 'idle', queueInInbox: true })
    agents.set('sess-stage-child', agentChild)
    agents.set('sess-stage-parent', agentParent)

    let releaseStage
    let stageEnteredResolve
    const stageEntered = new Promise(r => { stageEnteredResolve = r })
    let committedResultText = null
    let discardedCount = 0

    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async ensureCapabilities(sid) {
          const gate = capGates.get(sid)
          if (gate) {
            capGates.delete(sid)
            await gate.enter()
          }
        },
        keepResultAsync(_workId, text, { onStaged } = {}) {
          onStaged?.(1)
          stageEnteredResolve()
          return new Promise(resolve => {
            releaseStage = () => resolve('results/staged-child.txt')
          })
        },
        ensureStagedResultFile(_workId, ref) {
          return { ref, gen: 1 }
        },
        commitStagedResultFile(_workId, _ref, text) {
          committedResultText = text
        },
        discardStagedResultFile() {
          discardedCount += 1
        },
      },
    })

    const { work: parent } = rt.coordDb.createWork({
      botId: 'b-stage-parent',
      kind: 'task',
      sessionId: 'sess-stage-parent',
      logicalAddress: 'task:stage-parent',
      status: 'waiting',
    })
    const { work: childCreated } = rt.coordDb.createWork({
      botId: 'b-stage-child',
      kind: 'task',
      sessionId: 'sess-stage-child',
      logicalAddress: 'task:stage-child',
      parentWorkId: parent.workId,
      priority: 'interactive',
    })
    rt.coordDb.createCall({
      callId: 'call-stage-child',
      parentWorkId: parent.workId,
      childWorkId: childCreated.workId,
      callerBotId: parent.botId,
      calleeBotId: childCreated.botId,
      returnAddress: parent.logicalAddress,
    })
    rt.coordDb.receiveMessage({
      workId: childCreated.workId,
      kind: 'request',
      bodyPreview: 'produce long report',
      payload: { text: 'produce long report' },
      wake: true,
    })
    const claim = rt.coordDb.claimReady({ workId: childCreated.workId })
    rt.coordDb.beginDeliveryAttempt({
      workId: childCreated.workId,
      claimToken: claim.claimToken,
      idempotencyKey: 'dk-stage-child',
      sessionId: 'sess-stage-child',
    })
    const childRunning = rt.coordDb.getWork(childCreated.workId)

    // Adopt the live turn so activeClaims owns turn 3.
    assert.equal((await rt.adoptActiveDelivery(childRunning, 'sess-stage-child', { status: 'running', consumed: true, turn: 3 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-stage-child', turn: 3 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-stage-child',
      turn: 3,
      source: { idempotencyKey: 'dk-stage-child' },
    })

    // Start a concurrent queued recovery on the same work awaiting ensureCapabilities.
    const capGate = makeGate()
    capGates.set('sess-stage-child', capGate)
    const adoptPromise = rt.adoptActiveDelivery(rt.coordDb.getWork(childCreated.workId), 'sess-stage-child', { status: 'queued', consumed: false })
    await capGate.entered

    // Turn 3 finishes with a long answer -> enters pendingAttachWorks while staging the result file.
    const longAnswer = 'A'.repeat(2500)
    agentChild.status = 'idle'
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-stage-child',
      turn: 3,
      reasonKind: 'completed',
      text: longAnswer,
    })
    await stageEntered
    assert.equal(rt.isPendingAttachWork(childCreated.workId), true)
    assert.equal(rt.coordDb.getWork(childCreated.workId).status, 'running')

    // Archive interrupts queued recovery while the completed answer is still staging.
    ctx.emit('workspace/session-archived', { sessionId: 'sess-stage-child' })
    capGate.resolve()
    const adoptRes = await adoptPromise
    assert.equal(adoptRes.adopted, false)
    assert.equal(adoptRes.paused, undefined, 'handlePreWakeSessionRelease must NOT pause a work staging in finalizeDone')
    assert.equal(rt.coordDb.getWork(childCreated.workId).status, 'running', 'claim must stay intact for finalizeDone')

    // Another queued adopt attempt while still staging must also bail out cleanly.
    const secondAdopt = await rt.adoptActiveDelivery(rt.coordDb.getWork(childCreated.workId), 'sess-stage-child', { status: 'queued', consumed: false })
    assert.equal(secondAdopt.adopted, false)
    assert.equal(secondAdopt.reconciled?.action, 'stale_snapshot')

    // Complete staging -> finalizeDone settles done, commits staged file, and wakes parent with the completed answer!
    const settledEvents = []
    rt.onWorkSettled?.(ev => settledEvents.push(ev))
    releaseStage()
    await settle(40)

    assert.equal(rt.coordDb.getWork(childCreated.workId).status, 'done', 'finalizeDone must settle completed answer after archive')
    assert.equal(committedResultText, longAnswer)
    assert.equal(discardedCount, 0, 'staged result file must not be discarded')
    assert.equal(settledEvents.some(ev => ev.work?.workId === childCreated.workId && ev.outcome === 'done'), true)
    assert.equal(agentParent.followups.length, 1, 'waiting parent must receive completed task result')
  })

  it('Margo #1 & #2: unrelated turn/ended preserves own open turn evidence on deferred release, and unarchive recovers rolled-session works keyed by pauseDetail.sessionId', async () => {
    // Part A (Margo line 542): Turn 6 has open turnDeliveryEvidence for active work W;
    // archive -> stale Turn 5 turn/ended (no hadUserMessage, empty inbox) must NOT wipe Turn 6 evidence or cancel authority.
    const agentOwn = makeFakeAgent('sess-margo-own', { status: 'running' })
    const agentOldA1 = makeFakeAgent('sess-margo-replace', { status: 'running' })
    const agentNewA2 = makeFakeAgent('sess-margo-replace', { status: 'running' })
    const agentRolledN = makeFakeAgent('sess-rolled-N', { status: 'idle', queueInInbox: true })
    const agents = new Map([
      ['sess-margo-own', agentOwn],
      ['sess-margo-replace', agentOldA1],
      ['sess-rolled-N', agentRolledN],
    ])
    const archivedSessionIds = new Set()
    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        resolveLogicalSession(addr) {
          if (addr === 'chat:bot-rolled') return 'sess-rolled-N'
          return undefined
        },
      },
    })
    ctx.workspaceRegistry = { archivedSessionIds }
    ctx.sessionController.deliveryStatus = async ({ sessionId, idempotencyKey }) => {
      const ag = agents.get(sessionId)
      const inInbox = ag && [...ag.inbox.nextStep, ...ag.inbox.nextTurn].some(m => m?.source?.idempotencyKey === idempotencyKey)
      return inInbox ? { status: 'queued', consumed: false } : { status: 'not_found', consumed: false }
    }

    const { work: wOwn } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-margo-own',
      sessionId: 'sess-margo-own',
      deliveryKey: 'dk-margo-own-6',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wOwn, 'sess-margo-own', { status: 'running', consumed: true, turn: 6 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-margo-own', turn: 6 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-margo-own',
      turn: 6,
      source: { idempotencyKey: 'dk-margo-own-6' },
    })
    ctx.emit('workspace/session-archived', { sessionId: 'sess-margo-own' })

    // Unrelated stale Turn 5 end with no hadUserMessage and empty inbox:
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-margo-own',
      turn: 5,
      reasonKind: 'completed',
      hadUserMessage: false,
    })
    assert.equal(rt.hasActiveSessionClaim('sess-margo-own'), true, 'unrelated Turn 5 end must not drop activeClaim while Turn 6 evidence is open')
    // Also verify direct movePartDeliveryClaim / claim release never ignores open Turn 6 evidence on a running Agent.
    const movedMsg = {
      id: 'moved-own-6',
      source: {
        kind: SOURCE_KIND,
        coordWorkId: wOwn.workId,
        idempotencyKey: 'dk-margo-own-6',
        coordClaimToken: wOwn.claimToken,
        coordDeliveryKey: 'dk-margo-own-6',
      },
    }
    const restoreMove = rt.movePartDeliveryClaim(movedMsg, 'sess-margo-own-target')
    await Promise.resolve()
    restoreMove?.()
    await rt.abortWorkExecution(wOwn.workId, { reason: 'cancel Turn 6 after stale Turn 5 end' })
    assert.equal(agentOwn.cancelled.length, 1, 'abortWorkExecution must retain cancel authority for Turn 6')
    assert.equal(rt.coordDb.getWork(wOwn.workId).status, 'stopped')

    // Part A2: Delayed agent/disposed from replaced Agent A1 must not wipe replacement Agent A2's live turn evidence.
    const { work: wRep } = rt.coordDb.createWork({
      botId: 'b-margo-rep',
      kind: 'room_work',
      sessionId: 'sess-margo-replace',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wRep.workId,
      idempotencyKey: 'dk-margo-rep-6',
      sessionId: 'sess-margo-replace',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-margo-replace', turn: 6 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-margo-replace',
      turn: 6,
      source: { idempotencyKey: 'dk-margo-rep-6' },
    })
    ctx.emit('workspace/session-archived', { sessionId: 'sess-margo-replace' })
    // Replacement agent A2 is registered before stale A1 fires agent/disposed.
    agents.set('sess-margo-replace', agentNewA2)
    ctx.emit('agent/disposed', { agent: agentOldA1 })
    await rt.abortWorkExecution(wRep.workId, { reason: 'cancel replacement A2' })
    assert.equal(agentNewA2.cancelled.length, 1, 'stale A1 agent/disposed must not wipe replacement A2 turnDeliveryEvidence')

    // Part B (Margo line 1932): Work rolled from session O -> N (work.sessionId === 'sess-old-O',
    // logicalAddress resolves to 'sess-rolled-N'). Archiving N pauses work with pauseDetail.sessionId === 'sess-rolled-N';
    // unarchiving N must discover and recover it even though works.session_id is still 'sess-old-O'!
    const { work: wRolled } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-rolled',
      sessionId: 'sess-old-O',
      logicalAddress: 'chat:bot-rolled',
      deliveryKey: 'dk-rolled-N',
      withUnreadFollowUp: false,
    })
    agentRolledN.inbox.nextTurn.push({
      id: 'parked-rolled-N',
      content: [{ type: 'text', text: 'parked on rolled session N' }],
      source: {
        kind: SOURCE_KIND,
        coordWorkId: wRolled.workId,
        idempotencyKey: 'dk-rolled-N',
        coordClaimToken: wRolled.claimToken,
        coordDeliveryKey: 'dk-rolled-N',
      },
    })
    archivedSessionIds.add('sess-rolled-N')
    const recPaused = await rt.recoverStrandedRunningWorkAsync(wRolled.workId, { reason: 'periodic_reconcile', kick: true })
    assert.equal(recPaused.paused, true)
    const pausedRolled = rt.coordDb.getWork(wRolled.workId)
    assert.equal(pausedRolled.status, 'needs_verification')
    assert.equal(pausedRolled.pauseReason, 'session_released_while_held')
    assert.equal(pausedRolled.sessionId, 'sess-old-O', 'work row still carries old session_id O')
    assert.equal(pausedRolled.pauseDetail?.sessionId, 'sess-rolled-N', 'pauseDetail carries rolled session N')

    // Unarchive N -> recoverSessionAfterUnarchive must discover wRolled via pauseDetail.sessionId,
    // remove the stale parked copy on N, resume, rebind to N, and dispatch once with zero duplicates!
    archivedSessionIds.delete('sess-rolled-N')
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-rolled-N' })
    const deadline = Date.now() + 1000
    while (agentRolledN.followups.length < 1 && Date.now() < deadline) {
      await settle(10)
    }

    assert.equal(agentRolledN.followups.length, 1, 'unarchiving rolled session N must recover work paused via pauseDetail.sessionId')
    assert.equal(agentRolledN.inbox.nextTurn.length, 1, 'stale parked copy on N must be removed before redispatch')
    const rebound = rt.coordDb.getWork(wRolled.workId)
    assert.equal(rebound.status, 'running')
    assert.equal(rebound.sessionId, 'sess-rolled-N')
    const sentSrc = agentRolledN.followups[0].msg.source
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-rolled-N', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-rolled-N', turn: 1, source: sentSrc })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-rolled-N', turn: 1, reasonKind: 'completed', text: 'rolled recovered' })
    assert.equal(rt.coordDb.getWork(wRolled.workId).status, 'done')
  })

  it('Slot A P2: notifyTurnLifecycle defers clearing recentFallbackYieldTurns to a guarded microtask so same-tick turn/end observers see wasFallbackYielded', async () => {
    const agentRoom = makeFakeAgent('sess-yield-obs', { status: 'running' })
    const agentOverlap = makeFakeAgent('sess-yield-overlap', { status: 'running' })
    const agents = new Map([
      ['sess-yield-obs', agentRoom],
      ['sess-yield-overlap', agentOverlap],
    ])
    const { ctx, rt } = makeHarness({ agents })

    // Scenario 1: Room-work style observer registered AFTER turns.js (notifyTurnLifecycle) on the same session/event tick.
    const { work: wRoom } = rt.coordDb.createWork({
      botId: 'b-yield-room',
      kind: 'room_work',
      sessionId: 'sess-yield-obs',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wRoom.workId,
      idempotencyKey: 'dk-yield-room-4',
      sessionId: 'sess-yield-obs',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-yield-obs', turn: 4 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-yield-obs',
      turn: 4,
      source: { idempotencyKey: 'dk-yield-room-4' },
    })
    rt.yieldToolTurn({ sessionId: 'sess-yield-obs' }, 'waiting_secret')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-yield-obs' })

    const observedInListener = []
    ctx.on('test/turn-end', (ev) => {
      rt.notifyTurnLifecycle({
        type: 'turn/ended',
        sessionId: ev.sessionId,
        turn: ev.turn,
        reasonKind: 'completed',
      })
    })
    ctx.on('test/turn-end', (ev) => {
      observedInListener.push({
        matchedTurn: rt.wasFallbackYielded(ev.sessionId, ev.turn),
        otherTurn: rt.wasFallbackYielded(ev.sessionId, ev.turn + 1),
      })
    })

    agentRoom.status = 'idle'
    ctx.emit('test/turn-end', { sessionId: 'sess-yield-obs', turn: 4 })

    assert.deepEqual(observedInListener, [{ matchedTurn: true, otherTurn: false }], 'same-tick downstream turn/end listener must observe wasFallbackYielded(S, 4) === true')
    // Same-tick stale seeding for Turn 4 must also be blocked while latestObservedTurn tombstone is kept for the tick.
    const sameTickLive = { turn: -1 }
    rt.live = new Map([['sess-yield-obs', sameTickLive]])
    rt.seedAdoptedLiveTurnEvidence('sess-yield-obs', 'dk-late-d2', { status: 'running', consumed: true, turn: 4 })
    assert.equal(sameTickLive.turn, -1, 'latestObservedTurn active:false tombstone must survive the synchronous turn/end tick')
    rt.live = undefined

    // After microtask drain, both recentFallbackYieldTurns and latestObservedTurn are cleaned up with zero leaks.
    await Promise.resolve()
    assert.equal(rt.wasFallbackYielded('sess-yield-obs', 4), false, 'microtask must clear recentFallbackYieldTurns after same-tick observers finish')
    const afterDrainLive = { turn: -1 }
    rt.live = new Map([['sess-yield-obs', afterDrainLive]])
    rt.seedAdoptedLiveTurnEvidence('sess-yield-obs', 'dk-after-drain', { status: 'running', consumed: true, turn: 2 })
    assert.equal(afterDrainLive.turn, 2, 'microtask must clear latestObservedTurn tombstone after same-tick observers finish')
    rt.live = undefined

    // Scenario 2: A newer Turn 5 starts synchronously before Turn 4's deferred cleanup microtask runs.
    // Turn 4's microtask must NOT delete Turn 5's recentFallbackYieldTurns or latestObservedTurn!
    const { work: wOverlap } = rt.coordDb.createWork({
      botId: 'b-yield-overlap',
      kind: 'room_work',
      sessionId: 'sess-yield-overlap',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wOverlap.workId,
      idempotencyKey: 'dk-yield-overlap-4',
      sessionId: 'sess-yield-overlap',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-yield-overlap', turn: 4 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-yield-overlap',
      turn: 4,
      source: { idempotencyKey: 'dk-yield-overlap-4' },
    })
    rt.yieldToolTurn({ sessionId: 'sess-yield-overlap' }, 'waiting_secret')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-yield-overlap' })

    // Turn 4 ends (schedules deferred microtask for turn 4), then synchronously Turn 5 starts, yields, and ends!
    agentOverlap.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-yield-overlap', turn: 4, reasonKind: 'completed' })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-yield-overlap', turn: 5 })
    rt.yieldToolTurn({ sessionId: 'sess-yield-overlap' }, 'waiting_secret')
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-yield-overlap', turn: 5, reasonKind: 'completed' })

    await Promise.resolve()
    // Turn 5 was NOT on a deferred-release session (Turn 4 already deleted deferredReleaseSessions),
    // so Turn 4's stale microtask must NOT have wiped Turn 5's recentFallbackYieldTurns!
    assert.equal(rt.wasFallbackYielded('sess-yield-overlap', 5), true, 'Turn 4 microtask must not clear newer Turn 5 recentFallbackYieldTurns')
  })

  it('Slot A P1 #1: scheduleReleasedHeldAdoptionReconciliation skips works migrated by sessionId or logicalAddress before D2 and inside both transactions', async () => {
    const makeGate = () => {
      let resolve
      let enteredResolve
      const entered = new Promise(r => { enteredResolve = r })
      const promise = new Promise(r => { resolve = r })
      return { entered, enter() { enteredResolve(); return promise }, resolve }
    }

    const agentOld = makeFakeAgent('sess-mig-old', { status: 'running' })
    const agentNew = makeFakeAgent('sess-mig-new', { status: 'idle', queueInInbox: true })
    const agents = new Map([
      ['sess-mig-old', agentOld],
      ['sess-mig-new', agentNew],
    ])
    const logicalMap = new Map([
      ['chat:bot-mig-pause', 'sess-mig-old'],
      ['chat:bot-mig-stay', 'sess-mig-old'],
    ])
    const d2Gates = new Map()
    const d2Calls = []

    const { rt } = makeHarness({
      agents,
      overrides: {
        resolveLogicalSession: addr => logicalMap.get(addr),
      },
    })
    rt.ctx.sessionController.deliveryStatus = async ({ sessionId, idempotencyKey }) => {
      d2Calls.push({ sessionId, idempotencyKey })
      const gate = d2Gates.get(idempotencyKey)
      if (gate) {
        d2Gates.delete(idempotencyKey)
        return gate.enter()
      }
      return { status: 'queued', consumed: false }
    }

    // Active work occupying sess-mig-old so subsequent queued adoptions park in heldAdoptions.
    const { work: wActive } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-mig-active',
      sessionId: 'sess-mig-old',
      deliveryKey: 'dk-mig-active',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wActive, 'sess-mig-old', { status: 'running', consumed: true, turn: 1 })).adopted, true)

    // W1: no logicalAddress, rebounds to sess-mig-new BEFORE releaseSession -> must skip BEFORE D2 query.
    const { work: wPreRebound } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-mig-pre',
      sessionId: 'sess-mig-old',
      deliveryKey: 'dk-mig-pre',
      withUnreadFollowUp: false,
    })
    // W2: no logicalAddress, rebounds to sess-mig-new WHILE D2 awaits not_found -> must skip reconcileDeliveryStatus tx.
    const { work: wMidReconcile } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-mig-mid-rec',
      sessionId: 'sess-mig-old',
      deliveryKey: 'dk-mig-mid-rec',
      withUnreadFollowUp: false,
    })
    // W3: logicalAddress flips to sess-mig-new WHILE D2 awaits queued -> must skip pauseWork tx.
    const { work: wMidPause } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-mig-mid-pause',
      sessionId: 'sess-mig-old',
      logicalAddress: 'chat:bot-mig-pause',
      deliveryKey: 'dk-mig-mid-pause',
      withUnreadFollowUp: false,
    })
    // W4: control — stays bound to sess-mig-old -> must pause cleanly to needs_verification.
    const { work: wControl } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-mig-stay',
      sessionId: 'sess-mig-old',
      logicalAddress: 'chat:bot-mig-stay',
      deliveryKey: 'dk-mig-stay',
      withUnreadFollowUp: false,
    })

    for (const w of [wPreRebound, wMidReconcile, wMidPause, wControl]) {
      const res = await rt.adoptActiveDelivery(w, 'sess-mig-old', { status: 'queued', consumed: false })
      assert.equal(res.held, true, `expected ${w.workId} to park in heldAdoptions`)
    }

    const gateMidRec = makeGate()
    const gateMidPause = makeGate()
    d2Gates.set('dk-mig-mid-rec', gateMidRec)
    d2Gates.set('dk-mig-mid-pause', gateMidPause)

    // Migrate W1 before permanent release (simulates moveSilentNotes calling rebindSession before releaseSession).
    rt.coordDb.rebindSession(wPreRebound.workId, 'sess-mig-new')

    // End active turn and release sess-mig-old -> schedules scheduleReleasedHeldAdoptionReconciliation.
    agentOld.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-mig-old', turn: 1, reasonKind: 'completed', text: 'done' })
    rt.releaseSession('sess-mig-old', { reason: 'part-switched', force: true })

    // Wait until reconciliation enters D2 for W2, then migrate W2 to sess-mig-new and return not_found.
    await gateMidRec.entered
    rt.coordDb.rebindSession(wMidReconcile.workId, 'sess-mig-new')
    gateMidRec.resolve({ status: 'not_found', consumed: false })

    // Wait until reconciliation enters D2 for W3, then switch logicalAddress to sess-mig-new and return queued.
    await gateMidPause.entered
    logicalMap.set('chat:bot-mig-pause', 'sess-mig-new')
    gateMidPause.resolve({ status: 'queued', consumed: false })

    await settle(40)

    assert.equal(d2Calls.some(c => c.idempotencyKey === 'dk-mig-pre'), false, 'already-rebound work W1 must be skipped before D2 query')

    const row1 = rt.coordDb.getWork(wPreRebound.workId)
    assert.equal(row1.status, 'running')
    assert.equal(row1.sessionId, 'sess-mig-new')
    assert.equal(row1.claimToken, wPreRebound.claimToken)
    assert.equal(row1.activeDeliveryKey, 'dk-mig-pre')

    const row2 = rt.coordDb.getWork(wMidReconcile.workId)
    assert.equal(row2.status, 'running', 'W2 rebound during D2 await must not be requeued/settled by stale sessionOld not_found')
    assert.equal(row2.sessionId, 'sess-mig-new')
    assert.equal(row2.claimToken, wMidReconcile.claimToken)
    assert.equal(row2.activeDeliveryKey, 'dk-mig-mid-rec')
    assert.equal(agentNew.followups.length, 0, 'W2 must not be double-dispatched onto sessionNew')

    const row3 = rt.coordDb.getWork(wMidPause.workId)
    assert.equal(row3.status, 'running', 'W3 whose logicalAddress migrated during D2 await must not be paused in needs_verification')
    assert.equal(row3.pauseReason, null)

    const row4 = rt.coordDb.getWork(wControl.workId)
    assert.equal(row4.status, 'needs_verification', 'non-migrated held work W4 must still pause cleanly')
    assert.equal(row4.pauseReason, 'session_released_while_held')
  })

  it('Slot A P1 #2: handlePreWakeSessionRelease guards its retry microtask with retryGuard and isSessionKnownArchived against re-archive races', async () => {
    const makeGate = () => {
      let resolve
      let enteredResolve
      const entered = new Promise(r => { enteredResolve = r })
      const promise = new Promise(r => { resolve = r })
      return { entered, enter() { enteredResolve(); return promise }, resolve }
    }

    const capGates = new Map()
    const resolveCounts = new Map()
    const archivedSessionIds = new Set()
    const agents = new Map()
    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async ensureCapabilities(sid) {
          const gate = capGates.get(sid)
          if (gate) {
            capGates.delete(sid)
            await gate.enter()
          }
        },
        async resolveAgent(sid) {
          resolveCounts.set(sid, (resolveCounts.get(sid) ?? 0) + 1)
          return agents.get(sid)
        },
      },
    })
    ctx.workspaceRegistry = { archivedSessionIds }

    const runScenario = async (sid, mode) => {
      const agent = makeFakeAgent(sid, { status: 'idle', queueInInbox: true })
      agents.set(sid, agent)
      const { work } = createStrandedRunningWork(rt.coordDb, {
        botId: `bot-${sid}`,
        sessionId: sid,
        deliveryKey: `dk-${sid}`,
        withUnreadFollowUp: false,
      })
      agent.inbox.nextTurn.push({
        id: `parked-${sid}`,
        content: [{ type: 'text', text: `parked ${sid}` }],
        source: {
          kind: SOURCE_KIND,
          coordWorkId: work.workId,
          idempotencyKey: `dk-${sid}`,
          coordClaimToken: work.claimToken,
          coordDeliveryKey: `dk-${sid}`,
        },
      })

      const gate = makeGate()
      capGates.set(sid, gate)
      const adoptPromise = rt.adoptActiveDelivery(work, sid, { status: 'queued', consumed: false })
      await gate.entered

      // Archive -> unarchive while ensureCapabilities is still awaiting.
      ctx.emit('workspace/session-archived', { sessionId: sid })
      await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
      // Drain recoverSessionAfterUnarchive microtask (skips work because isWorkDispatching(workId) is true).
      await settle(10)
      assert.equal(resolveCounts.get(sid) ?? 0, 0)

      // Capture the retry microtask queued by handlePreWakeSessionRelease before it executes.
      const captured = []
      const origQueueMicrotask = globalThis.queueMicrotask
      globalThis.queueMicrotask = (fn) => { captured.push(fn) }
      try {
        gate.resolve()
        const firstRes = await adoptPromise
        assert.equal(firstRes.adopted, false)
      } finally {
        globalThis.queueMicrotask = origQueueMicrotask
      }
      assert.equal(captured.length, 1, `${mode}: handlePreWakeSessionRelease must queue exactly one retry microtask`)

      if (mode === 'rearchived-event') {
        // Re-archive fires via releaseSessionState before the queued microtask runs (invalidates retryGuard).
        ctx.emit('workspace/session-archived', { sessionId: sid })
      } else if (mode === 'archived-registry') {
        // Archived flag set in workspaceRegistry before workspace/session-archived fires (caught by isSessionKnownArchived).
        archivedSessionIds.add(sid)
      }

      for (const fn of captured) fn()
      await settle(25)
      return { work, agent }
    }

    // 1. Re-archived via workspace/session-archived before retry microtask executes -> must NOT hydrate or wake.
    const r1 = await runScenario('sess-prewake-rearch-ev', 'rearchived-event')
    assert.equal(resolveCounts.get('sess-prewake-rearch-ev') ?? 0, 0, 're-archived session must not be hydrated by stale pre-wake retry microtask')
    assert.equal(r1.agent.followups.length, 0, 're-archived session must not be woken')
    assert.equal(rt.hasActiveWorkClaim(r1.work.workId), false)

    // 2. Marked archived in workspaceRegistry before retry microtask executes -> must NOT hydrate or wake.
    const r2 = await runScenario('sess-prewake-rearch-reg', 'archived-registry')
    assert.equal(resolveCounts.get('sess-prewake-rearch-reg') ?? 0, 0, 'session known archived in registry must not be hydrated')
    assert.equal(r2.agent.followups.length, 0, 'session known archived in registry must not be woken')
    assert.equal(rt.hasActiveWorkClaim(r2.work.workId), false)

    // 3. Control: still unarchived -> retry microtask re-adopts, hydrates, and wakes normally.
    const r3 = await runScenario('sess-prewake-rearch-ok', 'unarchived-ok')
    assert.equal(resolveCounts.get('sess-prewake-rearch-ok'), 1, 'unarchived session must still hydrate and re-adopt normally')
    assert.equal(r3.agent.followups.length, 1, 'unarchived session must wake once')
    assert.equal(rt.hasActiveWorkClaim(r3.work.workId), true)
  })

  it('Slot A P2 #3: recoverUnarchivedHeldWork does not resume work when ctx.sessions.flush returns false', async () => {
    const agentFail = makeFakeAgent('sess-unarch-flush-false', { status: 'idle', queueInInbox: true })
    const agentOk = makeFakeAgent('sess-unarch-flush-true', { status: 'idle', queueInInbox: true })
    const agents = new Map([
      ['sess-unarch-flush-false', agentFail],
      ['sess-unarch-flush-true', agentOk],
    ])
    const { ctx, rt } = makeHarness({ agents })
    const flushCalls = []
    ctx.sessions = {
      async flush(session) {
        flushCalls.push(session?.id)
        if (session?.id === 'sess-unarch-flush-false') return false
        return true
      },
    }

    const setupPausedHeld = (sid, botId, dk) => {
      const { work } = createStrandedRunningWork(rt.coordDb, {
        botId,
        sessionId: sid,
        deliveryKey: dk,
        withUnreadFollowUp: false,
      })
      rt.coordDb.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'session_released_while_held',
        detail: { sessionId: sid, deliveryKey: dk, deliveryStatus: 'queued' },
      })
      agents.get(sid).inbox.nextTurn.push({
        id: `parked-${sid}`,
        content: [{ type: 'text', text: `parked on ${sid}` }],
        source: {
          kind: SOURCE_KIND,
          coordWorkId: work.workId,
          idempotencyKey: dk,
          coordClaimToken: work.claimToken,
          coordDeliveryKey: dk,
        },
      })
      return work
    }

    const wFalse = setupPausedHeld('sess-unarch-flush-false', 'b-flush-false', 'dk-flush-false')
    const wTrue = setupPausedHeld('sess-unarch-flush-true', 'b-flush-true', 'dk-flush-true')

    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-unarch-flush-false' })
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-unarch-flush-true' })
    await settle(40)

    assert.equal(flushCalls.includes('sess-unarch-flush-false'), true)
    assert.equal(rt.coordDb.getWork(wFalse.workId).status, 'needs_verification', 'flush() === false must keep work paused in needs_verification to prevent duplicate delivery')
    assert.equal(rt.coordDb.getWork(wFalse.workId).pauseReason, 'session_released_while_held')
    assert.equal(agentFail.followups.length, 0, 'flush() === false must not resume and re-dispatch work')

    assert.equal(flushCalls.includes('sess-unarch-flush-true'), true)
    assert.equal(agentOk.followups.length, 1, 'flush() === true control must resume and dispatch once')
    assert.equal(rt.coordDb.getWork(wTrue.workId).status, 'running')
  })

  it('Slot A P2 #4: direct continuation adopted or accepted in gateCoordinationStep and turn/user-message sets admitted=true so pre-commit archive retains claim', async () => {
    const agentGate = makeFakeAgent('sess-dc-gate-admit', { status: 'running' })
    const agentAccepted = makeFakeAgent('sess-dc-acc-admit', { status: 'running' })
    const agentUserMsg = makeFakeAgent('sess-dc-um-admit', { status: 'running' })
    const agents = new Map([
      ['sess-dc-gate-admit', agentGate],
      ['sess-dc-acc-admit', agentAccepted],
      ['sess-dc-um-admit', agentUserMsg],
    ])
    const { ctx, rt } = makeHarness({ agents })

    const seedDirectContinuation = (sid, botId, token) => {
      const { work } = rt.coordDb.createWork({
        botId,
        kind: 'task',
        sessionId: sid,
        priority: 'interactive',
      })
      const dk = `coord-direct:${work.workId}:${token}`
      rt.coordDb.updateWorkMeta(work.workId, meta => ({
        ...meta,
        pendingDirectContinuations: [{
          idempotencyKey: dk,
          continuationToken: token,
          sessionId: sid,
          workId: work.workId,
          content: [{ type: 'text', text: 'user reply' }],
          source: { kind: 'reply', coordDirectContinuation: true, coordWorkId: work.workId, idempotencyKey: dk, coordContinuationToken: token },
          state: 'enqueued',
          createdAt: Date.now(),
        }],
      }))
      const claim = rt.coordDb.claimDirectContinuation({
        workId: work.workId,
        owner: 'user-card-reply',
        sessionId: sid,
        idempotencyKey: dk,
        continuationToken: token,
      })
      assert.equal(claim.claimed, true)
      const source = {
        kind: 'reply',
        coordDirectContinuation: true,
        coordWorkId: work.workId,
        idempotencyKey: dk,
        coordContinuationToken: token,
        coordClaimToken: claim.claimToken,
        coordDeliveryKey: dk,
      }
      const message = { id: `msg-${token}`, content: [{ type: 'text', text: 'user reply' }], source }
      return { work, claim, dk, source, message }
    }

    // Case A: Adopted fresh in step-1 agent/pre-step (empty activeClaims, message already popped from inbox,
    // before user/message). Permanent release in that pre-commit window must retain claim + preStepAcceptedContinuations!
    const dcA = seedDirectContinuation('sess-dc-gate-admit', 'b-dc-a', 'tok-a')
    assert.equal(rt.hasActiveSessionClaim('sess-dc-gate-admit'), false)
    const gateDecisionA = await ctx.runHook(
      'agent/pre-step',
      { agent: agentGate, step: 1, messages: [dcA.message] },
      async () => ({ kind: 'enter', messages: [dcA.message] }),
    )
    assert.equal(gateDecisionA.kind, 'enter')
    assert.equal(gateDecisionA.messages.length, 1)
    assert.equal(rt.hasActiveSessionClaim('sess-dc-gate-admit'), true)
    assert.equal(rt.hasActiveWorkClaim(dcA.work.workId), true)

    // Permanent release BEFORE turn/user-message commits:
    ctx.emit('workspace/session-archived', { sessionId: 'sess-dc-gate-admit' })
    assert.equal(rt.hasActiveSessionClaim('sess-dc-gate-admit'), true, 'permanent release before user/message must not evict live direct-continuation claim adopted in gateCoordinationStep')
    assert.equal(rt.hasActiveWorkClaim(dcA.work.workId), true)

    // Duplicate copy hitting step-1 pre-step must still be dropped because preStepAcceptedContinuations was preserved!
    const dupDecisionA = await ctx.runHook(
      'agent/pre-step',
      { agent: agentGate, step: 1, messages: [dcA.message] },
      async () => ({ kind: 'enter', messages: [dcA.message] }),
    )
    assert.equal(dupDecisionA.messages.length, 0, 'preStepAcceptedContinuations must remain intact after pre-commit permanent release')

    // Once user/message commits, abortWorkExecution retains full cancellation authority over the live turn.
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-dc-gate-admit', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-dc-gate-admit', turn: 1, source: dcA.source })
    await rt.abortWorkExecution(dcA.work.workId, { reason: 'cancel direct continuation after pre-commit archive' })
    assert.equal(agentGate.cancelled.length, 1, 'abortWorkExecution must cancel live direct-continuation turn after pre-commit archive')
    assert.equal(rt.coordDb.getWork(dcA.work.workId).status, 'stopped')

    // Case B: Existing in-memory claim (created without admitted=true) accepted by gateCoordinationStep,
    // followed by pre-commit archive + pre-commit turn/failed before user/message (D2-verified attribution).
    const dcB = seedDirectContinuation('sess-dc-acc-admit', 'b-dc-b', 'tok-b')
    ctx.sessionController.deliveryStatus = async ({ sessionId, idempotencyKey }) => (
      sessionId === 'sess-dc-acc-admit' && idempotencyKey === dcB.dk
        ? { status: 'failed', turn: 1, consumed: false }
        : { status: 'not_found', consumed: false }
    )
    assert.ok(rt.adoptDirectContinuation('sess-dc-acc-admit', dcB.source))
    await ctx.runHook(
      'agent/pre-step',
      { agent: agentAccepted, step: 1, messages: [dcB.message] },
      async () => ({ kind: 'enter', messages: [dcB.message] }),
    )
    ctx.emit('workspace/session-archived', { sessionId: 'sess-dc-acc-admit' })
    assert.equal(rt.hasActiveSessionClaim('sess-dc-acc-admit'), true, 'accepted direct continuation must retain claim across pre-commit permanent release')
    assert.equal(rt.hasActiveWorkClaim(dcB.work.workId), true)

    agentAccepted.status = 'idle'
    rt.notifyTurnLifecycle({
      type: 'turn/failed',
      sessionId: 'sess-dc-acc-admit',
      turn: 1,
      reasonKind: 'error',
      hadUserMessage: false,
      failure: { code: 'model/error', message: 'pre-commit failure' },
    })
    await rt.awaitPendingTurnVerification(dcB.work.workId)
    assert.equal(rt.hasActiveSessionClaim('sess-dc-acc-admit'), false, 'pre-commit failure must attribute and release claim cleanly')
    assert.equal(rt.coordDb.getWork(dcB.work.workId).status, 'failed', 'pre-commit failure must attribute via retained activeClaim and settle direct continuation work')

    // Case C: Direct continuation adopted directly on turn/user-message (even without integer turn evidence)
    // sets admitted=true so permanent release preserves active claim.
    const dcC = seedDirectContinuation('sess-dc-um-admit', 'b-dc-c', 'tok-c')
    assert.equal(rt.hasActiveSessionClaim('sess-dc-um-admit'), false)
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-dc-um-admit',
      turn: undefined,
      source: dcC.source,
    })
    assert.equal(rt.hasActiveSessionClaim('sess-dc-um-admit'), true)
    ctx.emit('workspace/session-archived', { sessionId: 'sess-dc-um-admit' })
    assert.equal(rt.hasActiveSessionClaim('sess-dc-um-admit'), true, 'direct continuation adopted on turn/user-message must set admitted=true and survive permanent release')
    assert.equal(rt.hasActiveWorkClaim(dcC.work.workId), true)
  })

  it('Slot A P1 #1 (heldAdoptions): removes and flushes parked inbox entry before pauseWork, and retains deferred ownership when removal/flush fails or liveAgent already popped it', async () => {
    const agentOk = makeFakeAgent('sess-held-clean', { status: 'running', queueInInbox: true })
    const agentRemoveFail = makeFakeAgent('sess-held-rm-fail', { status: 'running', queueInInbox: true })
    const agentFlushFail = makeFakeAgent('sess-held-fl-fail', { status: 'running', queueInInbox: true })
    const agentPoppedPreCommit = makeFakeAgent('sess-held-popped', { status: 'running', queueInInbox: true })
    const agentPoppedD2 = makeFakeAgent('sess-held-d2-run', { status: 'running', queueInInbox: true })
    const agentClaimedEvent = makeFakeAgent('sess-held-claimed', { status: 'running', queueInInbox: true })
    const agentUnrelSpec = makeFakeAgent('sess-held-unrel-spec', { status: 'running', queueInInbox: true })
    const agents = new Map([
      ['sess-held-clean', agentOk],
      ['sess-held-rm-fail', agentRemoveFail],
      ['sess-held-fl-fail', agentFlushFail],
      ['sess-held-popped', agentPoppedPreCommit],
      ['sess-held-d2-run', agentPoppedD2],
      ['sess-held-claimed', agentClaimedEvent],
      ['sess-held-unrel-spec', agentUnrelSpec],
    ])

    const { ctx, rt } = makeHarness({ agents })
    const orderEvents = []
    const origRemoveOk = agentOk.inbox.remove.bind(agentOk.inbox)
    agentOk.inbox.remove = (id) => {
      orderEvents.push(`remove:${id}:status=${rt.coordDb.getWork(wOk2.workId)?.status}`)
      return origRemoveOk(id)
    }
    agentRemoveFail.inbox.remove = () => false

    const d2Overrides = new Map()
    ctx.sessionController.deliveryStatus = async ({ sessionId, idempotencyKey }) => {
      if (d2Overrides.has(idempotencyKey)) return d2Overrides.get(idempotencyKey)
      const ag = agents.get(sessionId)
      const inInbox = ag && [...ag.inbox.nextStep, ...ag.inbox.nextTurn].some(m => m?.source?.idempotencyKey === idempotencyKey)
      return inInbox ? { status: 'queued', consumed: false } : { status: 'queued', consumed: false }
    }
    ctx.sessions = {
      async flush(session) {
        if (session?.id === 'sess-held-clean') {
          orderEvents.push(`flush:${session.id}:status=${rt.coordDb.getWork(wOk2.workId)?.status}`)
          return true
        }
        if (session?.id === 'sess-held-fl-fail') return false
        return true
      },
    }

    const setupPair = async (sid, suffix, { parkW2 = true } = {}) => {
      const ag = agents.get(sid)
      const { work: w1 } = createStrandedRunningWork(rt.coordDb, {
        botId: `b-${suffix}-1`,
        sessionId: sid,
        deliveryKey: `dk-${suffix}-1`,
        withUnreadFollowUp: false,
      })
      const { work: w2 } = createStrandedRunningWork(rt.coordDb, {
        botId: `b-${suffix}-2`,
        sessionId: sid,
        deliveryKey: `dk-${suffix}-2`,
        withUnreadFollowUp: false,
      })
      if (parkW2) {
        ag.inbox.nextTurn.push({
          id: `parked-${suffix}-2`,
          content: [{ type: 'text', text: `parked ${suffix}` }],
          source: {
            kind: SOURCE_KIND,
            coordWorkId: w2.workId,
            idempotencyKey: `dk-${suffix}-2`,
            coordClaimToken: w2.claimToken,
            coordDeliveryKey: `dk-${suffix}-2`,
          },
        })
      }
      assert.equal((await rt.adoptActiveDelivery(w1, sid, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 1, source: { idempotencyKey: `dk-${suffix}-1` } })
      assert.equal((await rt.adoptActiveDelivery(w2, sid, { status: 'queued', consumed: false })).held, true)
      return { w1, w2, ag }
    }

    // 1A: Happy path — parked W2 is removed from liveAgent.inbox and flushed BEFORE pauseWork runs.
    const { w2: wOk2 } = await setupPair('sess-held-clean', 'clean')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-held-clean' })
    agentOk.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-held-clean', turn: 1, reasonKind: 'completed', text: 'W1 done' })
    await settle(40)

    assert.equal(agentOk.inbox.nextTurn.length, 0, 'parked W2 must be removed from liveAgent.inbox before pausing')
    assert.deepEqual(orderEvents, [
      'remove:parked-clean-2:status=running',
      'flush:sess-held-clean:status=running',
    ], 'inbox.remove and sessions.flush must both complete while W2 is still running (before pauseWork)')
    const pausedOk2 = rt.coordDb.getWork(wOk2.workId)
    assert.equal(pausedOk2.status, 'needs_verification')
    assert.equal(pausedOk2.pauseReason, 'session_released_while_held')
    assert.equal(pausedOk2.pauseDetail?.inboxRemoved, true)

    // 1B-i: inbox.remove() returns false -> MUST NOT pause W2; restore deferred ownership so live turn settles cleanly.
    const { w2: wRmFail2 } = await setupPair('sess-held-rm-fail', 'rm-fail')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-held-rm-fail' })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-held-rm-fail', turn: 1, reasonKind: 'completed', text: 'W1 done' })
    await settle(40)

    const rowRmFail = rt.coordDb.getWork(wRmFail2.workId)
    assert.equal(rowRmFail.status, 'running', 'remove() === false must NOT pause W2 into a zombie turn')
    assert.equal(rowRmFail.claimToken, wRmFail2.claimToken, 'claimToken must stay intact when removal fails')
    assert.equal(rt.hasActiveSessionClaim('sess-held-rm-fail'), true, 'deferred ownership must re-attach activeClaims')
    assert.equal(rt.hasActiveWorkClaim(wRmFail2.workId), true)
    // Live Agent drains W2 as Turn 2 -> result is settled cleanly instead of dropped!
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-held-rm-fail', turn: 2 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-held-rm-fail',
      turn: 2,
      source: { kind: SOURCE_KIND, coordWorkId: wRmFail2.workId, idempotencyKey: 'dk-rm-fail-2', coordClaimToken: wRmFail2.claimToken, coordDeliveryKey: 'dk-rm-fail-2' },
    })
    agentRemoveFail.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-held-rm-fail', turn: 2, reasonKind: 'completed', text: 'W2 ran after remove failure' })
    assert.equal(rt.coordDb.getWork(wRmFail2.workId).status, 'done', 'tracked W2 turn must settle done instead of being silently dropped')
    assert.equal(rt.hasActiveSessionClaim('sess-held-rm-fail'), false)

    // 1B-ii: sessions.flush() returns false after inbox.remove() already removed W2 from memory ->
    // MUST pause W2 to needs_verification with flushFailed: true (NO inboxRemoved: true) and MUST NOT
    // attach a phantom active claim / deferredReleaseSessions entry that deadlocks on an idle archived Agent.
    const { w2: wFlFail2 } = await setupPair('sess-held-fl-fail', 'fl-fail')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-held-fl-fail' })
    agentFlushFail.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-held-fl-fail', turn: 1, reasonKind: 'completed', text: 'W1 done' })
    await settle(40)

    const rowFlFail = rt.coordDb.getWork(wFlFail2.workId)
    assert.equal(rowFlFail.status, 'needs_verification', 'flush() === false after in-memory remove must pause W2 instead of retaining a phantom running claim')
    assert.equal(rowFlFail.pauseReason, 'session_released_while_held')
    assert.equal(rowFlFail.pauseDetail?.flushFailed, true)
    assert.notEqual(rowFlFail.pauseDetail?.inboxRemoved, true)
    assert.equal(rt.hasActiveSessionClaim('sess-held-fl-fail'), false)
    assert.equal(rt.hasActiveWorkClaim(wFlFail2.workId), false)
    assert.equal(rt.isSessionReleaseDeferred('sess-held-fl-fail'), false)

    // 1C-i: liveAgent already popped W2 from inbox.nextTurn (pre-commit window, agent.status === 'running') before reconcile runs.
    const { w2: wPopped2 } = await setupPair('sess-held-popped', 'popped')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-held-popped' })
    // Simulate ReactLoop keeping agent.status === 'running' and popping W2 synchronously when Turn 1 ends (before Turn 2 user/message).
    agentPoppedPreCommit.inbox.nextTurn.length = 0
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-held-popped', turn: 1, reasonKind: 'completed', text: 'W1 done' })
    await settle(40)

    assert.equal(rt.coordDb.getWork(wPopped2.workId).status, 'running', 'already-popped W2 on running liveAgent must NOT be paused as a zombie')
    assert.equal(rt.coordDb.getWork(wPopped2.workId).claimToken, wPopped2.claimToken)
    assert.equal(rt.hasActiveSessionClaim('sess-held-popped'), true)
    assert.equal(rt.hasActiveWorkClaim(wPopped2.workId), true)
    // Turn 2 commits user/message -> abortWorkExecution(W2) retains full cancel authority!
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-held-popped', turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-held-popped', turn: 2, source: { idempotencyKey: 'dk-popped-2' } })
    await rt.abortWorkExecution(wPopped2.workId, { reason: 'cancel popped W2' })
    assert.equal(agentPoppedPreCommit.cancelled.length, 1, 'abortWorkExecution must cancel popped live W2 turn')
    assert.equal(rt.coordDb.getWork(wPopped2.workId).status, 'stopped')
    assert.equal(rt.hasActiveSessionClaim('sess-held-popped'), false)

    // 1C-ii: D2 switches from queued to running after W2 leaves inbox -> MUST NOT pause W2; seeds turn evidence & stays cancellable.
    const { w2: wD2Run } = await setupPair('sess-held-d2-run', 'd2-run', { parkW2: false })
    d2Overrides.set('dk-d2-run-2', { status: 'running', consumed: true, turn: 2 })
    ctx.emit('workspace/session-archived', { sessionId: 'sess-held-d2-run' })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-held-d2-run', turn: 1, reasonKind: 'completed', text: 'W1 done' })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-held-d2-run', turn: 2 })
    await settle(40)

    assert.equal(rt.coordDb.getWork(wD2Run.workId).status, 'running', 'D2 running delivery must NOT be paused')
    assert.equal(rt.hasActiveSessionClaim('sess-held-d2-run'), true)
    await rt.abortWorkExecution(wD2Run.workId, { reason: 'cancel D2 running W2' })
    assert.equal(agentPoppedD2.cancelled.length, 1, 'seeded D2 running turn must retain cancel authority')
    assert.equal(rt.coordDb.getWork(wD2Run.workId).status, 'stopped')

    // 1C-iii: Real DSH `agent/inbox/claimed` event proves liveAgent popped W2 into Turn 2 before user/message commits.
    const { w2: wClaimed2 } = await setupPair('sess-held-claimed', 'claimed')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-held-claimed' })
    const claimedMsg = agentClaimedEvent.inbox.nextTurn.shift()
    ctx.emit('agent/inbox/claimed', { agent: agentClaimedEvent, message: claimedMsg, turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-held-claimed', turn: 1, reasonKind: 'completed', text: 'W1 done' })
    await settle(40)

    assert.equal(rt.coordDb.getWork(wClaimed2.workId).status, 'running', 'agent/inbox/claimed delivery must NOT be paused')
    assert.equal(rt.hasActiveSessionClaim('sess-held-claimed'), true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-held-claimed', turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-held-claimed', turn: 2, source: claimedMsg.source })
    agentClaimedEvent.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-held-claimed', turn: 2, reasonKind: 'completed', text: 'claimed W2 done' })
    assert.equal(rt.coordDb.getWork(wClaimed2.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-held-claimed'), false)

    // 1C-iv: Speculative pre-commit retain when liveAgent actually ran an unrelated user Turn 2 ->
    // once that unrelated user Turn 2 finishes and liveAgent becomes idle, W2 reconciles out of running with zero leaks.
    const { w2: wUnrelSpec } = await setupPair('sess-held-unrel-spec', 'unrel-spec')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-held-unrel-spec' })
    agentUnrelSpec.inbox.nextTurn.length = 0
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-held-unrel-spec', turn: 1, reasonKind: 'completed', text: 'W1 done' })
    await settle(40)
    assert.equal(rt.coordDb.getWork(wUnrelSpec.workId).status, 'running')
    assert.equal(rt.hasActiveSessionClaim('sess-held-unrel-spec'), true)

    // Unrelated user Turn 2 commits & ends, leaving liveAgent idle.
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-held-unrel-spec', turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-held-unrel-spec', turn: 2, source: { kind: 'user' } })
    agentUnrelSpec.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-held-unrel-spec', turn: 2, reasonKind: 'completed', isUserTurn: true, hadUserMessage: true, text: 'user answer' })
    await settle(40)

    assert.equal(rt.hasActiveSessionClaim('sess-held-unrel-spec'), false, 'unrelated user turn end must release speculative deferred claim')
    assert.equal(rt.coordDb.getWork(wUnrelSpec.workId).status, 'needs_verification', 'W2 must reconcile out of running once unrelated turn finishes')
    assert.equal(rt.coordDb.getWork(wUnrelSpec.workId).pauseReason, 'session_released_while_held')
  })

  it('Slot A P1 #1 (preWakeAdoption): handlePreWakeSessionRelease removes and flushes liveAgent.inbox before pauseWork, and retains deferred ownership on remove/flush failure or pop', async () => {
    const capGates = new Map()
    const makeGate = () => {
      let resolve
      let enteredResolve
      const entered = new Promise(r => { enteredResolve = r })
      const promise = new Promise(r => { resolve = r })
      return { entered, enter() { enteredResolve(); return promise }, resolve }
    }

    const agentClean = makeFakeAgent('sess-pw-clean', { status: 'running', queueInInbox: true })
    const agentRmFail = makeFakeAgent('sess-pw-rm-fail', { status: 'running', queueInInbox: true })
    const agentFlFail = makeFakeAgent('sess-pw-fl-fail', { status: 'idle', queueInInbox: true })
    const agentPopped = makeFakeAgent('sess-pw-popped', { status: 'running', queueInInbox: true })
    const agents = new Map([
      ['sess-pw-clean', agentClean],
      ['sess-pw-rm-fail', agentRmFail],
      ['sess-pw-fl-fail', agentFlFail],
      ['sess-pw-popped', agentPopped],
    ])

    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async ensureCapabilities(sid) {
          const gate = capGates.get(sid)
          if (gate) {
            capGates.delete(sid)
            await gate.enter()
          }
        },
      },
    })

    const cleanOrder = []
    let wCleanRef
    const origRemoveClean = agentClean.inbox.remove.bind(agentClean.inbox)
    agentClean.inbox.remove = (id) => {
      cleanOrder.push(`remove:${id}:status=${rt.coordDb.getWork(wCleanRef.workId)?.status}`)
      return origRemoveClean(id)
    }
    agentRmFail.inbox.remove = () => false
    ctx.sessions = {
      async flush(session) {
        if (session?.id === 'sess-pw-clean') {
          cleanOrder.push(`flush:${session.id}:status=${rt.coordDb.getWork(wCleanRef.workId)?.status}`)
          return true
        }
        if (session?.id === 'sess-pw-fl-fail') return false
        return true
      },
    }

    const seedParked = (sid, suffix) => {
      const ag = agents.get(sid)
      const { work } = createStrandedRunningWork(rt.coordDb, {
        botId: `b-pw-${suffix}`,
        sessionId: sid,
        deliveryKey: `dk-pw-${suffix}`,
        withUnreadFollowUp: false,
      })
      ag.inbox.nextTurn.push({
        id: `parked-pw-${suffix}`,
        content: [{ type: 'text', text: `pre-wake ${suffix}` }],
        source: {
          kind: SOURCE_KIND,
          coordWorkId: work.workId,
          idempotencyKey: `dk-pw-${suffix}`,
          coordClaimToken: work.claimToken,
          coordDeliveryKey: `dk-pw-${suffix}`,
        },
      })
      return work
    }

    // 2A: Unrelated user turn running on archived live Agent -> handlePreWakeSessionRelease removes & flushes
    // parked W2 BEFORE pauseWork so liveAgent cannot execute W2 as a zombie when user turn finishes.
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-pw-clean', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-pw-clean', turn: 1, source: { kind: 'user' } })
    const wClean = seedParked('sess-pw-clean', 'clean')
    wCleanRef = wClean
    const gateClean = makeGate()
    capGates.set('sess-pw-clean', gateClean)
    const pClean = rt.adoptActiveDelivery(wClean, 'sess-pw-clean', { status: 'queued', consumed: false })
    await gateClean.entered

    ctx.emit('workspace/session-archived', { sessionId: 'sess-pw-clean' })
    assert.equal(rt.hasActiveSessionClaim('sess-pw-clean'), false, 'releaseSessionState must not retain unwoken preWakeAdoption claim')
    gateClean.resolve()
    const resClean = await pClean

    assert.equal(resClean.adopted, false)
    assert.equal(agentClean.inbox.nextTurn.length, 0, 'handlePreWakeSessionRelease must remove parked W2 from liveAgent.inbox')
    assert.deepEqual(cleanOrder, [
      'remove:parked-pw-clean:status=running',
      'flush:sess-pw-clean:status=running',
    ], 'inbox.remove and sessions.flush must run before pauseWork')
    const pausedClean = rt.coordDb.getWork(wClean.workId)
    assert.equal(pausedClean.status, 'needs_verification')
    assert.equal(pausedClean.pauseReason, 'session_released_while_held')
    assert.equal(pausedClean.pauseDetail?.inboxRemoved, true)

    // 2B-i: inbox.remove() fails while unrelated user turn 1 is running -> DO NOT pause W2; restore deferred ownership
    // so when turn 1 ends and liveAgent drains W2 as turn 2, W2 is tracked and settles cleanly!
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-pw-rm-fail', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-pw-rm-fail', turn: 1, source: { kind: 'user' } })
    const wRmFail = seedParked('sess-pw-rm-fail', 'rm-fail')
    const gateRmFail = makeGate()
    capGates.set('sess-pw-rm-fail', gateRmFail)
    const pRmFail = rt.adoptActiveDelivery(wRmFail, 'sess-pw-rm-fail', { status: 'queued', consumed: false })
    await gateRmFail.entered

    ctx.emit('workspace/session-archived', { sessionId: 'sess-pw-rm-fail' })
    gateRmFail.resolve()
    await pRmFail

    assert.equal(rt.coordDb.getWork(wRmFail.workId).status, 'running', 'remove() === false must NOT pause pre-wake W2')
    assert.equal(rt.coordDb.getWork(wRmFail.workId).claimToken, wRmFail.claimToken)
    assert.equal(rt.hasActiveSessionClaim('sess-pw-rm-fail'), true)
    assert.equal(rt.hasActiveWorkClaim(wRmFail.workId), true)

    // Unrelated user turn 1 ends while W2 is still parked -> W2 claim survives; then W2 drains as turn 2 and settles done!
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-pw-rm-fail', turn: 1, reasonKind: 'completed', isUserTurn: true, hadUserMessage: true, text: 'user done' })
    assert.equal(rt.hasActiveSessionClaim('sess-pw-rm-fail'), true, 'parked W2 claim must survive unrelated user turn 1 end')
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-pw-rm-fail', turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-pw-rm-fail', turn: 2, source: { idempotencyKey: 'dk-pw-rm-fail' } })
    agentRmFail.inbox.nextTurn.length = 0
    agentRmFail.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-pw-rm-fail', turn: 2, reasonKind: 'completed', text: 'W2 done' })
    assert.equal(rt.coordDb.getWork(wRmFail.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-pw-rm-fail'), false)

    // 2B-ii: sessions.flush() returns false during handlePreWakeSessionRelease after in-memory remove ->
    // pause W2 to needs_verification with flushFailed: true (NO inboxRemoved) and release claim/deferred release.
    const wFlFail = seedParked('sess-pw-fl-fail', 'fl-fail')
    const gateFlFail = makeGate()
    capGates.set('sess-pw-fl-fail', gateFlFail)
    const pFlFail = rt.adoptActiveDelivery(wFlFail, 'sess-pw-fl-fail', { status: 'queued', consumed: false })
    await gateFlFail.entered

    ctx.emit('workspace/session-archived', { sessionId: 'sess-pw-fl-fail' })
    gateFlFail.resolve()
    await pFlFail

    const pausedFlFail = rt.coordDb.getWork(wFlFail.workId)
    assert.equal(pausedFlFail.status, 'needs_verification', 'flush() === false must pause pre-wake W2 with flushFailed: true instead of stranding a phantom claim')
    assert.equal(pausedFlFail.pauseReason, 'session_released_while_held')
    assert.equal(pausedFlFail.pauseDetail?.flushFailed, true)
    assert.notEqual(pausedFlFail.pauseDetail?.inboxRemoved, true)
    assert.equal(rt.hasActiveSessionClaim('sess-pw-fl-fail'), false)
    assert.equal(rt.hasActiveWorkClaim(wFlFail.workId), false)
    assert.equal(rt.isSessionReleaseDeferred('sess-pw-fl-fail'), false)

    // 2C: liveAgent already popped W2 from inbox.nextTurn during pre-wake await (pre-commit window before user/message).
    const wPopped = seedParked('sess-pw-popped', 'popped')
    const gatePopped = makeGate()
    capGates.set('sess-pw-popped', gatePopped)
    const pPopped = rt.adoptActiveDelivery(wPopped, 'sess-pw-popped', { status: 'queued', consumed: false })
    await gatePopped.entered

    ctx.emit('workspace/session-archived', { sessionId: 'sess-pw-popped' })
    agentPopped.inbox.nextTurn.length = 0
    gatePopped.resolve()
    await pPopped

    assert.equal(rt.coordDb.getWork(wPopped.workId).status, 'running', 'already-popped pre-wake W2 must NOT be paused')
    assert.equal(rt.coordDb.getWork(wPopped.workId).claimToken, wPopped.claimToken)
    assert.equal(rt.hasActiveSessionClaim('sess-pw-popped'), true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-pw-popped', turn: 3 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-pw-popped', turn: 3, source: { idempotencyKey: 'dk-pw-popped' } })
    await rt.abortWorkExecution(wPopped.workId, { reason: 'cancel popped pre-wake W2' })
    assert.equal(agentPopped.cancelled.length, 1, 'abortWorkExecution must cancel popped pre-wake W2')
    assert.equal(rt.coordDb.getWork(wPopped.workId).status, 'stopped')
    assert.equal(rt.hasActiveSessionClaim('sess-pw-popped'), false)
  })

  it('Slot A P1 #2: abortWorkExecution(W1) on a deferred-release session preserves open direct-turn turnDeliveryEvidence for W_direct', async () => {
    const agent = makeFakeAgent('sess-abort-direct-keep', { status: 'running', queueInInbox: true })
    const agentDirectUncond = makeFakeAgent('sess-abort-uncond', { status: 'running' })
    const agents = new Map([
      ['sess-abort-direct-keep', agent],
      ['sess-abort-uncond', agentDirectUncond],
    ])
    const { ctx, rt } = makeHarness({ agents })

    // 1. W_direct (`groups:round`) is running Turn 1 with open turnDeliveryEvidence (no activeClaims entry).
    const { work: wDirect } = rt.coordDb.createWork({
      botId: 'b-abort-dir',
      kind: 'room_work',
      sessionId: 'sess-abort-direct-keep',
      claimOwner: 'groups:round',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wDirect.workId,
      idempotencyKey: 'dk-direct-live-turn',
      sessionId: 'sess-abort-direct-keep',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-abort-direct-keep', turn: 1 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-abort-direct-keep',
      turn: 1,
      source: { idempotencyKey: 'dk-direct-live-turn', exchangeId: wDirect.workId },
    })
    rt.yieldToolTurn({ sessionId: 'sess-abort-direct-keep' }, 'wait_peer')

    // 2. W1 is dispatched onto the same session (sets activeClaims + queues in liveAgent.inbox).
    const { work: w1 } = rt.coordDb.createWork({
      botId: 'b-abort-w1',
      kind: 'task',
      sessionId: 'sess-abort-direct-keep',
      logicalAddress: 'task:abort-w1',
      priority: 'interactive',
    })
    rt.coordDb.receiveMessage({
      workId: w1.workId,
      kind: 'request',
      bodyPreview: 'queued behind direct turn',
      payload: { text: 'queued behind direct turn' },
      wake: true,
    })
    await rt.kickScheduler({ workId: w1.workId })
    assert.equal(rt.coordDb.getWork(w1.workId).status, 'running')
    assert.equal(rt.hasActiveSessionClaim('sess-abort-direct-keep'), true)
    assert.equal(rt.hasActiveWorkClaim(w1.workId), true)
    assert.equal(agent.inbox.nextTurn.length, 1)

    // 3. Archive fires -> releaseSessionState retains claimW1 and adds session to deferredReleaseSessions.
    ctx.emit('workspace/session-archived', { sessionId: 'sess-abort-direct-keep' })
    assert.equal(rt.hasActiveSessionClaim('sess-abort-direct-keep'), true)

    // 4. abortWorkExecution(W1) stops W1 and sweeps its queued inbox entry, MUST NOT cancel W_direct,
    //    and MUST NOT finalize deferred release or wipe W_direct's turnDeliveryEvidence / auxiliary state!
    await rt.abortWorkExecution(w1.workId, { reason: 'stop queued W1' })
    assert.equal(rt.coordDb.getWork(w1.workId).status, 'stopped')
    assert.equal(agent.inbox.nextTurn.length, 0, 'W1 queued inbox entry must be swept')
    assert.equal(agent.cancelled.length, 0, 'abortWorkExecution(W1) must not cancel W_direct running turn')
    assert.equal(rt.hasActiveSessionClaim('sess-abort-direct-keep'), false)
    assert.equal(rt.wasFallbackYielded('sess-abort-direct-keep', 1), true, 'live-turn auxiliary state must survive W1 abort while W_direct is still running')

    // 5. Subsequent abortWorkExecution(W_direct) MUST still retain full cancellation authority over W_direct,
    //    and once W_direct is cancelled, deferred release finalizes cleanly!
    await rt.abortWorkExecution(wDirect.workId, { reason: 'stop live W_direct' })
    assert.equal(agent.cancelled.length, 1, 'W_direct must still have cancellation authority after W1 was aborted')
    assert.equal(rt.coordDb.getWork(wDirect.workId).status, 'stopped')
    assert.equal(rt.wasFallbackYielded('sess-abort-direct-keep', 1), false, 'deferred release must finalize once W_direct is cancelled')

    // Probe that turnDeliveryEvidence is completely cleared after W_direct cancellation.
    const cancelsBeforeProbe = agent.cancelled.length
    const { work: probe } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-abort-probe',
      sessionId: 'sess-abort-direct-keep',
      deliveryKey: 'dk-direct-live-turn',
      withUnreadFollowUp: false,
    })
    rt.coordDb.recordActiveTurn(probe.workId, 1, { claimToken: probe.claimToken })
    await rt.abortWorkExecution(probe.workId, { reason: 'probe cleared evidence' })
    assert.equal(agent.cancelled.length, cancelsBeforeProbe, 'turnDeliveryEvidence must be completely cleared after W_direct abort')

    // 6. Control: session-level abortWorkExecution({ sessionId }) (workId === undefined) still finalizes
    //    deferred release when it actually cancels the live Agent.
    const { work: wUncond } = rt.coordDb.createWork({
      botId: 'b-uncond',
      kind: 'room_work',
      sessionId: 'sess-abort-uncond',
      claimOwner: 'groups:round',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wUncond.workId,
      idempotencyKey: 'dk-uncond-1',
      sessionId: 'sess-abort-uncond',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-abort-uncond', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-abort-uncond', turn: 1, source: { idempotencyKey: 'dk-uncond-1' } })
    rt.yieldToolTurn({ sessionId: 'sess-abort-uncond' }, 'wait_uncond')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-abort-uncond' })

    await rt.abortWorkExecution({ sessionId: 'sess-abort-uncond' }, { reason: 'session cancel' })
    assert.equal(agentDirectUncond.cancelled.length, 1)
    assert.equal(rt.wasFallbackYielded('sess-abort-uncond', 1), false, 'unconditional session cancel must finalize deferred release')
  })

  it('DSH workspaceRegistry contract: isSessionKnownArchived does not falsely suppress unarchive retry while workspace/session-unarchiving runs before setState clears archivedSessionIds', async () => {
    const capGates = new Map()
    const makeGate = () => {
      let resolve
      let enteredResolve
      const entered = new Promise(r => { enteredResolve = r })
      const promise = new Promise(r => { resolve = r })
      return { entered, enter() { enteredResolve(); return promise }, resolve }
    }

    const agent1 = makeFakeAgent('sess-dsh-unarch-timing', { status: 'idle', queueInInbox: true })
    const agent2 = makeFakeAgent('sess-dsh-rearch-array', { status: 'idle', queueInInbox: true })
    const agents = new Map([
      ['sess-dsh-unarch-timing', agent1],
      ['sess-dsh-rearch-array', agent2],
    ])
    const resolveCounts = new Map()
    let archivedList = []

    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async ensureCapabilities(sid) {
          const gate = capGates.get(sid)
          if (gate) {
            capGates.delete(sid)
            await gate.enter()
          }
        },
        async resolveAgent(sid) {
          resolveCounts.set(sid, (resolveCounts.get(sid) ?? 0) + 1)
          return agents.get(sid)
        },
      },
    })
    ctx.workspaceRegistry = {
      get archivedSessionIds() { return archivedList },
    }

    const seedWork = (sid, suffix) => {
      const ag = agents.get(sid)
      const { work } = createStrandedRunningWork(rt.coordDb, {
        botId: `b-dsh-${suffix}`,
        sessionId: sid,
        deliveryKey: `dk-dsh-${suffix}`,
        withUnreadFollowUp: false,
      })
      ag.inbox.nextTurn.push({
        id: `parked-dsh-${suffix}`,
        content: [{ type: 'text', text: `work ${suffix}` }],
        source: {
          kind: SOURCE_KIND,
          coordWorkId: work.workId,
          idempotencyKey: `dk-dsh-${suffix}`,
          coordClaimToken: work.claimToken,
          coordDeliveryKey: `dk-dsh-${suffix}`,
        },
      })
      return work
    }

    // 1. Real DSH unarchiveSession order: archivedSessionIds STILL includes sid during
    //    `workspace/session-unarchiving` and until async `setState` replaces the array!
    const w1 = seedWork('sess-dsh-unarch-timing', 'timing')
    const gate1 = makeGate()
    capGates.set('sess-dsh-unarch-timing', gate1)
    const p1 = rt.adoptActiveDelivery(w1, 'sess-dsh-unarch-timing', { status: 'queued', consumed: false })
    await gate1.entered

    // DSH archiveSession writes setState FIRST, then emits workspace/session-archived.
    archivedList = ['sess-dsh-unarch-timing']
    ctx.emit('workspace/session-archived', { sessionId: 'sess-dsh-unarch-timing' })

    // DSH unarchiveSession emits workspace/session-unarchiving BEFORE setState removes sid!
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-dsh-unarch-timing' })
    // Resolve pre-wake await BEFORE setState replaces archivedList (archivedList STILL contains sid!).
    gate1.resolve()
    await p1
    await settle(30)

    assert.equal(resolveCounts.get('sess-dsh-unarch-timing'), 1, 'unarchive retry microtask must NOT be falsely suppressed while archivedSessionIds still holds pre-setState snapshot')
    assert.equal(agent1.followups.length, 1, 'unarchived work must wake cleanly without waiting for setState')
    assert.equal(rt.hasActiveWorkClaim(w1.workId), true)

    // 2. Subsequent re-archive replaces archivedSessionIds with a new array BEFORE workspace/session-archived fires:
    //    isSessionKnownArchived must detect the replaced snapshot and suppress any stale retry microtask.
    const w2 = seedWork('sess-dsh-rearch-array', 'rearch')
    const gate2 = makeGate()
    capGates.set('sess-dsh-rearch-array', gate2)
    const p2 = rt.adoptActiveDelivery(w2, 'sess-dsh-rearch-array', { status: 'queued', consumed: false })
    await gate2.entered

    archivedList = ['sess-dsh-rearch-array']
    ctx.emit('workspace/session-archived', { sessionId: 'sess-dsh-rearch-array' })
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-dsh-rearch-array' })
    // Capture the retry microtask before it runs.
    const captured = []
    const origQueueMicrotask = globalThis.queueMicrotask
    globalThis.queueMicrotask = (fn) => { captured.push(fn) }
    try {
      gate2.resolve()
      await p2
    } finally {
      globalThis.queueMicrotask = origQueueMicrotask
    }
    assert.equal(captured.length, 1)

    // Simulate unarchive setState completing -> new re-archive setState writing a fresh array containing sid
    // BEFORE workspace/session-archived fires.
    archivedList = ['sess-dsh-rearch-array']
    for (const fn of captured) fn()
    await settle(25)

    assert.equal(resolveCounts.get('sess-dsh-rearch-array') ?? 0, 0, 'fresh re-archive archivedSessionIds array must suppress stale pre-wake retry microtask')
    assert.equal(agent2.followups.length, 0)
  })

  it('Auto-Review P1 #1: flush_failed and dead-unconsumed on archived sessions pause to needs_verification without re-dispatch, and claimReady/dispatchClaimedWork guard archived sessions', async () => {
    const makeLogAgent = (sid, { status = 'idle' } = {}) => {
      const log = []
      const ag = makeFakeAgent(sid, { status, log, queueInInbox: true })
      ag.session.snapshotEvents = () => log.slice()
      const origRemove = ag.inbox.remove.bind(ag.inbox)
      ag.inbox.remove = (id) => {
        const idxTurn = ag.inbox.nextTurn.findIndex(m => m.id === id)
        const idxStep = idxTurn === -1 ? ag.inbox.nextStep.findIndex(m => m.id === id) : -1
        const ok = origRemove(id)
        if (ok) {
          log.push({
            seq: log.length,
            type: 'agent/inbox/spliced',
            data: {
              target: idxTurn !== -1 ? 'next-turn' : 'next-step',
              start: idxTurn !== -1 ? idxTurn : idxStep,
              removedCount: 1,
              inserted: [],
              outcome: 'canceled',
            },
          })
        }
        return ok
      }
      return { ag, log }
    }

    const { ag: agFlRec, log: logFlRec } = makeLogAgent('sess-p1-fl-rec', { status: 'running' })
    const { ag: agDirectFl, log: logDirectFl } = makeLogAgent('sess-p1-direct-fl', { status: 'idle' })
    const { ag: agEvictDead } = makeLogAgent('sess-p1-evict-dead', { status: 'running' })
    const { ag: agGuardQ } = makeLogAgent('sess-p1-guard-q', { status: 'idle' })
    const { ag: agGuardRace } = makeLogAgent('sess-p1-guard-race', { status: 'idle' })
    const agents = new Map([
      ['sess-p1-fl-rec', agFlRec],
      ['sess-p1-direct-fl', agDirectFl],
      ['sess-p1-evict-dead', agEvictDead],
      ['sess-p1-guard-q', agGuardQ],
      ['sess-p1-guard-race', agGuardRace],
    ])
    let archivedList = []
    const flushAllow = new Map([
      ['sess-p1-fl-rec', false],
      ['sess-p1-direct-fl', false],
    ])
    const flushCalls = []
    let raceGate
    const makeGate = () => {
      let resolve
      let enteredResolve
      const entered = new Promise(r => { enteredResolve = r })
      const promise = new Promise(r => { resolve = r })
      return { entered, enter() { enteredResolve(); return promise }, resolve }
    }

    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async ensureCapabilities(sid) {
          if (sid === 'sess-p1-guard-race' && raceGate) {
            const g = raceGate
            raceGate = undefined
            await g.enter()
          }
        },
      },
    })
    ctx.workspaceRegistry = {
      get archivedSessionIds() { return archivedList },
    }
    ctx.sessions = {
      async flush(session) {
        flushCalls.push(session?.id)
        if (flushAllow.has(session?.id)) return flushAllow.get(session.id)
        return true
      },
    }

    // 1A: scheduleReleasedHeldAdoptionReconciliation hits flush_failed (retaining deferred ownership),
    //     then periodic reconcileScheduler sees in-memory aborted/unconsumed on the archived session ->
    //     MUST pause to needs_verification (WITHOUT inboxRemoved: true) instead of requeuing/re-dispatching!
    const { work: w1a } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p1-1a-1',
      sessionId: 'sess-p1-fl-rec',
      deliveryKey: 'dk-p1-1a-1',
      withUnreadFollowUp: false,
    })
    const { work: w1b } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p1-1a-2',
      sessionId: 'sess-p1-fl-rec',
      deliveryKey: 'dk-p1-1a-2',
      withUnreadFollowUp: false,
    })
    const parked1b = {
      id: 'parked-p1-1b',
      content: [{ type: 'text', text: 'parked 1b' }],
      source: { kind: SOURCE_KIND, coordWorkId: w1b.workId, idempotencyKey: 'dk-p1-1a-2', coordClaimToken: w1b.claimToken, coordDeliveryKey: 'dk-p1-1a-2' },
    }
    logFlRec.push({
      seq: 0,
      type: 'agent/inbox/spliced',
      data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [parked1b] },
    })
    agFlRec.inbox.nextTurn.push(parked1b)
    assert.equal((await rt.adoptActiveDelivery(w1a, 'sess-p1-fl-rec', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-fl-rec', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-p1-fl-rec', turn: 1, source: { idempotencyKey: 'dk-p1-1a-1' } })
    assert.equal((await rt.adoptActiveDelivery(w1b, 'sess-p1-fl-rec', { status: 'queued', consumed: false })).held, true)

    archivedList = ['sess-p1-fl-rec']
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p1-fl-rec' })
    agFlRec.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-p1-fl-rec', turn: 1, reasonKind: 'completed', text: 'w1a done' })
    await settle(40)

    assert.equal(agFlRec.inbox.nextTurn.length, 0, 'inbox.remove succeeded in memory')
    const after1bImmediate = rt.coordDb.getWork(w1b.workId)
    assert.equal(after1bImmediate.status, 'needs_verification', 'flush_failed must pause immediately instead of retaining a phantom running claim on an idle archived Agent')
    assert.equal(after1bImmediate.pauseReason, 'session_released_while_held')
    assert.equal(after1bImmediate.pauseDetail?.flushFailed, true)
    assert.notEqual(after1bImmediate.pauseDetail?.inboxRemoved, true, 'must NOT set inboxRemoved: true after flush_failed')
    assert.equal(rt.hasActiveSessionClaim('sess-p1-fl-rec'), false)
    assert.equal(rt.hasActiveWorkClaim(w1b.workId), false)

    // Subsequent reconcileScheduler tick must keep the archived work paused and never re-dispatch it.
    rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: true })
    await settle(50)

    const after1b = rt.coordDb.getWork(w1b.workId)
    assert.equal(after1b.status, 'needs_verification', 'reconcileScheduler must keep paused work on archived session instead of requeuing')
    assert.equal(after1b.pauseReason, 'session_released_while_held')
    assert.notEqual(after1b.pauseDetail?.inboxRemoved, true, 'must NOT set inboxRemoved: true after flush_failed')
    assert.equal(agFlRec.followups.length, 0, 'archived session must NEVER be re-dispatched')
    assert.equal(rt.hasActiveSessionClaim('sess-p1-fl-rec'), false)
    assert.equal(rt.hasActiveWorkClaim(w1b.workId), false)

    // 1B: recoverStrandedRunningWorkAsync direct flush_failed on archived session pauses without inboxRemoved: true,
    //     blocks unarchive resume while flush still fails, and resumes cleanly once flush succeeds.
    const { work: wDirectFl } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p1-1b',
      sessionId: 'sess-p1-direct-fl',
      deliveryKey: 'dk-p1-1b',
      withUnreadFollowUp: false,
    })
    const parkedDirect = {
      id: 'parked-p1-direct',
      content: [{ type: 'text', text: 'parked direct' }],
      source: { kind: SOURCE_KIND, coordWorkId: wDirectFl.workId, idempotencyKey: 'dk-p1-1b', coordClaimToken: wDirectFl.claimToken, coordDeliveryKey: 'dk-p1-1b' },
    }
    logDirectFl.push({
      seq: 0,
      type: 'agent/inbox/spliced',
      data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [parkedDirect] },
    })
    agDirectFl.inbox.nextTurn.push(parkedDirect)
    archivedList = ['sess-p1-fl-rec', 'sess-p1-direct-fl']

    const directRec = await rt.recoverStrandedRunningWorkAsync(wDirectFl.workId, { reason: 'periodic_reconcile', kick: true })
    assert.equal(directRec.paused, true)
    assert.equal(directRec.requeued, false)
    const afterDirectFl = rt.coordDb.getWork(wDirectFl.workId)
    assert.equal(afterDirectFl.status, 'needs_verification')
    assert.equal(afterDirectFl.pauseReason, 'session_released_while_held')
    assert.notEqual(afterDirectFl.pauseDetail?.inboxRemoved, true, 'flush_failed must NOT mark inboxRemoved: true')
    assert.equal(afterDirectFl.pauseDetail?.flushFailed, true)
    assert.equal(agDirectFl.followups.length, 0)

    // Unarchive while flush() STILL fails -> MUST stay paused in needs_verification!
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-p1-direct-fl' })
    archivedList = ['sess-p1-fl-rec']
    await settle(40)
    assert.equal(rt.coordDb.getWork(wDirectFl.workId).status, 'needs_verification', 'unarchive must not resume before unflushed cancel flushes')
    assert.equal(agDirectFl.followups.length, 0)

    // Now flush() succeeds -> unarchive flushes session and resumes cleanly once!
    flushAllow.set('sess-p1-direct-fl', true)
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-p1-direct-fl' })
    await settle(40)
    assert.equal(rt.coordDb.getWork(wDirectFl.workId).status, 'running')
    assert.equal(agDirectFl.followups.length, 1, 'unarchive must resume once flush succeeds')

    // 1C: reconcileEvictedWithD2 on archived session with D2 dead/unconsumed pauses to needs_verification instead of requeuing.
    const { work: wEv1 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p1-1c-1',
      sessionId: 'sess-p1-evict-dead',
      deliveryKey: 'dk-p1-1c-1',
      withUnreadFollowUp: false,
    })
    const { work: wEv2 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p1-1c-2',
      sessionId: 'sess-p1-evict-dead',
      deliveryKey: 'dk-p1-1c-2',
      withUnreadFollowUp: false,
    })
    ctx.sessionController.deliveryStatus = async ({ idempotencyKey } = {}) => {
      if (idempotencyKey === 'dk-p1-1c-2') return { status: 'aborted', consumed: false }
      return { status: 'queued', consumed: false }
    }
    assert.equal((await rt.adoptActiveDelivery(wEv1, 'sess-p1-evict-dead', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-evict-dead', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-p1-evict-dead', turn: 1, source: { idempotencyKey: 'dk-p1-1c-1' } })
    assert.equal((await rt.adoptActiveDelivery(wEv2, 'sess-p1-evict-dead', { status: 'queued', consumed: false })).held, true)

    archivedList = ['sess-p1-fl-rec', 'sess-p1-evict-dead']
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p1-evict-dead' })
    agEvictDead.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-p1-evict-dead', turn: 1, reasonKind: 'completed', text: 'wEv1 done' })
    await settle(40)

    const afterEv2 = rt.coordDb.getWork(wEv2.workId)
    assert.equal(afterEv2.status, 'needs_verification', 'reconcileEvictedWithD2 must pause dead/unconsumed work on archived session instead of requeuing')
    assert.equal(afterEv2.pauseReason, 'session_released_while_held')
    assert.notEqual(afterEv2.pauseDetail?.inboxRemoved, true)
    assert.equal(agEvictDead.followups.length, 0)

    // 1D: claimReady candidateFilter + dispatchClaimedWork refuse archived target sessions until unarchive kicks scheduler.
    const { work: wGuardQ } = rt.coordDb.createWork({
      botId: 'b-p1-guard-q',
      kind: 'task',
      sessionId: 'sess-p1-guard-q',
      logicalAddress: 'task:p1-guard-q',
      priority: 'interactive',
    })
    rt.coordDb.receiveMessage({
      workId: wGuardQ.workId,
      kind: 'request',
      bodyPreview: 'do not run while archived',
      payload: { text: 'do not run while archived' },
      wake: true,
    })
    archivedList = ['sess-p1-fl-rec', 'sess-p1-evict-dead', 'sess-p1-guard-q']
    await rt.kickScheduler({ workId: wGuardQ.workId })
    await rt.kickScheduler()
    assert.equal(rt.coordDb.getWork(wGuardQ.workId).status, 'queued', 'claimReady must skip works targeting archived sessions')
    assert.equal(agGuardQ.followups.length, 0)

    // Mid-flight archive in dispatchClaimedWork (archivedList flips before workspace/session-archived fires):
    const { work: wGuardRace } = rt.coordDb.createWork({
      botId: 'b-p1-guard-race',
      kind: 'task',
      sessionId: 'sess-p1-guard-race',
      logicalAddress: 'task:p1-guard-race',
      priority: 'interactive',
    })
    rt.coordDb.receiveMessage({
      workId: wGuardRace.workId,
      kind: 'request',
      bodyPreview: 'archive mid dispatch',
      payload: { text: 'archive mid dispatch' },
      wake: true,
    })
    const gateRace = makeGate()
    raceGate = gateRace
    const pRace = rt.kickScheduler({ workId: wGuardRace.workId })
    await gateRace.entered
    archivedList = ['sess-p1-fl-rec', 'sess-p1-evict-dead', 'sess-p1-guard-q', 'sess-p1-guard-race']
    gateRace.resolve()
    await pRace
    assert.equal(rt.coordDb.getWork(wGuardRace.workId).status, 'queued', 'dispatchClaimedWork must reconcile back to queued when target becomes archived mid-dispatch')
    assert.equal(agGuardRace.followups.length, 0)

    // Unarchiving clears archived state and recoverSessionAfterUnarchive kicks scheduler to dispatch cleanly!
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-p1-guard-q' })
    archivedList = ['sess-p1-fl-rec', 'sess-p1-evict-dead', 'sess-p1-guard-race']
    await settle(40)
    assert.equal(rt.coordDb.getWork(wGuardQ.workId).status, 'running', 'unarchive must kick queued work cleanly')
    assert.equal(agGuardQ.followups.length, 1)
  })

  it('Auto-Review P1 #2: notifyTurnLifecycleInner hands off active.reconcileOnUnrelatedTurnEnd on pre-commit turn/aborted and turn/failed', async () => {
    const agentAbort = makeFakeAgent('sess-p12-precommit-abort', { status: 'running', queueInInbox: true })
    const agentFail = makeFakeAgent('sess-p12-precommit-fail', { status: 'running', queueInInbox: true })
    const agents = new Map([
      ['sess-p12-precommit-abort', agentAbort],
      ['sess-p12-precommit-fail', agentFail],
    ])
    const { ctx, rt } = makeHarness({ agents })
    let archivedList = ['sess-p12-precommit-abort', 'sess-p12-precommit-fail']
    ctx.workspaceRegistry = {
      get archivedSessionIds() { return archivedList },
    }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })

    const setupSpeculativeRetain = async (sid, suffix) => {
      const ag = agents.get(sid)
      const { work: w1 } = createStrandedRunningWork(rt.coordDb, {
        botId: `b-p12-${suffix}-1`,
        sessionId: sid,
        deliveryKey: `dk-p12-${suffix}-1`,
        withUnreadFollowUp: false,
      })
      const { work: w2 } = createStrandedRunningWork(rt.coordDb, {
        botId: `b-p12-${suffix}-2`,
        sessionId: sid,
        deliveryKey: `dk-p12-${suffix}-2`,
        withUnreadFollowUp: false,
      })
      ag.inbox.nextTurn.push({
        id: `parked-p12-${suffix}`,
        content: [{ type: 'text', text: `held ${suffix}` }],
        source: { kind: SOURCE_KIND, coordWorkId: w2.workId, idempotencyKey: `dk-p12-${suffix}-2`, coordClaimToken: w2.claimToken, coordDeliveryKey: `dk-p12-${suffix}-2` },
      })
      assert.equal((await rt.adoptActiveDelivery(w1, sid, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 1, source: { idempotencyKey: `dk-p12-${suffix}-1` } })
      assert.equal((await rt.adoptActiveDelivery(w2, sid, { status: 'queued', consumed: false })).held, true)

      ctx.emit('workspace/session-archived', { sessionId: sid })
      // Live agent stays running in unrelated Turn 2 pre-commit window while W2 is no longer in inbox ->
      // speculative retain attaches active.reconcileOnUnrelatedTurnEnd.
      ag.inbox.nextTurn.length = 0
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sid, turn: 1, reasonKind: 'completed', text: 'w1 done' })
      await settle(40)

      assert.equal(rt.coordDb.getWork(w2.workId).status, 'running')
      assert.equal(rt.hasActiveSessionClaim(sid), true)
      return { w2, ag }
    }

    // 2A: Pre-commit turn/aborted (!turnCommittedAny) must hand off reconcileOnUnrelatedTurnEnd into deferredEvictedHeldAdoptions.
    const { w2: wAbort, ag: agAbort } = await setupSpeculativeRetain('sess-p12-precommit-abort', 'abort')
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p12-precommit-abort', turn: 2 })
    agAbort.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/aborted', sessionId: 'sess-p12-precommit-abort', turn: 2, hadUserMessage: false })
    await settle(40)

    assert.equal(rt.hasActiveSessionClaim('sess-p12-precommit-abort'), false)
    assert.equal(rt.coordDb.getWork(wAbort.workId).status, 'needs_verification', 'pre-commit turn/aborted must reconcile W instead of stranding it in running')
    assert.equal(rt.coordDb.getWork(wAbort.workId).pauseReason, 'session_released_while_held')

    // 2B: Pre-commit turn/failed (!turnCommittedAny) must also hand off reconcileOnUnrelatedTurnEnd cleanly.
    const { w2: wFail, ag: agFail } = await setupSpeculativeRetain('sess-p12-precommit-fail', 'fail')
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p12-precommit-fail', turn: 2 })
    agFail.status = 'idle'
    rt.notifyTurnLifecycle({
      type: 'turn/failed',
      sessionId: 'sess-p12-precommit-fail',
      turn: 2,
      hadUserMessage: false,
      failure: { code: 'turn/error', message: 'pre-commit fail' },
    })
    await settle(40)

    assert.equal(rt.hasActiveSessionClaim('sess-p12-precommit-fail'), false)
    assert.equal(rt.coordDb.getWork(wFail.workId).status, 'needs_verification', 'pre-commit turn/failed must reconcile W instead of stranding it in running')
    assert.equal(rt.coordDb.getWork(wFail.workId).pauseReason, 'session_released_while_held')
  })

  it('Auto-Review P1 #3 & P2 #1: claimedInboxEvidence prunes stale turns on turn/started, removes committed keys, clears on agent/disposed, and requires liveAgent !== undefined', async () => {
    const capGates = new Map()
    const makeGate = () => {
      let resolve
      let enteredResolve
      const entered = new Promise(r => { enteredResolve = r })
      const promise = new Promise(r => { resolve = r })
      return { entered, enter() { enteredResolve(); return promise }, resolve }
    }

    const agentSteerCut = makeFakeAgent('sess-p13-steercut', { status: 'running' })
    const agentDisposedOld = makeFakeAgent('sess-p13-disp', { status: 'running' })
    const agentDisposedNew = makeFakeAgent('sess-p13-disp', { status: 'running' })
    const agentGoneEvict = makeFakeAgent('sess-p13-gone-evict', { status: 'running' })
    const agentGonePreWake = makeFakeAgent('sess-p13-gone-pw', { status: 'running' })
    const agents = new Map([
      ['sess-p13-steercut', agentSteerCut],
      ['sess-p13-disp', agentDisposedNew],
      ['sess-p13-gone-evict', agentGoneEvict],
      ['sess-p13-gone-pw', agentGonePreWake],
    ])
    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async ensureCapabilities(sid) {
          const gate = capGates.get(sid)
          if (gate) {
            capGates.delete(sid)
            await gate.enter()
          }
        },
      },
    })
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })

    // 3A: Steer-cut Turn 1 (no turn/ended!) leaves claimedInboxEvidence[1] for K1;
    //     Turn 2 turn/started MUST prune turn 1 so archive during Turn 2 does NOT falsely retain K1.
    const { work: wCut } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p13-cut',
      sessionId: 'sess-p13-steercut',
      deliveryKey: 'dk-p13-cut',
      withUnreadFollowUp: false,
    })
    ctx.emit('agent/inbox/claimed', {
      agent: agentSteerCut,
      message: { id: 'm-cut', source: { idempotencyKey: 'dk-p13-cut' } },
      turn: 1,
    })
    // Turn 1 is steer-cut; Turn 2 starts directly without turn/ended for turn 1!
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p13-steercut', turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-p13-steercut', turn: 2, source: { kind: 'user' } })

    const gateCut = makeGate()
    capGates.set('sess-p13-steercut', gateCut)
    const pCut = rt.adoptActiveDelivery(wCut, 'sess-p13-steercut', { status: 'queued', consumed: false })
    await gateCut.entered

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-steercut' })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-steercut'), false, 'pruned stale turn-1 claimedInboxEvidence must not cause releaseSessionState to retain unwoken preWakeAdoption')
    gateCut.resolve()
    await pCut

    assert.equal(rt.coordDb.getWork(wCut.workId).status, 'needs_verification', 'unwoken work with pruned stale claimedInboxEvidence must pause cleanly on archive')
    assert.equal(rt.coordDb.getWork(wCut.workId).pauseReason, 'session_released_while_held')
    assert.equal(rt.hasActiveSessionClaim('sess-p13-steercut'), false)

    // 3B: recordTurnDeliveryEvidence removes committed key from claimedInboxEvidence (including -1),
    //     and agent/disposed clears claimedInboxEvidence only when disposed agent matches current agent.
    const agentCommit = makeFakeAgent('sess-p13-commit', { status: 'running' })
    agents.set('sess-p13-commit', agentCommit)
    const { work: wCommit } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p13-commit',
      sessionId: 'sess-p13-commit',
      deliveryKey: 'dk-p13-commit',
      withUnreadFollowUp: false,
    })
    // Claim without integer turn (stored under -1), then commit on turn 3 -> must remove key from claimedInboxEvidence[-1].
    ctx.emit('agent/inbox/claimed', {
      agent: agentCommit,
      message: { id: 'm-commit', source: { idempotencyKey: 'dk-p13-commit' } },
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p13-commit', turn: 3 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-p13-commit', turn: 3, source: { idempotencyKey: 'dk-p13-commit' } })
    // Turn 3 is steer-cut; Turn 4 starts (prunes turnDeliveryEvidence[3], leaves -1 untouched if not already removed).
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p13-commit', turn: 4 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-p13-commit', turn: 4, source: { kind: 'user' } })
    const gateCommit = makeGate()
    capGates.set('sess-p13-commit', gateCommit)
    const pCommit = rt.adoptActiveDelivery(wCommit, 'sess-p13-commit', { status: 'queued', consumed: false })
    await gateCommit.entered
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-commit' })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-commit'), false, 'recordTurnDeliveryEvidence must remove committed key from claimedInboxEvidence[-1]')
    gateCommit.resolve()
    await pCommit
    assert.equal(rt.coordDb.getWork(wCommit.workId).status, 'needs_verification')

    const { work: wDisp } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p13-disp',
      sessionId: 'sess-p13-disp',
      deliveryKey: 'dk-p13-disp',
      withUnreadFollowUp: false,
    })
    ctx.emit('agent/inbox/claimed', {
      agent: agentDisposedNew,
      message: { id: 'm-disp', source: { idempotencyKey: 'dk-p13-disp' } },
      turn: 5,
    })
    // Disposing stale agentDisposedOld MUST NOT clear agentDisposedNew's claimedInboxEvidence.
    ctx.emit('agent/disposed', { agent: agentDisposedOld })
    // Now dispose matching agentDisposedNew (NOT in deferredReleaseSessions) -> MUST clear claimedInboxEvidence.
    ctx.emit('agent/disposed', { agent: agentDisposedNew })
    // Even if an agent is re-added without new claimed evidence, pre-wake archive must NOT see stale claimed evidence.
    const agentDispReborn = makeFakeAgent('sess-p13-disp', { status: 'running' })
    agents.set('sess-p13-disp', agentDispReborn)
    const gateDisp = makeGate()
    capGates.set('sess-p13-disp', gateDisp)
    const pDisp = rt.adoptActiveDelivery(wDisp, 'sess-p13-disp', { status: 'queued', consumed: false })
    await gateDisp.entered
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-disp' })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-disp'), false, 'agent/disposed for matching agent must clear claimedInboxEvidence')
    gateDisp.resolve()
    await pDisp
    assert.equal(rt.coordDb.getWork(wDisp.workId).status, 'needs_verification')

    // 3C: When liveAgent === undefined, stale open turn/claimed evidence MUST NOT retain deferred work in
    //     scheduleReleasedHeldAdoptionReconciliation or handlePreWakeSessionRelease.
    const { work: wEvictBase } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p13-ge-1',
      sessionId: 'sess-p13-gone-evict',
      deliveryKey: 'dk-p13-ge-1',
      withUnreadFollowUp: false,
    })
    const { work: wEvictTarget } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p13-ge-2',
      sessionId: 'sess-p13-gone-evict',
      deliveryKey: 'dk-p13-ge-2',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wEvictBase, 'sess-p13-gone-evict', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    assert.equal((await rt.adoptActiveDelivery(wEvictTarget, 'sess-p13-gone-evict', { status: 'queued', consumed: false })).held, true)
    // Remove agent before permanent release, leaving only stale claimed evidence in memory (turn undefined -> -1).
    agents.delete('sess-p13-gone-evict')
    ctx.emit('agent/inbox/claimed', {
      agent: agentGoneEvict,
      message: { id: 'm-ge-2', source: { idempotencyKey: 'dk-p13-ge-2' } },
    })
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-gone-evict' })
    await settle(40)

    assert.equal(rt.hasActiveSessionClaim('sess-p13-gone-evict'), false, 'evicted reconciliation must not retain when liveAgent is undefined')
    assert.equal(rt.coordDb.getWork(wEvictTarget.workId).status, 'needs_verification')
    assert.equal(rt.coordDb.getWork(wEvictTarget.workId).pauseReason, 'session_released_while_held')

    const { work: wPwGone } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p13-gpw',
      sessionId: 'sess-p13-gone-pw',
      deliveryKey: 'dk-p13-gpw',
      withUnreadFollowUp: false,
    })
    const gatePwGone = makeGate()
    capGates.set('sess-p13-gone-pw', gatePwGone)
    const pPwGone = rt.adoptActiveDelivery(wPwGone, 'sess-p13-gone-pw', { status: 'queued', consumed: false })
    await gatePwGone.entered
    // Seed claimed evidence then remove liveAgent before archive & gate resolve.
    ctx.emit('agent/inbox/claimed', {
      agent: agentGonePreWake,
      message: { id: 'm-gpw', source: { idempotencyKey: 'dk-p13-gpw' } },
      turn: 9,
    })
    agents.delete('sess-p13-gone-pw')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-gone-pw' })
    gatePwGone.resolve()
    await pPwGone

    assert.equal(rt.hasActiveSessionClaim('sess-p13-gone-pw'), false, 'handlePreWakeSessionRelease must require liveAgent !== undefined before treating open evidence as live')
    assert.equal(rt.coordDb.getWork(wPwGone.workId).status, 'needs_verification')
    assert.equal(rt.coordDb.getWork(wPwGone.workId).pauseReason, 'session_released_while_held')
  })

  it('Auto-Review P2 #2: reconcileEvictedWithD2 settles completed child works with buildTerminalResultMeta, attachLong, resultRef, answerText consume, and markWorkDeliveredPairs', async () => {
    const agent = makeFakeAgent('sess-p22-settle', { status: 'running' })
    const parentAgent = makeFakeAgent('sess-p22-parent', { status: 'idle' })
    const agents = new Map([
      ['sess-p22-settle', agent],
      ['sess-p22-parent', parentAgent],
    ])
    const attachedCalls = []
    const stagedCommits = []
    const answerCalls = []
    const deliveredPairs = []
    const settledEvents = []

    const longBody = 'Evicted completed nested report.\n'.repeat(Math.ceil((Math.max(MESSAGE_INLINE_MAX, TEXT_KEPT) + 500) / 33))
    let heldAnswer = longBody

    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        botOf: id => ({ id, name: id === 'worker-p22' ? 'WorkerP22' : 'LeadP22' }),
        async attachLong(text, name) {
          attachedCalls.push({ name, length: text.length })
          return {
            text: `${text.slice(0, 100)}... [attached]`,
            files: [{ name, path: `/tmp/${name}` }],
            length: text.length,
            displayLength: 100,
          }
        },
        async keepResultAsync(workId, text, { onStaged } = {}) {
          onStaged?.(1)
          return `results/${workId}.txt`
        },
        ensureStagedResultFile(_workId, ref, _text, { expectedGen } = {}) {
          return { ref, gen: expectedGen ?? 1 }
        },
        commitStagedResultFile(workId, ref, text) {
          stagedCommits.push({ workId, ref, length: text.length })
        },
        answerText(workId, raw, _sender, { consume = false } = {}) {
          answerCalls.push({ workId, consume })
          if (workId !== 'w-p22-child') return raw
          const out = heldAnswer ?? raw
          if (consume) heldAnswer = undefined
          return out
        },
        markPairExchangeDelivered(entry) {
          deliveredPairs.push(entry)
        },
      },
    })
    rt.onWorkSettled(ev => settledEvents.push(ev))

    const fgMain = rt.coordDb.ensureForegroundWork({
      botId: 'main-p22', workId: 'fg:main-p22', logicalAddress: 'foreground:main-p22', sessionId: 'sess-p22-main',
    }).work
    const parentWork = rt.coordDb.createWork({
      workId: 'w-p22-parent',
      workRef: 'W-P22-P',
      botId: 'lead-p22',
      kind: 'task',
      logicalAddress: 'task:w-p22-parent',
      sessionId: 'sess-p22-parent',
      parentWorkId: fgMain.workId,
      status: 'waiting',
    }).work
    const childWork = rt.coordDb.createWork({
      workId: 'w-p22-child',
      workRef: 'W-P22-C',
      botId: 'worker-p22',
      kind: 'task',
      logicalAddress: 'task:w-p22-child',
      sessionId: 'sess-p22-settle',
      parentWorkId: parentWork.workId,
      goal: 'Produce full evicted report',
    }).work
    rt.coordDb.createCall({
      callId: 'c-p22-nested',
      parentWorkId: parentWork.workId,
      childWorkId: childWork.workId,
      callerBotId: 'lead-p22',
      calleeBotId: 'worker-p22',
      returnAddress: parentWork.logicalAddress,
    })
    rt.coordDb.receiveMessage({
      workId: childWork.workId,
      kind: 'request',
      bodyPreview: 'Produce full evicted report',
      payload: {
        role: 'request',
        text: 'Produce full evicted report',
        pairExchange: { id: 'pe-p22-child', from: 'lead-p22', to: 'worker-p22', work: childWork.workId },
      },
      wake: true,
    })
    const childClaim = rt.coordDb.claimReady({ workId: childWork.workId })
    rt.coordDb.beginDeliveryAttempt({
      workId: childWork.workId,
      claimToken: childClaim.claimToken,
      throughSeq: childClaim.claimedInboxSeq,
      idempotencyKey: 'dk-p22-child',
      sessionId: 'sess-p22-settle',
    })
    const childRunning = rt.coordDb.getWork(childWork.workId)

    const { work: wBlocker } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p22-block',
      sessionId: 'sess-p22-settle',
      deliveryKey: 'dk-p22-block',
      withUnreadFollowUp: false,
    })
    ctx.sessionController.deliveryStatus = async ({ idempotencyKey } = {}) => {
      if (idempotencyKey === 'dk-p22-child') {
        return { status: 'completed', consumed: true, turn: 2, assistantText: 'raw-short-placeholder' }
      }
      return { status: 'not_found', consumed: false }
    }

    assert.equal((await rt.adoptActiveDelivery(wBlocker, 'sess-p22-settle', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p22-settle', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-p22-settle', turn: 1, source: { idempotencyKey: 'dk-p22-block' } })
    assert.equal((await rt.adoptActiveDelivery(childRunning, 'sess-p22-settle', { status: 'queued', consumed: false })).held, true)

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p22-settle' })
    agent.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-p22-settle', turn: 1, reasonKind: 'completed', text: 'blocker done' })
    await settle(60)

    assert.equal(rt.coordDb.getWork(childWork.workId).status, 'done')
    assert.equal(settledEvents.some(e => e.work?.workId === childWork.workId && e.outcome === 'done'), true)
    assert.equal(attachedCalls.length, 1, 'reconcileEvictedWithD2 must invoke rt.attachLong for long completed replies')
    assert.equal(attachedCalls[0].name, 'Answer from WorkerP22.txt')
    assert.equal(stagedCommits.length, 1, 'reconcileEvictedWithD2 must stage and commit resultRef for non-foreground parent')
    assert.equal(stagedCommits[0].ref, `results/${childWork.workId}.txt`)
    assert.equal(answerCalls.some(c => c.workId === childWork.workId && c.consume === true), true, 'reconcileEvictedWithD2 must consume rt.answerText on settlement')
    assert.equal(deliveredPairs.some(p => p.id === 'pe-p22-child'), true, 'reconcileEvictedWithD2 must mark pair exchanges delivered')

    const nestedCall = rt.coordDb.listCalls({ parentWorkId: parentWork.workId }).find(c => c.childWorkId === childWork.workId)
    assert.equal(nestedCall.resultRef, `results/${childWork.workId}.txt`)
    assert.equal(nestedCall.resultSummary.length, TEXT_KEPT)

    const parentInbox = rt.coordDb.listInbox(parentWork.workId, { unreadOnly: false })
    const replyMsg = parentInbox.find(m => m.payload?.replyTo === childWork.workId)
    assert.ok(replyMsg, 'parent must receive formatted terminal reply message')
    assert.equal(replyMsg.payload.role, 'reply')
    assert.equal(replyMsg.payload.workRef, 'W-P22-C')
    assert.equal(replyMsg.payload.senderName, 'WorkerP22')
    assert.equal(replyMsg.payload.files?.[0]?.name, 'Answer from WorkerP22.txt')
    assert.equal(replyMsg.payload.resultLength, longBody.length)
    assert.match(replyMsg.payload.renderedText, /\[attached\]/)
  })

  it('Auto-Review P2 #3: reconcileEvictedWithD2 kicks scheduler immediately when dead-delivery reconciliation requeues a non-archived work', async () => {
    const agent = makeFakeAgent('sess-p23-requeue', { status: 'running', queueInInbox: true })
    const agents = new Map([['sess-p23-requeue', agent]])
    const { ctx, rt } = makeHarness({ agents })
    ctx.workspaceRegistry = { archivedSessionIds: [] }

    const { work: w1 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p23-1',
      sessionId: 'sess-p23-requeue',
      deliveryKey: 'dk-p23-1',
      withUnreadFollowUp: false,
    })
    const { work: w2 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p23-2',
      sessionId: 'sess-p23-requeue',
      deliveryKey: 'dk-p23-2',
      withUnreadFollowUp: false,
    })
    ctx.sessionController.deliveryStatus = async ({ idempotencyKey } = {}) => {
      if (idempotencyKey === 'dk-p23-2') return { status: 'not_found', consumed: false }
      return { status: 'queued', consumed: false }
    }

    assert.equal((await rt.adoptActiveDelivery(w1, 'sess-p23-requeue', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p23-requeue', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-p23-requeue', turn: 1, source: { idempotencyKey: 'dk-p23-1' } })
    assert.equal((await rt.adoptActiveDelivery(w2, 'sess-p23-requeue', { status: 'queued', consumed: false })).held, true)

    // Non-archived permanent release -> Turn 1 ends -> scheduleReleasedHeldAdoptionReconciliation gets D2 not_found ->
    // reconciles to requeue AND immediately kicks scheduler (without waiting for periodic reconciler)!
    rt.releaseSession('sess-p23-requeue', { reason: 'released', force: true })
    agent.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-p23-requeue', turn: 1, reasonKind: 'completed', text: 'w1 done' })
    await settle(60)

    assert.equal(agent.followups.length, 1, 'reconcileEvictedWithD2 must kick scheduler immediately after requeue on a non-archived session')
    const afterW2 = rt.coordDb.getWork(w2.workId)
    assert.equal(afterW2.status, 'running')
    assert.notEqual(afterW2.activeDeliveryKey, 'dk-p23-2', 're-dispatched work must receive a fresh delivery key')
  })

  it('Round 2 #1a: transient flush failure on unarchive tracks dirty session and auto-recovers via bounded retry once flush succeeds', async () => {
    const agent = makeFakeAgent('sess-r2-flush-retry', { status: 'idle', queueInInbox: true })
    const agents = new Map([['sess-r2-flush-retry', agent]])
    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        schedulerRetryInitialMs: 15,
        schedulerRetryMaxMs: 40,
      },
    })
    const archivedSet = new Set(['sess-r2-flush-retry'])
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

    let flushAttempts = 0
    ctx.sessions = {
      async flush() {
        flushAttempts += 1
        // First two flushes fail after in-memory inbox.remove(); third flush succeeds.
        return flushAttempts >= 3
      },
    }

    const { work } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r2-1a',
      sessionId: 'sess-r2-flush-retry',
      deliveryKey: 'dk-r2-1a',
      withUnreadFollowUp: false,
    })
    rt.coordDb.pauseWork(work.workId, {
      status: 'needs_verification',
      reason: 'session_released_while_held',
      detail: {
        sessionId: 'sess-r2-flush-retry',
        deliveryKey: 'dk-r2-1a',
        releaseReason: 'archived',
        deliveryStatus: 'queued',
      },
    })
    agent.inbox.nextTurn.push({
      id: 'parked-r2-1a',
      content: [{ type: 'text', text: 'parked before unarchive' }],
      source: {
        kind: SOURCE_KIND,
        coordWorkId: work.workId,
        idempotencyKey: 'dk-r2-1a',
        coordClaimToken: work.claimToken,
        coordDeliveryKey: 'dk-r2-1a',
      },
    })

    // Emit workspace/session-unarchiving ONCE and clear archive snapshot (real DSH flow).
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-r2-flush-retry' })
    ctx.workspaceRegistry.archivedSessionIds = new Set()
    await settle(10)

    assert.equal(agent.inbox.nextTurn.length, 0, 'first attempt removes parked entry in memory')
    assert.equal(flushAttempts >= 1, true)
    assert.equal(rt.coordDb.getWork(work.workId).status, 'needs_verification', 'must NOT resume while durable flush is still failing')
    assert.equal(agent.followups.length, 0)

    // Without re-emitting unarchive, bounded retry flushes the dirty session and resumes the work once flush succeeds.
    await settle(140)

    assert.equal(flushAttempts >= 3, true, 'bounded retry must re-flush dirty session even after parked entry is gone from memory')
    assert.equal(agent.followups.length, 1, 'work must auto-recover and dispatch once after durable flush succeeds')
    const after = rt.coordDb.getWork(work.workId)
    assert.equal(after.status, 'running')
    assert.notEqual(after.activeDeliveryKey, 'dk-r2-1a')
  })

  it('Round 2 #1b: reconcileScheduler and recoverUnarchivedHeldWorks recover archived held work after restart without touching non-archive or still-archived pauses', async () => {
    const agentRecovered = makeFakeAgent('sess-r2-restart-ok', { status: 'idle', queueInInbox: true })
    const agentStillArch = makeFakeAgent('sess-r2-restart-arch', { status: 'idle', queueInInbox: true })
    const agentPartSwitch = makeFakeAgent('sess-r2-restart-part', { status: 'idle', queueInInbox: true })
    const agents = new Map([
      ['sess-r2-restart-ok', agentRecovered],
      ['sess-r2-restart-arch', agentStillArch],
      ['sess-r2-restart-part', agentPartSwitch],
    ])
    const { ctx, rt } = makeHarness({ agents })
    // Simulate post-restart state: sess-r2-restart-ok was unarchived, sess-r2-restart-arch is still archived,
    // and workspace/session-unarchiving will NEVER re-fire for already-unarchived sessions.
    ctx.workspaceRegistry = { archivedSessionIds: new Set(['sess-r2-restart-arch']) }

    const seedPaused = (sid, botId, dk, releaseReason) => {
      const { work } = createStrandedRunningWork(rt.coordDb, {
        botId,
        sessionId: sid,
        deliveryKey: dk,
        withUnreadFollowUp: false,
      })
      rt.coordDb.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'session_released_while_held',
        detail: {
          sessionId: sid,
          deliveryKey: dk,
          releaseReason,
          deliveryStatus: 'queued',
          inboxRemoved: true,
        },
      })
      return work
    }

    const wOk = seedPaused('sess-r2-restart-ok', 'b-r2-ok', 'dk-r2-ok', 'archived')
    const wArch = seedPaused('sess-r2-restart-arch', 'b-r2-arch', 'dk-r2-arch', 'archived')
    const wPart = seedPaused('sess-r2-restart-part', 'b-r2-part', 'dk-r2-part', 'part-switched')

    // Call reconcileScheduler (periodic sweep / post-restart recovery).
    rt.reconcileScheduler({ kick: true })
    await settle(60)

    assert.equal(agentRecovered.followups.length, 1, 'unarchived held work must recover via reconcileScheduler after restart')
    assert.equal(rt.coordDb.getWork(wOk.workId).status, 'running')
    assert.equal(rt.coordDb.getWork(wArch.workId).status, 'needs_verification', 'still-archived session must stay paused')
    assert.equal(agentStillArch.followups.length, 0)
    assert.equal(rt.coordDb.getWork(wPart.workId).status, 'needs_verification', 'non-archive part-switched pause must NOT be auto-resumed')
    assert.equal(agentPartSwitch.followups.length, 0)

    // Also verify startup adoptLiveWork helper `recoverUnarchivedHeldWorks({ force: true })` resolves cleanly for a second unarchived work.
    const wStartup = seedPaused('sess-r2-restart-arch', 'b-r2-startup', 'dk-r2-startup', 'task-archived')
    ctx.workspaceRegistry.archivedSessionIds = new Set()
    const res = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb, force: true })
    assert.equal(res.launched, 2, 'both previously-archived works on sess-r2-restart-arch must launch once unarchived')
    await res.promise
    await settle(40)
    assert.notEqual(rt.coordDb.getWork(wArch.workId).status, 'needs_verification')
    assert.notEqual(rt.coordDb.getWork(wStartup.workId).status, 'needs_verification')
  })

  it('Round 2 #2: moveSilentNotes isolates each rebindSession in its own transaction and stops on SQLITE_BUSY', () => {
    const { rt } = makeHarness()
    const makeWork = (botId) => rt.coordDb.createWork({
      botId,
      kind: 'task',
      sessionId: 'sess-move-src',
      priority: 'interactive',
    }).work

    const w1 = makeWork('b-mv-1')
    const w2 = makeWork('b-mv-2')
    const w3 = makeWork('b-mv-3')
    const w4 = makeWork('b-mv-4')
    assert.ok(w1 && w2 && w3 && w4)

    // Bind test behaviors to the actual iteration order of `listWorks` so the
    // assertions stay deterministic regardless of SQLite timestamp tie-breaking.
    const [wFailId, wOkId, wBusyId, wSkippedId] = rt.coordDb
      .listWorks({ limit: 500 })
      .filter(w => w.sessionId === 'sess-move-src')
      .map(w => w.workId)
    assert.ok(wFailId && wOkId && wBusyId && wSkippedId)

    const origRebind = rt.coordDb.rebindSession.bind(rt.coordDb)
    const attempted = []
    rt.coordDb.rebindSession = (workId, toSessionId) => {
      attempted.push(workId)
      if (workId === wFailId) {
        // Perform a real SQLite write inside wFailId's transaction, then fail mid-operation:
        // per-item transaction isolation must roll back wFailId cleanly without affecting wOkId.
        origRebind(workId, toSessionId)
        throw new Error('simulated mid-rebind failure on first work')
      }
      if (workId === wBusyId) {
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
      }
      return origRebind(workId, toSessionId)
    }

    rt.moveSilentNotes('sess-move-src', 'sess-move-dst')

    assert.equal(rt.coordDb.getWork(wFailId).sessionId, 'sess-move-src', 'first work partial write must roll back inside its own transaction')
    assert.equal(rt.coordDb.getWork(wOkId).sessionId, 'sess-move-dst', 'second work independent transaction must commit despite first work failure')
    assert.equal(rt.coordDb.getWork(wBusyId).sessionId, 'sess-move-src', 'third work failed with SQLITE_BUSY')
    assert.equal(attempted.includes(wSkippedId), false, 'moveSilentNotes must break immediately on SQLITE_BUSY without stalling on remaining works')
    assert.equal(rt.coordDb.getWork(wSkippedId).sessionId, 'sess-move-src')
  })

  it('Round 2 #3: reconcileScheduler breaks + backs off on SQLITE_BUSY, and evicted release reconciliation retries remaining entries on SQLITE_BUSY', async () => {
    // 3A: reconcileScheduler breaks immediately on first SQLITE_BUSY instead of looping over remaining works.
    const agent1 = makeFakeAgent('sess-r2-busy-1', { status: 'idle' })
    const agent2 = makeFakeAgent('sess-r2-busy-2', { status: 'idle' })
    const agent3 = makeFakeAgent('sess-r2-busy-3', { status: 'idle' })
    const agentsA = new Map([
      ['sess-r2-busy-1', agent1],
      ['sess-r2-busy-2', agent2],
      ['sess-r2-busy-3', agent3],
    ])
    const { rt: rtA } = makeHarness({ agents: agentsA })
    const { work: wb1 } = createStrandedRunningWork(rtA.coordDb, { botId: 'b-busy-1', sessionId: 'sess-r2-busy-1', deliveryKey: 'dk-busy-1', withUnreadFollowUp: true })
    const { work: wb2 } = createStrandedRunningWork(rtA.coordDb, { botId: 'b-busy-2', sessionId: 'sess-r2-busy-2', deliveryKey: 'dk-busy-2', withUnreadFollowUp: true })
    const { work: wb3 } = createStrandedRunningWork(rtA.coordDb, { botId: 'b-busy-3', sessionId: 'sess-r2-busy-3', deliveryKey: 'dk-busy-3', withUnreadFollowUp: true })

    const origRequeue = rtA.coordDb.requeueStrandedRunningWork.bind(rtA.coordDb)
    const touched = []
    rtA.coordDb.requeueStrandedRunningWork = (workId, opts) => {
      touched.push(workId)
      if (touched.length === 1) {
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
      }
      return origRequeue(workId, opts)
    }

    const resA = rtA.reconcileScheduler({ kick: true })
    assert.equal(resA.busy, true, 'reconcileScheduler must surface busy: true on SQLITE_BUSY')
    assert.equal(resA.kicked, false)
    assert.equal(touched.length, 1, 'reconcileScheduler must break out of running-works sweep on first SQLITE_BUSY')
    assert.equal([wb1.workId, wb2.workId, wb3.workId].includes(touched[0]), true)

    // 3B: scheduleReleasedHeldAdoptionReconciliation retries remaining evicted entries on SQLITE_BUSY.
    const agentEv = makeFakeAgent('sess-r2-evict-busy', { status: 'running', queueInInbox: true })
    const agentsB = new Map([['sess-r2-evict-busy', agentEv]])
    const { ctx: ctxB, rt: rtB } = makeHarness({
      agents: agentsB,
      overrides: {
        schedulerRetryInitialMs: 15,
        schedulerRetryMaxMs: 40,
      },
    })
    ctxB.workspaceRegistry = { archivedSessionIds: new Set(['sess-r2-evict-busy']) }

    const { work: wRun } = createStrandedRunningWork(rtB.coordDb, { botId: 'b-ev-run', sessionId: 'sess-r2-evict-busy', deliveryKey: 'dk-ev-run', withUnreadFollowUp: false })
    const { work: wEv1 } = createStrandedRunningWork(rtB.coordDb, { botId: 'b-ev-1', sessionId: 'sess-r2-evict-busy', deliveryKey: 'dk-ev-1', withUnreadFollowUp: false })
    const { work: wEv2 } = createStrandedRunningWork(rtB.coordDb, { botId: 'b-ev-2', sessionId: 'sess-r2-evict-busy', deliveryKey: 'dk-ev-2', withUnreadFollowUp: false })

    assert.equal((await rtB.adoptActiveDelivery(wRun, 'sess-r2-evict-busy', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rtB.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r2-evict-busy', turn: 1 })
    rtB.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r2-evict-busy', turn: 1, source: { idempotencyKey: 'dk-ev-run' } })
    assert.equal((await rtB.adoptActiveDelivery(wEv1, 'sess-r2-evict-busy', { status: 'queued', consumed: false })).held, true)
    assert.equal((await rtB.adoptActiveDelivery(wEv2, 'sess-r2-evict-busy', { status: 'queued', consumed: false })).held, true)

    const origGetWork = rtB.coordDb.getWork.bind(rtB.coordDb)
    let injectedBusy = false
    rtB.coordDb.getWork = (workId) => {
      if (workId === wEv2.workId && !injectedBusy && agentEv.status === 'idle') {
        injectedBusy = true
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
      }
      return origGetWork(workId)
    }

    ctxB.emit('workspace/session-archived', { sessionId: 'sess-r2-evict-busy' })
    agentEv.status = 'idle'
    rtB.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r2-evict-busy', turn: 1, reasonKind: 'completed', text: 'done' })
    await settle(100)

    assert.equal(injectedBusy, true)
    assert.equal(rtB.coordDb.getWork(wEv1.workId).status, 'needs_verification', 'first evicted entry must pause')
    assert.equal(rtB.coordDb.getWork(wEv2.workId).status, 'needs_verification', 'remaining evicted entry must be retried after SQLITE_BUSY instead of dropped')
  })

  it('Round 2 #4: alreadyClaimed direct continuation aborted before send releases SQLite claim, and dispatch error.archived requeues instead of failing', async () => {
    // 4A: alreadyClaimed: true, reusedInMemory: false direct continuation released while awaiting ensureCapabilities.
    const agent = makeFakeAgent('sess-r2-dc-ac', { status: 'idle', queueInInbox: true })
    const agents = new Map([['sess-r2-dc-ac', agent]])
    let releaseCapGate
    const capEntered = new Promise((resolve) => { releaseCapGate = resolve })
    let resolveCap
    const capPromise = new Promise((resolve) => { resolveCap = resolve })

    const { rt } = makeHarness({
      agents,
      overrides: {
        ensureCapabilities: async (sid) => {
          if (sid === 'sess-r2-dc-ac') {
            releaseCapGate()
            await capPromise
          }
        },
      },
    })

    const { work } = rt.coordDb.createWork({
      botId: 'b-r2-dc',
      kind: 'task',
      sessionId: 'sess-r2-dc-ac',
      priority: 'interactive',
    })
    const ctok = 'ctok-r2-dc-ac'
    const dk = 'dk-r2-dc-ac'
    // Claim in SQLite directly so activeClaims in memory is EMPTY (producing alreadyClaimed: true, reusedInMemory: false).
    const preClaim = rt.coordDb.claimDirectContinuation({
      workId: work.workId,
      owner: 'user-card-reply',
      sessionId: 'sess-r2-dc-ac',
      idempotencyKey: dk,
      continuationToken: ctok,
    })
    assert.equal(preClaim.claimed, true)
    assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
    assert.equal(rt.hasActiveSessionClaim('sess-r2-dc-ac'), false)

    rt.coordDb.updateWorkMeta(work.workId, meta => ({
      ...meta,
      pendingDirectContinuations: [{
        idempotencyKey: dk,
        continuationToken: ctok,
        sessionId: 'sess-r2-dc-ac',
        workId: work.workId,
        state: 'pending',
        content: [{ type: 'text', text: 'resume continuation' }],
        source: { kind: SOURCE_KIND, coordWorkId: work.workId, coordDirectContinuation: true, idempotencyKey: dk, coordContinuationToken: ctok },
        createdAt: Date.now(),
      }],
    }))

    const pumpPromise = rt.scanPendingDirectContinuations()
    await capEntered
    // Permanent release fires before sendAttempted!
    rt.releaseSession('sess-r2-dc-ac', { reason: 'part-switched', force: true })
    resolveCap()
    await pumpPromise
    await settle(20)

    const afterDc = rt.coordDb.getWork(work.workId)
    assert.equal(afterDc.status, 'idle', 'alreadyClaimed (reusedInMemory: false) continuation aborted before send must yield SQLite claim instead of stranding in running')
    assert.equal(afterDc.claimToken, null)
    assert.equal(afterDc.activeDeliveryKey, null)
    assert.equal(rt.hasActiveSessionClaim('sess-r2-dc-ac'), false)

    // 4A-ii: Same path when ensureCapabilities rejects after release (!sendAttempted catch branch).
    let releaseCapGateErr
    const capEnteredErr = new Promise((resolve) => { releaseCapGateErr = resolve })
    let rejectCapErr
    const capPromiseErr = new Promise((_, reject) => { rejectCapErr = reject })
    const agentErr = makeFakeAgent('sess-r2-dc-err', { status: 'idle', queueInInbox: true })
    const { rt: rtErr } = makeHarness({
      agents: new Map([['sess-r2-dc-err', agentErr]]),
      overrides: {
        ensureCapabilities: async (sid) => {
          if (sid === 'sess-r2-dc-err') {
            releaseCapGateErr()
            await capPromiseErr
          }
        },
      },
    })
    const { work: wErr } = rtErr.coordDb.createWork({
      botId: 'b-r2-dc-err',
      kind: 'task',
      sessionId: 'sess-r2-dc-err',
      priority: 'interactive',
    })
    const ctokErr = 'ctok-r2-dc-err'
    const dkErr = 'dk-r2-dc-err'
    assert.equal(rtErr.coordDb.claimDirectContinuation({
      workId: wErr.workId,
      owner: 'user-card-reply',
      sessionId: 'sess-r2-dc-err',
      idempotencyKey: dkErr,
      continuationToken: ctokErr,
    }).claimed, true)
    rtErr.coordDb.updateWorkMeta(wErr.workId, meta => ({
      ...meta,
      pendingDirectContinuations: [{
        idempotencyKey: dkErr,
        continuationToken: ctokErr,
        sessionId: 'sess-r2-dc-err',
        workId: wErr.workId,
        state: 'pending',
        content: [{ type: 'text', text: 'resume after cap error' }],
        source: { kind: SOURCE_KIND, coordWorkId: wErr.workId, coordDirectContinuation: true, idempotencyKey: dkErr, coordContinuationToken: ctokErr },
        createdAt: Date.now(),
      }],
    }))
    const errPumpPromise = rtErr.scanPendingDirectContinuations()
    await capEnteredErr
    rtErr.releaseSession('sess-r2-dc-err', { reason: 'archived', force: true })
    rejectCapErr(new Error('capability check aborted after release'))
    await errPumpPromise
    await settle(20)
    const afterDcErr = rtErr.coordDb.getWork(wErr.workId)
    assert.equal(afterDcErr.status, 'idle', '!sendAttempted catch after release must also release alreadyClaimed SQLite claim')
    assert.equal(afterDcErr.claimToken, null)
    assert.equal(afterDcErr.activeDeliveryKey, null)

    // 4B: dispatchClaimedWork catching error.archived === true must reconcile back to queued instead of failing permanently.
    const { rt: rtB } = makeHarness({
      overrides: {
        resolveAgent: async () => {
          throw Object.assign(new Error('Session is archived'), { code: 'session/not_found', archived: true })
        },
      },
    })
    const { work: wArchErr } = rtB.coordDb.createWork({
      botId: 'b-r2-arch-err',
      kind: 'task',
      sessionId: 'sess-r2-arch-err',
      priority: 'interactive',
    })
    rtB.coordDb.receiveMessage({
      workId: wArchErr.workId,
      kind: 'request',
      bodyPreview: 'task prompt',
      payload: { text: 'task prompt' },
      wake: true,
    })

    await rtB.kickScheduler({ workId: wArchErr.workId })
    await settle(40)

    const afterArchErr = rtB.coordDb.getWork(wArchErr.workId)
    assert.equal(afterArchErr.status, 'queued', 'error.archived === true must requeue work instead of failing it permanently')
    assert.equal(afterArchErr.claimToken, null)
  })

  it('Round 2 #5: rt.pastOwners is not treated as archived, stale Classic unarchivingSessions entries are pruned, and Classic inbox claims are ignored', async () => {
    const agentPast = makeFakeAgent('sess-r2-past-owner', { status: 'idle', queueInInbox: true })
    const agentClassic = makeFakeAgent('sess-r2-classic', { status: 'idle', queueInInbox: true })
    const agents = new Map([
      ['sess-r2-past-owner', agentPast],
      ['sess-r2-classic', agentClassic],
    ])
    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        pastOwners: new Set(['sess-r2-past-owner']),
        isTeamSession: sid => sid === 'sess-r2-past-owner',
      },
    })
    const snap1 = new Set(['sess-r2-classic'])
    ctx.workspaceRegistry = { archivedSessionIds: snap1 }

    // 5A: sess-r2-past-owner is in rt.pastOwners but NOT archived -> scheduler must claim and dispatch it.
    const { work: wPast } = rt.coordDb.createWork({
      botId: 'b-r2-past',
      kind: 'task',
      sessionId: 'sess-r2-past-owner',
      priority: 'interactive',
    })
    rt.coordDb.receiveMessage({
      workId: wPast.workId,
      kind: 'request',
      bodyPreview: 'past owner prompt',
      payload: { text: 'past owner prompt' },
      wake: true,
    })
    await rt.kickScheduler({ workId: wPast.workId })
    await settle(40)

    assert.equal(agentPast.followups.length, 1, 'rt.pastOwners membership must NOT cause isSessionKnownArchived to block dispatch')
    assert.equal(rt.coordDb.getWork(wPast.workId).status, 'running')

    // 5B: Classic session unarchives (captures WeakRef to snap1), then registry advances to snap2 (unarchived),
    // then later re-archives into snap3 -> stale snap1 entry must be pruned and snap3 must be recognized as archived.
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-r2-classic' })
    ctx.workspaceRegistry.archivedSessionIds = new Set()
    rt.reconcileScheduler({ kick: false })
    ctx.workspaceRegistry.archivedSessionIds = new Set(['sess-r2-classic'])

    const { work: wClassicArch } = rt.coordDb.createWork({
      botId: 'b-r2-classic',
      kind: 'task',
      sessionId: 'sess-r2-classic',
      priority: 'interactive',
    })
    rt.coordDb.receiveMessage({
      workId: wClassicArch.workId,
      kind: 'request',
      bodyPreview: 'classic archived prompt',
      payload: { text: 'classic archived prompt' },
      wake: true,
    })
    await rt.kickScheduler({ workId: wClassicArch.workId })
    await settle(30)

    assert.equal(agentClassic.followups.length, 0, 're-archived Classic session must be recognized as archived after stale unarchivingSessions entry is pruned')
    assert.equal(rt.coordDb.getWork(wClassicArch.workId).status, 'queued')

    // 5C: Non-team Classic session `agent/inbox/claimed` must not retain claimedInboxEvidence or block permanent release cleanup.
    ctx.emit('agent/inbox/claimed', {
      agent: agentClassic,
      message: { source: { idempotencyKey: 'classic-user-prompt-1' } },
      turn: 1,
    })
    assert.equal(rt.isSessionReleaseDeferred('sess-r2-classic'), false)
  })

  it('Round 2 #6: deferred permanent release preserves sibling onSessionReleased listeners and capabilities until turn ends, and cancels them on unarchive', async () => {
    const agent1 = makeFakeAgent('sess-r2-sib-1', { status: 'running', queueInInbox: true })
    const agent2 = makeFakeAgent('sess-r2-sib-2', { status: 'running', queueInInbox: true })
    const agent3 = makeFakeAgent('sess-r2-sib-3', { status: 'running', queueInInbox: true })
    const agents = new Map([
      ['sess-r2-sib-1', agent1],
      ['sess-r2-sib-2', agent2],
      ['sess-r2-sib-3', agent3],
    ])
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

    const siblingReleaseCalls = []
    const capabilityArchivedTears = []
    rt.onSessionReleased((sid, info) => {
      siblingReleaseCalls.push({ sid, reason: info?.reason })
    })
    // Mirrors capabilities.js offArchived guard.
    ctx.on('workspace/session-archived', ({ sessionId } = {}) => {
      if (rt.isSessionReleaseDeferred?.(sessionId) === true) return
      capabilityArchivedTears.push(sessionId)
    })

    const adoptRunning = async (sid, botId, dk) => {
      const { work } = createStrandedRunningWork(rt.coordDb, { botId, sessionId: sid, deliveryKey: dk, withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 1, source: { idempotencyKey: dk } })
      return work
    }

    // 6A: Live turn running on sess-r2-sib-1 -> archive defers sibling listeners -> turn/ended flushes them once!
    const w1 = await adoptRunning('sess-r2-sib-1', 'b-sib-1', 'dk-sib-1')
    archivedSet.add('sess-r2-sib-1')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-r2-sib-1' })

    assert.equal(rt.isSessionReleaseDeferred('sess-r2-sib-1'), true)
    assert.deepEqual(siblingReleaseCalls, [], 'sibling onSessionReleased listeners must NOT tear down live turn mid-execution')
    assert.deepEqual(capabilityArchivedTears, [], 'capabilities archived handler must respect isSessionReleaseDeferred')

    agent1.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r2-sib-1', turn: 1, reasonKind: 'completed', text: 'w1 finished' })
    assert.equal(rt.isSessionReleaseDeferred('sess-r2-sib-1'), false)
    assert.equal(rt.coordDb.getWork(w1.workId).status, 'done')
    await settle(20)
    assert.deepEqual(siblingReleaseCalls, [{ sid: 'sess-r2-sib-1', reason: 'archived' }], 'sibling listeners must flush once retained turn completes')

    // 6B: Live turn running on sess-r2-sib-2 -> archive defers siblings -> unarchive cancels deferred sibling release before turn ends!
    await adoptRunning('sess-r2-sib-2', 'b-sib-2', 'dk-sib-2')
    archivedSet.add('sess-r2-sib-2')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-r2-sib-2' })
    assert.equal(rt.isSessionReleaseDeferred('sess-r2-sib-2'), true)

    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-r2-sib-2' })
    archivedSet.delete('sess-r2-sib-2')
    assert.equal(rt.isSessionReleaseDeferred('sess-r2-sib-2'), false)

    agent2.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r2-sib-2', turn: 1, reasonKind: 'completed', text: 'w2 finished' })
    await settle(20)
    assert.equal(siblingReleaseCalls.filter(c => c.sid === 'sess-r2-sib-2').length, 0, 'unarchiving before turn end must cancel deferred sibling release')

    // 6C: Live turn running on sess-r2-sib-3 -> archive defers siblings -> stray idle-unload must NOT downgrade or clear deferred permanent release -> agent/disposed flushes with reason 'archived'.
    await adoptRunning('sess-r2-sib-3', 'b-sib-3', 'dk-sib-3')
    archivedSet.add('sess-r2-sib-3')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-r2-sib-3' })
    rt.releaseSession('sess-r2-sib-3', { reason: 'idle-unload', force: true })
    assert.equal(rt.isSessionReleaseDeferred('sess-r2-sib-3'), true)
    assert.equal(siblingReleaseCalls.filter(c => c.sid === 'sess-r2-sib-3').length, 0)

    ctx.emit('agent/disposed', { agent: agent3 })
    await settle(20)
    assert.deepEqual(
      siblingReleaseCalls.filter(c => c.sid === 'sess-r2-sib-3'),
      [{ sid: 'sess-r2-sib-3', reason: 'archived' }],
      'agent/disposed must flush deferred sibling release with original archived reason',
    )
  })

  it('Round 3 P1-1 + P2-5: remove_failed on idle archived Agent pauses to needs_verification without phantom activeClaims or deferredReleaseSessions across all 3 paths', async () => {
    const makeGate = () => {
      let resolve
      let enteredResolve
      const entered = new Promise(r => { enteredResolve = r })
      const promise = new Promise(r => { resolve = r })
      return { entered, enter() { enteredResolve(); return promise }, resolve }
    }

    const agentEvict = makeFakeAgent('sess-r3-rm-evict', { status: 'running', queueInInbox: true })
    const agentDirect = makeFakeAgent('sess-r3-rm-direct', { status: 'idle', queueInInbox: true })
    const agentPreWake = makeFakeAgent('sess-r3-rm-prewake', { status: 'idle', queueInInbox: true })
    agentEvict.inbox.remove = () => false
    agentDirect.inbox.remove = () => false
    agentPreWake.inbox.remove = () => false

    const agents = new Map([
      ['sess-r3-rm-evict', agentEvict],
      ['sess-r3-rm-direct', agentDirect],
      ['sess-r3-rm-prewake', agentPreWake],
    ])
    const capGates = new Map()
    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async ensureCapabilities(sid) {
          const gate = capGates.get(sid)
          if (gate) {
            capGates.delete(sid)
            await gate.enter()
          }
        },
      },
    })
    const archivedSet = new Set(['sess-r3-rm-evict', 'sess-r3-rm-direct'])
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })

    const siblingReleases = []
    rt.onSessionReleased((sid, info) => siblingReleases.push({ sid, reason: info?.reason }))

    // Path 1: scheduleReleasedHeldAdoptionReconciliation with idle archived Agent and remove_failed.
    const { work: wEvRun } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r3-ev1', sessionId: 'sess-r3-rm-evict', deliveryKey: 'dk-r3-ev1', withUnreadFollowUp: false })
    const { work: wEvHeld } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r3-ev2', sessionId: 'sess-r3-rm-evict', deliveryKey: 'dk-r3-ev2', withUnreadFollowUp: false })
    agentEvict.inbox.nextTurn.push({
      id: 'parked-r3-ev2',
      content: [{ type: 'text', text: 'parked ev2' }],
      source: { kind: SOURCE_KIND, coordWorkId: wEvHeld.workId, idempotencyKey: 'dk-r3-ev2', coordClaimToken: wEvHeld.claimToken, coordDeliveryKey: 'dk-r3-ev2' },
    })
    assert.equal((await rt.adoptActiveDelivery(wEvRun, 'sess-r3-rm-evict', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r3-rm-evict', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r3-rm-evict', turn: 1, source: { idempotencyKey: 'dk-r3-ev1' } })
    assert.equal((await rt.adoptActiveDelivery(wEvHeld, 'sess-r3-rm-evict', { status: 'queued', consumed: false })).held, true)

    ctx.emit('workspace/session-archived', { sessionId: 'sess-r3-rm-evict' })
    agentEvict.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r3-rm-evict', turn: 1, reasonKind: 'completed', text: 'ev1 done' })
    await settle(40)

    const afterEvHeld = rt.coordDb.getWork(wEvHeld.workId)
    assert.equal(afterEvHeld.status, 'needs_verification', 'idle archived Agent remove_failed in evicted sweep must pause instead of deadlocking in running')
    assert.equal(afterEvHeld.pauseReason, 'session_released_while_held')
    assert.equal(afterEvHeld.pauseDetail?.removeFailed, true)
    assert.notEqual(afterEvHeld.pauseDetail?.inboxRemoved, true)
    assert.equal(rt.hasActiveSessionClaim('sess-r3-rm-evict'), false)
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-rm-evict'), false)
    assert.equal(siblingReleases.some(c => c.sid === 'sess-r3-rm-evict'), true)

    // Path 2: recoverStrandedRunningWorkAsync with idle archived Agent and remove_failed.
    const { work: wDir } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r3-dir', sessionId: 'sess-r3-rm-direct', deliveryKey: 'dk-r3-dir', withUnreadFollowUp: false })
    agentDirect.inbox.nextTurn.push({
      id: 'parked-r3-dir',
      content: [{ type: 'text', text: 'parked dir' }],
      source: { kind: SOURCE_KIND, coordWorkId: wDir.workId, idempotencyKey: 'dk-r3-dir', coordClaimToken: wDir.claimToken, coordDeliveryKey: 'dk-r3-dir' },
    })
    const dirRes = await rt.recoverStrandedRunningWorkAsync(wDir.workId, { reason: 'test_rm_fail_idle', kick: false })
    assert.equal(dirRes.paused, true)
    const afterDir = rt.coordDb.getWork(wDir.workId)
    assert.equal(afterDir.status, 'needs_verification')
    assert.equal(afterDir.pauseReason, 'session_released_while_held')
    assert.equal(afterDir.pauseDetail?.removeFailed, true)
    assert.equal(rt.hasActiveSessionClaim('sess-r3-rm-direct'), false)
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-rm-direct'), false)

    // Path 3: handlePreWakeSessionRelease with idle archived Agent and remove_failed.
    const { work: wPw } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r3-pw', sessionId: 'sess-r3-rm-prewake', deliveryKey: 'dk-r3-pw', withUnreadFollowUp: false })
    agentPreWake.inbox.nextTurn.push({
      id: 'parked-r3-pw',
      content: [{ type: 'text', text: 'parked pw' }],
      source: { kind: SOURCE_KIND, coordWorkId: wPw.workId, idempotencyKey: 'dk-r3-pw', coordClaimToken: wPw.claimToken, coordDeliveryKey: 'dk-r3-pw' },
    })
    const pwGate = makeGate()
    capGates.set('sess-r3-rm-prewake', pwGate)
    const pPw = rt.adoptActiveDelivery(wPw, 'sess-r3-rm-prewake', { status: 'queued', consumed: false })
    await pwGate.entered
    archivedSet.add('sess-r3-rm-prewake')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-r3-rm-prewake' })
    pwGate.resolve()
    await pPw

    const afterPw = rt.coordDb.getWork(wPw.workId)
    assert.equal(afterPw.status, 'needs_verification')
    assert.equal(afterPw.pauseReason, 'session_released_while_held')
    assert.equal(afterPw.pauseDetail?.removeFailed, true)
    assert.equal(rt.hasActiveSessionClaim('sess-r3-rm-prewake'), false)
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-rm-prewake'), false)
  })

  it('Round 3 P1-2: abortWorkExecution never redrives archived/deferred Agent and defers sibling teardown until whenIdle or turn/aborted settles', async () => {
    const makeIdleControlledAgent = (sid) => {
      let resolveIdle
      const idlePromise = new Promise(r => { resolveIdle = r })
      const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
      ag.whenIdle = () => idlePromise
      ag.finishUnwind = () => {
        ag.status = 'idle'
        resolveIdle()
      }
      return ag
    }

    const agentByIdle = makeIdleControlledAgent('sess-r3-abort-idle')
    const agentByTurnEnd = makeIdleControlledAgent('sess-r3-abort-turnend')
    const agents = new Map([
      ['sess-r3-abort-idle', agentByIdle],
      ['sess-r3-abort-turnend', agentByTurnEnd],
    ])
    const redriven = []
    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        redriveInbox: ag => redriven.push(ag.id),
      },
    })
    ctx.workspaceRegistry = { archivedSessionIds: new Set(['sess-r3-abort-idle', 'sess-r3-abort-turnend']) }

    const siblingCalls = []
    rt.onSessionReleased((sid, info) => siblingCalls.push({ sid, reason: info?.reason }))

    const setupLiveWithExtraQueued = async (sid, botId, dk, ag) => {
      const { work } = createStrandedRunningWork(rt.coordDb, { botId, sessionId: sid, deliveryKey: dk, withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 1, source: { idempotencyKey: dk } })
      ag.inbox.nextTurn.push({ id: `other-queued-${sid}`, content: [{ type: 'text', text: 'remaining queued msg' }], source: { kind: SOURCE_KIND, idempotencyKey: `dk-other-${sid}` } })
      ctx.emit('workspace/session-archived', { sessionId: sid })
      assert.equal(rt.isSessionReleaseDeferred(sid), true)
      return work
    }

    // Subcase A: whenIdle settles without a prior turn/aborted event.
    const wIdle = await setupLiveWithExtraQueued('sess-r3-abort-idle', 'b-r3-ai', 'dk-r3-ai', agentByIdle)
    await rt.abortWorkExecution(wIdle.workId, { reason: 'stop during archive' })
    assert.equal(agentByIdle.cancelled.length, 1)
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-abort-idle'), true, 'deferred release must stay active while cancelled turn is still unwinding')
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r3-abort-idle'), [], 'sibling mounts must NOT be torn down mid-cancel')

    agentByIdle.finishUnwind()
    await settle(30)
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-abort-idle'), false, 'deferred release must finalize once whenIdle settles')
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r3-abort-idle'), [{ sid: 'sess-r3-abort-idle', reason: 'archived' }])
    assert.deepEqual(redriven, [], 'abortWorkExecution must NEVER redrive an archived/deferred session')

    // Subcase B: turn/aborted arrives BEFORE whenIdle settles -> finalizes once after turn/aborted and whenIdle becomes a no-op.
    const wTurnEnd = await setupLiveWithExtraQueued('sess-r3-abort-turnend', 'b-r3-at', 'dk-r3-at', agentByTurnEnd)
    await rt.abortWorkExecution(wTurnEnd.workId, { reason: 'stop during archive 2' })
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-abort-turnend'), true)
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r3-abort-turnend'), [])

    agentByTurnEnd.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/aborted', sessionId: 'sess-r3-abort-turnend', turn: 1, reasonKind: 'aborted' })
    await settle(30)
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-abort-turnend'), false)
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r3-abort-turnend'), [{ sid: 'sess-r3-abort-turnend', reason: 'archived' }])

    agentByTurnEnd.finishUnwind()
    await settle(20)
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r3-abort-turnend'), [{ sid: 'sess-r3-abort-turnend', reason: 'archived' }], 'sibling cleanup must not double-fire when whenIdle resolves after turn/aborted')
    assert.deepEqual(redriven, [])
  })

  it('Round 3 P1-3: notifyTurnLifecycle clears activeClaims/evidence and finalizes deferredReleaseSessions even when coordDb is readonly, closed, or throws on terminal turn end', async () => {
    const agentRo = makeFakeAgent('sess-r3-ro-end', { status: 'running' })
    const agentThrow = makeFakeAgent('sess-r3-throw-end', { status: 'running' })
    const agents = new Map([
      ['sess-r3-ro-end', agentRo],
      ['sess-r3-throw-end', agentThrow],
    ])
    const { ctx, rt } = makeHarness({ agents })
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => siblingCalls.push({ sid, reason: info?.reason }))

    const setupRunningArchived = async (sid, botId, dk) => {
      const { work } = createStrandedRunningWork(rt.coordDb, { botId, sessionId: sid, deliveryKey: dk, withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 1, source: { idempotencyKey: dk } })
      ctx.emit('workspace/session-archived', { sessionId: sid })
      assert.equal(rt.isSessionReleaseDeferred(sid), true)
      assert.equal(rt.hasActiveSessionClaim(sid), true)
      return work
    }

    // Subcase A: coordDb reports closed/readonly when turn/ended fires.
    const wRo = await setupRunningArchived('sess-r3-ro-end', 'b-r3-ro', 'dk-r3-ro')
    const realDb = rt.coordDb
    rt.existingCoordDb = () => ({ ...realDb, readonly: true, isClosed: () => false })
    agentRo.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r3-ro-end', turn: 1, reasonKind: 'completed', text: 'done under readonly' })
    await settle(20)

    assert.equal(rt.hasActiveSessionClaim('sess-r3-ro-end'), false, 'readonly coordDb must not leak activeClaims on turn/ended')
    assert.equal(rt.hasActiveWorkClaim(wRo.workId), false)
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-ro-end'), false, 'readonly coordDb must not wedge deferredReleaseSessions')
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r3-ro-end'), [{ sid: 'sess-r3-ro-end', reason: 'archived' }])

    // Subcase B: existingCoordDb() throws SQLITE_BUSY when turn/ended fires.
    rt.existingCoordDb = () => realDb
    const wThrow = await setupRunningArchived('sess-r3-throw-end', 'b-r3-th', 'dk-r3-th')
    rt.existingCoordDb = () => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
    }
    agentThrow.status = 'idle'
    assert.throws(() => {
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r3-throw-end', turn: 1, reasonKind: 'completed', text: 'done under busy' })
    }, /database is locked/)
    await settle(20)

    assert.equal(rt.hasActiveSessionClaim('sess-r3-throw-end'), false, 'throwing existingCoordDb must not leak activeClaims')
    assert.equal(rt.hasActiveWorkClaim(wThrow.workId), false)
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-throw-end'), false, 'throwing existingCoordDb must not wedge deferredReleaseSessions')
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r3-throw-end'), [{ sid: 'sess-r3-throw-end', reason: 'archived' }])
    rt.existingCoordDb = () => realDb
  })

  it('Round 3 P2-1: releaseSession does not double-dispatch sibling listeners when preListeners synchronously finalize a deferred release', async () => {
    const agent = makeFakeAgent('sess-r3-p21-once', { status: 'running' })
    const agents = new Map([['sess-r3-p21-once', agent]])
    const { ctx, rt } = makeHarness({ agents })
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => siblingCalls.push({ sid, reason: info?.reason }))

    const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r3-p21', sessionId: 'sess-r3-p21-once', deliveryKey: 'dk-r3-p21', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(work, 'sess-r3-p21-once', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r3-p21-once', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r3-p21-once', turn: 1, source: { idempotencyKey: 'dk-r3-p21' } })

    // First release enters deferred release.
    ctx.emit('workspace/session-archived', { sessionId: 'sess-r3-p21-once' })
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-p21-once'), true)
    assert.equal(siblingCalls.length, 0)

    // Turn stops silently (agent becomes idle) and a second releaseSession (e.g. session-pool disposeOwned) runs:
    // preListeners synchronously finalize deferred release and flush deferredSiblingReleases;
    // releaseSession must NOT dispatch sibling listeners a second time!
    agent.status = 'idle'
    rt.releaseSession('sess-r3-p21-once', { reason: 'archived', force: true })
    await settle(20)

    assert.equal(rt.isSessionReleaseDeferred('sess-r3-p21-once'), false)
    assert.equal(siblingCalls.length, 1, `sibling listener must fire exactly once, got: ${JSON.stringify(siblingCalls)}`)
    assert.deepEqual(siblingCalls[0], { sid: 'sess-r3-p21-once', reason: 'archived' })
  })

  it('Round 3 P2-2: computer/index.js preserves live-turn computer state across deferred archive and cleans it when deferred release finalizes', async () => {
    const home = makeHome()
    const grant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
    const team = {
      version: 1,
      mainBotIds: ['m1'],
      revision: 1,
      bots: {
        m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1 },
        w1: { id: 'w1', sessionId: 'w1', segments: [{ sessionId: 'w1-part-1' }], name: 'Worker', role: '', instructions: '', createdAt: 2, computer: { level: 'foreground', apps: { 'com.apple.Notes': grant } } },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    }
    writeFileSync(join(home, 'state.json'), JSON.stringify(team))
    const agentW1 = makeFakeAgent('w1', { status: 'running', queueInInbox: true })
    const agentW1Part = makeFakeAgent('w1-part-1', { status: 'running', queueInInbox: true })
    const agentsMap = new Map([
      ['w1', agentW1],
      ['w1-part-1', agentW1Part],
    ])
    const ctx = fakeContext({
      services: {
        agents: { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] },
        sessions: { async flush() {} },
      },
    })
    const rt = createRuntime(ctx, { home })
    disposers.push(() => {
      void ctx.dispose()
      if (rt.coordDb && !rt.coordDb.isClosed()) rt.coordDb.close()
    })
    await rt.load()

    // Part A: Verify real module install order puts session-lifecycle workspace/session-archived BEFORE capabilities/computer.
    const { work: wPart } = createStrandedRunningWork(rt.coordDb, { botId: 'w1', sessionId: 'w1-part-1', deliveryKey: 'dk-r3-comp-part', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(wPart, 'w1-part-1', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'w1-part-1', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'w1-part-1', turn: 1, source: { idempotencyKey: 'dk-r3-comp-part' } })
    let deferredSeenByLateListener = false
    const lateListener = ({ sessionId } = {}) => {
      if (sessionId === 'w1-part-1') deferredSeenByLateListener = rt.isSessionReleaseDeferred('w1-part-1')
    }
    const archivedSnapshot = [...(ctx.listeners.get('workspace/session-archived') ?? []), lateListener]
    for (const fn of archivedSnapshot) fn({ sessionId: 'w1-part-1' })
    assert.equal(deferredSeenByLateListener, true, 'session-lifecycle must set deferredReleaseSessions before downstream workspace/session-archived listeners')

    // Part B: Verify real computer/index.js `sessionApps` survives deferred workspace/session-archived mid-turn and clears on finalization.
    await rt.computerEndpoint('set-enabled', { enabled: true })
    const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
    const execute = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
    assert.equal(typeof gate, 'function')
    assert.equal(typeof execute, 'function')
    await execute(
      { name: 'cua_driver_native__list_windows', arguments: {}, agent: agentW1, callId: 'lw-p22-defer' },
      async () => ({ windows: [{ pid: 77, name: 'Notes', id: 'com.apple.Notes', path: '/Applications/Notes.app' }] }),
    )
    const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'w1', sessionId: 'w1', deliveryKey: 'dk-r3-comp', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(work, 'w1', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'w1', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'w1', turn: 1, source: { idempotencyKey: 'dk-r3-comp' } })

    // Force-release (as on archive/rollover) enters deferredReleaseSessions, then workspace/session-archived fires directly.
    rt.releaseSession('w1', { reason: 'archived', force: true })
    for (const fn of (ctx.listeners.get('workspace/session-archived') ?? []).slice()) fn({ sessionId: 'w1' })
    assert.equal(rt.isSessionReleaseDeferred('w1'), true)

    // Mid-turn click targeting pid:77 MUST still resolve Notes from preserved `sessionApps` and be allowed without prompting!
    let midTurnRan = false
    const midRes = await gate(
      { name: 'cua_driver_native__click', arguments: { pid: 77 }, agent: agentW1, callId: 'click-mid-turn' },
      async () => { midTurnRan = true; return 'allowed' },
    )
    assert.equal(midTurnRan, true, 'computer/index.js must preserve sessionApps across deferred workspace/session-archived')
    assert.equal(midRes, 'allowed')
    assert.equal(Object.keys(rt.computerLive().asks).length, 0)

    // Once the retained turn finishes, deferred sibling onSessionReleased MUST clean up computer session state.
    agentW1.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'w1', turn: 1, reasonKind: 'completed', text: 'computer turn done' })
    await settle(30)
    assert.equal(rt.isSessionReleaseDeferred('w1'), false)

    // Now pid:77 is no longer in `sessionApps` -> gate must refuse it (deny) instead of allowing!
    let afterEndRan = false
    const afterRes = await gate(
      { name: 'cua_driver_native__click', arguments: { pid: 77 }, agent: agentW1, callId: 'click-after-end' },
      async () => { afterEndRan = true; return 'allowed' },
    )
    assert.equal(afterEndRan, false, 'computer/index.js must clear sessionApps once deferred release finalizes')
    assert.equal(afterRes?.kind, 'deny', 'cleared sessionApps must deny unknown pid:77 instead of resolving stale Notes grant')
  })

  it('Round 3 P2-3: removeAndFlushParkedInboxDelivery flushes reloaded Session without dirty WeakMap entry on flushPendingIfMissing', async () => {
    // Fresh reloaded Agent/Session object that has NEVER been seen by markSessionInboxDirty in this process!
    const reloadedAgent = makeFakeAgent('sess-r3-reloaded', { status: 'idle', queueInInbox: true })
    const agents = new Map([['sess-r3-reloaded', reloadedAgent]])
    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        schedulerRetryInitialMs: 15,
        schedulerRetryMaxMs: 40,
      },
    })
    ctx.workspaceRegistry = { archivedSessionIds: new Set() }
    // Ensure hasDeliveryStatusBackend(sessionId) is FALSE so recovery relies on flushPendingIfMissing -> flushedPending!
    ctx.sessionController = { capabilities: {} }

    let flushCalls = 0
    ctx.sessions = {
      async flush() {
        flushCalls += 1
        // First attempt returns false (must NOT resume or clear retry); second attempt succeeds!
        return flushCalls >= 2
      },
    }

    const { work } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r3-reload',
      sessionId: 'sess-r3-reloaded',
      deliveryKey: 'dk-r3-reload',
      withUnreadFollowUp: false,
    })
    rt.coordDb.pauseWork(work.workId, {
      status: 'needs_verification',
      reason: 'session_released_while_held',
      detail: {
        sessionId: 'sess-r3-reloaded',
        deliveryKey: 'dk-r3-reload',
        releaseReason: 'archived',
        deliveryStatus: 'queued',
        flushFailed: true,
      },
    })
    // Note: reloadedAgent.inbox.nextTurn is EMPTY (parkedEntries.length === 0) and reloadedAgent.session
    // has NO entry in services.js's sessionInboxFlushState WeakMap.

    const first = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb, force: true })
    assert.equal(first.launched, 1)
    await first.promise

    assert.equal(flushCalls, 1, 'must fall back to direct sessions.flush even when sessionInboxFlushState has no WeakMap entry')
    assert.equal(rt.coordDb.getWork(work.workId).status, 'needs_verification', 'direct flush returning false must stay paused and schedule retry')
    assert.equal(reloadedAgent.followups.length, 0)

    // Bounded retry fires automatically and succeeds on attempt 2 -> work resumes and dispatches!
    await settle(90)
    assert.equal(flushCalls >= 2, true, 'retry must invoke direct flush again')
    assert.equal(reloadedAgent.followups.length, 1, 'work must resume once direct flush fallback succeeds')
    assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
  })

  it('Round 3 P2-4: session-pool disposeOwned awaits deferred sibling release cleanup triggered by agent/disposed before exiting', async () => {
    const agents = new Map()
    const { home, ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    const agentsSvc = {
      get: id => agents.get(id),
      list: () => [...agents.values()],
      async create({ sessionId }) {
        // Idle Agent with an admitted parked delivery in inbox: `canDisposeSync` allows archived
        // disposal while `dsh-adapter` defers `releaseSession` until `handle.dispose()` emits `agent/disposed`.
        const ag = makeFakeAgent(sessionId, { status: 'idle', queueInInbox: true })
        agents.set(sessionId, ag)
        return {
          agent: ag,
          async dispose() {
            agents.delete(sessionId)
            ctx.emit('agent/disposed', { agent: ag })
          },
        }
      },
      async resume() { throw new Error('unexpected resume') },
    }
    const origGet = ctx.get.bind(ctx)
    ctx.get = (name) => {
      if (name === 'agents') return agentsSvc
      if (name === 'sessions') return ctx.sessions
      if (name === 'sessionQuery') return { async observeSession() { return {} } }
      if (name === 'agentDefaultModel') return { currentSelection: () => undefined }
      return origGet(name)
    }
    installSessionPool(rt)

    const { sessionId } = await rt.createManagedSession({ cwd: home })

    let resolveSiblingCleanup
    const siblingCleanupDone = new Promise(r => { resolveSiblingCleanup = r })
    let siblingCleanupFinished = false
    let siblingStarted = false
    let inDispose = false
    ctx.on('agent/disposed', ({ agent }) => {
      if (agent?.id === sessionId) {
        inDispose = true
        rt.releaseSession(sessionId, { reason: 'archived', force: true })
      }
    })
    rt.onSessionReleased(async (sid) => {
      if (sid !== sessionId || !inDispose) return
      siblingStarted = true
      await siblingCleanupDone
      siblingCleanupFinished = true
    })

    archivedSet.add(sessionId)

    let evictSettled = false
    const evictPromise = rt.evictIdleSessions({ forceIds: [sessionId], allowFollowed: true }).then((res) => {
      evictSettled = true
      return res
    })

    await settle(30)
    assert.equal(siblingStarted, true, 'agent/disposed inside handle.dispose() must trigger async sibling cleanup')
    assert.equal(siblingCleanupFinished, false)
    assert.equal(rt.isSessionDisposing(sessionId), true, 'disposing guard must remain active while async sibling cleanup triggered by agent/disposed runs')
    assert.equal(evictSettled, false, 'disposeOwned must await async sibling release cleanup triggered by agent/disposed before exiting')

    resolveSiblingCleanup()
    const evictRes = await evictPromise
    assert.equal(siblingCleanupFinished, true)
    assert.equal(rt.isSessionDisposing(sessionId), false)
    assert.deepEqual(evictRes.evicted, [sessionId])
  })

  it('Round 3 P2-6: movePartDeliveryClaim with explicitCommit does not finalize deferred source before async rollback and finalizes cleanly on commit()', async () => {
    const agentOldRoll = makeFakeAgent('sess-r3-mp-old-roll', { status: 'idle', queueInInbox: true })
    const agentNewRoll = makeFakeAgent('sess-r3-mp-new-roll', { status: 'idle', queueInInbox: true })
    const agentOldCommit = makeFakeAgent('sess-r3-mp-old-commit', { status: 'idle', queueInInbox: true })
    const agentNewCommit = makeFakeAgent('sess-r3-mp-new-commit', { status: 'idle', queueInInbox: true })
    const agents = new Map([
      ['sess-r3-mp-old-roll', agentOldRoll],
      ['sess-r3-mp-new-roll', agentNewRoll],
      ['sess-r3-mp-old-commit', agentOldCommit],
      ['sess-r3-mp-new-commit', agentNewCommit],
    ])
    const { ctx, rt } = makeHarness({ agents })
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => siblingCalls.push({ sid, reason: info?.reason }))

    const setupArchivedClaim = async (botId, oldSid) => {
      const { work } = rt.coordDb.createWork({ botId, kind: 'task', sessionId: oldSid, priority: 'interactive' })
      rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'part handoff', payload: { text: 'part handoff' }, wake: true })
      await rt.kickScheduler({ workId: work.workId })
      agents.get(oldSid).status = 'running'
      const msg = agents.get(oldSid).inbox.nextTurn[0]
      ctx.emit('workspace/session-archived', { sessionId: oldSid })
      assert.equal(rt.isSessionReleaseDeferred(oldSid), true)
      return { work: rt.coordDb.getWork(work.workId), msg }
    }

    // 1. Async rollback after an await must preserve deferredReleaseSessions, activeClaims, and sibling mounts on `from`.
    const { work: wRoll, msg: msgRoll } = await setupArchivedClaim('b-r3-mp-roll', 'sess-r3-mp-old-roll')
    const restoreRoll = rt.movePartDeliveryClaim(msgRoll, 'sess-r3-mp-new-roll', undefined, { explicitCommit: true })
    assert.equal(typeof restoreRoll, 'function')
    assert.equal(typeof restoreRoll.commit, 'function')

    await settle(20)
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-mp-old-roll'), true, 'explicitCommit must NOT finalize source session on a microtask before commit()')
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r3-mp-old-roll'), [])

    restoreRoll()
    await settle(20)
    assert.equal(rt.hasActiveSessionClaim('sess-r3-mp-old-roll'), true, 'async rollback must restore claim onto intact deferred-release source')
    assert.equal(rt.hasActiveWorkClaim(wRoll.workId), true)
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-mp-old-roll'), true)
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r3-mp-old-roll'), [])

    // 2. Explicit commit() after an await finalizes `from` and flushes sibling mounts once.
    const { work: wCommit, msg: msgCommit } = await setupArchivedClaim('b-r3-mp-commit', 'sess-r3-mp-old-commit')
    const restoreCommit = rt.movePartDeliveryClaim(msgCommit, 'sess-r3-mp-new-commit', undefined, { explicitCommit: true })
    await settle(20)
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-mp-old-commit'), true)

    restoreCommit.commit()
    await settle(20)
    assert.equal(rt.isSessionReleaseDeferred('sess-r3-mp-old-commit'), false, 'explicit commit() must finalize deferred source')
    assert.equal(rt.hasActiveSessionClaim('sess-r3-mp-new-commit'), true)
    assert.equal(rt.hasActiveWorkClaim(wCommit.workId), true)
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r3-mp-old-commit'), [{ sid: 'sess-r3-mp-old-commit', reason: 'archived' }])
  })

  it('Round 4 P1-1: finalizeDeferredSessionRelease keeps sibling mounts deferred while async eviction sweep checks parked inbox work on liveAgent', async () => {
    const makeGate = () => {
      let resolve
      let enteredResolve
      const entered = new Promise(r => { enteredResolve = r })
      const promise = new Promise(r => { resolve = r })
      return { entered, enter() { enteredResolve(); return promise }, resolve }
    }

    const agentRetain = makeFakeAgent('sess-r4-p11-retain', { status: 'running', queueInInbox: true })
    const agentPause = makeFakeAgent('sess-r4-p11-pause', { status: 'running', queueInInbox: true })
    const agents = new Map([
      ['sess-r4-p11-retain', agentRetain],
      ['sess-r4-p11-pause', agentPause],
    ])
    const { ctx, rt } = makeHarness({ agents })
    ctx.workspaceRegistry = { archivedSessionIds: new Set(['sess-r4-p11-retain', 'sess-r4-p11-pause']) }

    const d2Gates = new Map()
    ctx.sessionController.deliveryStatus = async ({ sessionId } = {}) => {
      const gate = d2Gates.get(sessionId)
      if (gate) {
        d2Gates.delete(sessionId)
        await gate.enter()
      }
      return { status: 'queued', consumed: false }
    }

    const siblingCalls = []
    rt.onSessionReleased((sid, info) => siblingCalls.push({ sid, reason: info?.reason }))

    const setupPair = async (sid, suffix) => {
      const ag = agents.get(sid)
      const { work: w1 } = createStrandedRunningWork(rt.coordDb, { botId: `b-r4-11-${suffix}1`, sessionId: sid, deliveryKey: `dk-r4-11-${suffix}1`, withUnreadFollowUp: false })
      const { work: w2 } = createStrandedRunningWork(rt.coordDb, { botId: `b-r4-11-${suffix}2`, sessionId: sid, deliveryKey: `dk-r4-11-${suffix}2`, withUnreadFollowUp: false })
      ag.inbox.nextTurn.push({
        id: `parked-r4-11-${suffix}2`,
        content: [{ type: 'text', text: `parked ${suffix}2` }],
        source: { kind: SOURCE_KIND, coordWorkId: w2.workId, idempotencyKey: `dk-r4-11-${suffix}2`, coordClaimToken: w2.claimToken, coordDeliveryKey: `dk-r4-11-${suffix}2` },
      })
      assert.equal((await rt.adoptActiveDelivery(w1, sid, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 1, source: { idempotencyKey: `dk-r4-11-${suffix}1` } })
      assert.equal((await rt.adoptActiveDelivery(w2, sid, { status: 'queued', consumed: false })).held, true)
      ctx.emit('workspace/session-archived', { sessionId: sid })
      assert.equal(rt.isSessionReleaseDeferred(sid), true)
      return { w1, w2, ag }
    }

    // Subcase A: W2 is popped by liveAgent during the gated eviction sweep -> sibling mounts must stay alive through W2's turn!
    const { w2: wRet2 } = await setupPair('sess-r4-p11-retain', 'ret')
    const gateRet = makeGate()
    d2Gates.set('sess-r4-p11-retain', gateRet)
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r4-p11-retain', turn: 1, reasonKind: 'completed', text: 'w1 done' })
    await gateRet.entered
    await settle(20)

    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p11-retain'), true, 'deferred release must remain active while eviction sweep is in flight')
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r4-p11-retain'), [], 'sibling mounts must NOT tear down before eviction sweep finishes')

    // liveAgent pops W2 in the pre-commit window while staying running; sweep resumes and retains W2!
    agentRetain.inbox.nextTurn.length = 0
    gateRet.resolve()
    await settle(40)

    assert.equal(rt.hasActiveWorkClaim(wRet2.workId), true, 'popped W2 must be retained on liveAgent')
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p11-retain'), true, 'deferred release must stay active while retained W2 runs')
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r4-p11-retain'), [], 'sibling mounts must remain intact while retained W2 runs')

    // Now W2 finishes Turn 2 -> sibling mounts finally flush ONCE!
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r4-p11-retain', turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r4-p11-retain', turn: 2, source: { idempotencyKey: 'dk-r4-11-ret2' } })
    agentRetain.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r4-p11-retain', turn: 2, reasonKind: 'completed', text: 'w2 done' })
    await settle(30)

    assert.equal(rt.coordDb.getWork(wRet2.workId).status, 'done')
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p11-retain'), false)
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r4-p11-retain'), [{ sid: 'sess-r4-p11-retain', reason: 'archived' }])

    // Subcase B: W2 is cleanly removed & paused -> sibling mounts stay deferred during sweep, then flush once after sweep finishes!
    const { w2: wPause2 } = await setupPair('sess-r4-p11-pause', 'pau')
    const gatePause = makeGate()
    d2Gates.set('sess-r4-p11-pause', gatePause)
    agentPause.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r4-p11-pause', turn: 1, reasonKind: 'completed', text: 'w1 done' })
    await gatePause.entered
    await settle(20)

    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p11-pause'), true)
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r4-p11-pause'), [])

    gatePause.resolve()
    await settle(40)

    assert.equal(rt.coordDb.getWork(wPause2.workId).status, 'needs_verification')
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p11-pause'), false, 'deferred release must finalize once sweep confirms no work retained')
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r4-p11-pause'), [{ sid: 'sess-r4-p11-pause', reason: 'archived' }])
  })

  it('Round 4 P1-2: cleanupTerminalTurnMemoryWithoutDb preserves deferPostTurnCleanup and deferMicrotask during readonly turn end', async () => {
    const agent = makeFakeAgent('sess-r4-p12-ro', { status: 'running' })
    const agents = new Map([['sess-r4-p12-ro', agent]])
    const { ctx, rt } = makeHarness({ agents })
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => siblingCalls.push({ sid, reason: info?.reason }))

    const { work } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r4-p12',
      sessionId: 'sess-r4-p12-ro',
      deliveryKey: 'dk-r4-p12',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(work, 'sess-r4-p12-ro', { status: 'running', consumed: true, turn: 3 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r4-p12-ro', turn: 3 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r4-p12-ro', turn: 3, source: { idempotencyKey: 'dk-r4-p12' } })
    rt.yieldToolTurn({ sessionId: 'sess-r4-p12-ro' }, 'ask_back')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-r4-p12-ro' })
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p12-ro'), true)

    // Make coordDb readonly so notifyTurnLifecycle hits cleanupTerminalTurnMemoryWithoutDb.
    const realDb = rt.coordDb
    rt.existingCoordDb = () => ({ ...realDb, readonly: true, isClosed: () => false })
    agent.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r4-p12-ro', turn: 3, reasonKind: 'completed', text: 'yielded turn ended' })

    // Synchronously right after notifyTurnLifecycle (before microtasks drain):
    // turns.js MUST still see wasFallbackYielded === true and sibling listeners MUST NOT have run synchronously!
    assert.equal(rt.wasFallbackYielded('sess-r4-p12-ro', 3), true, 'deferPostTurnCleanup must preserve recentFallbackYieldTurns synchronously for turns.js')
    assert.deepEqual(siblingCalls, [], 'sibling cleanup must be microtask-deferred (not flushed synchronously by releaseClaimRecord)')
    assert.equal(rt.hasActiveSessionClaim('sess-r4-p12-ro'), false)
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p12-ro'), false)

    await settle(20)
    assert.equal(rt.wasFallbackYielded('sess-r4-p12-ro', 3), false, 'post-turn microtask cleans up recentFallbackYieldTurns')
    assert.deepEqual(siblingCalls, [{ sid: 'sess-r4-p12-ro', reason: 'archived' }])
    rt.existingCoordDb = () => realDb
  })

  it('Round 4 P1-3: recoverStrandedRunningWorkAsync post-await archive guard, adoptActiveDeliveryInner archive guards, and deferredReleaseSessions releaseReason preservation', async () => {
    const agentToctou = makeFakeAgent('sess-r4-p13-toctou', { status: 'idle', queueInInbox: true })
    const agentDirect = makeFakeAgent('sess-r4-p13-direct', { status: 'idle', queueInInbox: true })
    const agentReason = makeFakeAgent('sess-r4-p13-reason', { status: 'running', queueInInbox: true })
    const agents = new Map([
      ['sess-r4-p13-toctou', agentToctou],
      ['sess-r4-p13-direct', agentDirect],
      ['sess-r4-p13-reason', agentReason],
    ])
    const ensuredCapSids = []
    const resolvedSids = []
    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async ensureCapabilities(sid) { ensuredCapSids.push(sid) },
        async resolveAgent(sid) {
          resolvedSids.push(sid)
          return agents.get(sid)
        },
      },
    })
    const archivedSet = new Set(['sess-r4-p13-direct'])
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

    // Subcase A: TOCTOU in recoverStrandedRunningWorkAsync — archived WHILE awaiting pending inbox flush must pause instead of calling adoptActiveDelivery!
    const { work: wToc } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r4-13a', sessionId: 'sess-r4-p13-toctou', deliveryKey: 'dk-r4-13a', withUnreadFollowUp: false })
    agentToctou.inbox.nextTurn.push({
      id: 'parked-r4-13a',
      content: [{ type: 'text', text: 'parked 13a' }],
      source: { kind: SOURCE_KIND, coordWorkId: wToc.workId, idempotencyKey: 'dk-r4-13a', coordClaimToken: wToc.claimToken, coordDeliveryKey: 'dk-r4-13a' },
    })
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
    let toctouFlushCalls = 0
    ctx.sessions = {
      async flush(session) {
        if (session?.id === 'sess-r4-p13-toctou') {
          toctouFlushCalls += 1
          if (toctouFlushCalls === 1) return false
          // During the second flush (on unarchived session), archive arrives mid-await!
          archivedSet.add('sess-r4-p13-toctou')
          ctx.emit('workspace/session-archived', { sessionId: 'sess-r4-p13-toctou' })
          return true
        }
        return true
      },
    }
    // Seed unflushedRemovedInboxKeys via a first archived sweep where flush fails, then temporarily unarchive to trigger the non-archived unflushed branch.
    archivedSet.add('sess-r4-p13-toctou')
    const firstSweep = await rt.recoverStrandedRunningWorkAsync(wToc.workId, { reason: 'seed_unflushed', kick: false })
    assert.equal(firstSweep.paused, true)
    assert.equal(rt.coordDb.getWork(wToc.workId).pauseDetail?.flushFailed, true)
    // Put work back to running with the same deliveryKey (simulating an unpaused running work with unflushedRemovedInboxKeys) and unarchive.
    rt.coordDb.resumeWork(wToc.workId, { resumeChain: false, resetProgress: false, reason: 'test_reopen' })
    const reClaim = rt.coordDb.claimReady({ workId: wToc.workId })
    rt.coordDb.beginDeliveryAttempt({ workId: wToc.workId, claimToken: reClaim.claimToken, idempotencyKey: 'dk-r4-13a', sessionId: 'sess-r4-p13-toctou' })
    archivedSet.delete('sess-r4-p13-toctou')

    const toctouRes = await rt.recoverStrandedRunningWorkAsync(wToc.workId, { reason: 'toctou_flush', kick: false })
    assert.equal(toctouRes.paused, true, 'post-await archival in recoverStrandedRunningWorkAsync must pause instead of falling through to adoptActiveDelivery')
    assert.equal(rt.coordDb.getWork(wToc.workId).status, 'needs_verification')
    assert.equal(rt.coordDb.getWork(wToc.workId).pauseReason, 'session_released_while_held')
    assert.equal(rt.coordDb.getWork(wToc.workId).pauseDetail?.releaseReason, 'archived')
    assert.equal(ensuredCapSids.includes('sess-r4-p13-toctou'), false, 'must NEVER mount capabilities on an archived session')

    // Subcase B: Direct adoptActiveDelivery(work, sid, { status: 'queued' }) on an already-archived session must NOT mount capabilities or activate!
    const { work: wDir } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r4-13b', sessionId: 'sess-r4-p13-direct', deliveryKey: 'dk-r4-13b', withUnreadFollowUp: false })
    agentDirect.inbox.nextTurn.push({
      id: 'parked-r4-13b',
      content: [{ type: 'text', text: 'parked 13b' }],
      source: { kind: SOURCE_KIND, coordWorkId: wDir.workId, idempotencyKey: 'dk-r4-13b', coordClaimToken: wDir.claimToken, coordDeliveryKey: 'dk-r4-13b' },
    })
    const dirAdopt = await rt.adoptActiveDelivery(wDir, 'sess-r4-p13-direct', { status: 'queued', consumed: false })
    assert.equal(dirAdopt.adopted, false)
    assert.equal(dirAdopt.woken, false)
    assert.equal(ensuredCapSids.includes('sess-r4-p13-direct'), false, 'adoptActiveDeliveryInner must NOT call ensureCapabilities on archived session')
    assert.equal(resolvedSids.includes('sess-r4-p13-direct'), false, 'adoptActiveDeliveryInner must NOT call resolveAgent on archived session')
    const afterDir = rt.coordDb.getWork(wDir.workId)
    assert.equal(afterDir.status, 'needs_verification')
    assert.equal(afterDir.pauseReason, 'session_released_while_held')
    assert.equal(afterDir.pauseDetail?.releaseReason, 'archived')
    assert.equal(afterDir.pauseDetail?.inboxRemoved, true)

    // Subcase C: deferredReleaseSessions preserves 'archived' releaseReason for held works added AFTER archive!
    const { work: wR1 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r4-13c1', sessionId: 'sess-r4-p13-reason', deliveryKey: 'dk-r4-13c1', withUnreadFollowUp: false })
    const { work: wR2 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r4-13c2', sessionId: 'sess-r4-p13-reason', deliveryKey: 'dk-r4-13c2', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(wR1, 'sess-r4-p13-reason', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r4-p13-reason', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r4-p13-reason', turn: 1, source: { idempotencyKey: 'dk-r4-13c1' } })
    archivedSet.add('sess-r4-p13-reason')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-r4-p13-reason' })
    // W2 enters heldAdoptions AFTER archive while W1 still occupies the session.
    assert.equal((await rt.adoptActiveDelivery(wR2, 'sess-r4-p13-reason', { status: 'queued', consumed: false })).held, true)

    agentReason.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r4-p13-reason', turn: 1, reasonKind: 'completed', text: 'r1 done' })
    await settle(40)

    const afterR2 = rt.coordDb.getWork(wR2.workId)
    assert.equal(afterR2.status, 'needs_verification')
    assert.equal(afterR2.pauseReason, 'session_released_while_held')
    assert.equal(afterR2.pauseDetail?.releaseReason, 'archived', 'deferredReleaseSessions Map must preserve archived releaseReason instead of defaulting to released')
  })

  it('Round 4 P1-4: session-level abortWorkExecution without workId does not force-finalize deferred release or drop retained parked work claims', async () => {
    let resolveIdle
    const idlePromise = new Promise(r => { resolveIdle = r })
    const agent = makeFakeAgent('sess-r4-p14', { status: 'running', queueInInbox: true })
    agent.whenIdle = () => idlePromise
    const agents = new Map([['sess-r4-p14', agent]])
    const { ctx, rt } = makeHarness({ agents })
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => siblingCalls.push({ sid, reason: info?.reason }))

    // Direct user turn T1 is running while W2 is claimed & parked in agent.inbox.nextTurn.
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r4-p14', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r4-p14', turn: 1, source: { idempotencyKey: 'user-turn-1' } })
    const { work: w2 } = rt.coordDb.createWork({ botId: 'b-r4-14', kind: 'task', sessionId: 'sess-r4-p14', priority: 'interactive' })
    rt.coordDb.receiveMessage({ workId: w2.workId, kind: 'request', bodyPreview: 'parked behind T1', payload: { text: 'parked behind T1' }, wake: true })
    await rt.kickScheduler({ workId: w2.workId })
    assert.equal(agent.inbox.nextTurn.length, 1)
    assert.equal(rt.hasActiveWorkClaim(w2.workId), true)

    ctx.emit('workspace/session-archived', { sessionId: 'sess-r4-p14' })
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p14'), true)

    // Session-level abortWorkExecution({ sessionId }) (workId === undefined) cancels T1 with keepInbox: true!
    await rt.abortWorkExecution({ sessionId: 'sess-r4-p14' }, { reason: 'cancel T1' })
    assert.equal(agent.cancelled.length, 1)
    agent.status = 'idle'
    resolveIdle()
    await settle(30)

    assert.equal(rt.hasActiveSessionClaim('sess-r4-p14'), true, 'retained parked W2 claim must NOT be dropped by workId-less abortWorkExecution')
    assert.equal(rt.hasActiveWorkClaim(w2.workId), true)
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p14'), true, 'deferred release must remain active while W2 claim is still retained')
    assert.deepEqual(siblingCalls, [], 'sibling mounts must NOT be flushed while retained W2 claim is still active')
  })

  it('Round 4 P1-5: repeated releaseSession respects unwindingCancelledSessions and deferred open direct-turn evidence', async () => {
    let resolveIdleA
    const idlePromiseA = new Promise(r => { resolveIdleA = r })
    const agentUnwind = makeFakeAgent('sess-r4-p15-unwind', { status: 'running' })
    agentUnwind.whenIdle = () => idlePromiseA

    const agentDirect = makeFakeAgent('sess-r4-p15-direct', { status: 'running' })
    const agents = new Map([
      ['sess-r4-p15-unwind', agentUnwind],
      ['sess-r4-p15-direct', agentDirect],
    ])
    const { ctx, rt } = makeHarness({ agents })
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => siblingCalls.push({ sid, reason: info?.reason }))

    // Subcase A: Repeated releaseSession during abortWorkExecution unwind must NOT prematurely finalize deferred release!
    const { work: wUnw } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r4-15a', sessionId: 'sess-r4-p15-unwind', deliveryKey: 'dk-r4-15a', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(wUnw, 'sess-r4-p15-unwind', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r4-p15-unwind', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r4-p15-unwind', turn: 1, source: { idempotencyKey: 'dk-r4-15a' } })
    ctx.emit('workspace/session-archived', { sessionId: 'sess-r4-p15-unwind' })
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p15-unwind'), true)

    await rt.abortWorkExecution(wUnw.workId, { reason: 'stop wUnw' })
    assert.equal(rt.hasActiveSessionClaim('sess-r4-p15-unwind'), false)
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p15-unwind'), true)

    // Second releaseSession fires while cancelled Agent is still unwinding!
    rt.releaseSession('sess-r4-p15-unwind', { reason: 'archived', force: true })
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p15-unwind'), true, 'repeated releaseSession must NOT bypass unwindingCancelledSessions')
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r4-p15-unwind'), [])

    agentUnwind.status = 'idle'
    resolveIdleA()
    await settle(30)
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p15-unwind'), false)
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r4-p15-unwind'), [{ sid: 'sess-r4-p15-unwind', reason: 'archived' }])

    // Subcase B: Repeated releaseSession during an open direct/user turn with no coordDb work row (retained via deferredReleaseSessions)!
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r4-p15-direct', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r4-p15-direct', turn: 1, source: { idempotencyKey: 'user-direct-only-1' } })
    const { work: wDir2 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r4-15b2', sessionId: 'sess-r4-p15-direct', deliveryKey: 'dk-r4-15b2', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(wDir2, 'sess-r4-p15-direct', { status: 'running', consumed: true, turn: 2 })).adopted, true)
    ctx.emit('workspace/session-archived', { sessionId: 'sess-r4-p15-direct' })
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p15-direct'), true)
    // Clear wDir2 claim while user direct turn 1 evidence is still open on running agentDirect!
    await rt.abortWorkExecution(wDir2.workId, { reason: 'drop wDir2' })
    assert.equal(rt.hasActiveSessionClaim('sess-r4-p15-direct'), false)
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p15-direct'), true, 'open direct turn 1 keeps deferredReleaseSessions active')

    // Second releaseSession fires while direct turn 1 has no matching coordDb work row!
    rt.releaseSession('sess-r4-p15-direct', { reason: 'archived', force: true })
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p15-direct'), true, 'repeated releaseSession must NOT bypass deferred open direct-turn evidence')
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r4-p15-direct'), [])

    agentDirect.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r4-p15-direct', turn: 1, reasonKind: 'completed', text: 'user direct done' })
    await settle(30)
    assert.equal(rt.isSessionReleaseDeferred('sess-r4-p15-direct'), false)
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r4-p15-direct'), [{ sid: 'sess-r4-p15-direct', reason: 'archived' }])
  })

  it('Round 4 P2-1: session-pool isArchivedSession exempts active unarchiving sessions via rt.isSessionUnarchiving before workspaceRegistry.setState completes', async () => {
    const agents = new Map()
    const { home, ctx, rt } = makeHarness({ agents })
    const sid = 'sess-r4-p21-cold'
    const snap1 = new Set([sid])
    ctx.workspaceRegistry = { archivedSessionIds: snap1 }

    let resumeCalls = 0
    const agentsSvc = {
      get: id => agents.get(id),
      list: () => [...agents.values()],
      async create() { throw new Error('unexpected create') },
      async resume({ resumeSessionId }) {
        resumeCalls += 1
        const ag = makeFakeAgent(resumeSessionId, { status: 'idle', queueInInbox: true })
        agents.set(resumeSessionId, ag)
        return { agent: ag, async dispose() { agents.delete(resumeSessionId) } }
      },
    }
    const origGet = ctx.get.bind(ctx)
    ctx.get = (name) => {
      if (name === 'agents') return agentsSvc
      if (name === 'sessions') return ctx.sessions
      if (name === 'sessionQuery') {
        return {
          async observeSession(id) {
            return { header: { id, cwd: home }, events: [], projections: { values: {} } }
          },
        }
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => undefined }
      return origGet(name)
    }
    installSessionPool(rt)

    // Before unarchiving: session-pool rejects cold resolveAgent with archived: true.
    await assert.rejects(() => rt.resolveAgent(sid), err => err?.archived === true)
    assert.equal(rt.isSessionUnarchiving(sid), false)

    // Slow async onSessionUnarchiving listener simulates bot-code-mode awaiting while archivedSessionIds still holds snap1.
    let releaseHook
    const hookGate = new Promise(r => { releaseHook = r })
    let hookEnteredResolve
    const hookEntered = new Promise(r => { hookEnteredResolve = r })
    rt.onSessionUnarchiving(async (id) => {
      if (id !== sid) return
      hookEnteredResolve()
      await hookGate
    })

    const unarchPromise = ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
    await hookEntered
    assert.equal(rt.isSessionUnarchiving(sid), true, 'rt.isSessionUnarchiving must be true during pre-setState unarchiving')

    const resumed = await rt.resolveAgent(sid)
    assert.equal(resumed.id, sid, 'session-pool must allow cold resolveAgent while session is unarchiving before setState completes')
    assert.equal(resumeCalls, 1)

    releaseHook()
    await unarchPromise

    // Once workspaceRegistry advances to a new snapshot re-archiving `sid`, isSessionUnarchiving becomes false again.
    agents.delete(sid)
    ctx.workspaceRegistry.archivedSessionIds = new Set([sid])
    assert.equal(rt.isSessionUnarchiving(sid), false)
    await assert.rejects(() => rt.resolveAgent(sid), err => err?.archived === true)
  })

  it('Round 4 P2-2: learning.js preserves agentsCursors during deferred archive and cleans them on finalized non-idle-unload release', async () => {
    const home = makeHome()
    const team = {
      version: 1,
      mainBotIds: ['m1'],
      revision: 1,
      bots: {
        m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1 },
        w1: { id: 'w1', sessionId: 'w1', segments: [{ sessionId: 'w1-seg-1' }, { sessionId: 'w1-seg-2' }], name: 'Worker', role: '', instructions: '', createdAt: 2 },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    }
    writeFileSync(join(home, 'state.json'), JSON.stringify(team))
    mkdirSync(join(home, 'learning'), { recursive: true })
    writeFileSync(join(home, 'learning', 'state.json'), JSON.stringify({
      pending: {},
      cursors: {},
      agentsCursors: { 'w1-seg-1': 42, 'w1-seg-2': 99 },
      hygieneLastRun: {},
      signalCarry: {},
      proposals: {
        'p-mid': { id: 'p-mid', botId: 'w1', kind: 'skill', action: 'add', name: 'dummy-mid', title: 'mid', summary: 'mid' },
        'p-end': { id: 'p-end', botId: 'w1', kind: 'skill', action: 'add', name: 'dummy-end', title: 'end', summary: 'end' },
      },
      settled: {},
      declined: [],
      learned: {},
      learnedCatalog: [],
      agentsPending: {},
    }))

    const ag1 = makeFakeAgent('w1-seg-1', { status: 'running', queueInInbox: true })
    const ag2 = makeFakeAgent('w1-seg-2', { status: 'running', queueInInbox: true })
    const agentsMap = new Map([
      ['w1-seg-1', ag1],
      ['w1-seg-2', ag2],
    ])
    const ctx = fakeContext({
      services: {
        agents: { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] },
        sessions: { async flush() {} },
      },
    })
    const rt = createRuntime(ctx, { home })
    disposers.push(() => {
      void ctx.dispose()
      if (rt.coordDb && !rt.coordDb.isClosed()) rt.coordDb.close()
    })
    await rt.load()
    // Trigger initial lazy load of learning/state.json.
    rt.learningView()

    // Start live turns on both segments, then fire workspace/session-archived (entering deferred release).
    for (const [sid, dk] of [['w1-seg-1', 'dk-r4-l1'], ['w1-seg-2', 'dk-r4-l2']]) {
      const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'w1', sessionId: sid, deliveryKey: dk, withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 1, source: { idempotencyKey: dk } })
      for (const fn of (ctx.listeners.get('workspace/session-archived') ?? []).slice()) fn({ sessionId: sid })
      assert.equal(rt.isSessionReleaseDeferred(sid), true)
    }

    // Persist mid-turn via declining dummy proposal p-mid -> BOTH agentsCursors MUST still be intact!
    await rt.learningEndpoint('learning-answer', { id: 'p-mid', approve: false })
    const midSaved = JSON.parse(readFileSync(join(home, 'learning', 'state.json'), 'utf8'))
    assert.equal(midSaved.agentsCursors['w1-seg-1'], 42, 'learning.js must preserve agentsCursors during deferred release')
    assert.equal(midSaved.agentsCursors['w1-seg-2'], 99, 'learning.js must preserve agentsCursors during deferred release')

    // Unarchive w1-seg-1 before its turn finishes (cancelling deferred release), and let w1-seg-2 finalize normally.
    for (const fn of (ctx.listeners.get('workspace/session-unarchiving') ?? []).slice()) await fn({ sessionId: 'w1-seg-1' })
    ag1.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'w1-seg-1', turn: 1, reasonKind: 'completed', text: 'seg1 done' })
    ag2.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'w1-seg-2', turn: 1, reasonKind: 'completed', text: 'seg2 done' })
    await settle(30)

    // Also verify idle-unload does NOT wipe agentsCursors on w1-seg-1.
    rt.releaseSession('w1-seg-1', { reason: 'idle-unload', force: true })

    await rt.learningEndpoint('learning-answer', { id: 'p-end', approve: false })
    const endSaved = JSON.parse(readFileSync(join(home, 'learning', 'state.json'), 'utf8'))
    assert.equal(endSaved.agentsCursors['w1-seg-1'], 42, 'unarchived + idle-unloaded session must keep agentsCursors intact')
    assert.equal(endSaved.agentsCursors['w1-seg-2'], undefined, 'finalized archived release must clean agentsCursors via onSessionReleased')
  })

  it('Round 5 P1-1: claimedInboxEvidence holds deferred release across turn-end and survives into eviction sweep', async () => {
    const agents = new Map()
    const d2ByKey = new Map()
    const { ctx, rt } = makeHarness({ agents })
    ctx.sessionController.deliveryStatus = async ({ idempotencyKey }) => (
      d2ByKey.get(idempotencyKey) ?? { status: 'not_found', consumed: false }
    )

    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    // Subcase A: W1 runs turn 1; W2 is held & evicted on archive; DSH claims W2 for turn 2 before turn 1 ends.
    const sidA = 'sess-r5-p11-a'
    const agA = makeFakeAgent(sidA, { status: 'running', queueInInbox: true })
    agents.set(sidA, agA)
    const { work: w1 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r5-1a', sessionId: sidA, deliveryKey: 'dk-r5-1a-w1', withUnreadFollowUp: false })
    const { work: w2 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r5-1a', sessionId: sidA, deliveryKey: 'dk-r5-1a-w2', withUnreadFollowUp: false })
    d2ByKey.set('dk-r5-1a-w2', { status: 'not_found', consumed: false })

    assert.equal((await rt.adoptActiveDelivery(w1, sidA, { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sidA, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sidA, turn: 1, source: { idempotencyKey: 'dk-r5-1a-w1' } })
    assert.equal((await rt.adoptActiveDelivery(w2, sidA, { status: 'queued' })).held, true)

    // Permanent release (part-switched) defers release while W1 runs and moves W2 into deferredEvictedHeldAdoptions.
    rt.releaseSession(sidA, { reason: 'part-switched', force: true })
    assert.equal(rt.isSessionReleaseDeferred(sidA), true)
    assert.equal(siblingCalls.length, 0)

    // DSH ReactLoop claims W2 for turn 2 before turn 1 emits turn/ended (still pre-commit: D2 still reports not_found).
    ctx.emit('agent/inbox/claimed', {
      agent: agA,
      turn: 2,
      message: { id: 'm-w2', source: { idempotencyKey: 'dk-r5-1a-w2', coordWorkId: w2.workId, coordClaimToken: w2.claimToken, coordDeliveryKey: 'dk-r5-1a-w2' } },
    })

    // Turn 1 ends while agA stays running for turn 2: eviction sweep MUST observe claimedInboxEvidence,
    // promote W2 into activeClaims, and keep deferred release + sibling mounts alive!
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sidA, turn: 1, reasonKind: 'completed', text: 'w1 done' })
    await settle(40)
    assert.equal(rt.coordDb.getWork(w1.workId).status, 'done')
    assert.equal(rt.hasActiveWorkClaim(w2.workId), true, 'eviction sweep must promote claimed W2 into activeClaims')
    assert.equal(rt.isSessionReleaseDeferred(sidA), true, 'claimedInboxEvidence for turn 2 must hold deferred release')
    assert.equal(siblingCalls.filter(c => c.sid === sidA).length, 0, 'sibling mounts must stay alive while claimed W2 runs')
    assert.equal(rt.coordDb.getWork(w2.workId).status, 'running', 'W2 must NOT be requeued or paused while claimed')

    // Turn 2 commits & finishes -> W2 settles done directly and sibling cleanup runs once.
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sidA, turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sidA, turn: 2, source: { idempotencyKey: 'dk-r5-1a-w2' } })
    agA.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sidA, turn: 2, reasonKind: 'completed', text: 'w2 done' })
    await settle(40)
    assert.equal(rt.coordDb.getWork(w2.workId).status, 'done', 'W2 must settle done after turn 2 completes')
    assert.equal(rt.isSessionReleaseDeferred(sidA), false)
    assert.deepEqual(siblingCalls.filter(c => c.sid === sidA), [{ sid: sidA, reason: 'part-switched' }])

    // Subcase B: Non-evicted claimed inbox turn on running agent holds canFinalizeDeferredSessionRelease until that turn ends.
    const sidB = 'sess-r5-p11-b'
    const agB = makeFakeAgent(sidB, { status: 'running', queueInInbox: true })
    agents.set(sidB, agB)
    const { work: wb1 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r5-1b', sessionId: sidB, deliveryKey: 'dk-r5-1b-w1', withUnreadFollowUp: false })

    assert.equal((await rt.adoptActiveDelivery(wb1, sidB, { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sidB, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sidB, turn: 1, source: { idempotencyKey: 'dk-r5-1b-w1' } })
    rt.releaseSession(sidB, { reason: 'part-switched', force: true })
    ctx.emit('agent/inbox/claimed', {
      agent: agB,
      turn: 2,
      message: { id: 'm-dir-2', source: { idempotencyKey: 'dk-r5-1b-direct-2', kind: SOURCE_KIND } },
    })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sidB, turn: 1, reasonKind: 'completed', text: 'wb1 done' })
    await settle(30)
    assert.equal(rt.coordDb.getWork(wb1.workId).status, 'done')
    assert.equal(rt.isSessionReleaseDeferred(sidB), true, 'canFinalizeDeferredSessionRelease must hold deferred release for open claimedInboxEvidence')
    assert.equal(siblingCalls.filter(c => c.sid === sidB).length, 0)

    // Finishing turn 2 clears claimedInboxEvidence and flushes sibling cleanup once.
    agB.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sidB, turn: 2, reasonKind: 'completed', text: 'direct2 done' })
    await settle(40)
    assert.equal(rt.isSessionReleaseDeferred(sidB), false)
    assert.deepEqual(siblingCalls.filter(c => c.sid === sidB), [{ sid: sidB, reason: 'part-switched' }])
  })

  it('Round 5 P1-2: failed send leaving parked inbox on idle archived agent sweeps inbox, pauses work, and finalizes deferred release', async () => {
    const agents = new Map()
    let resolveD2
    let d2EnteredResolve
    const d2Entered = new Promise(r => { d2EnteredResolve = r })
    let flushCount = 0
    const { ctx, rt } = makeHarness({ agents })
    ctx.sessionController.deliveryStatus = async () => {
      d2EnteredResolve()
      return new Promise(r => { resolveD2 = r })
    }
    ctx.sessions = {
      async flush() {
        flushCount += 1
        return true
      },
    }
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    const sid = 'sess-r5-p12'
    const ag = makeFakeAgent(sid, { status: 'idle', queueInInbox: true, capabilities: { idempotency: true } })
    ag.send = () => { throw new Error('send boom leaving parked entry') }
    agents.set(sid, ag)

    const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r5-2', sessionId: sid, deliveryKey: 'dk-r5-p12', withUnreadFollowUp: false })
    ag.inbox.nextTurn.push({
      id: 'parked-r5-p12',
      content: 'hello',
      source: { idempotencyKey: 'dk-r5-p12', coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: 'dk-r5-p12' },
    })

    const adoptPromise = rt.adoptActiveDelivery(work, sid, { status: 'queued' })
    await d2Entered

    // Archive fires while catch block awaits D2 with verifyingSend === true.
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    assert.equal(rt.isSessionReleaseDeferred(sid), true)
    assert.equal(siblingCalls.length, 0)

    // D2 reports queued on the idle archived agent; must NOT keep claim alive or wedge deferred release.
    resolveD2({ status: 'queued', consumed: false })
    await adoptPromise
    await settle(30)

    assert.equal(ag.inbox.nextTurn.length, 0, 'parked inbox item on idle archived agent must be removed')
    assert.ok(flushCount >= 1, 'removed parked inbox entry must be flushed')
    assert.equal(rt.hasActiveSessionClaim(sid), false, 'activeClaims must be released on idle archived agent')
    assert.equal(rt.isSessionReleaseDeferred(sid), false, 'deferred release must finalize instead of deadlocking')
    assert.deepEqual(siblingCalls, [{ sid, reason: 'archived' }])
    const row = rt.coordDb.getWork(work.workId)
    assert.equal(row.status, 'needs_verification')
    assert.equal(row.pauseReason, 'released_session_delivery_uncertain')
    assert.equal(row.pauseDetail?.inboxRemoved, true)
  })

  it('Round 5 P1-3: workspace/session-archived defers teardown for active-owner Bot sessions running live turns while keeping idle active owners unreleased', async () => {
    const home = makeHome()
    const team = {
      version: 1,
      mainBotIds: ['m1'],
      revision: 1,
      bots: {
        m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1 },
        w1: { id: 'w1', sessionId: 'w1-active', name: 'Worker', role: '', instructions: '', createdAt: 2 },
        w2: { id: 'w2', sessionId: 'w2-idle', name: 'IdleWorker', role: '', instructions: '', createdAt: 3 },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    }
    writeFileSync(join(home, 'state.json'), JSON.stringify(team))
    mkdirSync(join(home, 'learning'), { recursive: true })
    writeFileSync(join(home, 'learning', 'state.json'), JSON.stringify({
      pending: {},
      cursors: {},
      agentsCursors: { 'w1-active': 77 },
      hygieneLastRun: {},
      signalCarry: {},
      proposals: {
        'p-r5-mid': { id: 'p-r5-mid', botId: 'w1', kind: 'skill', action: 'add', name: 'dummy-r5-mid', title: 'mid', summary: 'mid' },
        'p-r5-end': { id: 'p-r5-end', botId: 'w1', kind: 'skill', action: 'add', name: 'dummy-r5-end', title: 'end', summary: 'end' },
      },
      settled: {},
      declined: [],
      learned: {},
      learnedCatalog: [],
      agentsPending: {},
    }))

    const agActive = makeFakeAgent('w1-active', { status: 'running', queueInInbox: true })
    const agIdle = makeFakeAgent('w2-idle', { status: 'idle', queueInInbox: true })
    const agentsMap = new Map([
      ['w1-active', agActive],
      ['w2-idle', agIdle],
    ])
    const ctx = fakeContext({
      services: {
        agents: { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] },
        sessions: { async flush() {} },
      },
    })
    const rt = createRuntime(ctx, { home })
    disposers.push(() => {
      void ctx.dispose()
      if (rt.coordDb && !rt.coordDb.isClosed()) rt.coordDb.close()
    })
    await rt.load()
    rt.learningView()

    // Verify w1-active and w2-idle are active owners in chatOwners.
    assert.equal(rt.chatOwners.get('w1-active'), 'w1')
    assert.equal(rt.chatOwners.get('w2-idle'), 'w2')

    const releasedSiblings = []
    rt.onSessionReleased((sid, info) => { releasedSiblings.push({ sid, reason: info.reason }) })

    // 1. Idle active owner: external workspace/session-archived must NOT trigger regular sibling onSessionReleased listeners.
    for (const fn of (ctx.listeners.get('workspace/session-archived') ?? []).slice()) fn({ sessionId: 'w2-idle' })
    assert.equal(rt.isSessionReleaseDeferred('w2-idle'), false)
    assert.equal(releasedSiblings.filter(e => e.sid === 'w2-idle').length, 0)

    // 2. Active owner running a live turn: external workspace/session-archived must defer via dsh-adapter BEFORE learning/capabilities/computer listeners run!
    const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'w1', sessionId: 'w1-active', deliveryKey: 'dk-r5-p13', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(work, 'w1-active', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'w1-active', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'w1-active', turn: 1, source: { idempotencyKey: 'dk-r5-p13' } })

    for (const fn of (ctx.listeners.get('workspace/session-archived') ?? []).slice()) fn({ sessionId: 'w1-active' })
    assert.equal(rt.isSessionReleaseDeferred('w1-active'), true, 'active-owner live turn must set isSessionReleaseDeferred on workspace/session-archived')
    assert.equal(releasedSiblings.filter(e => e.sid === 'w1-active').length, 0)

    // learning.js must have respected isSessionReleaseDeferred and kept agentsCursors intact mid-turn!
    await rt.learningEndpoint('learning-answer', { id: 'p-r5-mid', approve: false })
    const midSaved = JSON.parse(readFileSync(join(home, 'learning', 'state.json'), 'utf8'))
    assert.equal(midSaved.agentsCursors['w1-active'], 77, 'learning.js must not tear down active-owner cursors mid-turn')

    // Once the live turn finishes while `w1-active` is STILL an active owner and no `force: true`
    // release arrived, general sibling `onSessionReleased` listeners MUST NOT tear down live owner mounts,
    // while `includeActiveOwnerOnArchive: true` listeners (learning/capabilities/computer) DO complete deferred archive cleanup!
    agActive.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'w1-active', turn: 1, reasonKind: 'completed', text: 'active done' })
    await settle(40)
    assert.equal(rt.isSessionReleaseDeferred('w1-active'), false)
    assert.equal(releasedSiblings.filter(e => e.sid === 'w1-active').length, 0, 'non-forced deferred archive must not tear down general active-owner sibling mounts on turn end')

    await rt.learningEndpoint('learning-answer', { id: 'p-r5-end', approve: false })
    const afterTurnSaved = JSON.parse(readFileSync(join(home, 'learning', 'state.json'), 'utf8'))
    assert.equal(afterTurnSaved.agentsCursors['w1-active'], undefined, 'deferred archive flush must run includeActiveOwnerOnArchive cleanup (learning.js) on turn end')

    // Once `force: true` release arrives (e.g. session-pool archived disposal), general sibling teardown runs cleanly.
    assert.equal(rt.releaseSession('w1-active', { reason: 'archived', force: true }), true)
    assert.deepEqual(releasedSiblings.filter(e => e.sid === 'w1-active'), [{ sid: 'w1-active', reason: 'archived' }])
  })

  it('Round 5 P1-4: unrelated user turn ending with hadUserMessage=true releases retained activeClaim without reconcileOnUnrelatedTurnEnd and finalizes deferred release', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    ctx.sessionController.deliveryStatus = async () => ({ status: 'not_found', consumed: false })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    const sid = 'sess-r5-p14'
    const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
    agents.set(sid, ag)

    const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r5-4', sessionId: sid, deliveryKey: 'dk-r5-p14', withUnreadFollowUp: false })
    // adoptActiveDelivery with status='queued' while ag.status==='running' sets admitted=true, preWakeAdoption=false without reconcileOnUnrelatedTurnEnd.
    const adopted = await rt.adoptActiveDelivery(work, sid, { status: 'queued' })
    assert.equal(adopted.adopted, true)
    assert.equal(rt.hasActiveSessionClaim(sid), true)

    // Unrelated user Turn 1 runs, then archive fires -> activeClaim is retained under deferredReleaseSessions.
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 1 })
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    assert.equal(rt.isSessionReleaseDeferred(sid), true)
    assert.equal(rt.hasActiveSessionClaim(sid), true)
    assert.equal(siblingCalls.length, 0)

    // Unrelated Turn 1 ends with hadUserMessage: true (turnCommittedAny === true), work not parked and not running.
    ag.status = 'idle'
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: sid,
      turn: 1,
      hadUserMessage: true,
      info: { kind: 'user', idempotencyKey: 'unrelated-user-turn-1' },
      reasonKind: 'completed',
      text: 'unrelated user reply',
    })
    await settle(40)

    assert.equal(rt.hasActiveSessionClaim(sid), false, 'retained activeClaim must not be stranded after unrelated user turn ends')
    assert.equal(rt.isSessionReleaseDeferred(sid), false, 'deferred release must finalize and flush siblings')
    assert.deepEqual(siblingCalls, [{ sid, reason: 'archived' }])
    const row = rt.coordDb.getWork(work.workId)
    assert.equal(row.status, 'needs_verification', 'work must be reconciled/paused via deferred eviction sweep')
    assert.equal(row.pauseReason, 'session_released_while_held')
  })

  it('Round 5 P1-5: pre-wake unarchive after inbox flush_failed pauses with flushFailed=true and enforces flush before resume', async () => {
    const agents = new Map()
    let failFlush = true
    let flushEnteredResolve
    const flushEntered = new Promise(r => { flushEnteredResolve = r })
    let releaseFlush
    const flushGate = new Promise(r => { releaseFlush = r })
    let flushSuccesses = 0
    let ensureEnteredResolve
    const ensureEntered = new Promise(r => { ensureEnteredResolve = r })
    let releaseEnsure
    const ensureGate = new Promise(r => { releaseEnsure = r })

    const { ctx, rt } = makeHarness({ agents })
    ctx.sessionController.deliveryStatus = async () => (
      flushSuccesses > 0 ? { status: 'not_found', consumed: false } : { status: 'queued', consumed: false }
    )
    rt.schedulerRetryInitialMs = 20
    rt.schedulerRetryMaxMs = 40
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessions = {
      async flush() {
        flushEnteredResolve?.()
        flushEnteredResolve = undefined
        await flushGate
        if (failFlush) throw new Error('disk flush failed')
        flushSuccesses += 1
        return true
      },
    }
    rt.ensureCapabilities = async () => {
      ensureEnteredResolve()
      await ensureGate
    }

    const sid = 'sess-r5-p15'
    const ag = makeFakeAgent(sid, { status: 'idle', queueInInbox: true })
    agents.set(sid, ag)
    const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r5-5', sessionId: sid, deliveryKey: 'dk-r5-p15', withUnreadFollowUp: false })
    ag.inbox.nextTurn.push({
      id: 'parked-r5-p15',
      content: 'queued payload',
      source: { idempotencyKey: 'dk-r5-p15', coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: 'dk-r5-p15' },
    })

    const adoptPromise = rt.adoptActiveDelivery(work, sid, { status: 'queued' })
    await ensureEntered

    // Archive fires during ensureCapabilities -> handlePreWakeSessionRelease removes parked inbox entry and awaits flush.
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    releaseEnsure()
    await flushEntered

    // Unarchive fires while flush is still pending, then flush fails!
    archivedSet.delete(sid)
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
    releaseFlush()
    await adoptPromise

    // Work MUST pause with session_released_while_held + flushFailed: true (NOT requeued before flush, NOT parked_delivery_missing_from_inbox).
    const pausedRow = rt.coordDb.getWork(work.workId)
    assert.equal(pausedRow.status, 'needs_verification', 'must pause while flush is still failing')
    assert.equal(pausedRow.pauseReason, 'session_released_while_held')
    assert.equal(pausedRow.pauseDetail?.flushFailed, true)
    assert.equal(flushSuccesses, 0)

    // Keep flush failing across one retry: work must STAY paused until flush succeeds.
    await settle(45)
    assert.equal(rt.coordDb.getWork(work.workId).status, 'needs_verification', 'must not resume before flush succeeds')

    // Now allow flush to succeed: retry flushes first and resumes work cleanly!
    failFlush = false
    await settle(120)
    assert.ok(flushSuccesses >= 1, 'recovery must durably flush before resuming')
    const afterRecovery = rt.coordDb.getWork(work.workId)
    assert.notEqual(afterRecovery.status, 'needs_verification', 'work must resume once flush succeeds')
  })

  it('Round 5 P1-6: permanent release during parked===undefined D2 recheck keeps preWakePhase and pauses work instead of stranding running', async () => {
    const agents = new Map()
    let d2EnteredResolve
    const d2Entered = new Promise(r => { d2EnteredResolve = r })
    let resolveD2
    const { ctx, rt } = makeHarness({ agents })
    ctx.sessionController.deliveryStatus = async () => {
      d2EnteredResolve()
      return new Promise(r => { resolveD2 = r })
    }

    const sid = 'sess-r5-p16'
    const ag = makeFakeAgent(sid, { status: 'idle', queueInInbox: true })
    agents.set(sid, ag)
    // Inbox intentionally empty -> adoptActiveDeliveryInner enters `parked === undefined` branch.
    const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r5-6', sessionId: sid, deliveryKey: 'dk-r5-p16', withUnreadFollowUp: false })

    const adoptPromise = rt.adoptActiveDelivery(work, sid, { status: 'queued' })
    await d2Entered

    // Archived permanent release hits during D2 recheck!
    rt.releaseSession(sid, { reason: 'archived', force: true })
    resolveD2({ status: 'not_found', consumed: false })
    await adoptPromise

    const row = rt.coordDb.getWork(work.workId)
    assert.equal(row.status, 'needs_verification', 'archived work must pause cleanly instead of stranding in running')
    assert.equal(row.pauseReason, 'session_released_while_held')
    assert.equal(row.pauseDetail?.releaseReason, 'archived')
    assert.equal(rt.hasActiveSessionClaim(sid), false)
    assert.equal(rt.hasActiveWorkClaim(work.workId), false)
  })

  it('Round 5 P2-1: unarchivingSessions expires cleanly after bounded grace window if unarchive fails without changing archivedSessionIds', async () => {
    const { ctx, rt } = makeHarness({ agents: new Map() })
    const sid = 'sess-r5-p21-fail'
    const snap = new Set([sid])
    ctx.workspaceRegistry = { archivedSessionIds: snap }

    // Emit workspace/session-unarchiving, simulating a subsequent setState failure where `snap` never changes.
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
    assert.equal(rt.isSessionUnarchiving(sid), true, 'must stay unarchiving within post-hook setState grace window')

    // Advance Date.now past the bounded 5s grace window without modifying `snap`.
    const origNow = Date.now
    try {
      Date.now = () => origNow() + 10_000
      assert.equal(rt.isSessionUnarchiving(sid), false, 'stale unarchivingSessions entry must clear after grace window expires')
    } finally {
      Date.now = origNow
    }
    // Subsequent check with real Date.now confirms the entry was deleted (not merely masked).
    assert.equal(rt.isSessionUnarchiving(sid), false)
  })

  it('Round 6 P1-1: deferred active-owner archive skips sibling teardown on turn end unless force:true upgrades or follows', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    rt.chatOwners = new Map([
      ['sess-r6-owner-keep', 'b-keep'],
      ['sess-r6-owner-upgrade', 'b-upg'],
    ])
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    // Subcase A: non-forced workspace/session-archived mid-turn -> turn ends while still active owner ->
    // sibling mounts (tools/parts/turns/etc.) MUST NOT be torn down; subsequent force:true release tears down once.
    const agKeep = makeFakeAgent('sess-r6-owner-keep', { status: 'running', queueInInbox: true })
    agents.set('sess-r6-owner-keep', agKeep)
    const { work: wKeep } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-keep',
      sessionId: 'sess-r6-owner-keep',
      deliveryKey: 'dk-r6-keep',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wKeep, 'sess-r6-owner-keep', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r6-owner-keep', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r6-owner-keep', turn: 1, source: { idempotencyKey: 'dk-r6-keep' } })

    ctx.emit('workspace/session-archived', { sessionId: 'sess-r6-owner-keep' })
    assert.equal(rt.isSessionReleaseDeferred('sess-r6-owner-keep'), true)

    agKeep.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r6-owner-keep', turn: 1, reasonKind: 'completed', text: 'keep done' })
    await settle(40)
    assert.equal(rt.coordDb.getWork(wKeep.workId).status, 'done')
    assert.equal(rt.isSessionReleaseDeferred('sess-r6-owner-keep'), false)
    assert.equal(siblingCalls.filter(c => c.sid === 'sess-r6-owner-keep').length, 0, 'still-active owner must NOT lose sibling mounts on non-forced deferred archive')

    assert.equal(rt.releaseSession('sess-r6-owner-keep', { reason: 'archived', force: true }), true)
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r6-owner-keep'), [{ sid: 'sess-r6-owner-keep', reason: 'archived' }])

    // Subcase B: non-forced workspace/session-archived mid-turn, then force:true arrives while turn is STILL running ->
    // upgrades deferred entry.force = true, so turn end flushes sibling teardown cleanly once.
    const agUpg = makeFakeAgent('sess-r6-owner-upgrade', { status: 'running', queueInInbox: true })
    agents.set('sess-r6-owner-upgrade', agUpg)
    const { work: wUpg } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-upg',
      sessionId: 'sess-r6-owner-upgrade',
      deliveryKey: 'dk-r6-upg',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wUpg, 'sess-r6-owner-upgrade', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r6-owner-upgrade', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r6-owner-upgrade', turn: 1, source: { idempotencyKey: 'dk-r6-upg' } })

    ctx.emit('workspace/session-archived', { sessionId: 'sess-r6-owner-upgrade' })
    assert.equal(rt.isSessionReleaseDeferred('sess-r6-owner-upgrade'), true)
    assert.equal(rt.releaseSession('sess-r6-owner-upgrade', { reason: 'archived', force: true }), true)
    assert.equal(siblingCalls.filter(c => c.sid === 'sess-r6-owner-upgrade').length, 0, 'force:true while turn still running must stay deferred until turn ends')

    agUpg.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r6-owner-upgrade', turn: 1, reasonKind: 'completed', text: 'upg done' })
    await settle(40)
    assert.equal(rt.coordDb.getWork(wUpg.workId).status, 'done')
    assert.equal(rt.isSessionReleaseDeferred('sess-r6-owner-upgrade'), false)
    assert.deepEqual(siblingCalls.filter(c => c.sid === 'sess-r6-owner-upgrade'), [{ sid: 'sess-r6-owner-upgrade', reason: 'archived' }])
  })

  it('Round 6 P1-2: pre-wake release and recoverUnarchivedHeldWork settle terminal D2 statuses and requeue non-archived dead D2 instead of stranding', async () => {
    const agents = new Map()
    const d2Handlers = new Map()
    const { ctx, rt } = makeHarness({ agents })
    ctx.sessionController.deliveryStatus = async ({ sessionId, idempotencyKey }) => {
      const handler = d2Handlers.get(idempotencyKey) ?? d2Handlers.get(sessionId)
      if (typeof handler === 'function') return handler({ sessionId, idempotencyKey })
      return handler ?? { status: 'not_found', consumed: false }
    }
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

    // (a-1) Pre-wake release during parked===undefined D2 recheck when D2 returns `completed` ->
    // prefetched `rechecked` must settle the work as `done` instead of stranding in `needs_verification`!
    const sidCompPrefetch = 'sess-r6-p12-comp-prefetch'
    agents.set(sidCompPrefetch, makeFakeAgent(sidCompPrefetch, { status: 'idle', queueInInbox: true }))
    const { work: wCompPrefetch } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r6-2a1',
      sessionId: sidCompPrefetch,
      deliveryKey: 'dk-r6-comp-prefetch',
      withUnreadFollowUp: false,
    })
    let resolveCompD2
    let compD2EnteredResolve
    const compD2Entered = new Promise(r => { compD2EnteredResolve = r })
    let compD2Calls = 0
    d2Handlers.set('dk-r6-comp-prefetch', () => {
      compD2Calls += 1
      compD2EnteredResolve?.()
      compD2EnteredResolve = undefined
      return new Promise(r => { resolveCompD2 = r })
    })
    const pCompPrefetch = rt.adoptActiveDelivery(wCompPrefetch, sidCompPrefetch, { status: 'queued' })
    await compD2Entered
    archivedSet.add(sidCompPrefetch)
    ctx.emit('workspace/session-archived', { sessionId: sidCompPrefetch })
    resolveCompD2({ status: 'completed', consumed: true, turn: 2, assistantText: 'final answer via prefetch' })
    await pCompPrefetch
    const afterCompPrefetch = rt.coordDb.getWork(wCompPrefetch.workId)
    assert.equal(afterCompPrefetch.status, 'done', 'completed D2 on pre-wake archive must settle done instead of pausing needs_verification')
    assert.equal(afterCompPrefetch.resultSummary, 'final answer via prefetch')
    assert.equal(compD2Calls, 1, 'must reuse prefetched D2 result without redundant query')

    // (a-2) Pre-wake release during ensureCapabilities on a cold session (liveAgent === undefined) when D2 returns `completed` ->
    // must query D2 regardless of liveTurnActive and settle `done`!
    const sidCompCold = 'sess-r6-p12-comp-cold'
    const { work: wCompCold } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r6-2a2',
      sessionId: sidCompCold,
      deliveryKey: 'dk-r6-comp-cold',
      withUnreadFollowUp: false,
    })
    d2Handlers.set('dk-r6-comp-cold', { status: 'completed', consumed: true, turn: 3, assistantText: 'cold completed answer' })
    let releaseCap
    const capGate = new Promise(r => { releaseCap = r })
    let capEnteredResolve
    const capEntered = new Promise(r => { capEnteredResolve = r })
    const origEnsureCap = rt.ensureCapabilities
    rt.ensureCapabilities = async (sid) => {
      if (sid === sidCompCold) {
        capEnteredResolve()
        await capGate
      }
    }
    const pCompCold = rt.adoptActiveDelivery(wCompCold, sidCompCold, { status: 'queued' })
    await capEntered
    archivedSet.add(sidCompCold)
    ctx.emit('workspace/session-archived', { sessionId: sidCompCold })
    releaseCap()
    await pCompCold
    rt.ensureCapabilities = origEnsureCap
    const afterCompCold = rt.coordDb.getWork(wCompCold.workId)
    assert.equal(afterCompCold.status, 'done', 'cold pre-wake release with completed D2 must settle done')
    assert.equal(afterCompCold.resultSummary, 'cold completed answer')

    // (b) Non-archived `part-switched` pre-wake release with D2 `not_found` -> requeues instead of stranding in `needs_verification`!
    const sidPartSwitched = 'sess-r6-p12-part-switched'
    const agPartSwitched = makeFakeAgent(sidPartSwitched, { status: 'idle', queueInInbox: true })
    agents.set(sidPartSwitched, agPartSwitched)
    const { work: wPartSwitched } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r6-2b',
      sessionId: sidPartSwitched,
      deliveryKey: 'dk-r6-part-switched',
      withUnreadFollowUp: false,
    })
    let resolvePsD2
    let psD2EnteredResolve
    const psD2Entered = new Promise(r => { psD2EnteredResolve = r })
    d2Handlers.set('dk-r6-part-switched', () => {
      psD2EnteredResolve?.()
      psD2EnteredResolve = undefined
      return new Promise(r => { resolvePsD2 = r })
    })
    const pPartSwitched = rt.adoptActiveDelivery(wPartSwitched, sidPartSwitched, { status: 'queued' })
    await psD2Entered
    rt.releaseSession(sidPartSwitched, { reason: 'part-switched', force: true })
    resolvePsD2({ status: 'not_found', consumed: false })
    const resPartSwitched = await pPartSwitched
    assert.equal(resPartSwitched.reconciled?.action, 'requeue', 'non-archived part-switched with dead D2 must requeue instead of stranding in needs_verification')
    assert.equal(resPartSwitched.reconciled?.work?.status, 'queued')
    assert.equal(resPartSwitched.reconciled?.work?.activeDeliveryKey, null)
    const afterPartSwitched = rt.coordDb.getWork(wPartSwitched.workId)
    assert.notEqual(afterPartSwitched.status, 'needs_verification', 'requeued work must never strand in needs_verification')
    assert.notEqual(afterPartSwitched.activeDeliveryKey, 'dk-r6-part-switched')

    // (c) `recoverUnarchivedHeldWork` encountering D2 `completed` and consumed `failed` -> settles cleanly instead of returning 'skipped'!
    const sidHeldDone = 'sess-r6-p12-held-done'
    const sidHeldFail = 'sess-r6-p12-held-fail'
    agents.set(sidHeldDone, makeFakeAgent(sidHeldDone, { status: 'idle', queueInInbox: true }))
    agents.set(sidHeldFail, makeFakeAgent(sidHeldFail, { status: 'idle', queueInInbox: true }))
    const { work: wHeldDone } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r6-2c1',
      sessionId: sidHeldDone,
      deliveryKey: 'dk-r6-held-done',
      withUnreadFollowUp: false,
    })
    const { work: wHeldFail } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r6-2c2',
      sessionId: sidHeldFail,
      deliveryKey: 'dk-r6-held-fail',
      withUnreadFollowUp: false,
    })
    rt.coordDb.pauseWork(wHeldDone.workId, {
      status: 'needs_verification',
      reason: 'session_released_while_held',
      detail: { sessionId: sidHeldDone, deliveryKey: 'dk-r6-held-done', releaseReason: 'archived', deliveryStatus: 'queued' },
    })
    rt.coordDb.pauseWork(wHeldFail.workId, {
      status: 'needs_verification',
      reason: 'session_released_while_held',
      detail: { sessionId: sidHeldFail, deliveryKey: 'dk-r6-held-fail', releaseReason: 'archived', deliveryStatus: 'queued' },
    })
    d2Handlers.set('dk-r6-held-done', { status: 'completed', consumed: true, turn: 4, assistantText: 'recovered held done' })
    d2Handlers.set('dk-r6-held-fail', { status: 'failed', consumed: true, turn: 5, error: { code: 'model/error', message: 'recovered held failed' } })

    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidHeldDone })
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidHeldFail })
    await settle(60)

    const afterHeldDone = rt.coordDb.getWork(wHeldDone.workId)
    assert.equal(afterHeldDone.status, 'done', 'recoverUnarchivedHeldWork must settle completed D2 instead of skipping')
    assert.equal(afterHeldDone.resultSummary, 'recovered held done')
    const afterHeldFail = rt.coordDb.getWork(wHeldFail.workId)
    assert.equal(afterHeldFail.status, 'failed', 'recoverUnarchivedHeldWork must settle consumed failed D2 instead of skipping')
  })

  it('Round 6 P2-1: permanent release during post-abortWorkExecution cancel unwind defers teardown until agent.whenIdle settles', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    const sid = 'sess-r6-p21-unwind'
    let resolveIdle
    const idlePromise = new Promise(r => { resolveIdle = r })
    const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
    ag.whenIdle = () => idlePromise
    agents.set(sid, ag)

    const { work } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r6-p21',
      sessionId: sid,
      deliveryKey: 'dk-r6-p21',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 1, source: { idempotencyKey: 'dk-r6-p21' } })

    // 1. abortWorkExecution runs BEFORE any permanent release (`deferredReleaseSessions.has(sid)` is false).
    await rt.abortWorkExecution(work.workId, { reason: 'user stopped' })
    assert.equal(ag.cancelled.length, 1)
    assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
    assert.equal(rt.isSessionReleaseDeferred(sid), false)

    // 2. While cancelled agent is still unwinding (status === 'running', whenIdle unresolved), archive fires!
    ctx.emit('workspace/session-archived', { sessionId: sid })
    assert.equal(rt.isSessionReleaseDeferred(sid), true, 'unwindingCancelledSessions must defer release during post-abort unwind')
    assert.equal(siblingCalls.filter(c => c.sid === sid).length, 0, 'sibling mounts must NOT be torn down mid-unwind')

    // 3. Once cancelled agent reaches idle, deferred release finalizes cleanly once.
    ag.status = 'idle'
    resolveIdle()
    await settle(40)
    assert.equal(rt.isSessionReleaseDeferred(sid), false, 'deferred release must finalize once whenIdle settles')
    assert.deepEqual(siblingCalls.filter(c => c.sid === sid), [{ sid, reason: 'archived' }])
  })

  it('Round 7 P1-1: deferred active-owner archive runs includeActiveOwnerOnArchive listeners on turn end while preserving general mounts, and forced idle-unload promotes force', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    rt.chatOwners = new Map([
      ['sess-r7-arch-only', 'b-r7-1'],
      ['sess-r7-idle-promote', 'b-r7-2'],
      ['sess-r7-sync-dispose', 'b-r7-3'],
    ])
    const generalCalls = []
    const archiveScopedCalls = []
    rt.onSessionReleased((sid, info) => { generalCalls.push({ sid, reason: info.reason }) })
    rt.onSessionReleased((sid, info) => { archiveScopedCalls.push({ sid, reason: info.reason }) }, { includeActiveOwnerOnArchive: true })

    // (a) Active-owner archived mid-turn (force: false): during turn BOTH stay deferred; on turn end,
    // ONLY includeActiveOwnerOnArchive: true fires while general sibling mounts stay intact.
    const agA = makeFakeAgent('sess-r7-arch-only', { status: 'running', queueInInbox: true })
    agents.set('sess-r7-arch-only', agA)
    const { work: wA } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r7-1',
      sessionId: 'sess-r7-arch-only',
      deliveryKey: 'dk-r7-a',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wA, 'sess-r7-arch-only', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r7-arch-only', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r7-arch-only', turn: 1, source: { idempotencyKey: 'dk-r7-a' } })

    ctx.emit('workspace/session-archived', { sessionId: 'sess-r7-arch-only' })
    assert.equal(rt.isSessionReleaseDeferred('sess-r7-arch-only'), true)
    assert.equal(generalCalls.filter(c => c.sid === 'sess-r7-arch-only').length, 0)
    assert.equal(archiveScopedCalls.filter(c => c.sid === 'sess-r7-arch-only').length, 0)

    agA.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r7-arch-only', turn: 1, reasonKind: 'completed', text: 'a done' })
    await settle(40)
    assert.equal(rt.isSessionReleaseDeferred('sess-r7-arch-only'), false)
    assert.equal(generalCalls.filter(c => c.sid === 'sess-r7-arch-only').length, 0, 'general sibling mounts must remain intact for still-active owner')
    assert.deepEqual(
      archiveScopedCalls.filter(c => c.sid === 'sess-r7-arch-only'),
      [{ sid: 'sess-r7-arch-only', reason: 'archived' }],
      'includeActiveOwnerOnArchive listeners must run on deferred archive turn end',
    )

    // (b) Forced idle-unload while deferred MUST NOT escalate `existing.force` on an active owner
    // (because session-pool aborts disposal when deferred), whereas a real forced permanent release
    // (e.g. `bot-deleted` with `force: true`) DOES promote `force = true` and flush all siblings.
    const agB = makeFakeAgent('sess-r7-idle-promote', { status: 'running', queueInInbox: true })
    agents.set('sess-r7-idle-promote', agB)
    const { work: wB } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r7-2',
      sessionId: 'sess-r7-idle-promote',
      deliveryKey: 'dk-r7-b',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wB, 'sess-r7-idle-promote', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r7-idle-promote', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r7-idle-promote', turn: 1, source: { idempotencyKey: 'dk-r7-b' } })

    ctx.emit('workspace/session-archived', { sessionId: 'sess-r7-idle-promote' })
    assert.equal(rt.isSessionReleaseDeferred('sess-r7-idle-promote'), true)
    assert.equal(rt.releaseSession('sess-r7-idle-promote', { reason: 'idle-unload', force: true }), true)
    assert.equal(generalCalls.filter(c => c.sid === 'sess-r7-idle-promote').length, 0)

    agB.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r7-idle-promote', turn: 1, reasonKind: 'completed', text: 'b done' })
    await settle(40)
    assert.equal(rt.isSessionReleaseDeferred('sess-r7-idle-promote'), false)
    assert.equal(generalCalls.filter(c => c.sid === 'sess-r7-idle-promote').length, 0, 'aborted forced idle-unload must NOT escalate active owner deferred release to force: true')
    assert.deepEqual(archiveScopedCalls.filter(c => c.sid === 'sess-r7-idle-promote'), [{ sid: 'sess-r7-idle-promote', reason: 'archived' }])

    // Non-idle-unload forced permanent release while deferred still promotes `force = true`.
    rt.chatOwners.set('sess-r7-perm-promote', 'b-r7-2p')
    const agBP = makeFakeAgent('sess-r7-perm-promote', { status: 'running', queueInInbox: true })
    agents.set('sess-r7-perm-promote', agBP)
    const { work: wBP } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r7-2p',
      sessionId: 'sess-r7-perm-promote',
      deliveryKey: 'dk-r7-bp',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wBP, 'sess-r7-perm-promote', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r7-perm-promote', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r7-perm-promote', turn: 1, source: { idempotencyKey: 'dk-r7-bp' } })
    ctx.emit('workspace/session-archived', { sessionId: 'sess-r7-perm-promote' })
    assert.equal(rt.releaseSession('sess-r7-perm-promote', { reason: 'bot-deleted', force: true }), true)
    agBP.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-r7-perm-promote', turn: 1, reasonKind: 'completed', text: 'bp done' })
    await settle(40)
    assert.deepEqual(generalCalls.filter(c => c.sid === 'sess-r7-perm-promote'), [{ sid: 'sess-r7-perm-promote', reason: 'bot-deleted' }])
    assert.deepEqual(archiveScopedCalls.filter(c => c.sid === 'sess-r7-perm-promote'), [{ sid: 'sess-r7-perm-promote', reason: 'bot-deleted' }])

    // (c) Sync flush via agent/disposed on non-forced deferred active-owner archive runs ONLY includeActiveOwnerOnArchive listeners.
    const agC = makeFakeAgent('sess-r7-sync-dispose', { status: 'running', queueInInbox: true })
    agents.set('sess-r7-sync-dispose', agC)
    const { work: wC } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r7-3',
      sessionId: 'sess-r7-sync-dispose',
      deliveryKey: 'dk-r7-c',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wC, 'sess-r7-sync-dispose', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-r7-sync-dispose', turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-r7-sync-dispose', turn: 1, source: { idempotencyKey: 'dk-r7-c' } })
    ctx.emit('workspace/session-archived', { sessionId: 'sess-r7-sync-dispose' })
    ctx.emit('agent/disposed', { agent: agC })
    assert.equal(generalCalls.filter(c => c.sid === 'sess-r7-sync-dispose').length, 0)
    assert.deepEqual(archiveScopedCalls.filter(c => c.sid === 'sess-r7-sync-dispose'), [{ sid: 'sess-r7-sync-dispose', reason: 'archived' }])
  })

  it('Round 7 P2-1: pre-commit turn/failed on deferred-released session defers sibling flush and post-turn state cleanup to microtask', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    ctx.sessionController.deliveryStatus = async () => ({ status: 'failed', turn: 1, consumed: false })
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    const sid = 'sess-r7-p21-precommit-fail'
    const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
    agents.set(sid, ag)
    const { work } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r7-p21',
      sessionId: sid,
      deliveryKey: 'dk-r7-p21',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'queued' })).adopted, true)
    rt.yieldToolTurn({ sessionId: sid }, 'ask_back')
    ctx.emit('workspace/session-archived', { sessionId: sid })
    assert.equal(rt.isSessionReleaseDeferred(sid), true)

    ag.status = 'idle'
    rt.notifyTurnLifecycle({
      type: 'turn/failed',
      sessionId: sid,
      turn: 1,
      reasonKind: 'error',
      hadUserMessage: false,
      failure: { code: 'model/error', message: 'pre-commit fail' },
    })

    // Synchronously right after notifyTurnLifecycle returns: sibling flush MUST be deferred to microtask
    // and recentFallbackYieldTurns MUST still be observable for synchronous post-turn observers!
    assert.equal(siblingCalls.filter(c => c.sid === sid).length, 0, 'pre-commit turn/failed must defer sibling teardown to microtask')
    assert.equal(rt.wasFallbackYielded(sid, 1), true, 'recentFallbackYieldTurns must survive synchronous return via deferPostTurnCleanup')

    await rt.awaitPendingTurnVerification(work.workId)
    await settle(30)
    assert.equal(rt.coordDb.getWork(work.workId).status, 'failed')
    assert.deepEqual(siblingCalls.filter(c => c.sid === sid), [{ sid, reason: 'archived' }])
  })

  it('Round 7 P2-2: removeAndFlushParkedInboxDelivery guards missing agent or agent.session when flushPendingIfMissing is true', async () => {
    const agents = new Map()
    const { ctx, rt, warnings } = makeHarness({ agents })
    let flushCalls = 0
    ctx.sessions = {
      async flush(session) {
        flushCalls += 1
        if (session === undefined || session === null) throw new TypeError('missing session')
        return true
      },
    }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'not_found', consumed: false })
    rt.resolveAgent = async (sid) => agents.get(sid)

    // Case 1: agent === undefined; Case 2: agent exists with session === undefined.
    const sidNoAgent = 'sess-r7-p22-no-agent'
    const sidNoSession = 'sess-r7-p22-no-session'
    agents.set(sidNoSession, { id: sidNoSession, status: 'idle', inbox: { nextStep: [], nextTurn: [] } })

    const { work: wNoAgent } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r7-22a',
      sessionId: sidNoAgent,
      deliveryKey: 'dk-r7-22a',
      withUnreadFollowUp: false,
    })
    const { work: wNoSession } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r7-22b',
      sessionId: sidNoSession,
      deliveryKey: 'dk-r7-22b',
      withUnreadFollowUp: false,
    })
    for (const [w, sid, dk] of [[wNoAgent, sidNoAgent, 'dk-r7-22a'], [wNoSession, sidNoSession, 'dk-r7-22b']]) {
      rt.coordDb.pauseWork(w.workId, {
        status: 'needs_verification',
        reason: 'session_released_while_held',
        detail: { sessionId: sid, deliveryKey: dk, releaseReason: 'archived', deliveryStatus: 'queued', flushFailed: true },
      })
    }

    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidNoAgent })
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidNoSession })
    await settle(60)

    assert.equal(flushCalls, 0, 'sessions.flush must not be called when agent or agent.session is missing')
    assert.equal(warnings.filter(w => String(w).includes('TypeError')).length, 0, 'must not throw TypeError on missing agent/session')
    assert.notEqual(rt.coordDb.getWork(wNoAgent.workId).status, 'needs_verification', 'must proceed to D2 verification and resume when agent is undefined')
    assert.notEqual(rt.coordDb.getWork(wNoSession.workId).status, 'needs_verification', 'must proceed to D2 verification and resume when agent.session is undefined')
  })

  it('Round 8 P1-1: clearTurnDeliveryEvidence and finalizeDeferredSessionRelease preserve unrelated unnumbered claimedInboxEvidence keys', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    ctx.sessionController.deliveryStatus = async () => ({ status: 'not_found', consumed: false })
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    // Subcase A: W1 (K1) runs turn 1; W2 (K2) is held & evicted on part-switched; DSH claims W2 with
    // unnumbered turn (`turn: undefined` -> bucket -1) before turn 1 ends. Turn 1 ending MUST clear only K1
    // and preserve K2 in claimedInboxEvidence so eviction sweep retains W2 instead of requeuing it.
    const sidA = 'sess-r8-p11-a'
    const agA = makeFakeAgent(sidA, { status: 'running', queueInInbox: true })
    agents.set(sidA, agA)
    const { work: w1 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r8-1a', sessionId: sidA, deliveryKey: 'dk-r8-1a-w1', withUnreadFollowUp: false })
    const { work: w2 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r8-1a', sessionId: sidA, deliveryKey: 'dk-r8-1a-w2', withUnreadFollowUp: false })

    assert.equal((await rt.adoptActiveDelivery(w1, sidA, { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sidA, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sidA, turn: 1, source: { idempotencyKey: 'dk-r8-1a-w1' } })
    assert.equal((await rt.adoptActiveDelivery(w2, sidA, { status: 'queued' })).held, true)

    rt.releaseSession(sidA, { reason: 'part-switched', force: true })
    ctx.emit('agent/inbox/claimed', {
      agent: agA,
      message: { id: 'm-r8-w2', source: { idempotencyKey: 'dk-r8-1a-w2', coordWorkId: w2.workId, coordClaimToken: w2.claimToken, coordDeliveryKey: 'dk-r8-1a-w2' } },
    })

    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sidA, turn: 1, reasonKind: 'completed', text: 'w1 done' })
    await settle(40)
    assert.equal(rt.coordDb.getWork(w1.workId).status, 'done')
    assert.equal(rt.hasActiveWorkClaim(w2.workId), true, 'unnumbered claimed K2 must survive clearTurnDeliveryEvidence for turn 1')
    assert.equal(rt.coordDb.getWork(w2.workId).status, 'running')
    assert.equal(siblingCalls.filter(c => c.sid === sidA).length, 0)

    // Subcase B: abortWorkExecution passes ignoreDeliveryKey=K1 while K1 and K2 share bucket -1 ->
    // finalizeDeferredSessionRelease must remove ONLY K1 and preserve K2 for the eviction sweep.
    const sidB = 'sess-r8-p11-b'
    const agB = makeFakeAgent(sidB, { status: 'running', queueInInbox: true })
    agents.set(sidB, agB)
    const { work: wb1 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r8-1b', sessionId: sidB, deliveryKey: 'dk-r8-1b-w1', withUnreadFollowUp: false })
    const { work: wb2 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r8-1b', sessionId: sidB, deliveryKey: 'dk-r8-1b-w2', withUnreadFollowUp: false })

    assert.equal((await rt.adoptActiveDelivery(wb1, sidB, { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sidB, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sidB, turn: 1, source: { idempotencyKey: 'dk-r8-1b-w1' } })
    assert.equal((await rt.adoptActiveDelivery(wb2, sidB, { status: 'queued' })).held, true)

    rt.releaseSession(sidB, { reason: 'part-switched', force: true })
    // Put both K1 and K2 into bucket -1.
    ctx.emit('agent/inbox/claimed', {
      agent: agB,
      message: { id: 'm-r8-wb1', source: { idempotencyKey: 'dk-r8-1b-w1', coordWorkId: wb1.workId, coordClaimToken: wb1.claimToken, coordDeliveryKey: 'dk-r8-1b-w1' } },
    })
    ctx.emit('agent/inbox/claimed', {
      agent: agB,
      message: { id: 'm-r8-wb2', source: { idempotencyKey: 'dk-r8-1b-w2', coordWorkId: wb2.workId, coordClaimToken: wb2.claimToken, coordDeliveryKey: 'dk-r8-1b-w2' } },
    })

    await rt.abortWorkExecution(wb1.workId, { reason: 'stop wb1' })
    await settle(40)
    assert.equal(rt.coordDb.getWork(wb1.workId).status, 'stopped')
    assert.equal(rt.hasActiveWorkClaim(wb2.workId), true, 'deleting ignoreDeliveryKey K1 must NOT wipe sibling K2 in bucket -1')
    assert.equal(rt.coordDb.getWork(wb2.workId).status, 'running')
    assert.equal(siblingCalls.filter(c => c.sid === sidB).length, 0)
  })

  it('Round 8 P1-2: preListener flush preserves newer permanent release reason and deferMicrotask never drops outer release', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    // Subcase A: deferred release recorded 'archived', then work completes/becomes terminal and stronger
    // 'bot-deleted' release fires -> sibling listeners MUST receive 'bot-deleted' (never masked by 'archived').
    const sidA = 'sess-r8-p12-upgrade'
    const agA = makeFakeAgent(sidA, { status: 'running', queueInInbox: true })
    agents.set(sidA, agA)
    const { work: wA } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r8-2a', sessionId: sidA, deliveryKey: 'dk-r8-2a', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(wA, sidA, { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sidA, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sidA, turn: 1, source: { idempotencyKey: 'dk-r8-2a' } })
    ctx.emit('workspace/session-archived', { sessionId: sidA })
    assert.equal(rt.isSessionReleaseDeferred(sidA), true)

    // Agent becomes idle (claim no longer retained on next releaseSession) and bot-deleted fires!
    agA.status = 'idle'
    rt.coordDb.stopWork(wA.workId, { reason: 'bot deleted' })
    assert.equal(rt.releaseSession(sidA, { reason: 'bot-deleted', force: true }), true)
    assert.deepEqual(
      siblingCalls.filter(c => c.sid === sidA),
      [{ sid: sidA, reason: 'bot-deleted' }],
      'stronger permanent reason bot-deleted must not be masked by stale archived reason or double-dispatched',
    )

    // Subcase B: flushDeferredSessionRelease({ deferMicrotask: true }) inside a preListener must NOT
    // suppress synchronous outer releaseSession dispatch or drop sibling cleanup.
    const sidB = 'sess-r8-p12-microtask'
    let deferFlag = true
    const microCalls = []
    const ctxB = fakeContext()
    const rtB = {
      ctx: ctxB,
      isSessionReleaseDeferred: (id) => id === sidB && deferFlag,
      warn: () => {},
    }
    installSessionLifecycle(rtB)
    rtB.onSessionReleased((id) => {
      if (id === sidB && !deferFlag) rtB.flushDeferredSessionRelease(sidB, { deferMicrotask: true })
    }, { beforeSiblings: true })
    rtB.onSessionReleased((id, info) => { microCalls.push({ id, reason: info.reason }) })

    // First release defers sibling cleanup under 'archived'.
    assert.equal(rtB.releaseSession(sidB, { reason: 'archived', force: true }), true)
    assert.equal(microCalls.length, 0)

    // Second release stops deferring; preListener invokes flushDeferredSessionRelease({ deferMicrotask: true }).
    deferFlag = false
    assert.equal(rtB.releaseSession(sidB, { reason: 'room-deleted', force: true }), true)
    await settle(20)
    assert.deepEqual(microCalls, [{ id: sidB, reason: 'room-deleted' }], 'outer synchronous release must supersede queued microtask without dropping cleanup')
    await ctxB.dispose()
  })

  it('Round 8 P1-3: rapid archive/unarchive toggle while recoverUnarchivedHeldWork is in flight chains fresh recovery with valid guard', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'not_found', consumed: false })

    const sid = 'sess-r8-p13-toggle'
    const ag = makeFakeAgent(sid, { status: 'idle', queueInInbox: true })
    let resolveCalls = 0
    let releaseFirstResolve
    const firstResolveGate = new Promise(r => { releaseFirstResolve = r })
    let firstResolveEnteredResolve
    const firstResolveEntered = new Promise(r => { firstResolveEnteredResolve = r })
    rt.resolveAgent = async (id) => {
      if (id !== sid) return agents.get(id)
      resolveCalls += 1
      if (resolveCalls === 1) {
        firstResolveEnteredResolve()
        await firstResolveGate
      }
      agents.set(sid, ag)
      return ag
    }

    const { work } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r8-3',
      sessionId: sid,
      deliveryKey: 'dk-r8-p13',
      withUnreadFollowUp: false,
    })
    rt.coordDb.pauseWork(work.workId, {
      status: 'needs_verification',
      reason: 'session_released_while_held',
      detail: { sessionId: sid, deliveryKey: 'dk-r8-p13', releaseReason: 'archived', deliveryStatus: 'queued' },
    })

    // 1. First unarchive launches recoverUnarchivedHeldWork (run1) and blocks in resolveAgent.
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
    await firstResolveEntered

    // 2. Rapid archive invalidates run1's sessionGuard, followed immediately by second unarchive!
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    archivedSet.delete(sid)
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })

    // 3. Unblock run1: chained follow-up recovery must run with a fresh valid guard and resume work!
    releaseFirstResolve()
    await settle(80)

    assert.notEqual(rt.coordDb.getWork(work.workId).status, 'needs_verification', 'chained recovery after rapid archive/unarchive toggle must resume work instead of dropping')
    assert.ok(resolveCalls >= 1)
  })

  it('Round 8 P2-1, P2-2, P2-3: running/queued D2 retries in recoverUnarchivedHeldWork, partial remove_failed best-effort flushes, and iterable archivedSessionIds is recognized', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    rt.schedulerRetryInitialMs = 20
    rt.schedulerRetryMaxMs = 40

    // P2-1: recoverUnarchivedHeldWork seeing D2 running -> schedules retry instead of clearing and skipping, then settles once completed.
    const sidRun = 'sess-r8-p21-run'
    agents.set(sidRun, makeFakeAgent(sidRun, { status: 'idle', queueInInbox: true }))
    let d2Phase = 'running'
    ctx.sessionController.deliveryStatus = async () => (
      d2Phase === 'running'
        ? { status: 'running', consumed: true, turn: 1 }
        : { status: 'completed', consumed: true, turn: 1, assistantText: 'done after running retry' }
    )
    const { work: wRun } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r8-p21',
      sessionId: sidRun,
      deliveryKey: 'dk-r8-p21',
      withUnreadFollowUp: false,
    })
    rt.coordDb.pauseWork(wRun.workId, {
      status: 'needs_verification',
      reason: 'session_released_while_held',
      detail: { sessionId: sidRun, deliveryKey: 'dk-r8-p21', releaseReason: 'archived', deliveryStatus: 'queued', removeFailed: true },
    })
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidRun })
    await settle(30)
    assert.equal(rt.coordDb.getWork(wRun.workId).status, 'needs_verification')

    d2Phase = 'completed'
    await settle(100)
    assert.equal(rt.coordDb.getWork(wRun.workId).status, 'done', 'retryable D2=running must stay scheduled and settle once turn completes')

    // P2-2: partial remove_failed (1st matching entry removed, 2nd fails) attempts best-effort flush.
    const sidPartRm = 'sess-r8-p22-partrm'
    let flushAttempts = 0
    ctx.sessions = {
      async flush() {
        flushAttempts += 1
        return true
      },
    }
    const agPartRm = makeFakeAgent(sidPartRm, { status: 'idle', queueInInbox: true })
    let removeIdx = 0
    const origRemove = agPartRm.inbox.remove.bind(agPartRm.inbox)
    agPartRm.inbox.remove = (id) => {
      removeIdx += 1
      if (removeIdx === 2) return false
      return origRemove(id)
    }
    agents.set(sidPartRm, agPartRm)
    const { work: wPartRm } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r8-p22',
      sessionId: sidPartRm,
      deliveryKey: 'dk-r8-p22',
      withUnreadFollowUp: false,
    })
    agPartRm.inbox.nextTurn.push(
      { id: 'dup-1', content: 'a', source: { idempotencyKey: 'dk-r8-p22', coordWorkId: wPartRm.workId } },
      { id: 'dup-2', content: 'b', source: { idempotencyKey: 'dk-r8-p22', coordWorkId: wPartRm.workId } },
    )
    let ensureEnteredResolve
    const ensureEntered = new Promise(r => { ensureEnteredResolve = r })
    let releaseEnsure
    const ensureGate = new Promise(r => { releaseEnsure = r })
    const origEnsure = rt.ensureCapabilities
    rt.ensureCapabilities = async (id) => {
      if (id === sidPartRm) {
        ensureEnteredResolve()
        await ensureGate
      }
    }
    const pPartRm = rt.adoptActiveDelivery(wPartRm, sidPartRm, { status: 'queued' })
    await ensureEntered
    ctx.emit('workspace/session-archived', { sessionId: sidPartRm })
    releaseEnsure()
    await pPartRm
    rt.ensureCapabilities = origEnsure
    assert.ok(flushAttempts >= 1, 'partial remove_failed after removing 1st entry must attempt best-effort flush')
    assert.equal(rt.coordDb.getWork(wPartRm.workId).pauseDetail?.removeFailed, true)

    // P2-3: generic Symbol.iterator archivedSessionIds (neither Array nor Set.has) is recognized consistently.
    const sidIter = 'sess-r8-p23-iter'
    const customIterable = { *[Symbol.iterator]() { yield sidIter } }
    ctx.workspaceRegistry = { archivedSessionIds: customIterable }
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidIter })
    assert.equal(rt.isSessionUnarchiving(sidIter), true, 'generic Symbol.iterator archivedSessionIds must be recognized by session-lifecycle')
    ctx.workspaceRegistry = { archivedSessionIds: { *[Symbol.iterator]() { yield sidIter } } }
    assert.equal(rt.isSessionUnarchiving(sidIter), false, 'replaced iterable snapshot must clear unarchiving state')
  })

  it('Round 9 P1-1: parked activeClaim on idle live Agent or after unrelated turn/aborted is evicted, flushed, paused, and finalizes deferred siblings', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
    const flushBySession = new Map()
    ctx.sessions = {
      async flush(session) {
        const sid = session?.id ?? 'unknown'
        flushBySession.set(sid, (flushBySession.get(sid) ?? 0) + 1)
        return true
      },
    }
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    // Path A: unrelated turn aborted with turn/aborted while W2 is parked in inbox on archived/deferred session.
    const sidA = 'sess-r9-p11-aborted'
    const agA = makeFakeAgent(sidA, { status: 'running', queueInInbox: true })
    agents.set(sidA, agA)
    const { work: wA } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r9-1a', sessionId: sidA, deliveryKey: 'dk-r9-1a', withUnreadFollowUp: false })
    agA.inbox.nextTurn.push({
      id: 'm-r9-1a',
      content: 'parked wA',
      source: { idempotencyKey: 'dk-r9-1a', coordWorkId: wA.workId, coordClaimToken: wA.claimToken, coordDeliveryKey: 'dk-r9-1a' },
    })
    assert.equal((await rt.adoptActiveDelivery(wA, sidA, { status: 'queued' })).adopted, true)
    assert.equal(rt.hasActiveWorkClaim(wA.workId), true)

    archivedSet.add(sidA)
    ctx.emit('workspace/session-archived', { sessionId: sidA })
    assert.equal(rt.isSessionReleaseDeferred(sidA), true)
    assert.equal(siblingCalls.filter(c => c.sid === sidA).length, 0)

    // Unrelated turn aborts: DSH exits loop without draining inbox; W2 must be evicted, flushed, paused, and siblings torn down.
    agA.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/aborted', sessionId: sidA, turn: 1 })
    await settle(60)

    assert.equal(agA.inbox.nextTurn.length, 0, 'parked inbox item must be removed after unrelated turn/aborted')
    assert.ok((flushBySession.get(sidA) ?? 0) >= 1, 'removed inbox item must be flushed durably')
    const wAAfter = rt.coordDb.getWork(wA.workId)
    assert.equal(wAAfter.status, 'needs_verification')
    assert.equal(wAAfter.pauseReason, 'session_released_while_held')
    assert.equal(wAAfter.pauseDetail?.inboxRemoved, true)
    assert.equal(rt.hasActiveWorkClaim(wA.workId), false)
    assert.equal(rt.isSessionReleaseDeferred(sidA), false)
    assert.deepEqual(siblingCalls.filter(c => c.sid === sidA), [{ sid: sidA, reason: 'archived' }])

    // Path B: idle live Agent with parked activeClaim on permanent release -> evicted, flushed, paused, siblings torn down.
    const sidB = 'sess-r9-p11-idle'
    const agB = makeFakeAgent(sidB, { status: 'running', queueInInbox: true })
    agents.set(sidB, agB)
    const { work: wB } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r9-1b', sessionId: sidB, deliveryKey: 'dk-r9-1b', withUnreadFollowUp: false })
    agB.inbox.nextTurn.push({
      id: 'm-r9-1b',
      content: 'parked wB',
      source: { idempotencyKey: 'dk-r9-1b', coordWorkId: wB.workId, coordClaimToken: wB.claimToken, coordDeliveryKey: 'dk-r9-1b' },
    })
    assert.equal((await rt.adoptActiveDelivery(wB, sidB, { status: 'queued' })).adopted, true)
    agB.status = 'idle'

    archivedSet.add(sidB)
    ctx.emit('workspace/session-archived', { sessionId: sidB })
    await settle(60)

    assert.equal(agB.inbox.nextTurn.length, 0, 'parked inbox item on idle Agent must be removed on permanent release')
    assert.ok((flushBySession.get(sidB) ?? 0) >= 1, 'removed inbox item on idle Agent must be flushed')
    const wBAfter = rt.coordDb.getWork(wB.workId)
    assert.equal(wBAfter.status, 'needs_verification')
    assert.equal(wBAfter.pauseReason, 'session_released_while_held')
    assert.equal(wBAfter.pauseDetail?.inboxRemoved, true)
    assert.equal(rt.hasActiveWorkClaim(wB.workId), false)
    assert.equal(rt.isSessionReleaseDeferred(sidB), false)
    assert.deepEqual(siblingCalls.filter(c => c.sid === sidB), [{ sid: sidB, reason: 'archived' }])
  })

  it('Round 9 P1-2: abortWorkExecution cancels live Agent and finalizes deferred release during pre-commit agent/inbox/claimed window', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    // Subcase A: active claim + agent/inbox/claimed only (no turn/user-message yet) on archived session.
    const sidA = 'sess-r9-p12-a'
    let cancelCallsA = 0
    let resolveIdleA
    const idlePromiseA = new Promise(r => { resolveIdleA = r })
    const agA = makeFakeAgent(sidA, { status: 'running', queueInInbox: true })
    agA.cancel = () => { cancelCallsA += 1 }
    agA.whenIdle = () => idlePromiseA
    agents.set(sidA, agA)
    const { work: wA } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r9-2a', sessionId: sidA, deliveryKey: 'dk-r9-2a', withUnreadFollowUp: false })
    agA.inbox.nextTurn.push({
      id: 'm-r9-2a',
      content: 'pre-commit claimed',
      source: { idempotencyKey: 'dk-r9-2a', coordWorkId: wA.workId, coordClaimToken: wA.claimToken, coordDeliveryKey: 'dk-r9-2a' },
    })
    assert.equal((await rt.adoptActiveDelivery(wA, sidA, { status: 'queued' })).adopted, true)
    agA.inbox.nextTurn.length = 0
    ctx.emit('agent/inbox/claimed', {
      agent: agA,
      message: { id: 'm-r9-2a', source: { idempotencyKey: 'dk-r9-2a', coordWorkId: wA.workId, coordClaimToken: wA.claimToken, coordDeliveryKey: 'dk-r9-2a' } },
    })
    archivedSet.add(sidA)
    ctx.emit('workspace/session-archived', { sessionId: sidA })
    assert.equal(rt.isSessionReleaseDeferred(sidA), true)

    await rt.abortWorkExecution(wA.workId, { reason: 'stop during claimed window' })
    assert.equal(cancelCallsA, 1, 'abortWorkExecution must recognize claimedInboxEvidence and cancel live Agent')
    assert.equal(siblingCalls.filter(c => c.sid === sidA).length, 0, 'must hold deferred sibling release until whenIdle unwinds')

    agA.status = 'idle'
    resolveIdleA()
    await settle(30)
    assert.equal(rt.isSessionReleaseDeferred(sidA), false)
    assert.deepEqual(siblingCalls.filter(c => c.sid === sidA), [{ sid: sidA, reason: 'archived' }])

    // Subcase B: durable-only recovery path (no memory claim, durable activeTurn + claimedInboxEvidence).
    const sidB = 'sess-r9-p12-b'
    let cancelCallsB = 0
    const agB = makeFakeAgent(sidB, { status: 'running', queueInInbox: true })
    agB.cancel = () => { cancelCallsB += 1 }
    agents.set(sidB, agB)
    const { work: wB } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r9-2b', sessionId: sidB, deliveryKey: 'dk-r9-2b', withUnreadFollowUp: false })
    rt.coordDb.recordActiveTurn(wB.workId, 1, { claimToken: wB.claimToken })
    ctx.emit('agent/inbox/claimed', {
      agent: agB,
      message: { id: 'm-r9-2b', source: { idempotencyKey: 'dk-r9-2b', coordWorkId: wB.workId, coordClaimToken: wB.claimToken, coordDeliveryKey: 'dk-r9-2b' } },
    })
    await rt.abortWorkExecution(wB.workId, { reason: 'stop durable-only claimed work' })
    assert.equal(cancelCallsB, 1, 'durable claim recovery fallback in abortWorkExecution must also honor claimedInboxEvidence')
  })

  it('Round 9 Devin Review: stale unarchivedHeldRetryState entries past 6 attempts are pruned after manual resume or stop', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    rt.schedulerRetryInitialMs = 10
    rt.schedulerRetryMaxMs = 12
    const sid = 'sess-r9-devin-prune'
    agents.set(sid, makeFakeAgent(sid, { status: 'idle', queueInInbox: true }))

    let d2Calls = 0
    ctx.sessionController.deliveryStatus = async () => {
      d2Calls += 1
      return { status: 'running', consumed: true, turn: 1 }
    }

    const { work: w1 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r9-d1', sessionId: sid, deliveryKey: 'dk-r9-d1', withUnreadFollowUp: false })
    const { work: w2 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r9-d2', sessionId: sid, deliveryKey: 'dk-r9-d2', withUnreadFollowUp: false })
    for (const [w, dk] of [[w1, 'dk-r9-d1'], [w2, 'dk-r9-d2']]) {
      rt.coordDb.pauseWork(w.workId, {
        status: 'needs_verification',
        reason: 'session_released_while_held',
        detail: { sessionId: sid, deliveryKey: dk, releaseReason: 'archived', deliveryStatus: 'queued', removeFailed: true },
      })
    }

    // Trigger unarchive recovery and let both works exhaust all 6 scheduled timers (leaving timer-less retry records).
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
    await settle(260)
    assert.ok(d2Calls >= 14, `expected both works to exhaust >6 retries, got ${d2Calls}`)

    // Manually resume w1 (and park as manual 'paused' so scheduler does not auto-dispatch it),
    // and stop w2 via abortWorkExecution.
    rt.coordDb.resumeWork(w1.workId, { resumeChain: false, resetProgress: false, reason: 'manual' })
    rt.coordDb.pauseWork(w1.workId, { status: 'paused', reason: 'manual_pause' })
    await rt.abortWorkExecution(w2.workId, { reason: 'manual stop' })

    // Reconcile once so recoverUnarchivedHeldWorks prunes stale unarchivedHeldRetryState entries.
    await rt.reconcileScheduler()
    await settle(30)

    // Prove w1's stale retry entry was pruned: re-pause w1 without workspaceRegistry.
    // Because hasRegistry is false, recoverUnarchivedHeldWorks ONLY polls
    // works that still have a stale entry in unarchivedHeldRetryState.
    rt.coordDb.pauseWork(w1.workId, {
      status: 'needs_verification',
      reason: 'session_released_while_held',
      detail: { sessionId: sid, deliveryKey: 'dk-r9-d1', releaseReason: 'archived', deliveryStatus: 'queued' },
    })

    const callsBefore = d2Calls
    await rt.reconcileScheduler()
    await settle(40)
    assert.equal(d2Calls, callsBefore, 'pruned unarchivedHeldRetryState entries must NOT keep polling')
  })

  it('Round 9 P2-1, P2-2, P2-3: pre-wake pauseWork SQLITE_BUSY retries with preserved flags, followUp has zero dedupe gap, and deferredSiblingReleases preserves archived over released', async () => {
    // P2-1: handlePreWakeSessionRelease pauseWork hitting SQLITE_BUSY retries via bounded reconciliation and preserves inboxRemoved.
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    rt.schedulerRetryInitialMs = 15
    rt.schedulerRetryMaxMs = 25
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
    ctx.sessions = { async flush() { return true } }

    const sidBusy = 'sess-r9-p21-busy'
    const agBusy = makeFakeAgent(sidBusy, { status: 'idle', queueInInbox: true })
    agents.set(sidBusy, agBusy)
    const { work: wBusy } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r9-p21', sessionId: sidBusy, deliveryKey: 'dk-r9-p21', withUnreadFollowUp: false })
    agBusy.inbox.nextTurn.push({
      id: 'm-r9-p21',
      content: 'pre-wake parked',
      source: { idempotencyKey: 'dk-r9-p21', coordWorkId: wBusy.workId, coordClaimToken: wBusy.claimToken, coordDeliveryKey: 'dk-r9-p21' },
    })

    let ensureEnteredResolve
    const ensureEntered = new Promise(r => { ensureEnteredResolve = r })
    let releaseEnsure
    const ensureGate = new Promise(r => { releaseEnsure = r })
    const origEnsure = rt.ensureCapabilities
    rt.ensureCapabilities = async (id) => {
      if (id === sidBusy) {
        ensureEnteredResolve()
        await ensureGate
      }
    }
    const origPauseWork = rt.coordDb.pauseWork.bind(rt.coordDb)
    let pauseAttempts = 0
    rt.coordDb.pauseWork = (wid, opts) => {
      if (wid === wBusy.workId) {
        pauseAttempts += 1
        if (pauseAttempts === 1) {
          throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
        }
      }
      return origPauseWork(wid, opts)
    }

    const adoptPromise = rt.adoptActiveDelivery(wBusy, sidBusy, { status: 'queued' })
    await ensureEntered
    archivedSet.add(sidBusy)
    ctx.emit('workspace/session-archived', { sessionId: sidBusy })
    releaseEnsure()
    await adoptPromise
    rt.ensureCapabilities = origEnsure
    await settle(80)
    rt.coordDb.pauseWork = origPauseWork

    assert.ok(pauseAttempts >= 2, `expected pauseWork retry after SQLITE_BUSY, got ${pauseAttempts}`)
    const wBusyAfter = rt.coordDb.getWork(wBusy.workId)
    assert.equal(wBusyAfter.status, 'needs_verification')
    assert.equal(wBusyAfter.pauseReason, 'session_released_while_held')
    assert.equal(wBusyAfter.pauseDetail?.inboxRemoved, true, 'reconcile retry after SQLITE_BUSY must preserve inboxRemoved flag')
    assert.equal(rt.hasActiveWorkClaim(wBusy.workId), false)

    // P2-2: zero dedupe gap between run1 settling and chained followUp starting.
    const sidGap = 'sess-r9-p22-gap'
    const agGap = makeFakeAgent(sidGap, { status: 'idle', queueInInbox: true })
    let d2CallsGap = 0
    ctx.sessionController.deliveryStatus = async () => {
      d2CallsGap += 1
      return { status: 'not_found', consumed: false }
    }
    let recoveryResolveCalls = 0
    let releaseFirstResolve
    const firstResolveGate = new Promise(r => { releaseFirstResolve = r })
    let firstEnteredResolve
    const firstEntered = new Promise(r => { firstEnteredResolve = r })
    const origResolveAgent = rt.resolveAgent
    const { work: wGap } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r9-p22', sessionId: sidGap, deliveryKey: 'dk-r9-p22', withUnreadFollowUp: false })
    rt.resolveAgent = async (id) => {
      if (id !== sidGap) return origResolveAgent(id)
      if (rt.coordDb.getWork(wGap.workId)?.status === 'needs_verification') {
        recoveryResolveCalls += 1
      }
      if (recoveryResolveCalls === 1) {
        firstEnteredResolve()
        await firstResolveGate
        return agGap
      }
      agents.set(sidGap, agGap)
      return agGap
    }
    rt.coordDb.pauseWork(wGap.workId, {
      status: 'needs_verification',
      reason: 'session_released_while_held',
      detail: { sessionId: sidGap, deliveryKey: 'dk-r9-p22', releaseReason: 'archived', deliveryStatus: 'queued' },
    })
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidGap })
    await firstEntered
    archivedSet.add(sidGap)
    ctx.emit('workspace/session-archived', { sessionId: sidGap })
    archivedSet.delete(sidGap)
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidGap })

    // Probe recoverUnarchivedHeldWorks right as firstResolveGate settles (between run1.finally and followUp.then).
    const probeBetween = firstResolveGate.then(() => rt.reconcileScheduler())
    releaseFirstResolve()
    await probeBetween
    await settle(60)
    rt.resolveAgent = origResolveAgent
    assert.equal(recoveryResolveCalls, 2, 'must not launch a duplicate recovery between run1 settling and followUp starting')
    assert.equal(d2CallsGap, 1, 'only the single chained followUp recovery must query D2')
    assert.notEqual(rt.coordDb.getWork(wGap.workId).status, 'needs_verification')

    // P2-3: deferredSiblingReleases preserves 'archived' reason when followed by generic 'released'.
    const sidReason = 'sess-r9-p23-reason'
    let deferFlag = true
    const archiveScopedCalls = []
    const ctxR = fakeContext()
    const rtR = {
      ctx: ctxR,
      isSessionReleaseDeferred: (id) => id === sidReason && deferFlag,
      warn: () => {},
    }
    installSessionLifecycle(rtR)
    rtR.onSessionReleased((id, info) => { archiveScopedCalls.push({ id, reason: info.reason }) }, { includeActiveOwnerOnArchive: true })

    assert.equal(rtR.releaseSession(sidReason, { reason: 'archived', force: false }), true)
    assert.equal(rtR.releaseSession(sidReason, { reason: 'released', force: false }), true)
    deferFlag = false
    assert.equal(rtR.flushDeferredSessionRelease(sidReason), true)
    assert.deepEqual(archiveScopedCalls, [{ id: sidReason, reason: 'archived' }], 'deferred archived reason must not be downgraded to generic released')
    await ctxR.dispose()
  })

  it('Round 10 P1-1: SessionPool archived disposal defers while rt.isSessionReleaseDeferred is true and disposes once onSessionReleased flushes', async () => {
    const home = makeHome()
    const archivedSet = new Set()
    const liveAgents = new Map()
    const chatOwners = new Set()
    let sid
    let disposeCalls = 0
    let deferRelease = true

    const ctx = fakeContext()
    ctx.sessionController = { capabilities: {} }
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    const agentsSvc = {
      get: id => liveAgents.get(id),
      list: () => [...liveAgents.values()],
      async create({ sessionId }) {
        const ag = makeFakeAgent(sessionId, { status: 'idle', queueInInbox: true })
        liveAgents.set(sessionId, ag)
        return {
          agent: ag,
          async dispose() {
            disposeCalls += 1
            liveAgents.delete(sessionId)
            ctx.emit('agent/disposed', { agent: ag })
          },
        }
      },
      async resume() { throw new Error('unexpected resume') },
    }
    ctx.sessions = {
      get: id => liveAgents.get(id)?.session,
      list: () => [...liveAgents.values()].map(a => a.session),
      async load(id) { return liveAgents.get(id)?.session },
      async flush() { return true },
    }
    const origGet = ctx.get.bind(ctx)
    ctx.get = (name) => {
      if (name === 'agents') return agentsSvc
      if (name === 'sessions') return ctx.sessions
      if (name === 'sessionQuery') return { async observeSession(id) { return { header: { id, cwd: home }, events: [], projections: { values: {} } } } }
      if (name === 'agentDefaultModel') return { currentSelection: () => undefined }
      return origGet(name)
    }
    const rt = {
      ctx,
      home,
      chatOwners,
      isBotSession: id => id === sid,
      isSessionReleaseDeferred: id => id === sid && deferRelease,
      warn: () => {},
    }
    installSessionLifecycle(rt)
    // Register a dummy preListener so active-owner `workspace/session-archived` enters deferred path.
    rt.onSessionReleased(() => {}, { beforeSiblings: true })
    installSessionPool(rt)

    const { sessionId } = await rt.createManagedSession({ cwd: home })
    sid = sessionId
    chatOwners.add(sid)

    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    await settle(40)
    assert.equal(disposeCalls, 0, 'SessionPool must NOT dispose idle archived handle while rt.isSessionReleaseDeferred is true')
    assert.equal(liveAgents.has(sid), true)

    // Eviction sweep / verifyingSend finishes -> deferred release flushes -> SessionPool disposes handle!
    deferRelease = false
    assert.equal(rt.flushDeferredSessionRelease(sid, { reason: 'archived' }), true)
    await settle(40)
    assert.equal(disposeCalls, 1, 'SessionPool must dispose idle archived handle once deferred release flushes via onSessionReleased')
    assert.equal(liveAgents.has(sid), false)
    await ctx.dispose()
  })

  it('Round 10 P1-2: unnumbered agent/inbox/claimed (-1 bucket) migrates on turn/started and clears on pre-commit failure/abort without wedging deferred release', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    // Subcase A: unnumbered agent/inbox/claimed followed by pre-commit turn/failed (no hadUserMessage, no event.info).
    const sidA = 'sess-r10-p12-precommit-fail'
    const agA = makeFakeAgent(sidA, { status: 'running', queueInInbox: true })
    agents.set(sidA, agA)
    const { work: wA } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r10-2a', sessionId: sidA, deliveryKey: 'dk-r10-2a', withUnreadFollowUp: false })
    agA.inbox.nextTurn.push({
      id: 'm-r10-2a',
      content: 'pre-commit',
      source: { idempotencyKey: 'dk-r10-2a', coordWorkId: wA.workId, coordClaimToken: wA.claimToken, coordDeliveryKey: 'dk-r10-2a' },
    })
    assert.equal((await rt.adoptActiveDelivery(wA, sidA, { status: 'queued' })).adopted, true)
    agA.inbox.nextTurn.length = 0
    ctx.emit('agent/inbox/claimed', {
      agent: agA,
      message: { id: 'm-r10-2a', source: { idempotencyKey: 'dk-r10-2a', coordWorkId: wA.workId, coordClaimToken: wA.claimToken, coordDeliveryKey: 'dk-r10-2a' } },
    })
    archivedSet.add(sidA)
    ctx.emit('workspace/session-archived', { sessionId: sidA })
    assert.equal(rt.isSessionReleaseDeferred(sidA), true)

    rt.notifyTurnLifecycle({ type: 'turn/failed', sessionId: sidA, turn: 1, hadUserMessage: false, failure: { code: 'provider_error', message: 'boom' } })
    await settle(40)
    assert.equal(rt.hasActiveWorkClaim(wA.workId), false, 'pre-commit turn/failed must clear -1 claimedInboxEvidence and release activeClaims')
    assert.equal(rt.isSessionReleaseDeferred(sidA), false, 'pre-commit turn/failed must finalize deferred release instead of wedging on -1 bucket')
    assert.deepEqual(siblingCalls.filter(c => c.sid === sidA), [{ sid: sidA, reason: 'archived' }])

    // Subcase B: unnumbered claim migrates from -1 to turn 2 on turn/started, then clears when turn 2 ends so turn 3 is not poisoned.
    const sidB = 'sess-r10-p12-migrate'
    const agB = makeFakeAgent(sidB, { status: 'running', queueInInbox: true })
    agents.set(sidB, agB)
    ctx.emit('agent/inbox/claimed', {
      agent: agB,
      message: { id: 'm-r10-2b-user', source: { idempotencyKey: 'dk-r10-2b-user' } },
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sidB, turn: 2 })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sidB, turn: 2, reasonKind: 'completed', text: 'ok' })

    // Now archive during turn 3 and end turn 3 -> must finalize without being poisoned by turn 2's unnumbered claim!
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sidB, turn: 3 })
    const { work: wB } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r10-2b', sessionId: sidB, deliveryKey: 'dk-r10-2b-w', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(wB, sidB, { status: 'running', consumed: true, turn: 3 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sidB, turn: 3, source: { idempotencyKey: 'dk-r10-2b-w' } })
    archivedSet.add(sidB)
    ctx.emit('workspace/session-archived', { sessionId: sidB })
    assert.equal(rt.isSessionReleaseDeferred(sidB), true)

    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sidB, turn: 3, reasonKind: 'completed', text: 'wB done' })
    await settle(40)
    assert.equal(rt.coordDb.getWork(wB.workId).status, 'done')
    assert.equal(rt.isSessionReleaseDeferred(sidB), false, 'migrated -1 claim from turn 2 must NOT poison turn 3 deferred release finalization')
    assert.deepEqual(siblingCalls.filter(c => c.sid === sidB), [{ sid: sidB, reason: 'archived' }])
  })

  it('Round 10 P1-3: parked pre-wake adoption under an unrelated live turn holds deferredReleaseSessions until handlePreWakeSessionRelease finishes', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
    ctx.sessions = { async flush() { return true } }
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    const sid = 'sess-r10-p13-prewake-hold'
    const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
    agents.set(sid, ag)
    const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r10-3', sessionId: sid, deliveryKey: 'dk-r10-3', withUnreadFollowUp: false })
    ag.inbox.nextTurn.push({
      id: 'm-r10-3',
      content: 'pre-wake parked under unrelated turn',
      source: { idempotencyKey: 'dk-r10-3', coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: 'dk-r10-3' },
    })

    let ensureEnteredResolve
    const ensureEntered = new Promise(r => { ensureEnteredResolve = r })
    let releaseEnsure
    const ensureGate = new Promise(r => { releaseEnsure = r })
    const origEnsure = rt.ensureCapabilities
    rt.ensureCapabilities = async (id) => {
      if (id === sid) {
        ensureEnteredResolve()
        await ensureGate
      }
    }

    const adoptPromise = rt.adoptActiveDelivery(work, sid, { status: 'queued' })
    await ensureEntered

    // Permanent release arrives while ensureCapabilities is blocked and liveAgent runs an unrelated turn.
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    assert.equal(rt.isSessionReleaseDeferred(sid), true, 'parked pre-wake adoption must hold deferredReleaseSessions before handlePreWakeSessionRelease runs')
    assert.equal(siblingCalls.filter(c => c.sid === sid).length, 0, 'sibling mounts must NOT tear down prematurely while parked pre-wake is in flight')

    releaseEnsure()
    await adoptPromise
    rt.ensureCapabilities = origEnsure
    await settle(50)

    assert.equal(ag.inbox.nextTurn.length, 0)
    const after = rt.coordDb.getWork(work.workId)
    assert.equal(after.status, 'needs_verification')
    assert.equal(after.pauseReason, 'session_released_while_held')
    assert.equal(after.pauseDetail?.inboxRemoved, true)
    assert.equal(rt.isSessionReleaseDeferred(sid), false, 'deferred release must finalize once handlePreWakeSessionRelease completes')
    assert.deepEqual(siblingCalls.filter(c => c.sid === sid), [{ sid, reason: 'archived' }])
  })

  it('Round 10 Devin Review + P2-1..P2-5: unarchived flush_failed+SQLITE_BUSY retries pause, cleanupTerminalTurnMemoryWithoutDb sweeps on SQLITE_BUSY, no pre-wake re-entry, permanent reason survives forced idle-unload, and stranded recovery persists flushFailed on mid-await unarchive', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    rt.schedulerRetryInitialMs = 15
    rt.schedulerRetryMaxMs = 25
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    // 1. Devin Review: pre-wake flush_failed + unarchive + pauseWork SQLITE_BUSY retries pause (never marks parked_delivery_missing_from_inbox).
    const sidDev = 'sess-r10-devin-flushbusy'
    const agDev = makeFakeAgent(sidDev, { status: 'idle', queueInInbox: true })
    agents.set(sidDev, agDev)
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
    let failDevFlush = true
    ctx.sessions = {
      async flush(session) {
        if (session?.id === sidDev && failDevFlush) {
          archivedSet.delete(sidDev)
          void ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidDev })
          throw new Error('disk flush timeout')
        }
        return true
      },
    }
    const { work: wDev } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r10-dev', sessionId: sidDev, deliveryKey: 'dk-r10-dev', withUnreadFollowUp: false })
    agDev.inbox.nextTurn.push({
      id: 'm-r10-dev',
      content: 'flush busy',
      source: { idempotencyKey: 'dk-r10-dev', coordWorkId: wDev.workId, coordClaimToken: wDev.claimToken, coordDeliveryKey: 'dk-r10-dev' },
    })
    let devEnsureResolve
    const devEnsureEntered = new Promise(r => { devEnsureResolve = r })
    let devReleaseEnsure
    const devEnsureGate = new Promise(r => { devReleaseEnsure = r })
    const origEnsure = rt.ensureCapabilities
    rt.ensureCapabilities = async (id) => {
      if (id === sidDev) {
        devEnsureResolve()
        await devEnsureGate
      }
    }
    const origPauseWork = rt.coordDb.pauseWork.bind(rt.coordDb)
    let devPauseAttempts = 0
    rt.coordDb.pauseWork = (wid, opts) => {
      if (wid === wDev.workId) {
        devPauseAttempts += 1
        if (devPauseAttempts === 1) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
      }
      return origPauseWork(wid, opts)
    }
    const pDev = rt.adoptActiveDelivery(wDev, sidDev, { status: 'queued' })
    await devEnsureEntered
    archivedSet.add(sidDev)
    ctx.emit('workspace/session-archived', { sessionId: sidDev })
    devReleaseEnsure()
    await pDev
    rt.ensureCapabilities = origEnsure
    await settle(60)
    rt.coordDb.pauseWork = origPauseWork

    const wDevMid = rt.coordDb.getWork(wDev.workId)
    assert.ok(devPauseAttempts >= 2, `expected pause retry after SQLITE_BUSY, got ${devPauseAttempts}`)
    assert.equal(wDevMid.status, 'needs_verification')
    assert.equal(wDevMid.pauseReason, 'session_released_while_held', 'must retry pause with session_released_while_held, NEVER parked_delivery_missing_from_inbox')
    assert.equal(wDevMid.pauseDetail?.flushFailed, true)
    failDevFlush = false
    ctx.sessionController.deliveryStatus = async () => ({ status: 'not_found', consumed: false })
    await settle(100)
    assert.notEqual(rt.coordDb.getWork(wDev.workId).status, 'needs_verification', 'unarchived held retry must flush and resume once flush recovers')

    // 2. P2-1: cleanupTerminalTurnMemoryWithoutDb synthesizes eviction sweep when SQLITE_BUSY hits pruneStaleActiveClaim on turn/aborted.
    const sidP21 = 'sess-r10-p21-busy-abort'
    const agP21 = makeFakeAgent(sidP21, { status: 'running', queueInInbox: true })
    agents.set(sidP21, agP21)
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
    ctx.sessions = { async flush() { return true } }
    const { work: wP21 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r10-p21', sessionId: sidP21, deliveryKey: 'dk-r10-p21', withUnreadFollowUp: false })
    agP21.inbox.nextTurn.push({
      id: 'm-r10-p21',
      content: 'parked p21',
      source: { idempotencyKey: 'dk-r10-p21', coordWorkId: wP21.workId, coordClaimToken: wP21.claimToken, coordDeliveryKey: 'dk-r10-p21' },
    })
    assert.equal((await rt.adoptActiveDelivery(wP21, sidP21, { status: 'queued' })).adopted, true)
    archivedSet.add(sidP21)
    ctx.emit('workspace/session-archived', { sessionId: sidP21 })
    assert.equal(rt.isSessionReleaseDeferred(sidP21), true)

    const origGetWork = rt.coordDb.getWork.bind(rt.coordDb)
    let threwBusyInAbort = false
    rt.coordDb.getWork = (wid) => {
      if (wid === wP21.workId && !threwBusyInAbort) {
        threwBusyInAbort = true
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
      }
      return origGetWork(wid)
    }
    agP21.status = 'idle'
    assert.throws(() => rt.notifyTurnLifecycle({ type: 'turn/aborted', sessionId: sidP21, turn: 1 }), /database is locked/)
    rt.coordDb.getWork = origGetWork
    await settle(60)

    assert.equal(agP21.inbox.nextTurn.length, 0, 'cleanupTerminalTurnMemoryWithoutDb must still schedule eviction sweep on SQLITE_BUSY')
    assert.equal(rt.coordDb.getWork(wP21.workId).status, 'needs_verification')
    assert.equal(rt.coordDb.getWork(wP21.workId).pauseReason, 'session_released_while_held')
    assert.equal(rt.isSessionReleaseDeferred(sidP21), false)
    assert.deepEqual(siblingCalls.filter(c => c.sid === sidP21), [{ sid: sidP21, reason: 'archived' }])

    // 3. P2-2 + P2-4: handlePreWakeSessionRelease sets preWakePhase = false and guards unarchived requeue DB error without re-entering.
    const sidP22 = 'sess-r10-p22-no-reentry'
    const agP22 = makeFakeAgent(sidP22, { status: 'idle', queueInInbox: true })
    agents.set(sidP22, agP22)
    let p22FlushCount = 0
    ctx.sessions = {
      async flush(session) {
        if (session?.id === sidP22) {
          p22FlushCount += 1
          archivedSet.delete(sidP22)
          await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidP22 })
        }
        return true
      },
    }
    const { work: wP22 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r10-p22', sessionId: sidP22, deliveryKey: 'dk-r10-p22', withUnreadFollowUp: false })
    agP22.inbox.nextTurn.push({
      id: 'm-r10-p22',
      content: 'no reentry',
      source: { idempotencyKey: 'dk-r10-p22', coordWorkId: wP22.workId, coordClaimToken: wP22.claimToken, coordDeliveryKey: 'dk-r10-p22' },
    })
    let p22EnsureResolve
    const p22EnsureEntered = new Promise(r => { p22EnsureResolve = r })
    let p22ReleaseEnsure
    const p22EnsureGate = new Promise(r => { p22ReleaseEnsure = r })
    rt.ensureCapabilities = async (id) => {
      if (id === sidP22) {
        p22EnsureResolve()
        await p22EnsureGate
      }
    }
    const origReconcileStatus = rt.coordDb.reconcileDeliveryStatus.bind(rt.coordDb)
    rt.coordDb.reconcileDeliveryStatus = (args) => {
      if (args?.workId === wP22.workId) throw new Error('unexpected db failure')
      return origReconcileStatus(args)
    }
    const pP22 = rt.adoptActiveDelivery(wP22, sidP22, { status: 'queued' })
    await p22EnsureEntered
    archivedSet.add(sidP22)
    ctx.emit('workspace/session-archived', { sessionId: sidP22 })
    p22ReleaseEnsure()
    const resP22 = await pP22
    rt.ensureCapabilities = origEnsure
    rt.coordDb.reconcileDeliveryStatus = origReconcileStatus
    assert.equal(resP22.adopted, false)
    assert.equal(p22FlushCount, 1, 'DB throw inside handlePreWakeSessionRelease must NOT re-enter handleArchivedOrReleasedPreWake')

    // 4. P2-3: intervening forced idle-unload does not downgrade pending deferMicrotask permanent reason.
    const sidP23 = 'sess-r10-p23-micro-idle'
    let deferP23 = true
    const p23Calls = []
    const ctxP23 = fakeContext()
    const rtP23 = {
      ctx: ctxP23,
      isSessionReleaseDeferred: id => id === sidP23 && deferP23,
      warn: () => {},
    }
    installSessionLifecycle(rtP23)
    rtP23.onSessionReleased((id, info) => { p23Calls.push({ id, reason: info.reason }) })
    assert.equal(rtP23.releaseSession(sidP23, { reason: 'part-switched', force: true }), true)
    deferP23 = false
    assert.equal(rtP23.flushDeferredSessionRelease(sidP23, { deferMicrotask: true, reason: 'part-switched' }), true)
    // Before queued microtask fires, intervening forced idle-unload arrives!
    assert.equal(rtP23.releaseSession(sidP23, { reason: 'idle-unload', force: true }), true)
    await settle(20)
    assert.deepEqual(p23Calls, [{ id: sidP23, reason: 'part-switched' }], 'intervening forced idle-unload must preserve permanent part-switched reason without double dispatch')
    await ctxP23.dispose()

    // 5. P2-5: recoverStrandedRunningWorkAsync persists flushFailed when session unarchives mid-await.
    const sidP25 = 'sess-r10-p25-stranded'
    const agP25 = makeFakeAgent(sidP25, { status: 'idle', queueInInbox: true })
    agents.set(sidP25, agP25)
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
    let failP25Flush = true
    ctx.sessions = {
      async flush(session) {
        if (session?.id === sidP25 && failP25Flush) {
          archivedSet.delete(sidP25)
          throw new Error('stranded flush failed')
        }
        return true
      },
    }
    const { work: wP25 } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r10-p25', sessionId: sidP25, deliveryKey: 'dk-r10-p25', withUnreadFollowUp: false })
    agP25.inbox.nextTurn.push({
      id: 'm-r10-p25',
      content: 'stranded flush fail',
      source: { idempotencyKey: 'dk-r10-p25', coordWorkId: wP25.workId, coordClaimToken: wP25.claimToken, coordDeliveryKey: 'dk-r10-p25' },
    })
    archivedSet.add(sidP25)
    const resP25 = await rt.recoverStrandedRunningWorkAsync(wP25.workId)
    assert.equal(resP25.reason, 'inbox_flush_failed')
    const wP25Mid = rt.coordDb.getWork(wP25.workId)
    assert.equal(wP25Mid.status, 'needs_verification', 'mid-await unarchive after flush_failed must persist needs_verification instead of leaving work running')
    assert.equal(wP25Mid.pauseReason, 'session_released_while_held')
    assert.equal(wP25Mid.pauseDetail?.flushFailed, true)
    failP25Flush = false
    ctx.sessionController.deliveryStatus = async () => ({ status: 'not_found', consumed: false })
    await settle(100)
    assert.notEqual(rt.coordDb.getWork(wP25.workId).status, 'needs_verification', 'scheduled unarchived held retry must flush and resume work')
  })

  it('Round 11 P1-1: silent note agent/inbox/claimed is ignored, and orphaned -1 bucket clears on agent/status idle to finalize deferred release and archived pool disposal', async () => {
    const agents = new Map()
    const { home, ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    // Subcase A: silent note claimed during an active turn on an archived session must NOT poison claimedInboxEvidence.
    const sidNote = 'sess-r11-p11-note'
    const agNote = makeFakeAgent(sidNote, { status: 'running', queueInInbox: true })
    agents.set(sidNote, agNote)
    const { work: wNote } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r11-1a', sessionId: sidNote, deliveryKey: 'dk-r11-1a', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(wNote, sidNote, { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sidNote, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sidNote, turn: 1, source: { idempotencyKey: 'dk-r11-1a' } })
    archivedSet.add(sidNote)
    ctx.emit('workspace/session-archived', { sessionId: sidNote })
    assert.equal(rt.isSessionReleaseDeferred(sidNote), true)

    // Emit silent note claim without turn -> must be ignored by offInboxClaimed.
    ctx.emit('agent/inbox/claimed', {
      agent: agNote,
      message: { id: 'm-note', source: { kind: SOURCE_KIND, role: 'note', silent: true, coordNoteSeq: 1, idempotencyKey: 'dk-r11-note' } },
    })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sidNote, turn: 1, reasonKind: 'completed', text: 'done' })
    await settle(40)
    assert.equal(rt.isSessionReleaseDeferred(sidNote), false, 'silent note claim must NOT block deferred release finalization')
    assert.deepEqual(siblingCalls.filter(c => c.sid === sidNote), [{ sid: sidNote, reason: 'archived' }])

    // Subcase B: non-note unnumbered claimed message K2 lands in -1 during turn 1; turn/ended fires while
    // agent.status === 'running' (preserving -1), then agent/status transitions to 'idle' -> clears -1,
    // finalizes deferred release, and allows SessionPool archived disposal.
    let disposeCalls = 0
    const agentsSvc = {
      get: id => agents.get(id),
      list: () => [...agents.values()],
      async create({ sessionId }) {
        const ag = makeFakeAgent(sessionId, { status: 'running', queueInInbox: true })
        agents.set(sessionId, ag)
        return {
          agent: ag,
          async dispose() {
            disposeCalls += 1
            agents.delete(sessionId)
            ctx.emit('agent/disposed', { agent: ag })
          },
        }
      },
      async resume() { throw new Error('unexpected resume') },
    }
    const origGet = ctx.get.bind(ctx)
    ctx.get = (name) => {
      if (name === 'agents') return agentsSvc
      if (name === 'sessions') return ctx.sessions
      if (name === 'sessionQuery') return { async observeSession(id) { return { header: { id, cwd: home }, events: [], projections: { values: {} } } } }
      if (name === 'agentDefaultModel') return { currentSelection: () => undefined }
      return origGet(name)
    }
    installSessionPool(rt)
    const { sessionId: sidIdle } = await rt.createManagedSession({ cwd: home })
    const agIdle = agents.get(sidIdle)
    const { work: wIdle } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r11-1b', sessionId: sidIdle, deliveryKey: 'dk-r11-1b', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(wIdle, sidIdle, { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sidIdle, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sidIdle, turn: 1, source: { idempotencyKey: 'dk-r11-1b' } })
    archivedSet.add(sidIdle)
    ctx.emit('workspace/session-archived', { sessionId: sidIdle })

    // Steered/uncommitted unnumbered K2 lands in -1 while turn 1 already committed K1.
    ctx.emit('agent/inbox/claimed', {
      agent: agIdle,
      message: { id: 'm-r11-k2', source: { idempotencyKey: 'dk-r11-1b-k2' } },
    })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sidIdle, turn: 1, reasonKind: 'completed', text: 'k1 done' })
    await settle(40)
    assert.equal(rt.isSessionReleaseDeferred(sidIdle), true, '-1 bucket stays open while agent.status is still running')
    assert.equal(disposeCalls, 0)

    // DSH now transitions agent to idle and emits agent/status -> -1 clears, deferred release finalizes, pool disposes!
    agIdle.status = 'idle'
    ctx.emit('agent/status', { agent: agIdle })
    await settle(50)
    assert.equal(rt.isSessionReleaseDeferred(sidIdle), false, 'agent/status idle must clear orphaned -1 bucket and finalize deferred release')
    const idleSiblingCalls = siblingCalls.filter(c => c.sid === sidIdle)
    assert.ok(idleSiblingCalls.length >= 1 && idleSiblingCalls.every(c => c.reason === 'archived'))
    assert.equal(disposeCalls, 1, 'SessionPool must dispose archived handle once agent/status idle finalizes deferred release')
  })

  it('Round 11 P1-2: adoptActiveDeliveryInner detects unflushedRemovedInboxKeys through a Cordis-style Proxy wrapping agent.session', async () => {
    const CORDIS_ORIGINAL = Symbol.for('cordis.original')
    const wrapProxy = target => new Proxy(target, {
      get(t, prop, recv) {
        if (prop === CORDIS_ORIGINAL) return t
        return Reflect.get(t, prop, recv)
      },
    })

    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
    ctx.sessions = {
      async flush() {
        throw new Error('flush failed on proxy session')
      },
    }

    const sid = 'sess-r11-p12-proxy'
    const ag = makeFakeAgent(sid, { status: 'idle', queueInInbox: true })
    const rawSession = ag.session
    ag.session = wrapProxy(rawSession)
    agents.set(sid, ag)
    const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r11-2', sessionId: sid, deliveryKey: 'dk-r11-proxy', withUnreadFollowUp: false })
    ag.inbox.nextTurn.push({
      id: 'm-r11-proxy',
      content: 'proxy inbox item',
      source: { idempotencyKey: 'dk-r11-proxy', coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: 'dk-r11-proxy' },
    })

    // First remove from inbox under archive with failing flush -> stores unwrapped rawSession in unflushedRemovedInboxKeys.
    let ensureResolve
    const ensureEntered = new Promise(r => { ensureResolve = r })
    let releaseEnsure
    const ensureGate = new Promise(r => { releaseEnsure = r })
    const origEnsure = rt.ensureCapabilities
    rt.ensureCapabilities = async (id) => {
      if (id === sid) {
        ensureResolve()
        await ensureGate
      }
    }
    const origPause = rt.coordDb.pauseWork.bind(rt.coordDb)
    let blockPause = true
    rt.coordDb.pauseWork = (wid, opts) => {
      if (wid === work.workId && blockPause) {
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
      }
      return origPause(wid, opts)
    }

    const p1 = rt.adoptActiveDelivery(work, sid, { status: 'queued' })
    await ensureEntered
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    releaseEnsure()
    await p1
    rt.ensureCapabilities = origEnsure

    // Now swap agent.session to a DIFFERENT Cordis proxy wrapping the same rawSession, unarchive,
    // allow pauseWork, and run adoptActiveDeliveryInner directly while inbox is empty & D2 still says queued.
    archivedSet.delete(sid)
    ag.session = wrapProxy(rawSession)
    blockPause = false
    rt.coordDb.pauseWork = origPause
    await rt.adoptActiveDelivery(rt.coordDb.getWork(work.workId), sid, { status: 'queued' })

    const after = rt.coordDb.getWork(work.workId)
    assert.equal(after.status, 'needs_verification')
    assert.equal(after.pauseReason, 'session_released_while_held', 'must unwrap Cordis proxy via hasUnflushedRemovedInboxKey instead of marking parked_delivery_missing_from_inbox')
    assert.equal(after.pauseDetail?.flushFailed, true)
  })

  it('Round 11 P1-3: unarchiving while speculatively retained reconcileOnUnrelatedTurnEnd claim is active releases phantom activeClaims and recovers stranded work', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    let d2State = 'queued'
    ctx.sessionController.deliveryStatus = async () => (
      d2State === 'queued'
        ? { status: 'queued', consumed: false }
        : { status: 'not_found', consumed: false }
    )

    const sid = 'sess-r11-p13-unarchive-speculative'
    const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
    agents.set(sid, ag)
    const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r11-3', sessionId: sid, deliveryKey: 'dk-r11-3', withUnreadFollowUp: false })
    ag.inbox.nextTurn.push({
      id: 'm-r11-3',
      content: 'speculatively retained',
      source: { idempotencyKey: 'dk-r11-3', coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: 'dk-r11-3' },
    })

    // Start pre-wake adoption while an unrelated turn is running, archive mid-ensure, then simulate
    // liveAgent popping the message (inbox empty, no committed evidence yet) -> handlePreWakeSessionRelease
    // retains activeClaims with reconcileOnUnrelatedTurnEnd.
    let ensureResolve
    const ensureEntered = new Promise(r => { ensureResolve = r })
    let releaseEnsure
    const ensureGate = new Promise(r => { releaseEnsure = r })
    const origEnsure = rt.ensureCapabilities
    rt.ensureCapabilities = async (id) => {
      if (id === sid) {
        ensureResolve()
        await ensureGate
      }
    }
    const adoptP = rt.adoptActiveDelivery(work, sid, { status: 'queued' })
    await ensureEntered
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    ag.inbox.nextTurn.length = 0
    releaseEnsure()
    await adoptP
    rt.ensureCapabilities = origEnsure

    assert.equal(rt.hasActiveWorkClaim(work.workId), true, 'work must be speculatively retained with reconcileOnUnrelatedTurnEnd')
    assert.equal(rt.isSessionReleaseDeferred(sid), true)

    // Session unarchives BEFORE the unrelated turn ends -> clears deferredReleaseSessions while activeClaims still holds work.
    archivedSet.delete(sid)
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
    assert.equal(rt.isSessionReleaseDeferred(sid), false)
    assert.equal(rt.hasActiveWorkClaim(work.workId), true)

    // Unrelated user turn commits its own user message and finishes; D2 reports work unconsumed -> must release phantom claim and recover!
    d2State = 'not_found'
    ag.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 4 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 4, source: { idempotencyKey: 'unrelated-user-turn-4' } })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sid, turn: 4, hadUserMessage: true, reasonKind: 'completed', text: 'user reply' })
    await settle(60)

    assert.equal(rt.hasActiveWorkClaim(work.workId, work.claimToken), false, 'old phantom reconcileOnUnrelatedTurnEnd claim must be released after unarchive')
    const after = rt.coordDb.getWork(work.workId)
    assert.ok(after.claimToken !== work.claimToken, 'stranded work must be requeued/recovered rather than stuck under stale claim')
  })

  it('Round 11 P1-4 + Devin Review: SessionPool scheduleArchivedDispose does not loop when handle.dispose() throws, while deferred-to-ready transition still disposes', async () => {
    const home = makeHome()
    const archivedSet = new Set()
    const liveAgents = new Map()
    let throwDispose = true
    let deferRelease = false
    let disposeCalls = 0

    const ctx = fakeContext()
    ctx.sessionController = { capabilities: {} }
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    const agentsSvc = {
      get: id => liveAgents.get(id),
      list: () => [...liveAgents.values()],
      async create({ sessionId }) {
        const ag = makeFakeAgent(sessionId, { status: 'idle', queueInInbox: true })
        liveAgents.set(sessionId, ag)
        return {
          agent: ag,
          async dispose() {
            disposeCalls += 1
            if (throwDispose) throw new Error('persistent dispose failure')
            liveAgents.delete(sessionId)
            ctx.emit('agent/disposed', { agent: ag })
          },
        }
      },
      async resume() { throw new Error('unexpected resume') },
    }
    ctx.sessions = {
      get: id => liveAgents.get(id)?.session,
      list: () => [...liveAgents.values()].map(a => a.session),
      async load(id) { return liveAgents.get(id)?.session },
      async flush() { return true },
    }
    const origGet = ctx.get.bind(ctx)
    ctx.get = (name) => {
      if (name === 'agents') return agentsSvc
      if (name === 'sessions') return ctx.sessions
      if (name === 'sessionQuery') return { async observeSession(id) { return { header: { id, cwd: home }, events: [], projections: { values: {} } } } }
      if (name === 'agentDefaultModel') return { currentSelection: () => undefined }
      return origGet(name)
    }
    let deferChecksRemaining = 0
    const rt = {
      ctx,
      home,
      isBotSession: () => true,
      isSessionReleaseDeferred: () => {
        if (deferChecksRemaining > 0) {
          deferChecksRemaining -= 1
          return true
        }
        return deferRelease
      },
      warn: () => {},
    }
    installSessionLifecycle(rt)
    installSessionPool(rt)

    // Subcase A: failing handle.dispose() must NOT trigger an unbounded microtask retry loop.
    const { sessionId: sidFail } = await rt.createManagedSession({ cwd: home })
    archivedSet.add(sidFail)
    ctx.emit('workspace/session-archived', { sessionId: sidFail })
    await settle(60)
    assert.equal(disposeCalls, 1, 'failing handle.dispose() must be invoked once and NOT loop on microtasks')
    assert.equal(liveAgents.has(sidFail), true)

    // Subcase B: transient deferral flipping to eligible during scheduleArchivedDispose still re-schedules and disposes once.
    throwDispose = false
    disposeCalls = 0
    const { sessionId: sidFlip } = await rt.createManagedSession({ cwd: home })
    // 1: releaseSession check, 2: scheduleArchivedDispose wasEligible check, 3: disposeOwned canDisposeSync check -> then 0 (eligible in finally!).
    deferChecksRemaining = 3
    archivedSet.add(sidFlip)
    ctx.emit('workspace/session-archived', { sessionId: sidFlip })
    await settle(60)
    assert.equal(disposeCalls, 1, 'transient ineligibility flipping to eligible must still dispose cleanly')
    assert.equal(liveAgents.has(sidFlip), false)
    await ctx.dispose()
  })

  it('Round 11 P2-1 & P2-2: recoverUnarchivedHeldWork rolls back resumeWork on non-converging reconcileDeliveryStatus and passes claim for retry-key inbox removal', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    ctx.sessions = { async flush() { return true } }

    // Subcase A (P2-1): reconcileDeliveryStatus returns non-converging keep_paused -> resumeWork must roll back atomically!
    const sidA = 'sess-r11-p21-rollback'
    agents.set(sidA, makeFakeAgent(sidA, { status: 'idle', queueInInbox: true }))
    ctx.sessionController.deliveryStatus = async () => ({ status: 'completed', consumed: true, turn: 1, assistantText: 'finished' })
    const { work: wA } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r11-p21', sessionId: sidA, deliveryKey: 'dk-r11-p21', withUnreadFollowUp: false })
    rt.coordDb.pauseWork(wA.workId, {
      status: 'needs_verification',
      reason: 'session_released_while_held',
      detail: { sessionId: sidA, deliveryKey: 'dk-r11-p21', releaseReason: 'archived', deliveryStatus: 'queued' },
    })

    const origReconcile = rt.coordDb.reconcileDeliveryStatus.bind(rt.coordDb)
    let statusInsideReconcile
    rt.coordDb.reconcileDeliveryStatus = (args) => {
      if (args?.workId === wA.workId) {
        statusInsideReconcile = rt.coordDb.getWork(wA.workId)?.status
        return { action: 'keep_paused', settled: false, work: rt.coordDb.getWork(wA.workId) }
      }
      return origReconcile(args)
    }

    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidA })
    await settle(60)
    rt.coordDb.reconcileDeliveryStatus = origReconcile

    assert.equal(statusInsideReconcile, 'queued', 'validateInTransaction must resume work before calling reconcileDeliveryStatus')
    const wAAfter = rt.coordDb.getWork(wA.workId)
    assert.equal(wAAfter.status, 'needs_verification', 'non-converging reconcileDeliveryStatus must roll back resumeWork atomically')
    assert.equal(wAAfter.pauseReason, 'session_released_while_held')

    // Subcase B (P2-2): removeAndFlushParkedInboxDelivery receives claim and removes retry-delivery inbox item matched via coordDeliveryKey.
    const sidB = 'sess-r11-p22-claim'
    const agB = makeFakeAgent(sidB, { status: 'idle', queueInInbox: true })
    agents.set(sidB, agB)
    const { work: wB } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r11-p22', sessionId: sidB, deliveryKey: 'dk-r11-p22', withUnreadFollowUp: false })
    rt.coordDb.pauseWork(wB.workId, {
      status: 'needs_verification',
      reason: 'session_released_while_held',
      detail: { sessionId: sidB, deliveryKey: 'dk-r11-p22', releaseReason: 'archived', deliveryStatus: 'queued' },
    })
    // Outer idempotencyKey differs (retry attempt), matched ONLY through claim (coordWorkId + coordDeliveryKey even after pauseWork cleared claimToken).
    agB.inbox.nextTurn.push({
      id: 'm-r11-p22-retry',
      content: 'retry delivery',
      source: {
        idempotencyKey: 'dk-r11-p22-retry-outer',
        coordWorkId: wB.workId,
        coordClaimToken: wB.claimToken,
        coordDeliveryKey: 'dk-r11-p22',
      },
    })

    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidB })
    await settle(60)
    assert.equal(agB.inbox.nextTurn.some(m => m.id === 'm-r11-p22-retry'), false, 'passing claim to removeAndFlushParkedInboxDelivery must match and remove retry delivery entry')
    assert.equal(agB.followups.length, 1, 'work must resume and dispatch fresh turn once retry delivery entry is removed and flushed')
    assert.notEqual(rt.coordDb.getWork(wB.workId).status, 'needs_verification', 'work must resume once retry delivery entry is removed and flushed')
  })

  it('Round 12 Devin Review: recoverUnarchivedHeldWork preserves activeDeliveryKey and meta.activeDelivery across resumeWork so markWorkDeliveredPairs marks only exactSeq', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const deliveredPairIds = []
    rt.markPairExchangeDelivered = ({ id }) => { deliveredPairIds.push(id) }

    const sid = 'sess-r12-devin-exactseq'
    agents.set(sid, makeFakeAgent(sid, { status: 'idle', queueInInbox: true }))
    ctx.sessionController.deliveryStatus = async () => ({ status: 'completed', consumed: true, turn: 2, assistantText: 'exact delivery done' })

    const { work } = rt.coordDb.createWork({ botId: 'b-r12-dev', kind: 'task', sessionId: sid, priority: 'interactive' })
    rt.coordDb.receiveMessage({
      workId: work.workId,
      kind: 'request',
      bodyPreview: 'first msg',
      payload: { text: 'first msg', pairExchange: { id: 'pe-seq1', from: 'bot-a', to: 'bot-b' } },
      wake: true,
    })
    const claim1 = rt.coordDb.claimReady({ workId: work.workId })
    rt.coordDb.beginDeliveryAttempt({
      workId: work.workId,
      claimToken: claim1.claimToken,
      throughSeq: 1,
      idempotencyKey: 'dk-r12-batch1',
      sessionId: sid,
    })
    rt.coordDb.reconcileDeliveryStatus({
      workId: work.workId,
      deliveryStatus: { status: 'completed', consumed: true, yielded: true, idempotencyKey: 'dk-r12-batch1' },
    })
    rt.coordDb.receiveMessage({
      workId: work.workId,
      kind: 'request',
      bodyPreview: 'second exact msg',
      payload: { text: 'second exact msg', pairExchange: { id: 'pe-seq2', from: 'bot-a', to: 'bot-b' } },
      wake: true,
    })
    const claim2 = rt.coordDb.claimReady({ workId: work.workId })
    rt.coordDb.beginDeliveryAttempt({
      workId: work.workId,
      claimToken: claim2.claimToken,
      exactSeq: 2,
      idempotencyKey: 'dk-r12-exact',
      sessionId: sid,
    })
    rt.coordDb.pauseWork(work.workId, {
      status: 'needs_verification',
      reason: 'session_released_while_held',
      detail: { sessionId: sid, deliveryKey: 'dk-r12-exact', releaseReason: 'archived', deliveryStatus: 'queued' },
    })

    deliveredPairIds.length = 0
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
    await settle(60)
    assert.equal(rt.coordDb.getWork(work.workId).status, 'done')
    assert.deepEqual(deliveredPairIds, ['pe-seq2'], 'must mark ONLY exactSeq=2 pair exchange (never falling back to prior batch watermark seq 1)')
  })

  it('Round 12 Neon P2: offInboxClaimed keeps unnumbered claim K in -1 when an unkeyed human turn already recorded turnObservedUserMessages', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    const sid = 'sess-r12-neon-human-turn'
    const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
    agents.set(sid, ag)
    // Durable-only running work (not in activeClaims) so offInboxClaimed's canBindObservedTurn
    // exercises `!turnObservedUserMessages.get(sid)?.has(observedTurn)` without matching active.deliveryKey.
    const { work: w } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r12-neon', sessionId: sid, deliveryKey: 'dk-r12-neon-w', withUnreadFollowUp: false })

    // Unkeyed human turn 1 starts and commits user message (populates turnObservedUserMessages, NOT turnDeliveryEvidence).
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 1, source: { kind: 'user' } })

    // DSH claims w's queued delivery without integer turn while human turn 1 is still active.
    ctx.emit('agent/inbox/claimed', {
      agent: ag,
      message: { id: 'm-r12-neon', source: { idempotencyKey: 'dk-r12-neon-w', coordWorkId: w.workId, coordClaimToken: w.claimToken, coordDeliveryKey: 'dk-r12-neon-w' } },
    })

    // Human turn 1 ends while agent stays running into the claimed turn -> K must stay in -1 (NOT deleted by turn 1 ending!).
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sid, turn: 1, hadUserMessage: true, reasonKind: 'completed', text: 'human done' })

    // Archiving sid now must see w's surviving -1 claimedInboxEvidence and defer release instead of firing siblings prematurely.
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    assert.equal(rt.isSessionReleaseDeferred(sid), true, 'unnumbered claim K after unkeyed human turn must stay in -1 and defer archive release')
    assert.equal(siblingCalls.filter(c => c.sid === sid).length, 0)

    // Once agent transitions to idle, -1 evidence is cleared and deferred release finalizes cleanly.
    ag.status = 'idle'
    ctx.emit('agent/status', { agent: ag })
    await settle(40)
    assert.equal(rt.isSessionReleaseDeferred(sid), false)
    assert.deepEqual(siblingCalls.filter(c => c.sid === sid), [{ sid, reason: 'archived' }])
  })

  it('Round 12 Helium P2: offAgentStatus idle evicts retained parked activeClaims on deferred archived session, sweeps inbox, and finalizes deferred release', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
    let flushCount = 0
    ctx.sessions = {
      async flush() {
        flushCount += 1
        return true
      },
    }
    const siblingCalls = []
    rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

    const sid = 'sess-r12-helium-status-idle'
    const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
    agents.set(sid, ag)
    const { work: w } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r12-helium', sessionId: sid, deliveryKey: 'dk-r12-helium', withUnreadFollowUp: false })
    ag.inbox.nextTurn.push({
      id: 'm-r12-helium',
      content: 'parked helium',
      source: { idempotencyKey: 'dk-r12-helium', coordWorkId: w.workId, coordClaimToken: w.claimToken, coordDeliveryKey: 'dk-r12-helium' },
    })
    assert.equal((await rt.adoptActiveDelivery(w, sid, { status: 'queued' })).adopted, true)
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    assert.equal(rt.isSessionReleaseDeferred(sid), true)
    assert.equal(rt.hasActiveWorkClaim(w.workId), true)

    // Suppose an unrelated turn ended while agent.status was still 'running' (leaving parked claim retained),
    // and then DSH exits its driver loop and emits agent/status 'idle' without running the parked item.
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sid, turn: 1, hadUserMessage: true, reasonKind: 'completed', text: 'unrelated done' })
    await settle(20)
    assert.equal(rt.isSessionReleaseDeferred(sid), true)
    assert.equal(rt.hasActiveWorkClaim(w.workId), true)

    ag.status = 'idle'
    ctx.emit('agent/status', { agent: ag })
    await settle(60)

    assert.equal(ag.inbox.nextTurn.length, 0, 'offAgentStatus idle must hand retained parked claim to eviction sweep and remove from inbox')
    assert.ok(flushCount >= 1, 'eviction sweep must flush removed inbox item')
    assert.equal(rt.hasActiveWorkClaim(w.workId), false)
    const after = rt.coordDb.getWork(w.workId)
    assert.equal(after.status, 'needs_verification')
    assert.equal(after.pauseReason, 'session_released_while_held')
    assert.equal(after.pauseDetail?.inboxRemoved, true)
    assert.equal(rt.isSessionReleaseDeferred(sid), false)
    assert.deepEqual(siblingCalls.filter(c => c.sid === sid), [{ sid, reason: 'archived' }])
  })

  it('Round 13 Neon P2: reconcileEvictedWithD2 pauses on dead D2 and skips requeue kick on task-archived even when archivedSessionIds omits sessionId', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

    const sidDead = 'sess-r13-neon-task-arch-dead'
    const agDead = makeFakeAgent(sidDead, { status: 'running', queueInInbox: true })
    agents.set(sidDead, agDead)
    const { work: wOwnerDead } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r13-owner1', sessionId: sidDead, deliveryKey: 'dk-r13-owner1', withUnreadFollowUp: false })
    const { work: wHeldDead } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r13-held1', sessionId: sidDead, deliveryKey: 'dk-r13-held1', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(wOwnerDead, sidDead, { status: 'running', turn: 1 })).adopted, true)
    assert.equal((await rt.adoptActiveDelivery(wHeldDead, sidDead, { status: 'queued' })).held, true)

    const sidRequeue = 'sess-r13-neon-task-arch-req'
    const agRequeue = makeFakeAgent(sidRequeue, { status: 'running', queueInInbox: true })
    agents.set(sidRequeue, agRequeue)
    const { work: wOwnerReq } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r13-owner2', sessionId: sidRequeue, deliveryKey: 'dk-r13-owner2', withUnreadFollowUp: false })
    const { work: wHeldReq } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r13-held2', sessionId: sidRequeue, deliveryKey: 'dk-r13-held2', withUnreadFollowUp: true })
    assert.equal((await rt.adoptActiveDelivery(wOwnerReq, sidRequeue, { status: 'running', turn: 1 })).adopted, true)
    assert.equal((await rt.adoptActiveDelivery(wHeldReq, sidRequeue, { status: 'queued' })).held, true)

    const resolvedIds = []
    rt.resolveAgent = async (id) => {
      resolvedIds.push(id)
      const ag = makeFakeAgent(id, { status: 'idle', queueInInbox: true })
      agents.set(id, ag)
      return ag
    }
    ctx.sessionController.deliveryStatus = async ({ idempotencyKey } = {}) => {
      if (idempotencyKey === 'dk-r13-held2') {
        return { status: 'completed', consumed: true, turn: 1, assistantText: 'done batch 1' }
      }
      return { status: 'not_found', consumed: false }
    }

    // Drop the live agents (no deferredReleaseSessions entry, archivedSessionIds still omits both)
    // and release with reason: 'task-archived' so reconcileEvictedWithD2 runs with isSessionKnownArchived === false.
    agents.delete(sidDead)
    agents.delete(sidRequeue)
    assert.equal(rt.releaseSession(sidDead, { reason: 'task-archived' }), true)
    assert.equal(rt.releaseSession(sidRequeue, { reason: 'task-archived' }), true)
    await settle(60)

    const afterDead = rt.coordDb.getWork(wHeldDead.workId)
    assert.equal(afterDead.status, 'needs_verification', 'dead D2 on task-archived release must pause instead of requeuing')
    assert.equal(afterDead.pauseReason, 'session_released_while_held')
    assert.equal(afterDead.pauseDetail?.releaseReason, 'task-archived')
    assert.equal(resolvedIds.includes(sidDead), false)

    const afterReq = rt.coordDb.getWork(wHeldReq.workId)
    assert.equal(afterReq.status, 'queued', 'completed D2 with unread follow-up requeues in DB without dispatching onto task-archived session')
    assert.equal(resolvedIds.includes(sidRequeue), false, 'task-archived release must NOT kick scheduler to re-hydrate/dispatch onto the released session')
  })

  it('Round 13 Helium P2-1: non-archived session/not-found sets terminal marker so non-forced ticks skip resolveAgent, idle timer backs off, and force/unarchive retries', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'completed', consumed: true, turn: 1, assistantText: 'done' })

    let resolveCalls = 0
    let failNotFound = true
    rt.resolveAgent = async (id) => {
      resolveCalls += 1
      if (failNotFound) {
        const err = new Error(`Session ${id} not found`)
        err.code = 'session/not-found'
        throw err
      }
      const ag = makeFakeAgent(id, { status: 'idle', queueInInbox: true })
      agents.set(id, ag)
      return ag
    }

    const seedPaused = (sid, botId, dk) => {
      const { work } = createStrandedRunningWork(rt.coordDb, { botId, sessionId: sid, deliveryKey: dk, withUnreadFollowUp: false })
      rt.coordDb.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'session_released_while_held',
        detail: { sessionId: sid, deliveryKey: dk, releaseReason: 'archived', deliveryStatus: 'queued' },
      })
      return work
    }
    const sid1 = 'sess-r13-notfound-1'
    const sid2 = 'sess-r13-notfound-2'
    const w1 = seedPaused(sid1, 'b-r13-nf1', 'dk-r13-nf1')
    const w2 = seedPaused(sid2, 'b-r13-nf2', 'dk-r13-nf2')

    const first = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb })
    assert.equal(first.launched, 2)
    await first.promise
    assert.equal(resolveCalls, 2)

    // Subsequent non-forced tick must NOT re-call resolveAgent and must report pending === 0.
    const second = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb })
    assert.equal(second.launched, 0)
    assert.equal(second.pending, 0)
    await second.promise
    assert.equal(resolveCalls, 2, 'terminal session/not-found marker must suppress repeated non-forced resolveAgent polling')

    // Adaptive idle reconcile timer must consider terminal markers quiet and back off past 10_000ms.
    const scheduledDelays = []
    let nextTimerCb = null
    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout
    globalThis.setTimeout = (fn, delay, ...args) => {
      if (typeof delay === 'number' && delay >= 10_000) {
        scheduledDelays.push(delay)
        nextTimerCb = () => fn(...args)
        return { unref() {} }
      }
      return origSetTimeout(fn, delay, ...args)
    }
    globalThis.clearTimeout = (handle) => {
      if (handle && typeof handle === 'object' && typeof handle.unref === 'function') return
      return origClearTimeout(handle)
    }
    try {
      rt.schedulerReconcileIntervalMs = undefined
      await rt.kickScheduler()
      for (let i = 0; i < 3; i += 1) {
        assert.ok(typeof nextTimerCb === 'function', `expected adaptive reconcile timer callback on tick ${i + 1}`)
        const cb = nextTimerCb
        nextTimerCb = null
        cb()
      }
      assert.ok(scheduledDelays.length >= 4, `expected 4 scheduled delays, got ${scheduledDelays.join(',')}`)
      assert.equal(scheduledDelays[0], 10_000)
      assert.equal(scheduledDelays[3], 20_000, 'terminal unarchivedHeldRetryState entries must NOT block adaptive idle backoff')
    } finally {
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
      rt.schedulerReconcileIntervalMs = 0
    }
    assert.equal(resolveCalls, 2, 'periodic reconcile ticks must not re-poll terminal session/not-found works')

    // Explicit force: true clears terminal marker and retries recovery.
    failNotFound = false
    const forced = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb, force: true })
    assert.equal(forced.launched, 2)
    await forced.promise
    assert.equal(resolveCalls, 4, 'force: true must clear terminal marker and retry resolveAgent')
    assert.notEqual(rt.coordDb.getWork(w1.workId).status, 'needs_verification')
    assert.notEqual(rt.coordDb.getWork(w2.workId).status, 'needs_verification')

    // Also verify workspace/session-unarchiving clears a terminal marker and retries cleanly.
    const sid3 = 'sess-r13-notfound-3'
    const w3 = seedPaused(sid3, 'b-r13-nf3', 'dk-r13-nf3')
    failNotFound = true
    const nf3 = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb })
    await nf3.promise
    const callsAfterNf3 = resolveCalls
    assert.equal(rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb }).launched, 0)

    failNotFound = false
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid3 })
    await settle(60)
    assert.equal(resolveCalls, callsAfterNf3 + 1, 'session-unarchiving must clear terminal marker and retry resolveAgent')
    assert.notEqual(rt.coordDb.getWork(w3.workId).status, 'needs_verification')
  })

  it('Round 13 Helium P2-2: recoverStrandedRunningWorkAsync yields release_reconcile_in_flight while pendingReleaseReconciles is sweeping workId, preserving inboxRemoved: true', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })

    let releaseFlush
    let signalFlushStarted
    const flushStarted = new Promise(resolve => { signalFlushStarted = resolve })
    const flushGate = new Promise(resolve => { releaseFlush = resolve })
    let flushCalls = 0
    ctx.sessions = {
      async flush() {
        flushCalls += 1
        signalFlushStarted()
        await flushGate
        return true
      },
    }

    const sid = 'sess-r13-helium-race'
    const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
    agents.set(sid, ag)
    const { work: w } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r13-race', sessionId: sid, deliveryKey: 'dk-r13-race', withUnreadFollowUp: false })
    ag.inbox.nextTurn.push({
      id: 'm-r13-race',
      content: 'queued race',
      source: { idempotencyKey: 'dk-r13-race', coordWorkId: w.workId, coordClaimToken: w.claimToken, coordDeliveryKey: 'dk-r13-race' },
    })
    assert.equal((await rt.adoptActiveDelivery(w, sid, { status: 'queued' })).adopted, true)

    ag.status = 'idle'
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    await flushStarted
    assert.equal(flushCalls, 1)

    // While scheduleReleasedHeldAdoptionReconciliation is mid-flush, stranded recovery must back off.
    const syncRec = rt.recoverStrandedRunningWork(w.workId)
    assert.equal(syncRec.requeued, false)
    assert.equal(syncRec.reason, 'release_reconcile_in_flight')

    const asyncRec = await rt.recoverStrandedRunningWorkAsync(w.workId)
    assert.equal(asyncRec.requeued, false)
    assert.equal(asyncRec.reason, 'release_reconcile_in_flight')

    releaseFlush()
    await settle(60)

    const after = rt.coordDb.getWork(w.workId)
    assert.equal(after.status, 'needs_verification')
    assert.equal(after.pauseReason, 'session_released_while_held')
    assert.equal(after.pauseDetail?.inboxRemoved, true, 'preserving release reconcile sweep must keep inboxRemoved: true on pauseWork')
    assert.equal(ag.inbox.nextTurn.length, 0)
  })

  it('Round 14 P1-1: cold pre-wake adoption defers sibling release across archive and retroactive flush notifies session-pool without double-firing siblings', async () => {
    // Subcase A: Cold/non-parked inFlightPreWakeAdoptions defers sibling release across workspace/session-archived.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
      ctx.sessionController.deliveryStatus = async () => ({ status: 'not_found', consumed: false })
      const siblingCalls = []
      rt.onSessionReleased((sid, info) => { siblingCalls.push({ sid, reason: info.reason }) })

      const sidCold = 'sess-r14-p11-cold'
      let signalResolveEntered
      let releaseResolve
      const resolveEntered = new Promise(resolve => { signalResolveEntered = resolve })
      const resolveGate = new Promise(resolve => { releaseResolve = resolve })
      rt.resolveAgent = async (id) => {
        if (id === sidCold) {
          signalResolveEntered()
          await resolveGate
        }
        const ag = makeFakeAgent(id, { status: 'idle', queueInInbox: true })
        agents.set(id, ag)
        return ag
      }

      const { work: wCold } = createStrandedRunningWork(rt.coordDb, {
        botId: 'b-r14-cold',
        sessionId: sidCold,
        deliveryKey: 'dk-r14-cold',
        withUnreadFollowUp: false,
      })
      const adoptPromise = rt.adoptActiveDelivery(wCold, sidCold, { status: 'queued' })
      await resolveEntered

      // Archive while cold pre-wake hydration is in flight (no liveAgent, parkedInLiveInbox === false).
      archivedSet.add(sidCold)
      ctx.emit('workspace/session-archived', { sessionId: sidCold })
      assert.equal(rt.isSessionReleaseDeferred(sidCold), true, 'cold pre-wake adoption must defer archive release')
      assert.equal(siblingCalls.filter(c => c.sid === sidCold).length, 0, 'sibling release must wait for cold pre-wake decision')

      releaseResolve()
      await adoptPromise
      await settle(40)

      assert.equal(rt.isSessionReleaseDeferred(sidCold), false, 'deferred release must finalize once cold pre-wake completes')
      assert.deepEqual(siblingCalls.filter(c => c.sid === sidCold), [{ sid: sidCold, reason: 'archived' }])
    }

    // Subcase B: Retroactive flushDeferredSessionRelease notifies session-pool without double-firing regular siblings.
    {
      const agents = new Map()
      const { home, ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
      ctx.sessionController = { capabilities: {}, deliveryStatus: async () => ({ status: 'not_found', consumed: false }) }
      const disposedIds = []
      const agentsSvc = {
        get: id => agents.get(id),
        list: () => [...agents.values()],
        async create({ sessionId }) {
          const ag = makeFakeAgent(sessionId, { status: 'running', queueInInbox: true })
          agents.set(sessionId, ag)
          return {
            agent: ag,
            async dispose() {
              disposedIds.push(sessionId)
              agents.delete(sessionId)
              ctx.emit('agent/disposed', { agent: ag })
            },
          }
        },
        async resume() { throw new Error('unexpected resume') },
      }
      const origGet = ctx.get.bind(ctx)
      ctx.get = (name) => {
        if (name === 'agents') return agentsSvc
        if (name === 'sessions') return ctx.sessions
        if (name === 'sessionQuery') return { async observeSession() { return {} } }
        if (name === 'agentDefaultModel') return { currentSelection: () => undefined }
        return origGet(name)
      }
      installSessionPool(rt)

      const regularCalls = []
      rt.onSessionReleased((sid, info) => { regularCalls.push({ sid, reason: info.reason }) })
      const retroactiveCalls = []
      rt.onSessionReleased((sid, info) => { retroactiveCalls.push({ sid, reason: info.reason }) }, { notifyOnRetroactiveFlush: true })

      const { sessionId } = await rt.createManagedSession({ cwd: home })
      const ag = agents.get(sessionId)
      archivedSet.add(sessionId)

      // Initial archive release runs while agent is running without deferredSiblingReleases;
      // regular sibling listener fires once and session-pool skips disposal because agent is running.
      rt.releaseSession(sessionId, { reason: 'archived' })
      await settle(20)
      assert.equal(regularCalls.filter(c => c.sid === sessionId).length, 1)
      assert.equal(retroactiveCalls.filter(c => c.sid === sessionId).length, 1)
      assert.equal(disposedIds.includes(sessionId), false)

      // Agent becomes idle and a retroactive flushDeferredSessionRelease fires with no deferredSiblingReleases entry:
      // session-pool + notifyOnRetroactiveFlush listeners are notified, while regular siblings are NOT dispatched by the flush.
      ag.status = 'idle'
      assert.equal(rt.flushDeferredSessionRelease(sessionId, { reason: 'archived' }), true)
      assert.equal(regularCalls.filter(c => c.sid === sessionId).length, 1, 'retroactive flush must NOT double-fire regular sibling listeners')
      assert.equal(retroactiveCalls.filter(c => c.sid === sessionId).length, 2, 'retroactive flush must notify notifyOnRetroactiveFlush listeners')
      await settle(40)

      assert.equal(disposedIds.includes(sessionId), true, 'retroactive flush must notify session-pool to dispose idle archived handle')

      // Also verify deferMicrotask: true retroactive flush dispatches ONLY notifyOnRetroactiveFlush listeners.
      const otherSid = 'sess-r14-p11-microtask'
      assert.equal(rt.flushDeferredSessionRelease(otherSid, { deferMicrotask: true, reason: 'archived' }), true)
      await rt.awaitSessionRelease(otherSid)
      assert.equal(regularCalls.filter(c => c.sid === otherSid).length, 0, 'deferred microtask retroactive flush must NOT fire regular listeners')
      assert.deepEqual(retroactiveCalls.filter(c => c.sid === otherSid), [{ sid: otherSid, reason: 'archived' }])
    }
  })

  it('Round 14 P1-2: flush_failed on task-pruned, bot-deleted, or post-clear task-archived never schedules unarchived retry and recoverUnarchivedHeldWork skips retired releaseReasons', async () => {
    // Subcase A: task-pruned and bot-deleted with flush_failed never schedule retry and are skipped on unarchive/recover.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      rt.schedulerRetryInitialMs = 15
      rt.schedulerRetryMaxMs = 25
      ctx.workspaceRegistry = { archivedSessionIds: new Set() }
      ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
      let failFlush = false
      ctx.sessions = { async flush() { return !failFlush } }

      const retiredCases = [
        { sid: 'sess-r14-pruned', botId: 'b-r14-pruned', dk: 'dk-r14-pruned', reason: 'task-pruned' },
        { sid: 'sess-r14-deleted', botId: 'b-r14-deleted', dk: 'dk-r14-deleted', reason: 'bot-deleted' },
      ]
      const works = []
      for (const tc of retiredCases) {
        const ag = makeFakeAgent(tc.sid, { status: 'running', queueInInbox: true })
        agents.set(tc.sid, ag)
        const { work } = createStrandedRunningWork(rt.coordDb, { botId: tc.botId, sessionId: tc.sid, deliveryKey: tc.dk, withUnreadFollowUp: false })
        ag.inbox.nextTurn.push({
          id: `m-${tc.botId}`,
          content: 'queued retired',
          source: { idempotencyKey: tc.dk, coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: tc.dk },
        })
        assert.equal((await rt.adoptActiveDelivery(work, tc.sid, { status: 'queued' })).adopted, true)
        works.push({ ...tc, work, ag })
      }
      failFlush = true
      for (const tc of works) {
        tc.ag.status = 'idle'
        assert.equal(rt.releaseSession(tc.sid, { reason: tc.reason }), true)
      }
      await settle(90)

      for (const tc of works) {
        const row = rt.coordDb.getWork(tc.work.workId)
        assert.equal(row.status, 'needs_verification')
        assert.equal(row.pauseReason, 'session_released_while_held')
        assert.equal(row.pauseDetail?.flushFailed, true)
        assert.equal(row.pauseDetail?.releaseReason, tc.reason)
        agents.delete(tc.sid)
      }

      let resolveCalls = 0
      rt.resolveAgent = async (id) => {
        resolveCalls += 1
        const ag = makeFakeAgent(id, { status: 'idle', queueInInbox: true })
        agents.set(id, ag)
        return ag
      }

      // Neither periodic recoverUnarchivedHeldWorks (even forced) nor session-unarchiving may hydrate or resume permanently retired sessions.
      const forced = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb, force: true })
      assert.equal(forced.launched, 0)
      assert.equal(forced.pending, 0)
      await forced.promise
      for (const tc of works) {
        await ctx.emitAsync('workspace/session-unarchiving', { sessionId: tc.sid })
      }
      await settle(50)
      assert.equal(resolveCalls, 0, 'permanently retired releaseReasons must never call resolveAgent')
      for (const tc of works) {
        assert.equal(rt.coordDb.getWork(tc.work.workId).status, 'needs_verification', `${tc.reason} work must never be resumed by unarchive recovery`)
      }
    }

    // Subcase B: post-clear task-archived sweep hitting flush_failed (without unarchivedAfterRelease) does NOT schedule unarchived retry.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      rt.schedulerRetryInitialMs = 15
      rt.schedulerRetryMaxMs = 25
      ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
      let failFlush = false
      ctx.sessions = { async flush() { return !failFlush } }

      const sidArch = 'sess-r14-task-arch-flushfail'
      const agArch = makeFakeAgent(sidArch, { status: 'running', queueInInbox: true })
      agents.set(sidArch, agArch)
      const { work: wArch } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r14-tarch', sessionId: sidArch, deliveryKey: 'dk-r14-tarch', withUnreadFollowUp: false })
      agArch.inbox.nextTurn.push({
        id: 'm-r14-tarch',
        content: 'queued task-archived',
        source: { idempotencyKey: 'dk-r14-tarch', coordWorkId: wArch.workId, coordClaimToken: wArch.claimToken, coordDeliveryKey: 'dk-r14-tarch' },
      })
      assert.equal((await rt.adoptActiveDelivery(wArch, sidArch, { status: 'queued' })).adopted, true)
      failFlush = true
      agArch.status = 'idle'
      assert.equal(rt.releaseSession(sidArch, { reason: 'task-archived' }), true)
      await settle(90)

      const afterArch = rt.coordDb.getWork(wArch.workId)
      assert.equal(afterArch.status, 'needs_verification')
      assert.equal(afterArch.pauseDetail?.flushFailed, true)
      assert.equal(afterArch.pauseDetail?.releaseReason, 'task-archived')
      agents.delete(sidArch)

      let resolveCalls = 0
      rt.resolveAgent = async (id) => {
        resolveCalls += 1
        return makeFakeAgent(id, { status: 'idle', queueInInbox: true })
      }

      // Without workspaceRegistry, recoverUnarchivedHeldWorks only launches if scheduleUnarchivedHeldRetry populated unarchivedHeldRetryState.
      const scan = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb })
      assert.equal(scan.launched, 0, 'post-clear task-archived flush_failed must NOT schedule unarchivedHeldRetryState')
      assert.equal(scan.pending, 0)
      await scan.promise
      assert.equal(resolveCalls, 0)
    }
  })

  it('Round 14 P2: non-archived evictIdleSessions skips disposal while rt.isSessionReleaseDeferred(sessionId) is true', async () => {
    const agents = new Map()
    const { home, ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController = { capabilities: {}, deliveryStatus: async () => ({ status: 'queued', consumed: false }) }

    let signalFlushStarted
    let releaseFlush
    const flushStarted = new Promise(resolve => { signalFlushStarted = resolve })
    const flushGate = new Promise(resolve => { releaseFlush = resolve })
    let armFlushGate = false
    let gatedFirstFlush = false
    ctx.sessions = {
      async flush() {
        if (armFlushGate && !gatedFirstFlush) {
          gatedFirstFlush = true
          signalFlushStarted()
          await flushGate
        }
        return true
      },
    }

    const disposedIds = []
    const agentsSvc = {
      get: id => agents.get(id),
      list: () => [...agents.values()],
      async create({ sessionId }) {
        const ag = makeFakeAgent(sessionId, { status: 'running', queueInInbox: true })
        agents.set(sessionId, ag)
        return {
          agent: ag,
          async dispose() {
            disposedIds.push(sessionId)
            agents.delete(sessionId)
            ctx.emit('agent/disposed', { agent: ag })
          },
        }
      },
      async resume() { throw new Error('unexpected resume') },
    }
    const origGet = ctx.get.bind(ctx)
    ctx.get = (name) => {
      if (name === 'agents') return agentsSvc
      if (name === 'sessions') return ctx.sessions
      if (name === 'sessionQuery') return { async observeSession() { return {} } }
      if (name === 'agentDefaultModel') return { currentSelection: () => undefined }
      return origGet(name)
    }
    installSessionPool(rt)

    const { sessionId } = await rt.createManagedSession({ cwd: home })
    const ag = agents.get(sessionId)
    const { work } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-r14-p2',
      sessionId,
      deliveryKey: 'dk-r14-p2',
      withUnreadFollowUp: false,
    })
    ag.inbox.nextTurn.push({
      id: 'm-r14-p2',
      content: 'parked non-archived',
      source: { idempotencyKey: 'dk-r14-p2', coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: 'dk-r14-p2' },
    })
    assert.equal((await rt.adoptActiveDelivery(work, sessionId, { status: 'queued' })).adopted, true)

    // Trigger non-archived release while idle -> eviction sweep blocks on flush and keeps session release deferred.
    armFlushGate = true
    ag.status = 'idle'
    assert.equal(archivedSet.has(sessionId), false)
    assert.equal(rt.releaseSession(sessionId, { reason: 'released' }), true)
    await flushStarted
    assert.equal(rt.isSessionReleaseDeferred(sessionId), true)

    // Non-archived forced idle eviction must NOT dispose the live Agent while deferred release is active.
    await rt.evictIdleSessions({ forceIds: [sessionId], allowFollowed: true })
    assert.equal(disposedIds.includes(sessionId), false, 'non-archived evictIdleSessions must skip disposal while isSessionReleaseDeferred is true')

    // Once the sweep completes and deferred release finalizes, non-archived idle eviction disposes cleanly.
    releaseFlush()
    await settle(60)
    assert.equal(rt.isSessionReleaseDeferred(sessionId), false)

    await rt.evictIdleSessions({ forceIds: [sessionId], allowFollowed: true })
    assert.equal(disposedIds.includes(sessionId), true, 'non-archived evictIdleSessions must dispose once deferred release clears')
  })

  it('Round 15 P1-1: permanent release during dispatchClaimedWork sessions.flush keeps verifyingSend, sweeps idle parked delivery after endWorkDispatch, and skips pair delivered mark', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
    const deliveredPairIds = []
    rt.markPairExchangeDelivered = ({ id }) => { deliveredPairIds.push(id) }

    let signalFlushStarted
    let releaseFlush
    const flushStarted = new Promise(resolve => { signalFlushStarted = resolve })
    const flushGate = new Promise(resolve => { releaseFlush = resolve })
    let flushCount = 0
    ctx.sessions = {
      async flush() {
        flushCount += 1
        if (flushCount === 1) {
          signalFlushStarted()
          await flushGate
        }
        return true
      },
    }

    const sid = 'sess-r15-p11-flush'
    const ag = makeFakeAgent(sid, { status: 'idle', queueInInbox: true })
    agents.set(sid, ag)
    const { work } = rt.coordDb.createWork({ botId: 'b-r15-p11', kind: 'task', sessionId: sid, priority: 'interactive' })
    rt.coordDb.receiveMessage({
      workId: work.workId,
      kind: 'request',
      bodyPreview: 'flush window work',
      payload: { text: 'flush window work', pairExchange: { id: 'pe-r15-p11', from: 'bot-a', to: 'bot-b' } },
      wake: true,
    })

    const kickPromise = rt.kickScheduler({ workId: work.workId })
    await flushStarted
    assert.equal(ag.inbox.nextTurn.length, 1)

    // Permanent archive hits while dispatchClaimedWork is awaiting sessions.flush (and isWorkDispatching is still true).
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    assert.equal(rt.isSessionReleaseDeferred(sid), true, 'verifyingSend across sessions.flush must defer release instead of dropping eviction under isWorkDispatching')
    assert.equal(rt.hasActiveWorkClaim(work.workId), true)

    releaseFlush()
    await kickPromise
    await settle(60)

    assert.equal(ag.inbox.nextTurn.length, 0, 'eviction sweep running after endWorkDispatch must remove parked delivery from inbox')
    assert.deepEqual(deliveredPairIds, [], 'evicted idle delivery during sessions.flush must NOT mark pair exchanges delivered')
    assert.equal(rt.hasActiveWorkClaim(work.workId), false)
    assert.equal(rt.isSessionReleaseDeferred(sid), false)
    const after = rt.coordDb.getWork(work.workId)
    assert.equal(after.status, 'needs_verification')
    assert.equal(after.pauseReason, 'session_released_while_held')
    assert.equal(after.pauseDetail?.inboxRemoved, true)
  })

  it('Round 15 P1-2 + P2 + Round 18 Neon P1-1: non-resumable unarchived held outcomes stay terminal while >6 retry cap switches to slow-poll without blocking idle backoff and heals once D2 finishes', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    rt.schedulerRetryInitialMs = 10
    rt.schedulerRetryMaxMs = 12
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

    const resolveCountBySid = new Map()
    rt.resolveAgent = async (id) => {
      resolveCountBySid.set(id, (resolveCountBySid.get(id) ?? 0) + 1)
      const ag = makeFakeAgent(id, { status: 'idle', queueInInbox: true })
      agents.set(id, ag)
      return ag
    }

    const sidTrunc = 'sess-r15-trunc'
    const sidCap = 'sess-r15-cap'
    let capD2Calls = 0
    let capCompleted = false
    ctx.sessionController.deliveryStatus = async ({ sessionId } = {}) => {
      if (sessionId === sidTrunc) return { status: 'not_found', truncated: true }
      capD2Calls += 1
      if (capCompleted) return { status: 'completed', consumed: true, turn: 1, assistantText: 'finished after long turn' }
      return { status: 'running', consumed: true, turn: 1 }
    }

    const seedPaused = (sid, botId, dk) => {
      const { work } = createStrandedRunningWork(rt.coordDb, { botId, sessionId: sid, deliveryKey: dk, withUnreadFollowUp: false })
      rt.coordDb.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'session_released_while_held',
        detail: { sessionId: sid, deliveryKey: dk, releaseReason: 'archived', deliveryStatus: 'queued' },
      })
      return work
    }
    const wTrunc = seedPaused(sidTrunc, 'b-r15-trunc', 'dk-r15-trunc')
    const wCap = seedPaused(sidCap, 'b-r15-cap', 'dk-r15-cap')

    // 1. Non-resumable truncated D2 marks terminal: true after first check.
    const first = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb })
    assert.equal(first.launched, 2)
    await first.promise
    assert.equal(resolveCountBySid.get(sidTrunc), 1)

    // 2. Wait for sidCap to exhaust >6 fast retries and enter slow-poll (NO fast timer, NOT terminal: true).
    await settle(260)
    assert.ok(capD2Calls >= 7, `expected sidCap to hit >6 retry attempts, got ${capD2Calls}`)

    // Evict live agents to simulate cold sessions; immediate non-forced tick must skip both without re-hydrating or calling D2.
    agents.delete(sidTrunc)
    agents.delete(sidCap)
    const capCallsAfterExhaust = capD2Calls
    const second = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb })
    assert.equal(second.launched, 0, 'both terminal non-resumable and slow-polled capped works must not launch immediately')
    assert.equal(second.pending, 1, 'slow-polled capped work stays pending while terminal truncated work is skipped')
    await second.promise
    assert.equal(resolveCountBySid.get(sidTrunc), 1)
    assert.equal(capD2Calls, capCallsAfterExhaust)

    // 3. Adaptive idle reconcile timer sees !hasPendingUnarchivedHeldRetries() and backs off from 10_000ms to 20_000ms.
    const scheduledDelays = []
    let nextTimerCb = null
    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout
    globalThis.setTimeout = (fn, delay, ...args) => {
      if (typeof delay === 'number' && delay >= 10_000) {
        scheduledDelays.push(delay)
        nextTimerCb = () => fn(...args)
        return { unref() {} }
      }
      return origSetTimeout(fn, delay, ...args)
    }
    globalThis.clearTimeout = (handle) => {
      if (handle && typeof handle === 'object' && typeof handle.unref === 'function') return
      return origClearTimeout(handle)
    }
    try {
      rt.schedulerReconcileIntervalMs = undefined
      await rt.kickScheduler()
      for (let i = 0; i < 3; i += 1) {
        assert.ok(typeof nextTimerCb === 'function')
        const cb = nextTimerCb
        nextTimerCb = null
        cb()
      }
      assert.equal(scheduledDelays[0], 10_000)
      assert.equal(scheduledDelays[3], 20_000, 'terminal non-resumable and slow-polled capped retries must not block adaptive idle backoff')
    } finally {
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
      rt.schedulerReconcileIntervalMs = 0
    }

    // 4. Once Date.now() advances past MAX_IDLE_RECONCILE_INTERVAL_MS (60s) and D2 finishes,
    // a non-forced scan heals sidCap automatically while sidTrunc stays terminal.
    capCompleted = true
    const origNow = Date.now
    Date.now = () => origNow() + 65_000
    try {
      const slowPoll = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb })
      assert.equal(slowPoll.launched, 1, 'slow-poll window expiry must re-check sidCap while skipping terminal sidTrunc')
      await slowPoll.promise
    } finally {
      Date.now = origNow
    }
    assert.equal(rt.coordDb.getWork(wCap.workId).status, 'done', 'capped slow-poll work must heal automatically once D2 completes')
    assert.equal(rt.coordDb.getWork(wTrunc.workId).status, 'needs_verification')
    assert.equal(resolveCountBySid.get(sidTrunc), 1, 'terminal truncated work must stay skipped during non-forced slow-poll')
    assert.ok(capD2Calls > capCallsAfterExhaust)

    // 5. Explicit force: true still clears terminal marker on sidTrunc and retries cleanly.
    const forced = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb, force: true })
    assert.equal(forced.launched, 1)
    await forced.promise
    assert.equal(resolveCountBySid.get(sidTrunc), 2)
  })

  it('Round 15 P1-3: finalizeDeferredSessionRelease preserves latestObservedTurn across holdSiblingsForEvictionSweep so remove_failed retains live turn', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
    ctx.sessions = { async flush() { return true } }

    const sid = 'sess-r15-p13-aux'
    const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
    agents.set(sid, ag)
    const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r15-p13', sessionId: sid, deliveryKey: 'dk-r15-p13', withUnreadFollowUp: false })
    ag.inbox.nextTurn.push({
      id: 'm-r15-p13',
      content: 'parked aux',
      source: { idempotencyKey: 'dk-r15-p13', coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: 'dk-r15-p13' },
    })
    assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'queued' })).adopted, true)

    // Record an active observed turn (without rt.live or ag.status==='running'), and fail inbox.remove
    // during the eviction sweep so scheduleReleasedHeldAdoptionReconciliation relies on preserved latestObservedTurn.
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 1 })
    rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 1, source: { kind: 'user' } })
    ag.inbox.remove = () => false
    ag.status = 'idle'
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    await settle(60)

    assert.equal(rt.isSessionReleaseDeferred(sid), true, 'preserved latestObservedTurn during eviction sweep must retain live turn on remove_failed')
    assert.equal(rt.hasActiveWorkClaim(work.workId), true)
    assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
  })

  it('Round 15 P1-4: session-pool disposeOwned aborts disposal and restores owned when rt.releaseSession enters deferredReleaseSessions, then disposes after flush', async () => {
    const agents = new Map()
    const { home, ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController = { capabilities: {}, deliveryStatus: async () => ({ status: 'queued', consumed: false }) }

    let signalFlushStarted
    let releaseFlush
    const flushStarted = new Promise(resolve => { signalFlushStarted = resolve })
    const flushGate = new Promise(resolve => { releaseFlush = resolve })
    let armFlushGate = false
    let gatedOnce = false
    ctx.sessions = {
      async flush() {
        if (armFlushGate && !gatedOnce) {
          gatedOnce = true
          signalFlushStarted()
          await flushGate
        }
        return true
      },
    }

    let disposeCalls = 0
    const agentsSvc = {
      get: id => agents.get(id),
      list: () => [...agents.values()],
      async create({ sessionId }) {
        const ag = makeFakeAgent(sessionId, { status: 'running', queueInInbox: true })
        agents.set(sessionId, ag)
        return {
          agent: ag,
          async dispose() {
            disposeCalls += 1
            agents.delete(sessionId)
            ctx.emit('agent/disposed', { agent: ag })
          },
        }
      },
      async resume() { throw new Error('unexpected resume') },
    }
    const origGet = ctx.get.bind(ctx)
    ctx.get = (name) => {
      if (name === 'agents') return agentsSvc
      if (name === 'sessions') return ctx.sessions
      if (name === 'sessionQuery') return { async observeSession() { return {} } }
      if (name === 'agentDefaultModel') return { currentSelection: () => undefined }
      return origGet(name)
    }
    installSessionPool(rt)

    const { sessionId } = await rt.createManagedSession({ cwd: home })
    const ag = agents.get(sessionId)
    const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r15-p14', sessionId, deliveryKey: 'dk-r15-p14', withUnreadFollowUp: false })
    ag.inbox.nextTurn.push({
      id: 'm-r15-p14',
      content: 'parked pool abort',
      source: { idempotencyKey: 'dk-r15-p14', coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: 'dk-r15-p14' },
    })
    assert.equal((await rt.adoptActiveDelivery(work, sessionId, { status: 'queued' })).adopted, true)

    // Mark archived without pre-emitting workspace/session-archived so disposeOwned triggers rt.releaseSession first.
    armFlushGate = true
    ag.status = 'idle'
    archivedSet.add(sessionId)
    assert.equal(rt.isSessionReleaseDeferred(sessionId), false)

    const evictRes = await rt.evictIdleSessions({ forceIds: [sessionId], allowFollowed: true })
    await flushStarted
    assert.deepEqual(evictRes.evicted, [], 'disposeOwned must abort when rt.releaseSession defers release')
    assert.equal(disposeCalls, 0, 'handle.dispose must NOT run while deferred eviction sweep is active')
    assert.equal(agents.has(sessionId), true)
    assert.equal(rt.isSessionReleaseDeferred(sessionId), true)

    // Once the eviction sweep finishes flushing and deferred release flushes, session-pool disposes cleanly.
    releaseFlush()
    await settle(60)
    assert.equal(rt.isSessionReleaseDeferred(sessionId), false)
    assert.equal(disposeCalls, 1, 'session-pool must dispose restored owned handle once deferred release flushes')
    assert.equal(agents.has(sessionId), false)
  })

  it('Round 16 Neon P1: adoptActiveDelivery flushes unflushedRemovedInboxKeys before requeuing on recheckedDead and pauses with flushFailed if flush fails', async () => {
    // Subcase A: cancelled archive sweep leaves unflushedRemovedInboxKeys; adoptActiveDelivery flushes before requeuing on aborted/unconsumed.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
      let d2Mode = 'queued'
      ctx.sessionController.deliveryStatus = async () => (
        d2Mode === 'queued'
          ? { status: 'queued', consumed: false }
          : { status: 'aborted', consumed: false }
      )

      let signalSweepFlush
      let releaseSweepFlush
      const sweepFlushStarted = new Promise(resolve => { signalSweepFlush = resolve })
      const sweepFlushGate = new Promise(resolve => { releaseSweepFlush = resolve })
      let sweepFlushSettledResolve
      const sweepFlushSettled = new Promise(resolve => { sweepFlushSettledResolve = resolve })
      let flushStage = 'init'
      let adoptFlushCalls = 0
      ctx.sessions = {
        async flush() {
          if (flushStage === 'sweep') {
            signalSweepFlush()
            await sweepFlushGate
            queueMicrotask(() => sweepFlushSettledResolve())
            return false
          }
          if (flushStage === 'adopt') adoptFlushCalls += 1
          return true
        },
      }

      const sid = 'sess-r16-p1-flush-ok'
      const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
      agents.set(sid, ag)
      const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r16-p1a', sessionId: sid, deliveryKey: 'dk-r16-p1a', withUnreadFollowUp: false })
      ag.inbox.nextTurn.push({
        id: 'm-r16-p1a',
        content: 'queued p1a',
        source: { idempotencyKey: 'dk-r16-p1a', coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: 'dk-r16-p1a' },
      })
      assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'queued' })).adopted, true)
      assert.equal(ag.followups.length, 0)

      // Start archive sweep that removes inbox entry in memory (marking unflushedRemovedInboxKeys) and blocks in flush.
      flushStage = 'sweep'
      ag.status = 'idle'
      archivedSet.add(sid)
      ctx.emit('workspace/session-archived', { sessionId: sid })
      await sweepFlushStarted
      assert.equal(ag.inbox.nextTurn.length, 0)

      // Hold adoptActiveDelivery's resolveAgent until the cancelled sweep's failed flush finishes settling,
      // leaving the work still `running` with `dk-r16-p1a` dirty in unflushedRemovedInboxKeys.
      const origResolve = rt.resolveAgent
      rt.resolveAgent = async (id, opts) => {
        if (id === sid) await sweepFlushSettled
        return origResolve(id, opts)
      }
      d2Mode = 'aborted'
      archivedSet.delete(sid)
      await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
      flushStage = 'adopt'
      releaseSweepFlush()
      await settle(80)

      assert.ok(adoptFlushCalls >= 1, 'adoptActiveDelivery on recheckedDead must flush unflushedRemovedInboxKeys before requeuing')
      assert.equal(ag.followups.length, 1, 'work must requeue and dispatch fresh turn after pending removal is flushed')
    }

    // Subcase B: when flushing unflushedRemovedInboxKeys fails on recheckedDead, adoptActiveDelivery pauses with flushFailed and schedules retry.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      rt.schedulerRetryInitialMs = 200
      rt.schedulerRetryMaxMs = 250
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
      let d2Mode = 'queued'
      ctx.sessionController.deliveryStatus = async () => (
        d2Mode === 'queued'
          ? { status: 'queued', consumed: false }
          : { status: 'aborted', consumed: false }
      )

      let signalSweepFlush
      let releaseSweepFlush
      const sweepFlushStarted = new Promise(resolve => { signalSweepFlush = resolve })
      const sweepFlushGate = new Promise(resolve => { releaseSweepFlush = resolve })
      let flushStage = 'init'
      ctx.sessions = {
        async flush() {
          if (flushStage === 'sweep') {
            signalSweepFlush()
            await sweepFlushGate
            return false
          }
          if (flushStage === 'fail') return false
          return true
        },
      }

      const sid = 'sess-r16-p1-flush-fail'
      const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
      agents.set(sid, ag)
      const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r16-p1b', sessionId: sid, deliveryKey: 'dk-r16-p1b', withUnreadFollowUp: false })
      ag.inbox.nextTurn.push({
        id: 'm-r16-p1b',
        content: 'queued p1b',
        source: { idempotencyKey: 'dk-r16-p1b', coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: 'dk-r16-p1b' },
      })
      assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'queued' })).adopted, true)

      flushStage = 'sweep'
      ag.status = 'idle'
      archivedSet.add(sid)
      ctx.emit('workspace/session-archived', { sessionId: sid })
      await sweepFlushStarted

      d2Mode = 'aborted'
      flushStage = 'fail'
      archivedSet.delete(sid)
      await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
      releaseSweepFlush()
      await settle(60)

      const after = rt.coordDb.getWork(work.workId)
      assert.equal(after.status, 'needs_verification', 'failed flush of unflushedRemovedInboxKeys on recheckedDead must pause instead of requeuing')
      assert.equal(after.pauseReason, 'session_released_while_held')
      assert.equal(after.pauseDetail?.flushFailed, true)
      assert.equal(after.pauseDetail?.deliveryStatus, 'aborted')
      // Confirm scheduleUnarchivedHeldRetry was scheduled (pending >= 1 before timer elapses).
      const retryScan = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb })
      assert.equal(retryScan.pending, 1, 'failed recheckedDead pending-removal flush must schedule unarchivedHeldRetryState')
    }
  })

  it('Round 16 Devin Review: archive + restore during dispatchClaimedWork sessions.flush does not recreate a cancelled release or pause work as released', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
    const deliveredPairIds = []
    rt.markPairExchangeDelivered = ({ id }) => { deliveredPairIds.push(id) }

    let signalFlushStarted
    let releaseFlush
    const flushStarted = new Promise(resolve => { signalFlushStarted = resolve })
    const flushGate = new Promise(resolve => { releaseFlush = resolve })
    let flushCount = 0
    ctx.sessions = {
      async flush() {
        flushCount += 1
        if (flushCount === 1) {
          signalFlushStarted()
          await flushGate
        }
        return true
      },
    }

    const sid = 'sess-r16-devin-restore'
    const ag = makeFakeAgent(sid, { status: 'idle', queueInInbox: true })
    agents.set(sid, ag)
    const { work } = rt.coordDb.createWork({ botId: 'b-r16-dev', kind: 'task', sessionId: sid, priority: 'interactive' })
    rt.coordDb.receiveMessage({
      workId: work.workId,
      kind: 'request',
      bodyPreview: 'archive then restore mid-flush',
      payload: { text: 'archive then restore mid-flush', pairExchange: { id: 'pe-r16-devin', from: 'bot-a', to: 'bot-b' } },
      wake: true,
    })

    const kickPromise = rt.kickScheduler({ workId: work.workId })
    await flushStarted

    // Archive and immediately restore while dispatchClaimedWork is still inside sessions.flush.
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    assert.equal(rt.isSessionReleaseDeferred(sid), true)
    archivedSet.delete(sid)
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
    assert.equal(rt.isSessionReleaseDeferred(sid), false)

    releaseFlush()
    await kickPromise
    await settle(60)

    assert.equal(rt.isSessionReleaseDeferred(sid), false, 'restored session must NOT recreate deferredReleaseSessions')
    assert.equal(rt.hasActiveWorkClaim(work.workId), true, 'restored dispatch must retain active claim')
    assert.equal(rt.coordDb.getWork(work.workId).status, 'running', 'restored work must stay running instead of pausing as released')
    assert.equal(ag.inbox.nextTurn.length, 1)
    assert.deepEqual(deliveredPairIds, ['pe-r16-devin'])
  })

  it('Round 16 P2-2 + Helium P2-1/P2-2: adoptActiveDeliveryInner and sendDirectContinuation hold verifyingSend across sessions.flush and evict cleanly on archive (flush ok and throw)', async () => {
    // Subcase A: adoptActiveDeliveryInner (flush resolves AND flush throws).
    for (const shouldThrow of [false, true]) {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
      ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })
      const deliveredPairIds = []
      rt.markPairExchangeDelivered = ({ id }) => { deliveredPairIds.push(id) }

      let signalFlushStarted
      let releaseFlush
      const flushStarted = new Promise(resolve => { signalFlushStarted = resolve })
      const flushGate = new Promise(resolve => { releaseFlush = resolve })
      let flushCalls = 0
      ctx.sessions = {
        async flush() {
          flushCalls += 1
          if (flushCalls === 1) {
            signalFlushStarted()
            await flushGate
            if (shouldThrow) throw new Error('adopt flush boom')
          }
          return true
        },
      }

      const sid = `sess-r16-adopt-${shouldThrow ? 'err' : 'ok'}`
      const ag = makeFakeAgent(sid, { status: 'idle', queueInInbox: true })
      agents.set(sid, ag)
      const { work } = rt.coordDb.createWork({ botId: `b-r16-ad-${shouldThrow}`, kind: 'task', sessionId: sid, priority: 'interactive' })
      rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        bodyPreview: 'adopt flush window',
        payload: { text: 'adopt flush window', pairExchange: { id: `pe-adopt-${shouldThrow}`, from: 'bot-a', to: 'bot-b' } },
        wake: true,
      })
      const claim = rt.coordDb.claimReady({ workId: work.workId })
      rt.coordDb.beginDeliveryAttempt({ workId: work.workId, claimToken: claim.claimToken, idempotencyKey: `dk-adopt-${shouldThrow}`, sessionId: sid })
      const row = rt.coordDb.getWork(work.workId)
      ag.inbox.nextTurn.push({
        id: `m-adopt-${shouldThrow}`,
        content: 'adopt parked',
        source: { idempotencyKey: `dk-adopt-${shouldThrow}`, coordWorkId: row.workId, coordClaimToken: row.claimToken, coordDeliveryKey: `dk-adopt-${shouldThrow}` },
      })

      const adoptPromise = rt.adoptActiveDelivery(row, sid, { status: 'queued' })
      await flushStarted

      archivedSet.add(sid)
      ctx.emit('workspace/session-archived', { sessionId: sid })
      assert.equal(rt.isSessionReleaseDeferred(sid), true, 'adoptActiveDeliveryInner must keep verifyingSend=true across sessions.flush')

      releaseFlush()
      const adoptRes = await adoptPromise
      await settle(60)

      assert.equal(adoptRes.adopted, false)
      assert.equal(adoptRes.woken, false)
      assert.deepEqual(deliveredPairIds, [], 'evicted post-wake adoption must NOT mark pair exchanges delivered')
      assert.equal(ag.inbox.nextTurn.length, 0)
      assert.equal(rt.isSessionReleaseDeferred(sid), false)
      const after = rt.coordDb.getWork(work.workId)
      assert.equal(after.status, 'needs_verification')
      assert.equal(after.pauseReason, 'session_released_while_held')
      assert.equal(after.pauseDetail?.inboxRemoved, true)
    }

    // Subcase B: sendDirectContinuation (flush resolves AND flush throws).
    for (const shouldThrow of [false, true]) {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
      ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })

      let signalFlushStarted
      let releaseFlush
      const flushStarted = new Promise(resolve => { signalFlushStarted = resolve })
      const flushGate = new Promise(resolve => { releaseFlush = resolve })
      let flushCalls = 0
      ctx.sessions = {
        async flush() {
          flushCalls += 1
          if (flushCalls === 1) {
            signalFlushStarted()
            await flushGate
            if (shouldThrow) throw new Error('cont flush boom')
          }
          return true
        },
      }

      const sid = `sess-r16-cont-${shouldThrow ? 'err' : 'ok'}`
      const ag = makeFakeAgent(sid, { status: 'idle', queueInInbox: true })
      agents.set(sid, ag)
      const { work } = rt.coordDb.createWork({ botId: `b-r16-ct-${shouldThrow}`, kind: 'task', sessionId: sid, priority: 'interactive' })
      rt.coordDb.parkWaiting(work.workId)

      const sendPromise = rt.sendDirectContinuation({
        sessionId: sid,
        workId: work.workId,
        content: [{ type: 'text', text: 'continuation card' }],
        source: {},
        idempotencyKey: `dk-cont-${shouldThrow}`,
      })
      await flushStarted

      archivedSet.add(sid)
      ctx.emit('workspace/session-archived', { sessionId: sid })
      assert.equal(rt.isSessionReleaseDeferred(sid), true, 'sendDirectContinuation must keep verifyingSend=true across sessions.flush')

      releaseFlush()
      const sendRes = await sendPromise
      await settle(60)

      assert.equal(sendRes.sent, false)
      assert.equal(sendRes.held, false)
      assert.equal(ag.inbox.nextTurn.length, 0)
      assert.equal(rt.isSessionReleaseDeferred(sid), false)
      const after = rt.coordDb.getWork(work.workId)
      assert.equal(after.status, 'needs_verification')
      assert.equal(after.pauseReason, 'session_released_while_held')
      assert.equal(after.pauseDetail?.inboxRemoved, true)
      const pendingCont = (after.meta?.pendingDirectContinuations ?? []).find(c => c.idempotencyKey === `dk-cont-${shouldThrow}`)
      assert.equal(pendingCont?.state, 'pending', 'evicted continuation during flush must NOT be marked enqueued')
    }
  })

  it('Round 16 Neon P2-1 + P2-3: adoptActiveDelivery kicks scheduler after D2 requeue/settled and offSessionUnarchiving preserves unwindingCancelledSessions until whenIdle', async () => {
    // Subcase A (P2-1): adoptActiveDelivery D2 requeue and settled wake scheduler cleanly.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

      const sidReq = 'sess-r16-p21-req'
      const agReq = makeFakeAgent(sidReq, { status: 'idle', queueInInbox: true })
      agents.set(sidReq, agReq)
      const { work: wReq } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r16-p21r', sessionId: sidReq, deliveryKey: 'dk-r16-p21r', withUnreadFollowUp: false })

      const sidParent = 'sess-r16-p21-parent'
      const sidChild = 'sess-r16-p21-child'
      const agParent = makeFakeAgent(sidParent, { status: 'idle', queueInInbox: true })
      const agChild = makeFakeAgent(sidChild, { status: 'idle', queueInInbox: true })
      agents.set(sidParent, agParent)
      agents.set(sidChild, agChild)
      const { work: wParent } = rt.coordDb.createWork({ botId: 'b-r16-parent', kind: 'task', sessionId: sidParent, priority: 'interactive' })
      rt.coordDb.parkWaiting(wParent.workId)
      const { work: wChild } = rt.coordDb.createWork({ botId: 'b-r16-child', kind: 'task', sessionId: sidChild, parentWorkId: wParent.workId, priority: 'interactive' })
      rt.coordDb.createCall({
        callId: 'call-r16-child',
        parentWorkId: wParent.workId,
        childWorkId: wChild.workId,
        callerBotId: wParent.botId,
        calleeBotId: wChild.botId,
      })
      rt.coordDb.receiveMessage({ workId: wChild.workId, kind: 'request', bodyPreview: 'child task', payload: { text: 'child task' }, wake: true })
      const childClaim = rt.coordDb.claimReady({ workId: wChild.workId })
      rt.coordDb.beginDeliveryAttempt({ workId: wChild.workId, claimToken: childClaim.claimToken, idempotencyKey: 'dk-r16-child', sessionId: sidChild })
      const wChildRunning = rt.coordDb.getWork(wChild.workId)

      ctx.sessionController.deliveryStatus = async ({ idempotencyKey } = {}) => (
        idempotencyKey === 'dk-r16-child'
          ? { status: 'completed', consumed: true, turn: 1, assistantText: 'child done' }
          : { status: 'not_found', consumed: false }
      )

      const resReq = await rt.adoptActiveDelivery(wReq, sidReq, { status: 'queued' })
      assert.equal(resReq.reconciled?.action, 'requeue')
      const resChild = await rt.adoptActiveDelivery(wChildRunning, sidChild, { status: 'queued' })
      assert.equal(resChild.reconciled?.action, 'settled')
      await settle(60)

      assert.equal(agReq.followups.length, 1, 'adoptActiveDelivery D2 requeue must kick scheduler to dispatch fresh turn')
      assert.equal(agParent.followups.length, 1, 'adoptActiveDelivery D2 settled must kick scheduler to dispatch woken parent')
    }

    // Subcase B (P2-3): offSessionUnarchiving must NOT clear unwindingCancelledSessions while whenIdle() is still in flight.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

      const sid = 'sess-r16-p23-unwind'
      const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
      let releaseWhenIdle
      const whenIdleGate = new Promise(resolve => { releaseWhenIdle = resolve })
      ag.whenIdle = () => whenIdleGate
      agents.set(sid, ag)

      const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r16-p23', sessionId: sid, deliveryKey: 'dk-r16-p23', withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 1, source: { idempotencyKey: 'dk-r16-p23' } })

      await rt.abortWorkExecution(work.workId, { reason: 'stop while unwinding' })
      assert.equal(ag.cancelled.length, 1)

      // Archive -> unarchive -> re-archive while whenIdle() has not resolved yet:
      // activeClaims is already cleared and work is stopped, so unwindingCancelledSessions is
      // the sole guard that must survive offSessionUnarchiving and keep re-archive deferred!
      archivedSet.add(sid)
      ctx.emit('workspace/session-archived', { sessionId: sid })
      assert.equal(rt.isSessionReleaseDeferred(sid), true)

      archivedSet.delete(sid)
      await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
      assert.equal(rt.isSessionReleaseDeferred(sid), false)

      archivedSet.add(sid)
      ctx.emit('workspace/session-archived', { sessionId: sid })
      assert.equal(rt.isSessionReleaseDeferred(sid), true, 'unwindingCancelledSessions token must survive unarchiving until whenIdle() settles')

      ag.status = 'idle'
      releaseWhenIdle()
      await settle(40)
      assert.equal(rt.isSessionReleaseDeferred(sid), false, 'deferred release must finalize once whenIdle() completes')
    }
  })

  it('Round 17 Neon P1-1: recoverUnarchivedHeldWork drops consumed direct continuation and stages long settling answers even when expectedDeliveryKey is undefined', async () => {
    // Subcase A: non-settling consumed direct continuation is dropped from pendingDirectContinuations.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const sid = 'sess-r17-p11-drop'
      agents.set(sid, makeFakeAgent(sid, { status: 'idle', queueInInbox: true }))
      ctx.sessionController.deliveryStatus = async () => ({ status: 'completed', consumed: true, turn: 1, assistantText: 'waiting on child' })

      const { work } = rt.coordDb.createWork({ botId: 'b-r17-drop', kind: 'task', sessionId: sid, priority: 'interactive' })
      rt.coordDb.addWait({ workId: work.workId, targetId: 'call-r17-open', kind: 'call', required: true })
      rt.coordDb.updateWorkMeta(work.workId, meta => ({
        ...meta,
        pendingDirectContinuations: [{
          idempotencyKey: 'dk-r17-cont-drop',
          continuationToken: 'tok-r17-drop',
          sessionId: sid,
          state: 'enqueued',
          content: [{ type: 'text', text: 'card ack' }],
          source: {},
        }],
      }))
      rt.coordDb.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'session_released_while_held',
        detail: { sessionId: sid, deliveryKey: 'dk-r17-cont-drop', releaseReason: 'archived', deliveryStatus: 'queued' },
      })

      await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
      await settle(60)

      const after = rt.coordDb.getWork(work.workId)
      assert.equal(after.status, 'waiting')
      const remaining = (after.meta?.pendingDirectContinuations ?? []).filter(c => c.idempotencyKey === 'dk-r17-cont-drop')
      assert.equal(remaining.length, 0, 'consumed direct continuation must be dropped even when expectedDeliveryKey is undefined')
    }

    // Subcase B: settling direct continuation stages long answer and settles done (not forced to yielded).
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const sidParent = 'sess-r17-p11-parent'
      const sidChild = 'sess-r17-p11-child'
      agents.set(sidParent, makeFakeAgent(sidParent, { status: 'idle', queueInInbox: true }))
      agents.set(sidChild, makeFakeAgent(sidChild, { status: 'idle', queueInInbox: true }))

      const longAnswer = 'L'.repeat(MESSAGE_INLINE_MAX + 64)
      ctx.sessionController.deliveryStatus = async () => ({ status: 'completed', consumed: true, turn: 1, assistantText: longAnswer })

      let attachCalls = 0
      let stageCommits = 0
      rt.attachLong = async (text, name) => {
        attachCalls += 1
        return {
          text: `${text.slice(0, 100)}... [attached]`,
          files: [{ name, path: `/tmp/${name}` }],
          length: text.length,
          displayLength: 100,
        }
      }
      rt.keepResultAsync = async (wid, _text, { onStaged } = {}) => {
        onStaged?.(1)
        return `results/${wid}.txt`
      }
      rt.ensureStagedResultFile = (_wid, ref, _text, { expectedGen } = {}) => ({ ref, gen: expectedGen ?? 1 })
      rt.commitStagedResultFile = () => { stageCommits += 1 }

      const { work: wParent } = rt.coordDb.createWork({ botId: 'b-r17-parent', kind: 'task', sessionId: sidParent, priority: 'interactive' })
      rt.coordDb.parkWaiting(wParent.workId)
      const { work: wChild } = rt.coordDb.createWork({ botId: 'b-r17-child', kind: 'task', sessionId: sidChild, parentWorkId: wParent.workId, priority: 'interactive' })
      rt.coordDb.updateWorkMeta(wChild.workId, meta => ({
        ...meta,
        pendingDirectContinuations: [{
          idempotencyKey: 'dk-r17-cont-long',
          continuationToken: 'tok-r17-long',
          sessionId: sidChild,
          state: 'enqueued',
          content: [{ type: 'text', text: 'final card' }],
          source: {},
        }],
      }))
      rt.coordDb.pauseWork(wChild.workId, {
        status: 'needs_verification',
        reason: 'session_released_while_held',
        detail: { sessionId: sidChild, deliveryKey: 'dk-r17-cont-long', releaseReason: 'archived', deliveryStatus: 'queued' },
      })

      await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidChild })
      await settle(60)

      const afterChild = rt.coordDb.getWork(wChild.workId)
      assert.equal(afterChild.status, 'done', 'settling direct continuation with no OTHER pending continuation must settle done')
      assert.equal(attachCalls, 1, 'settling direct continuation must pre-attach long answer')
      assert.equal(stageCommits, 1, 'settling direct continuation must stage and commit result file')
    }
  })

  it('Round 17 Neon P1-2 + Devin Review: adoptActiveDeliveryInner keeps preWakeRelease registered across recheckedDead pending-removal flush on part-switched and archive->unarchive', async () => {
    // Subcase A: concurrent part-switched release during recheckedDead pending-removal flush preserves releaseReason='part-switched'
    // (requeuing on flushed dead D2 instead of fabricating an archived pause, and persisting releaseReason='part-switched' on flush_failed).
    for (const deadFlushOk of [true, false]) {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
      let d2Mode = 'queued'
      ctx.sessionController.deliveryStatus = async () => (
        d2Mode === 'queued'
          ? { status: 'queued', consumed: false }
          : { status: 'aborted', consumed: false }
      )

      let signalSweepFlush
      let releaseSweepFlush
      const sweepFlushStarted = new Promise(resolve => { signalSweepFlush = resolve })
      const sweepFlushGate = new Promise(resolve => { releaseSweepFlush = resolve })
      let sweepFlushSettledResolve
      const sweepFlushSettled = new Promise(resolve => { sweepFlushSettledResolve = resolve })
      let signalDeadFlush
      let releaseDeadFlush
      const deadFlushStarted = new Promise(resolve => { signalDeadFlush = resolve })
      const deadFlushGate = new Promise(resolve => { releaseDeadFlush = resolve })
      let flushStage = 'init'
      ctx.sessions = {
        async flush() {
          if (flushStage === 'sweep') {
            signalSweepFlush()
            await sweepFlushGate
            queueMicrotask(() => sweepFlushSettledResolve())
            return false
          }
          if (flushStage === 'dead-flush') {
            flushStage = deadFlushOk ? 'normal' : 'fail'
            signalDeadFlush()
            await deadFlushGate
            return deadFlushOk
          }
          if (flushStage === 'fail') return false
          return true
        },
      }

      const sid = `sess-r17-p12-part-${deadFlushOk ? 'ok' : 'fail'}`
      const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
      agents.set(sid, ag)
      const { work } = createStrandedRunningWork(rt.coordDb, { botId: `b-r17-p12a-${deadFlushOk}`, sessionId: sid, deliveryKey: `dk-r17-p12a-${deadFlushOk}`, withUnreadFollowUp: false })
      ag.inbox.nextTurn.push({
        id: `m-r17-p12a-${deadFlushOk}`,
        content: 'queued p12a',
        source: { idempotencyKey: `dk-r17-p12a-${deadFlushOk}`, coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: `dk-r17-p12a-${deadFlushOk}` },
      })
      assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'queued' })).adopted, true)

      // Seed dirty unflushedRemovedInboxKeys via cancelled archive sweep.
      flushStage = 'sweep'
      ag.status = 'idle'
      archivedSet.add(sid)
      ctx.emit('workspace/session-archived', { sessionId: sid })
      await sweepFlushStarted

      const origResolve = rt.resolveAgent
      rt.resolveAgent = async (id, opts) => {
        if (id === sid) await sweepFlushSettled
        return origResolve(id, opts)
      }
      d2Mode = 'aborted'
      archivedSet.delete(sid)
      await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
      flushStage = 'dead-flush'
      releaseSweepFlush()

      await deadFlushStarted
      // While adoptActiveDeliveryInner is awaiting removeAndFlushParkedInboxDelivery on recheckedDead,
      // fire part-switched release -> preWakeRelease must still be registered and capture releaseReason='part-switched'.
      assert.equal(rt.releaseSession(sid, { reason: 'part-switched' }), true)
      assert.equal(rt.isSessionReleaseDeferred(sid), true, 'preWakeRelease must stay registered across recheckedDead flush')

      releaseDeadFlush()
      await settle(80)

      const after = rt.coordDb.getWork(work.workId)
      if (deadFlushOk) {
        assert.notEqual(after.status, 'needs_verification', 'part-switched release after successful dead flush must requeue instead of fabricating an archived pause')
        assert.equal(ag.followups.length, 1, 'part-switched release must requeue and dispatch fresh turn')
      } else {
        assert.equal(after.status, 'needs_verification')
        assert.equal(after.pauseReason, 'session_released_while_held')
        assert.equal(after.pauseDetail?.releaseReason, 'part-switched', 'must preserve part-switched instead of defaulting to archived')
        assert.equal(after.pauseDetail?.flushFailed, true)
      }
    }

    // Subcase B: concurrent archive->unarchive during recheckedDead pending-removal flush marks unarchivedAfterRelease and retries instead of falsely pausing.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
      let d2Mode = 'queued'
      ctx.sessionController.deliveryStatus = async () => (
        d2Mode === 'queued'
          ? { status: 'queued', consumed: false }
          : { status: 'aborted', consumed: false }
      )

      let signalSweepFlush
      let releaseSweepFlush
      const sweepFlushStarted = new Promise(resolve => { signalSweepFlush = resolve })
      const sweepFlushGate = new Promise(resolve => { releaseSweepFlush = resolve })
      let sweepFlushSettledResolve
      const sweepFlushSettled = new Promise(resolve => { sweepFlushSettledResolve = resolve })
      let signalDeadFlush
      let releaseDeadFlush
      const deadFlushStarted = new Promise(resolve => { signalDeadFlush = resolve })
      const deadFlushGate = new Promise(resolve => { releaseDeadFlush = resolve })
      let flushStage = 'init'
      ctx.sessions = {
        async flush() {
          if (flushStage === 'sweep') {
            signalSweepFlush()
            await sweepFlushGate
            queueMicrotask(() => sweepFlushSettledResolve())
            return false
          }
          if (flushStage === 'dead-flush') {
            flushStage = 'normal'
            signalDeadFlush()
            await deadFlushGate
            return true
          }
          return true
        },
      }

      const sid = 'sess-r17-p12-toggle'
      const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
      agents.set(sid, ag)
      const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r17-p12b', sessionId: sid, deliveryKey: 'dk-r17-p12b', withUnreadFollowUp: false })
      ag.inbox.nextTurn.push({
        id: 'm-r17-p12b',
        content: 'queued p12b',
        source: { idempotencyKey: 'dk-r17-p12b', coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: 'dk-r17-p12b' },
      })
      assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'queued' })).adopted, true)

      flushStage = 'sweep'
      ag.status = 'idle'
      archivedSet.add(sid)
      ctx.emit('workspace/session-archived', { sessionId: sid })
      await sweepFlushStarted

      const origResolve = rt.resolveAgent
      rt.resolveAgent = async (id, opts) => {
        if (id === sid) await sweepFlushSettled
        return origResolve(id, opts)
      }
      d2Mode = 'aborted'
      archivedSet.delete(sid)
      await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
      flushStage = 'dead-flush'
      releaseSweepFlush()

      await deadFlushStarted
      // Archive then immediately restore during the recheckedDead pending-removal flush.
      archivedSet.add(sid)
      ctx.emit('workspace/session-archived', { sessionId: sid })
      assert.equal(rt.isSessionReleaseDeferred(sid), true)
      archivedSet.delete(sid)
      await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })

      releaseDeadFlush()
      await settle(90)

      assert.notEqual(rt.coordDb.getWork(work.workId).status, 'needs_verification', 'archive->unarchive during recheckedDead flush must retry instead of fabricating an archived pause')
      assert.ok(ag.followups.length >= 1)
    }
  })

  it('Round 17 Helium P2-1 + P2-3: d2Recheck passes updated inboxRemoved/flushFailed to reconcileEvictedWithD2 and recoverUnarchivedHeldWorks caps concurrency', async () => {
    // Subcase A (P2-1): d2Recheck after flushedPending: true passes updated inboxRemoved: true, flushFailed: false to reconcileEvictedWithD2.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

      let d2Calls = 0
      ctx.sessionController.deliveryStatus = async () => {
        d2Calls += 1
        // Sweep initial D2 check sees queued; d2Recheck after flushedPending sees dead not_found.
        return d2Calls === 1
          ? { status: 'queued', consumed: false }
          : { status: 'not_found', consumed: false }
      }
      let flushMode = 'fail'
      ctx.sessions = {
        async flush() {
          return flushMode === 'ok'
        },
      }

      const sid = 'sess-r17-p21-recheck'
      const ag = makeFakeAgent(sid, { status: 'idle', queueInInbox: true })
      agents.set(sid, ag)
      const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r17-p21', sessionId: sid, deliveryKey: 'dk-r17-p21', withUnreadFollowUp: false })
      ag.inbox.nextTurn.push({
        id: 'm-r17-p21',
        content: 'queued p21',
        source: { idempotencyKey: 'dk-r17-p21', coordWorkId: work.workId, coordClaimToken: work.claimToken, coordDeliveryKey: 'dk-r17-p21' },
      })

      let signalResolve
      let releaseResolve
      const resolveStarted = new Promise(resolve => { signalResolve = resolve })
      const resolveGate = new Promise(resolve => { releaseResolve = resolve })
      const origResolve = rt.resolveAgent
      rt.resolveAgent = async (id, opts) => {
        if (id === sid) {
          signalResolve()
          await resolveGate
        }
        return origResolve(id, opts)
      }

      // First pauseWork (inside handlePreWakeSessionRelease after flush_failed) throws SQLITE_BUSY,
      // routing entry={ ..., flushFailed: true } to scheduleReleasedHeldAdoptionReconciliation.
      // Simulate a reloaded ag.session object + healthy flush + running liveAgent so the retry sweep
      // takes the `not_parked` + `flushedPending: true` -> `d2Recheck` -> `reconcileEvictedWithD2` path.
      const origPause = rt.coordDb.pauseWork.bind(rt.coordDb)
      let failPauseBusy = true
      rt.coordDb.pauseWork = (...args) => {
        if (failPauseBusy) {
          failPauseBusy = false
          ag.session = { id: sid, reloaded: true }
          ag.status = 'running'
          flushMode = 'ok'
          const err = new Error('database is locked')
          err.code = 'SQLITE_BUSY'
          throw err
        }
        return origPause(...args)
      }

      const adoptPromise = rt.adoptActiveDelivery(work, sid, { status: 'queued' })
      await resolveStarted
      archivedSet.add(sid)
      ctx.emit('workspace/session-archived', { sessionId: sid })
      releaseResolve()
      await adoptPromise
      await settle(60)

      const after = rt.coordDb.getWork(work.workId)
      assert.equal(d2Calls, 2, 'must exercise d2Recheck branch after flushedPending: true')
      assert.equal(after.status, 'needs_verification')
      assert.equal(after.pauseReason, 'session_released_while_held')
      assert.equal(after.pauseDetail?.inboxRemoved, true, 'd2Recheck must pass updated inboxRemoved: true to reconcileEvictedWithD2')
      assert.equal(after.pauseDetail?.flushFailed, undefined, 'd2Recheck must pass cleared flushFailed: false to reconcileEvictedWithD2')
    }

    // Subcase B (P2-3): recoverUnarchivedHeldWorks respects concurrency cap across multiple cold paused works.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      ctx.workspaceRegistry = { archivedSessionIds: new Set() }
      ctx.sessionController.deliveryStatus = async () => ({ status: 'completed', consumed: true, turn: 1, assistantText: 'done' })

      let inFlight = 0
      let maxInFlight = 0
      rt.resolveAgent = async (id) => {
        inFlight += 1
        if (inFlight > maxInFlight) maxInFlight = inFlight
        await settle(25)
        inFlight -= 1
        const ag = makeFakeAgent(id, { status: 'idle', queueInInbox: true })
        agents.set(id, ag)
        return ag
      }

      const workIds = []
      for (let i = 0; i < 5; i += 1) {
        const sid = `sess-r17-conc-${i}`
        const { work } = createStrandedRunningWork(rt.coordDb, { botId: `b-r17-c${i}`, sessionId: sid, deliveryKey: `dk-r17-c${i}`, withUnreadFollowUp: false })
        rt.coordDb.pauseWork(work.workId, {
          status: 'needs_verification',
          reason: 'session_released_while_held',
          detail: { sessionId: sid, deliveryKey: `dk-r17-c${i}`, releaseReason: 'archived', deliveryStatus: 'queued' },
        })
        workIds.push(work.workId)
      }

      const rec = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb, concurrency: 2 })
      assert.equal(rec.launched, 5)
      await rec.promise
      assert.equal(maxInFlight, 2, 'recoverUnarchivedHeldWorks must bound concurrent cold session activations to concurrency')
      for (const wid of workIds) {
        assert.equal(rt.coordDb.getWork(wid).status, 'done')
      }
    }
  })

  it('Round 18 Neon P1-2: deferred release waits for pendingTurnVerifications and enqueues retained claims on pre-commit turn/failed, turn/aborted, and cleanupTerminalTurnMemoryWithoutDb', async () => {
    // Subcase A: pre-commit turn/failed holds deferred release / session-pool disposal while D2 check is in flight
    // (both already-archived and archived mid-verification), and enqueues eviction on ownsTurn=false and on D2 throw.
    for (const mode of ['not_owned', 'd2_throw', 'archive_mid_verify']) {
      const agents = new Map()
      const { home, ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

      let signalD2
      let releaseD2
      const d2Started = new Promise(resolve => { signalD2 = resolve })
      const d2Gate = new Promise(resolve => { releaseD2 = resolve })
      let d2Calls = 0
      ctx.sessionController.deliveryStatus = async () => {
        d2Calls += 1
        if (d2Calls === 1) {
          signalD2()
          await d2Gate
          if (mode === 'd2_throw') throw new Error('d2 temporary failure')
        }
        return { status: 'not_found', consumed: false }
      }

      let disposeCalls = 0
      const agentsSvc = {
        get: id => agents.get(id),
        list: () => [...agents.values()],
        async create({ sessionId }) {
          const ag = makeFakeAgent(sessionId, { status: 'running', queueInInbox: true })
          agents.set(sessionId, ag)
          return {
            agent: ag,
            async dispose() {
              disposeCalls += 1
              agents.delete(sessionId)
              ctx.emit('agent/disposed', { agent: ag })
            },
          }
        },
        async resume() { throw new Error('unexpected resume') },
      }
      const origGet = ctx.get.bind(ctx)
      ctx.get = (name) => {
        if (name === 'agents') return agentsSvc
        if (name === 'sessions') return ctx.sessions
        if (name === 'sessionQuery') return { async observeSession() { return {} } }
        if (name === 'agentDefaultModel') return { currentSelection: () => undefined }
        return origGet(name)
      }
      installSessionPool(rt)

      const { sessionId } = await rt.createManagedSession({ cwd: home })
      const ag = agents.get(sessionId)
      const { work } = createStrandedRunningWork(rt.coordDb, { botId: `b-r18-p12-${mode}`, sessionId, deliveryKey: `dk-r18-p12-${mode}`, withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(work, sessionId, { status: 'running', consumed: false })).adopted, true)

      if (mode !== 'archive_mid_verify') {
        archivedSet.add(sessionId)
        ctx.emit('workspace/session-archived', { sessionId })
        assert.equal(rt.isSessionReleaseDeferred(sessionId), true)
      }

      // Pre-commit turn/failed (no user/message committed, not parked in inbox): enters pendingTurnVerifications.
      ag.status = 'idle'
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId,
        turn: 1,
        reasonKind: 'error',
        hadUserMessage: false,
        failure: { code: 'turn/error', message: 'boom' },
      })
      await d2Started

      if (mode === 'archive_mid_verify') {
        archivedSet.add(sessionId)
        ctx.emit('workspace/session-archived', { sessionId })
      }
      // Evict attempt while D2 ownership check is still in flight must NOT dispose the Agent.
      const evictMid = await rt.evictIdleSessions({ forceIds: [sessionId], allowFollowed: true })
      assert.deepEqual(evictMid.evicted, [], `${mode}: session-pool must not dispose while pendingTurnVerifications is in flight`)
      assert.equal(disposeCalls, 0)
      assert.equal(rt.isSessionReleaseDeferred(sessionId), true)

      releaseD2()
      await rt.awaitPendingTurnVerification(work.workId)
      await settle(60)

      const after = rt.coordDb.getWork(work.workId)
      assert.equal(after.status, 'needs_verification', `${mode}: unresolved pre-commit turn/failed must enqueue deferred eviction instead of stranding running`)
      assert.equal(after.pauseReason, 'session_released_while_held')
      assert.equal(after.pauseDetail?.releaseReason, 'archived')
      assert.equal(rt.isSessionReleaseDeferred(sessionId), false)
      assert.equal(disposeCalls, 1, `${mode}: Agent must dispose cleanly once verification & eviction finalize`)
    }

    // Subcase B: pre-commit turn/aborted on deferred-released session enqueues eviction instead of stranding running.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
      ctx.sessionController.deliveryStatus = async () => ({ status: 'not_found', consumed: false })

      const sid = 'sess-r18-p12-aborted'
      const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
      agents.set(sid, ag)
      const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r18-p12b', sessionId: sid, deliveryKey: 'dk-r18-p12b', withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'running', consumed: false })).adopted, true)

      archivedSet.add(sid)
      ctx.emit('workspace/session-archived', { sessionId: sid })
      assert.equal(rt.isSessionReleaseDeferred(sid), true)

      ag.status = 'idle'
      rt.notifyTurnLifecycle({
        type: 'turn/aborted',
        sessionId: sid,
        turn: 1,
        reasonKind: 'aborted',
        hadUserMessage: false,
      })
      await settle(60)

      const after = rt.coordDb.getWork(work.workId)
      assert.equal(after.status, 'needs_verification', 'pre-commit turn/aborted on deferred session must pause via eviction instead of stranding running')
      assert.equal(after.pauseReason, 'session_released_while_held')
      assert.equal(after.pauseDetail?.releaseReason, 'archived')
      assert.equal(rt.isSessionReleaseDeferred(sid), false)
    }

    // Subcase C: SQLITE_BUSY during notifyTurnLifecycleInner -> cleanupTerminalTurnMemoryWithoutDb on deferred session enqueues eviction instead of stranding running.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
      ctx.sessionController.deliveryStatus = async () => ({ status: 'not_found', consumed: false })

      const sid = 'sess-r18-p12-busy'
      const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
      agents.set(sid, ag)
      const { work } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r18-p12c', sessionId: sid, deliveryKey: 'dk-r18-p12c', withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(work, sid, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: 1, source: { idempotencyKey: 'dk-r18-p12c' } })

      archivedSet.add(sid)
      ctx.emit('workspace/session-archived', { sessionId: sid })
      assert.equal(rt.isSessionReleaseDeferred(sid), true)

      // Inject a single SQLITE_BUSY inside coordDb.transaction during turn/ended so notifyTurnLifecycleInner throws
      // and cleanupTerminalTurnMemoryWithoutDb runs with exact===true while deferredReleaseSessions has sid.
      const origTx = rt.coordDb.transaction.bind(rt.coordDb)
      let failOnce = true
      rt.coordDb.transaction = (fn) => {
        if (failOnce) {
          failOnce = false
          const err = new Error('database is locked')
          err.code = 'SQLITE_BUSY'
          throw err
        }
        return origTx(fn)
      }

      ag.status = 'idle'
      assert.throws(() => {
        rt.notifyTurnLifecycle({
          type: 'turn/ended',
          sessionId: sid,
          turn: 1,
          reasonKind: 'completed',
          text: 'done',
        })
      }, err => err?.code === 'SQLITE_BUSY')
      await settle(60)

      const after = rt.coordDb.getWork(work.workId)
      assert.equal(after.status, 'needs_verification', 'cleanupTerminalTurnMemoryWithoutDb on deferred session must enqueue eviction instead of stranding running')
      assert.equal(after.pauseReason, 'session_released_while_held')
      assert.equal(after.pauseDetail?.releaseReason, 'archived')
      assert.equal(rt.isSessionReleaseDeferred(sid), false)
    }
  })

  it('Round 18 Devin Review: overlapping recoverUnarchivedHeldWorks scans share queue and never exceed concurrency cap', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    ctx.workspaceRegistry = { archivedSessionIds: new Set() }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'completed', consumed: true, turn: 1, assistantText: 'recovered' })

    let inFlight = 0
    let maxInFlight = 0
    rt.resolveAgent = async (id) => {
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      await settle(35)
      inFlight -= 1
      const ag = makeFakeAgent(id, { status: 'idle', queueInInbox: true })
      agents.set(id, ag)
      return ag
    }

    const seed = (idx) => {
      const sid = `sess-r18-overlap-${idx}`
      const { work } = createStrandedRunningWork(rt.coordDb, { botId: `b-r18-ov${idx}`, sessionId: sid, deliveryKey: `dk-r18-ov${idx}`, withUnreadFollowUp: false })
      rt.coordDb.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'session_released_while_held',
        detail: { sessionId: sid, deliveryKey: `dk-r18-ov${idx}`, releaseReason: 'archived', deliveryStatus: 'queued' },
      })
      return work.workId
    }

    const initialIds = [seed(0), seed(1), seed(2), seed(3)]
    const scan1 = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb, concurrency: 2 })
    assert.equal(scan1.launched, 4)

    // While scan1 still has 2 works running and 2 works queued locally, seed a 5th work and run overlapping scans.
    const extraId = seed(4)
    const scan2 = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb, concurrency: 2 })
    assert.equal(scan2.launched, 1, 'overlapping scan must skip already-queued works and launch only new work')
    assert.equal(scan2.pending, 4)

    const scan3 = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb, concurrency: 2 })
    assert.equal(scan3.launched, 0)
    assert.equal(scan3.pending, 5)

    await Promise.all([scan1.promise, scan2.promise, scan3.promise])
    assert.equal(maxInFlight, 2, 'overlapping recoverUnarchivedHeldWorks scans must never exceed concurrency cap')
    for (const wid of [...initialIds, extraId]) {
      assert.equal(rt.coordDb.getWork(wid).status, 'done')
    }
  })

  it('Round 18 Neon P2: offAgentStatus releases retained pendingDispatchedTurnBind claim on deferred archived session when agent becomes idle', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'not_found', consumed: false })

    const sid = 'sess-r18-p2-dispatched'
    const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
    agents.set(sid, ag)

    const { work } = rt.coordDb.createWork({ botId: 'b-r18-p2', kind: 'task', sessionId: sid, priority: 'interactive' })
    rt.coordDb.parkWaiting(work.workId)

    // Adopting a dispatched-session continuation without a turn creates a claim with
    // `pendingDispatchedTurnBind: true` and without `admitted: true`.
    const adopted = rt.adoptDispatchedSessionContinuation(sid, { workId: work.workId, childSessionId: 'child-r18-p2' })
    assert.ok(adopted !== undefined)
    assert.equal(rt.hasActiveWorkClaim(work.workId), true)

    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    assert.equal(rt.isSessionReleaseDeferred(sid), true, 'pendingDispatchedTurnBind claim must defer archived session release')

    // Transitioning live agent to idle without a turn/ended event must release the pendingDispatchedTurnBind claim
    // via offAgentStatus, reconcile it out of running, and finalize deferred release.
    ag.status = 'idle'
    ctx.emit('agent/status', { agent: ag })
    await settle(60)

    assert.equal(rt.hasActiveWorkClaim(work.workId), false, 'offAgentStatus must release pendingDispatchedTurnBind claim on idle')
    assert.equal(rt.isSessionReleaseDeferred(sid), false, 'deferred release must finalize once pendingDispatchedTurnBind claim is released')
    const after = rt.coordDb.getWork(work.workId)
    assert.equal(after.status, 'needs_verification')
    assert.equal(after.pauseReason, 'session_released_while_held')
    assert.equal(after.pauseDetail?.releaseReason, 'archived')
  })

  it('Round 18 Helium P2: scheduleReleasedHeldAdoptionReconciliation persists archived instead of default released when archived, while preserving part-switched', async () => {
    // Subcase A: default releaseReason='released' paused after session becomes archived writes 'archived'
    // (tested for BOTH dead D2 reconcileEvictedWithD2 AND non-dead queued pause) and recovers cleanly on unarchive.
    for (const d2Initial of ['not_found', 'queued']) {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

      let d2Mode = d2Initial
      ctx.sessionController.deliveryStatus = async () => (
        d2Mode === 'completed'
          ? { status: 'completed', consumed: true, turn: 1, assistantText: 'recovered after unarchive' }
          : (d2Mode === 'not_found'
              ? { status: 'not_found', consumed: false }
              : { status: 'queued', consumed: false })
      )

      const sid = `sess-r18-hp2-${d2Initial}`
      const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
      agents.set(sid, ag)
      const { work: wOwner } = createStrandedRunningWork(rt.coordDb, { botId: `b-r18-hp2-own-${d2Initial}`, sessionId: sid, deliveryKey: `dk-r18-hp2-own-${d2Initial}`, withUnreadFollowUp: false })
      const { work: wHeld } = createStrandedRunningWork(rt.coordDb, { botId: `b-r18-hp2-held-${d2Initial}`, sessionId: sid, deliveryKey: `dk-r18-hp2-held-${d2Initial}`, withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(wOwner, sid, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      assert.equal((await rt.adoptActiveDelivery(wHeld, sid, { status: 'queued' })).held, true)

      // Release with default reason ('released'), then session is marked archived before the eviction sweep pauses wHeld.
      rt.releaseSession(sid)
      assert.equal(rt.isSessionReleaseDeferred(sid), true)
      archivedSet.add(sid)

      ag.status = 'idle'
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sid, turn: 1, reasonKind: 'completed', text: 'owner done' })
      await settle(60)

      const paused = rt.coordDb.getWork(wHeld.workId)
      assert.equal(paused.status, 'needs_verification')
      assert.equal(paused.pauseReason, 'session_released_while_held')
      assert.equal(paused.pauseDetail?.releaseReason, 'archived', `${d2Initial}: archiveRelease with default 'released' must persist 'archived'`)

      // Unarchiving must now recognize and recover wHeld automatically!
      d2Mode = 'completed'
      archivedSet.delete(sid)
      await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
      await settle(60)
      assert.equal(rt.coordDb.getWork(wHeld.workId).status, 'done', `${d2Initial}: persisted 'archived' reason must allow unarchive recovery`)
    }

    // Subcase B: real non-archive releaseReason ('part-switched') is preserved even if session is later in archivedSet.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
      ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })

      const sid = 'sess-r18-hp2-part'
      const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
      agents.set(sid, ag)
      const { work: wOwner } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r18-hp2-pown', sessionId: sid, deliveryKey: 'dk-r18-hp2-pown', withUnreadFollowUp: false })
      const { work: wHeld } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r18-hp2-pheld', sessionId: sid, deliveryKey: 'dk-r18-hp2-pheld', withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(wOwner, sid, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      assert.equal((await rt.adoptActiveDelivery(wHeld, sid, { status: 'queued' })).held, true)

      rt.releaseSession(sid, { reason: 'part-switched' })
      archivedSet.add(sid)
      ag.status = 'idle'
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sid, turn: 1, reasonKind: 'completed', text: 'owner done' })
      await settle(60)

      const paused = rt.coordDb.getWork(wHeld.workId)
      assert.equal(paused.status, 'needs_verification')
      assert.equal(paused.pauseReason, 'session_released_while_held')
      assert.equal(paused.pauseDetail?.releaseReason, 'part-switched', 'non-archive part-switched releaseReason must be preserved')
    }
  })

  it('Round 19 Neon P1-1 + P1-2: permanent non-archive retirements dominate archived and are never cancelled by workspace/session-unarchiving', async () => {
    // Subcase A: part-switched / bot-deleted dominates follow-up workspace/session-archived:
    // dead deliveries requeue instead of pausing as archived, and sibling listeners flush with the permanent reason once.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
      ctx.sessionController.deliveryStatus = async () => ({ status: 'not_found', consumed: false })

      const siblingCalls = []
      rt.onSessionReleased((sid, info) => siblingCalls.push({ sid, reason: info?.reason }))

      const sidPart = 'sess-r19-part-dom'
      const agPart = makeFakeAgent(sidPart, { status: 'running', queueInInbox: true })
      agents.set(sidPart, agPart)
      const { work: wOwner } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r19-pown', sessionId: sidPart, deliveryKey: 'dk-r19-pown', withUnreadFollowUp: false })
      const { work: wHeld } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r19-pheld', sessionId: sidPart, deliveryKey: 'dk-r19-pheld', withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(wOwner, sidPart, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      assert.equal((await rt.adoptActiveDelivery(wHeld, sidPart, { status: 'queued' })).held, true)

      rt.releaseSession(sidPart, { reason: 'part-switched' })
      assert.equal(rt.isSessionReleaseDeferred(sidPart), true)
      // DSH also archives the retired part before the live turn ends.
      archivedSet.add(sidPart)
      ctx.emit('workspace/session-archived', { sessionId: sidPart })

      agPart.status = 'idle'
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sidPart, turn: 1, reasonKind: 'completed', text: 'owner done' })
      await settle(60)

      assert.equal(rt.isSessionReleaseDeferred(sidPart), false)
      assert.deepEqual(siblingCalls.filter(c => c.sid === sidPart), [{ sid: sidPart, reason: 'part-switched' }], 'follow-up archive must NOT downgrade part-switched or double-fire siblings')
      const afterHeld = rt.coordDb.getWork(wHeld.workId)
      assert.notEqual(afterHeld.status, 'needs_verification', 'dead delivery on part-switched retired part must requeue instead of pausing as archived')

      // bot-deleted followed by workspace/session-archived also preserves bot-deleted.
      const sidDel = 'sess-r19-bot-del'
      const agDel = makeFakeAgent(sidDel, { status: 'running', queueInInbox: true })
      agents.set(sidDel, agDel)
      const { work: wDel } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r19-del', sessionId: sidDel, deliveryKey: 'dk-r19-del', withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(wDel, sidDel, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      rt.releaseSession(sidDel, { reason: 'bot-deleted', force: true })
      archivedSet.add(sidDel)
      ctx.emit('workspace/session-archived', { sessionId: sidDel })
      agDel.status = 'idle'
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sidDel, turn: 1, reasonKind: 'completed', text: 'del done' })
      await settle(60)
      assert.deepEqual(siblingCalls.filter(c => c.sid === sidDel), [{ sid: sidDel, reason: 'bot-deleted' }])
    }

    // Subcase B: workspace/session-unarchiving does NOT cancel deferred part-switched state/sweeps/siblings,
    // while reversible deferred archived release still cancels cleanly on unarchive.
    {
      const agents = new Map()
      const { ctx, rt } = makeHarness({ agents })
      const archivedSet = new Set()
      ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
      ctx.sessionController.deliveryStatus = async () => ({ status: 'queued', consumed: false })

      const siblingCalls = []
      rt.onSessionReleased((sid, info) => siblingCalls.push({ sid, reason: info?.reason }))

      // 1) Deferred part-switched + archived -> unarchive must preserve deferred release, evicted adoptions, and siblings.
      const sidPerm = 'sess-r19-perm-unarch'
      const agPerm = makeFakeAgent(sidPerm, { status: 'running', queueInInbox: true })
      agents.set(sidPerm, agPerm)
      const { work: wPermOwner } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r19-puown', sessionId: sidPerm, deliveryKey: 'dk-r19-puown', withUnreadFollowUp: false })
      const { work: wPermHeld } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r19-puheld', sessionId: sidPerm, deliveryKey: 'dk-r19-puheld', withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(wPermOwner, sidPerm, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      assert.equal((await rt.adoptActiveDelivery(wPermHeld, sidPerm, { status: 'queued' })).held, true)

      rt.releaseSession(sidPerm, { reason: 'part-switched' })
      archivedSet.add(sidPerm)
      ctx.emit('workspace/session-archived', { sessionId: sidPerm })

      archivedSet.delete(sidPerm)
      await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidPerm })
      assert.equal(rt.isSessionReleaseDeferred(sidPerm), true, 'unarchiving must NOT cancel deferred part-switched release')

      agPerm.status = 'idle'
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sidPerm, turn: 1, reasonKind: 'completed', text: 'perm done' })
      await settle(60)

      assert.equal(rt.isSessionReleaseDeferred(sidPerm), false)
      assert.deepEqual(siblingCalls.filter(c => c.sid === sidPerm), [{ sid: sidPerm, reason: 'part-switched' }], 'deferredSiblingReleases must survive unarchiving for permanent part-switched retirement')
      const pausedPerm = rt.coordDb.getWork(wPermHeld.workId)
      assert.equal(pausedPerm.status, 'needs_verification', 'deferredEvictedHeldAdoptions must survive unarchiving for part-switched retirement')
      assert.equal(pausedPerm.pauseReason, 'session_released_while_held')
      assert.equal(pausedPerm.pauseDetail?.releaseReason, 'part-switched')

      // 2) Contrast: pure deferred archived release STILL cancels cleanly on workspace/session-unarchiving.
      const sidArch = 'sess-r19-arch-unarch'
      const agArch = makeFakeAgent(sidArch, { status: 'running', queueInInbox: true })
      agents.set(sidArch, agArch)
      const { work: wArch } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r19-au', sessionId: sidArch, deliveryKey: 'dk-r19-au', withUnreadFollowUp: false })
      assert.equal((await rt.adoptActiveDelivery(wArch, sidArch, { status: 'running', consumed: true, turn: 1 })).adopted, true)
      archivedSet.add(sidArch)
      ctx.emit('workspace/session-archived', { sessionId: sidArch })
      assert.equal(rt.isSessionReleaseDeferred(sidArch), true)

      archivedSet.delete(sidArch)
      await ctx.emitAsync('workspace/session-unarchiving', { sessionId: sidArch })
      assert.equal(rt.isSessionReleaseDeferred(sidArch), false, 'reversible archived deferred release must cancel on unarchive')
      agArch.status = 'idle'
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: sidArch, turn: 1, reasonKind: 'completed', text: 'arch done' })
      await settle(40)
      assert.deepEqual(siblingCalls.filter(c => c.sid === sidArch), [], 'cancelled archived deferredSiblingReleases must not fire')
    }
  })

  it('Round 19 Neon P2: kickScheduler isolates SQLITE_BUSY and generic errors from restoreTransientRetries without throwing synchronously', async () => {
    // Subcase A: SQLITE_BUSY thrown inside restoreTransientRetries resolves (schedules retry) when throwOnError=false,
    // and rejects asynchronously (not sync throw) when throwOnError=true.
    for (const throwOnError of [false, true]) {
      const agents = new Map()
      const { rt } = makeHarness({ agents })
      rt.schedulerRetryInitialMs = 20
      rt.schedulerRetryMaxMs = 25
      const sid = `sess-r19-p2-busy-${throwOnError}`
      const ag = makeFakeAgent(sid, { status: 'idle', queueInInbox: true })
      agents.set(sid, ag)
      const { work } = rt.coordDb.createWork({ botId: `b-r19-p2-${throwOnError}`, kind: 'task', sessionId: sid, priority: 'interactive' })
      rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'retry me', payload: { text: 'retry me' }, wake: true })

      // Track existingCoordDb calls so we throw specifically on restoreTransientRetries()'s
      // isStopped(coordDb) check (2nd existingCoordDb call), never on kickScheduler's own check (1st call).
      const origExisting = rt.existingCoordDb
      const origIsClosed = rt.coordDb.isClosed.bind(rt.coordDb)
      let existingCalls = 0
      let inRestore = false
      let threwInRestore = false
      rt.existingCoordDb = () => {
        existingCalls += 1
        const db = typeof origExisting === 'function' ? origExisting() : rt.coordDb
        if (existingCalls === 2) inRestore = true
        return db
      }
      rt.coordDb.isClosed = () => {
        if (inRestore) {
          inRestore = false
          threwInRestore = true
          const err = new Error('database is locked')
          err.code = 'SQLITE_BUSY'
          throw err
        }
        return origIsClosed()
      }

      if (throwOnError) {
        let syncThrew = false
        let promise
        try {
          promise = rt.kickScheduler({ workId: work.workId, throwOnError: true })
        } catch {
          syncThrew = true
        }
        assert.equal(threwInRestore, true, 'must actually throw inside restoreTransientRetries')
        assert.equal(syncThrew, false, 'kickScheduler(throwOnError: true) must reject asynchronously, never throw synchronously')
        await assert.rejects(promise, err => err?.code === 'SQLITE_BUSY')
      } else {
        await rt.kickScheduler({ workId: work.workId })
        assert.equal(threwInRestore, true, 'must actually throw inside restoreTransientRetries')
        await settle(60)
        assert.equal(ag.followups.length, 1, 'scheduled retry after SQLITE_BUSY in restoreTransientRetries must dispatch ready work')
      }
    }

    // Subcase B: generic error in restoreTransientRetries warns and continues scheduling immediately.
    {
      const agents = new Map()
      const { rt } = makeHarness({ agents })
      const sid = 'sess-r19-p2-generic'
      const ag = makeFakeAgent(sid, { status: 'idle', queueInInbox: true })
      agents.set(sid, ag)
      const { work } = rt.coordDb.createWork({ botId: 'b-r19-p2g', kind: 'task', sessionId: sid, priority: 'interactive' })
      rt.coordDb.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'keep going', payload: { text: 'keep going' }, wake: true })

      const origExisting = rt.existingCoordDb
      const origIsClosed = rt.coordDb.isClosed.bind(rt.coordDb)
      let existingCalls = 0
      let inRestore = false
      let threwInRestore = false
      rt.existingCoordDb = () => {
        existingCalls += 1
        const db = typeof origExisting === 'function' ? origExisting() : rt.coordDb
        if (existingCalls === 2) inRestore = true
        return db
      }
      rt.coordDb.isClosed = () => {
        if (inRestore) {
          inRestore = false
          threwInRestore = true
          throw new Error('restore metadata glitch')
        }
        return origIsClosed()
      }

      await rt.kickScheduler({ workId: work.workId })
      assert.equal(threwInRestore, true, 'must actually throw inside restoreTransientRetries')
      assert.equal(ag.followups.length, 1, 'generic error in restoreTransientRetries must not block scheduler dispatch')
    }
  })

  it('Round 19 Helium P2-1: isSessionKnownArchived checks rt.isSessionUnarchiving before deferredReleaseSessions during unarchive pendingReleases drain', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }
    ctx.sessionController.deliveryStatus = async () => ({ status: 'completed', consumed: true, turn: 1, assistantText: 'done mid-drain' })

    let releasePending
    const pendingGate = new Promise(resolve => { releasePending = resolve })
    let armSlowSibling = false
    rt.onSessionReleased((sid) => {
      if (armSlowSibling && sid === 'sess-r19-hp21') return pendingGate
      return undefined
    })

    const sid = 'sess-r19-hp21'
    const ag = makeFakeAgent(sid, { status: 'running', queueInInbox: true })
    agents.set(sid, ag)

    // Seed an active running work (keeping deferredReleaseSessions.get(sid) === 'archived') AND a paused held work on sid.
    const { work: wLive } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r19-hp21-live', sessionId: sid, deliveryKey: 'dk-r19-hp21-live', withUnreadFollowUp: false })
    const { work: wPaused } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r19-hp21-paused', sessionId: sid, deliveryKey: 'dk-r19-hp21-paused', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(wLive, sid, { status: 'running', consumed: true, turn: 1 })).adopted, true)
    rt.coordDb.pauseWork(wPaused.workId, {
      status: 'needs_verification',
      reason: 'session_released_while_held',
      detail: { sessionId: sid, deliveryKey: 'dk-r19-hp21-paused', releaseReason: 'archived', deliveryStatus: 'queued' },
    })

    // Add a pendingReleases promise on sid by running a non-deferred release first, then deferring via workspace/session-archived.
    armSlowSibling = true
    rt.releaseSession(sid, { reason: 'idle-unload', force: true })
    archivedSet.add(sid)
    ctx.emit('workspace/session-archived', { sessionId: sid })
    assert.equal(rt.isSessionReleaseDeferred(sid), true)

    // Start unarchiving: session-lifecycle adds sid to inFlightUnarchiving and awaits pendingReleases BEFORE
    // dsh-adapter's offSessionUnarchiving runs, so deferredReleaseSessions STILL holds 'archived' here.
    archivedSet.delete(sid)
    const unarchivePromise = ctx.emitAsync('workspace/session-unarchiving', { sessionId: sid })
    await Promise.resolve()
    assert.equal(rt.isSessionUnarchiving(sid), true)
    assert.equal(rt.isSessionReleaseDeferred(sid), true)

    // Even while deferredReleaseSessions still holds 'archived', isSessionKnownArchived must see isSessionUnarchiving===true -> false.
    const rec = rt.recoverUnarchivedHeldWorks({ coordDb: rt.coordDb })
    assert.equal(rec.launched, 1, 'isSessionKnownArchived must check isSessionUnarchiving before deferredReleaseSessions')
    await rec.promise
    assert.equal(rt.coordDb.getWork(wPaused.workId).status, 'done')

    releasePending()
    await unarchivePromise
  })

  it('Round 19 Helium P2-2: claimedInboxEvidence evicts idle sessions first at 512 cap and preserves sessions with active claims or deferred releases', async () => {
    const agents = new Map()
    const { ctx, rt } = makeHarness({ agents })
    const archivedSet = new Set()
    ctx.workspaceRegistry = { archivedSessionIds: archivedSet }

    // 1) Oldest entry #1: session with an active claim whose delivery was claimed in inbox (no user/message yet).
    const sidActive = 'sess-r19-evict-active'
    const agActive = makeFakeAgent(sidActive, { status: 'running', queueInInbox: true })
    agents.set(sidActive, agActive)
    const { work: wActive } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r19-ev-act', sessionId: sidActive, deliveryKey: 'dk-r19-ev-act', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(wActive, sidActive, { status: 'running', consumed: false })).adopted, true)
    ctx.emit('agent/inbox/claimed', {
      agent: agActive,
      turn: 2,
      message: { source: { idempotencyKey: 'dk-r19-ev-act', coordWorkId: wActive.workId, coordClaimToken: wActive.claimToken, coordDeliveryKey: 'dk-r19-ev-act' } },
    })

    // 2) Oldest entry #2: deferred-released session with open direct claimedInboxEvidence on turn 2.
    const sidDeferred = 'sess-r19-evict-deferred'
    const agDeferred = makeFakeAgent(sidDeferred, { status: 'running', queueInInbox: true })
    agents.set(sidDeferred, agDeferred)
    const { work: wDef } = createStrandedRunningWork(rt.coordDb, { botId: 'b-r19-ev-def', sessionId: sidDeferred, deliveryKey: 'dk-r19-ev-def', withUnreadFollowUp: false })
    assert.equal((await rt.adoptActiveDelivery(wDef, sidDeferred, { status: 'running', consumed: true, turn: 1 })).adopted, true)
    ctx.emit('agent/inbox/claimed', {
      agent: agDeferred,
      turn: 2,
      message: { source: { idempotencyKey: 'dk-r19-direct-protected', kind: 'ds-bot' } },
    })
    archivedSet.add(sidDeferred)
    ctx.emit('workspace/session-archived', { sessionId: sidDeferred })
    assert.equal(rt.isSessionReleaseDeferred(sidDeferred), true)

    // 3) Flood 520 distinct idle sessions past the 512 cap.
    for (let i = 0; i < 520; i += 1) {
      const idleSid = `sess-r19-evict-idle-${i}`
      ctx.emit('agent/inbox/claimed', {
        agent: { id: idleSid, status: 'idle' },
        turn: 1,
        message: { source: { idempotencyKey: `dk-r19-idle-${i}`, kind: 'ds-bot' } },
      })
    }

    // Verify sidActive's claimedInboxEvidence survived: an unrelated pre-commit turn/ended on turn 1
    // sees deliveryStillRunning===true (from claimedInboxEvidence on turn 2) and retains wActive's claim!
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: sidActive,
      turn: 1,
      reasonKind: 'completed',
      hadUserMessage: false,
      text: 'unrelated',
    })
    assert.equal(rt.hasActiveWorkClaim(wActive.workId), true, 'active-claim session must not have its claimedInboxEvidence evicted at 512 cap')

    // Verify sidDeferred's claimedInboxEvidence survived: ending wDef's turn 1 leaves direct turn 2 evidence
    // intact on running agDeferred, keeping deferredReleaseSessions active!
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: sidDeferred,
      turn: 1,
      reasonKind: 'completed',
      text: 'wDef done',
    })
    assert.equal(rt.isSessionReleaseDeferred(sidDeferred), true, 'deferred-released session must not have its claimedInboxEvidence evicted at 512 cap')
  })
})
