import assert from 'node:assert/strict'
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { busyRename } from './busy-rename.js'
import { fakeContext } from './fake-ctx.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installLedger } from '../src/host/ledger.js'
import { install as installResume } from '../src/host/resume.js'

const LONG_BODY = 'A'.repeat(2500) + '\n--END--'

function makeTempHome(label) {
  return mkdtempSync(join(tmpdir(), `ds-bot-async-result-${label}-`))
}

async function waitUntil(predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline) {
    await delay(10)
  }
}

function keptIn(home) {
  const dir = join(home, 'handoff-results')
  return existsSync(dir) ? readdirSync(dir) : []
}

function makeFakeAgent(sessionId) {
  const calls = []
  return {
    id: sessionId,
    session: { id: sessionId, snapshotEvents: () => [] },
    status: 'idle',
    calls,
    followup(msg) { calls.push(['followup', msg]) },
    steer(msg) { calls.push(['steer', msg]) },
    inject(msg) { calls.push(['inject', msg]) },
    cancel() {},
  }
}

function makeAdapterHost(t, label) {
  const home = makeTempHome(label)
  const bots = {
    main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
    mid: { id: 'mid', name: 'Lead', role: 'member', sessionId: 'sess-mid' },
    worker: { id: 'worker', name: 'Worker', role: 'member', sessionId: 'sess-worker' },
  }
  const agentsMap = new Map(Object.values(bots).map(b => [b.sessionId, makeFakeAgent(b.sessionId)]))
  const sessionController = {
    deliveryStatus: async () => ({ status: 'not_found', consumed: false }),
  }
  const ctx = fakeContext({
    services: {
      agents: {
        get: id => agentsMap.get(id),
        list: () => [...agentsMap.values()],
      },
      sessionController,
      sessions: { flush: async () => {} },
    },
  })
  ctx.sessionController = sessionController
  const state = { bots, rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0 }
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    teamTools: [],
    chatOwners: new Map(Object.values(bots).map(b => [b.sessionId, b.id])),
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    schedulerReconcileIntervalMs: 0,
    schedulerRetryInitialMs: 30,
    schedulerRetryMaxMs: 100,
    botOf: id => state.bots[id],
    bots: () => Object.values(state.bots),
    findBot: name => Object.values(state.bots).find(b => b.name === name || b.id === name),
    isMain: id => state.bots[id]?.role === 'main',
    isBotSession: sid => rt.chatOwners.has(sid),
    chatOf: id => state.bots[id]?.sessionId ?? id,
    roomOf: id => state.rooms[id],
    roomsOf: () => [],
    groupSessionsOf: () => [],
    ensureCapabilities: async () => {},
    shouldSpawnPeerTask: () => false,
    selfOf: sid => Object.values(state.bots).find(b => b.sessionId === sid || b.id === sid)?.id,
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    ensureReady: async () => {},
    touch: () => {},
    warn: () => {},
    markPairExchangeDelivered: () => {},
    resolveAgent: async id => agentsMap.get(id),
    assertWriteLease: () => {},
    writeLeaseEpoch: () => 1,
    hasWriteLease: () => true,
  }
  installLedger(rt)
  installCoordDb(rt)
  installAdapter(rt)
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    await ctx.dispose?.()
    rt.coordDb?.close?.()
    rmSync(home, { recursive: true, force: true })
  })
  return { rt, ctx, home, agentsMap, sessionController }
}

function seedNestedDelegation(rt, { parentId = 'w-parent-task', childId = 'w-child-task', workRef = 'W2' } = {}) {
  const fgMain = rt.coordDb.ensureForegroundWork({
    botId: 'main', workId: 'fg:main', logicalAddress: 'foreground:main', sessionId: 'sess-main',
  }).work
  const parentTask = rt.coordDb.createWork({
    workId: parentId,
    workRef: 'W1',
    botId: 'mid',
    kind: 'task',
    logicalAddress: `task:${parentId}`,
    sessionId: 'sess-mid',
    parentWorkId: fgMain.workId,
    status: 'waiting',
  }).work
  const childWork = rt.coordDb.createWork({
    workId: childId,
    workRef,
    botId: 'worker',
    kind: 'task',
    logicalAddress: `task:${childId}`,
    sessionId: 'sess-worker',
    parentWorkId: parentTask.workId,
    goal: 'Produce detailed report',
  }).work
  rt.coordDb.createCall({
    callId: `c-${childId}`,
    parentWorkId: parentTask.workId,
    childWorkId: childWork.workId,
    callerBotId: 'mid',
    calleeBotId: 'worker',
    returnAddress: parentTask.logicalAddress,
  })
  rt.coordDb.receiveMessage({
    workId: childWork.workId,
    kind: 'request',
    bodyPreview: 'Produce detailed report',
    payload: { role: 'request', text: 'Produce detailed report', from: 'mid' },
  })
  return { fgMain, parentTask, childWork }
}

test('keepResultAsync preserves 0o600 mode, skips short text, and protects staged files from concurrent pruneOrphanResultFiles', async (t) => {
  const home = makeTempHome('mode-prune')
  const db = openCoordinationDb({ home })
  let settledListener
  const rt = {
    home,
    coordDb: db,
    state: {},
    botOf: () => undefined,
    readOnly: () => undefined,
    warn() {},
    save: async () => {},
    onWorkSettled: (fn) => {
      settledListener = fn
      return () => { settledListener = undefined }
    },
  }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })

  // Short text (<= TEXT_KEPT) must not write a result file.
  assert.equal(await rt.keepResultAsync('w-short', 'short reply', { stage: true }), undefined)
  assert.deepEqual(keptIn(home), [])

  // Long text stages asynchronously with 0o600 permissions.
  const staged = await rt.keepResultAsync('w-staged', LONG_BODY, { stage: true })
  assert.equal(staged, 'w-staged.txt')
  const fullPath = join(home, 'handoff-results', staged)
  assert.equal(readFileSync(fullPath, 'utf8'), LONG_BODY)
  if (process.platform !== 'win32') {
    assert.equal(statSync(fullPath).mode & 0o777, 0o600, 'staged result file must have 0o600 permissions')
  }

  // Concurrent orphan pruning (triggered by another work settling) must NOT delete an in-flight staged file.
  settledListener?.({ work: { workId: 'w-other', status: 'done' }, outcome: 'done', settledCalls: [] })
  await rt.waitForResultPrunes()
  assert.equal(existsSync(fullPath), true, 'pruneOrphanResultFiles must protect in-flight staged result files')

  // Discarding removes protection and unlinks the staged file asynchronously.
  const removed = await rt.discardStagedResultFile('w-staged', staged)
  assert.equal(removed, true)
  assert.equal(existsSync(fullPath), false, 'discardStagedResultFile must remove unused staged file')
})

test('primary turn settlement runs keepResultAsync before rt.coordDb.transaction with zero sync disk I/O inside transaction', async (t) => {
  const { rt, home, agentsMap } = makeAdapterHost(t, 'primary-settle')
  const { parentTask, childWork } = seedNestedDelegation(rt)
  await rt.kickScheduler({ workId: childWork.workId })
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running')
  const dispatchedInfo = agentsMap.get('sess-worker').calls.at(-1)[1].source

  const events = []
  let insideTx = false
  const syncOpsInsideTx = []

  const origWriteSync = fs.writeFileSync
  const origRenameSync = fs.renameSync
  const origFsyncSync = fs.fsyncSync
  const patchWrite = t.mock.method(fs, 'writeFileSync', (...args) => {
    if (insideTx) syncOpsInsideTx.push(['writeFileSync', String(args[0])])
    return origWriteSync(...args)
  })
  const patchRename = t.mock.method(fs, 'renameSync', (...args) => {
    if (insideTx) syncOpsInsideTx.push(['renameSync', String(args[0])])
    return origRenameSync(...args)
  })
  const patchFsync = t.mock.method(fs, 'fsyncSync', (...args) => {
    if (insideTx) syncOpsInsideTx.push(['fsyncSync'])
    return origFsyncSync(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    patchWrite.mock.restore()
    patchRename.mock.restore()
    patchFsync.mock.restore()
    syncBuiltinESMExports()
  })

  const origKeepAsync = rt.keepResultAsync
  rt.keepResultAsync = async (id, text, opts) => {
    events.push(`keepResultAsync:start:${id}`)
    const res = await origKeepAsync(id, text, opts)
    events.push(`keepResultAsync:end:${id}`)
    return res
  }

  const origTx = rt.coordDb.transaction
  rt.coordDb.transaction = (fn) => {
    events.push('tx:start')
    insideTx = true
    try {
      return origTx(fn)
    } finally {
      insideTx = false
      events.push('tx:end')
    }
  }

  rt.notifyTurnLifecycle({
    type: 'turn/ended',
    sessionId: 'sess-worker',
    turn: 1,
    reasonKind: 'completed',
    text: LONG_BODY,
    toolCount: 0,
    toolNames: [],
    workToolCount: 0,
    uiToolCount: 0,
    info: dispatchedInfo,
    isUserTurn: false,
    hadUserMessage: false,
  })

  // Wait for async pre-staging + transaction commit to complete.
  await waitUntil(() => rt.coordDb.getWork(childWork.workId).status === 'done')

  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'done')
  assert.deepEqual(syncOpsInsideTx, [], 'no sync file writes, renames, or fsyncs may run inside SQLite transaction')

  const keepEndIdx = events.indexOf(`keepResultAsync:end:${childWork.workId}`)
  const txStartAfterKeep = events.findIndex((e, idx) => e === 'tx:start' && idx > keepEndIdx)
  assert.ok(keepEndIdx !== -1, 'keepResultAsync must run for long delegated response')
  assert.ok(txStartAfterKeep > keepEndIdx, `coordDb.transaction must run after keepResultAsync finishes (events: ${events.join(', ')})`)

  const call = rt.coordDb.listCalls({ parentWorkId: parentTask.workId }).find(c => c.childWorkId === childWork.workId)
  assert.equal(call.resultRef, `${childWork.workId}.txt`)
  assert.equal(readFileSync(join(home, 'handoff-results', call.resultRef), 'utf8'), LONG_BODY)
})

test('primary turn settlement cleans up staged file and does not poison cache on stale-claim rejection', async (t) => {
  const { rt, home, agentsMap } = makeAdapterHost(t, 'stale-claim')
  const { childWork } = seedNestedDelegation(rt, { parentId: 'w-stale-parent', childId: 'w-stale-child' })
  await rt.kickScheduler({ workId: childWork.workId })
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running')
  const dispatchedInfo = agentsMap.get('sess-worker').calls.at(-1)[1].source

  const gate = Promise.withResolvers()
  const staged = Promise.withResolvers()
  const origKeepAsync = rt.keepResultAsync
  rt.keepResultAsync = async (id, text, opts) => {
    const ref = await origKeepAsync(id, text, opts)
    staged.resolve(ref)
    await gate.promise
    return ref
  }

  rt.notifyTurnLifecycle({
    type: 'turn/ended',
    sessionId: 'sess-worker',
    turn: 1,
    reasonKind: 'completed',
    text: LONG_BODY,
    toolCount: 0,
    toolNames: [],
    workToolCount: 0,
    uiToolCount: 0,
    info: dispatchedInfo,
    isUserTurn: false,
    hadUserMessage: false,
  })

  const ref = await staged.promise
  const stagedPath = join(home, 'handoff-results', ref)
  assert.equal(existsSync(stagedPath), true, 'staged file should exist on disk while awaiting commit')

  // Invalidate the claim while keepResultAsync is in flight (e.g. pauseWork changes status & clears claim).
  rt.coordDb.pauseWork(childWork.workId, { status: 'paused', reason: 'user_paused' })
  gate.resolve()

  // Wait for async settlement rejection and staged file cleanup.
  await waitUntil(() => !existsSync(stagedPath) && rt.isPendingAttachWork?.(childWork.workId) !== true)
  await rt.waitForResultPrunes()

  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'paused', 'stale claim must not settle paused work')
  assert.equal(existsSync(stagedPath), false, 'rejected settlement must clean up staged result file asynchronously')
  assert.deepEqual(keptIn(home), [])
})

test('delivery reconciliation pre-stages via keepResultAsync before latestDb.transaction with zero sync disk I/O inside transaction', async (t) => {
  const { rt, home, sessionController } = makeAdapterHost(t, 'reconcile-settle')
  const { parentTask, childWork } = seedNestedDelegation(rt, { parentId: 'w-rec-parent', childId: 'w-rec-child' })
  await rt.kickScheduler({ workId: childWork.workId })
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running')

  sessionController.deliveryStatus = async () => ({
    status: 'completed',
    consumed: true,
    turn: 1,
    assistantText: LONG_BODY,
  })

  const events = []
  let insideTx = false
  const syncOpsInsideTx = []

  const origWriteSync = fs.writeFileSync
  const origRenameSync = fs.renameSync
  const origFsyncSync = fs.fsyncSync
  const patchWrite = t.mock.method(fs, 'writeFileSync', (...args) => {
    if (insideTx) syncOpsInsideTx.push(['writeFileSync', String(args[0])])
    return origWriteSync(...args)
  })
  const patchRename = t.mock.method(fs, 'renameSync', (...args) => {
    if (insideTx) syncOpsInsideTx.push(['renameSync', String(args[0])])
    return origRenameSync(...args)
  })
  const patchFsync = t.mock.method(fs, 'fsyncSync', (...args) => {
    if (insideTx) syncOpsInsideTx.push(['fsyncSync'])
    return origFsyncSync(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    patchWrite.mock.restore()
    patchRename.mock.restore()
    patchFsync.mock.restore()
    syncBuiltinESMExports()
  })

  const origKeepAsync = rt.keepResultAsync
  rt.keepResultAsync = async (id, text, opts) => {
    events.push(`keepResultAsync:start:${id}`)
    const res = await origKeepAsync(id, text, opts)
    events.push(`keepResultAsync:end:${id}`)
    return res
  }

  const origTx = rt.coordDb.transaction
  rt.coordDb.transaction = (fn) => {
    events.push('tx:start')
    insideTx = true
    try {
      return origTx(fn)
    } finally {
      insideTx = false
      events.push('tx:end')
    }
  }

  const res = await rt.recoverStrandedRunningWorkAsync(childWork.workId, { reason: 'periodic_reconcile', kick: false })
  assert.equal(res.settled, true)
  assert.deepEqual(syncOpsInsideTx, [], 'reconciliation must not perform sync file I/O inside SQLite transaction')

  const keepEndIdx = events.indexOf(`keepResultAsync:end:${childWork.workId}`)
  const txStartAfterKeep = events.findIndex((e, idx) => e === 'tx:start' && idx > keepEndIdx)
  assert.ok(keepEndIdx !== -1, 'keepResultAsync must run before reconciliation transaction')
  assert.ok(txStartAfterKeep > keepEndIdx, `reconciliation transaction must run after keepResultAsync (events: ${events.join(', ')})`)

  const call = rt.coordDb.listCalls({ parentWorkId: parentTask.workId }).find(c => c.childWorkId === childWork.workId)
  assert.equal(call.resultRef, `${childWork.workId}.txt`)
  assert.equal(readFileSync(join(home, 'handoff-results', call.resultRef), 'utf8'), LONG_BODY)
})

test('closeWorkAsync pre-stages result files asynchronously and closeWork preserves strict write-before-commit', async (t) => {
  const home = makeTempHome('close-work-async')
  const db = openCoordinationDb({ home })
  const rt = { home, coordDb: db, state: {}, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => {} }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })

  // 1) closeWorkAsync pre-stages before settleWork
  rt.openWork('parent1', { from: 'a', to: 'b' })
  rt.openWork('child1', { from: 'b', to: 'c', parent: 'parent1' })
  await rt.closeWorkAsync('child1', 'Tester', LONG_BODY)
  assert.equal(readFileSync(join(home, 'handoff-results', 'child1.txt'), 'utf8'), LONG_BODY)
  assert.ok(rt.answerText('parent1', 'done', 'Writer').includes(LONG_BODY))

  // 2) closeWork ignores asyncPersist and writes synchronously before committing resultRef (#2238)
  rt.openWork('parent2', { from: 'a', to: 'b' })
  rt.openWork('child2', { from: 'b', to: 'c', parent: 'parent2' })
  rt.closeWork('child2', 'Tester', LONG_BODY, { asyncPersist: true })
  assert.equal(readFileSync(join(home, 'handoff-results', 'child2.txt'), 'utf8'), LONG_BODY, 'file must already exist on disk right after closeWork returns')
  assert.equal(db.getWork('child2').resultRef, 'child2.txt')
  assert.ok(rt.answerText('parent2', 'done', 'Writer').includes(LONG_BODY))
})

test('recoverStrandedRunningWorkAsync retains full answerText via unbackedWhole when keepResultAsync fails', async (t) => {
  const { rt, home, sessionController } = makeAdapterHost(t, 'reconcile-unbacked-fallback')
  const { parentTask, childWork } = seedNestedDelegation(rt, { parentId: 'w-rec-fail-parent', childId: 'w-rec-fail-child' })
  await rt.kickScheduler({ workId: childWork.workId })
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running')

  // Exhaust replaceFile retries so keepResultAsync({ stage: true }) fails and returns undefined.
  busyRename(t, join(home, 'handoff-results'), 20)
  sessionController.deliveryStatus = async () => ({
    status: 'completed',
    consumed: true,
    turn: 1,
    assistantText: LONG_BODY,
  })

  const res = await rt.recoverStrandedRunningWorkAsync(childWork.workId, { reason: 'periodic_reconcile', kick: false })
  assert.equal(res.settled, true)
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'done')
  assert.deepEqual(keptIn(home), [], 'disk write failed so no result file should exist on disk')
  assert.ok(
    rt.answerText(parentTask.workId, 'done', 'Writer').includes(LONG_BODY),
    'full recovered answer must remain readable via unbackedWhole when pre-staging fails',
  )
})

test('closeWorkAsync skips sync keepResult fallback and retains unbackedWhole when async write fails', async (t) => {
  const home = makeTempHome('close-work-async-fail')
  const db = openCoordinationDb({ home })
  let settledListener
  const rt = {
    home,
    coordDb: db,
    state: {},
    botOf: () => undefined,
    readOnly: () => undefined,
    warn() {},
    save: async () => {},
    onWorkSettled: (fn) => {
      settledListener = fn
      return () => { settledListener = undefined }
    },
  }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })

  busyRename(t, join(home, 'handoff-results'), 20)
  rt.openWork('parent-fail', { from: 'a', to: 'b' })
  rt.openWork('child-fail', { from: 'b', to: 'c', parent: 'parent-fail' })

  const syncWrites = []
  const resultsDir = join(home, 'handoff-results')
  const origOpenSync = fs.openSync
  const origWriteSync = fs.writeFileSync
  const patchOpen = t.mock.method(fs, 'openSync', (...args) => {
    if (String(args[0]).includes(resultsDir)) syncWrites.push(['openSync', String(args[0])])
    return origOpenSync.apply(fs, args)
  })
  const patchWrite = t.mock.method(fs, 'writeFileSync', (...args) => {
    if (String(args[0]).includes(resultsDir)) syncWrites.push(['writeFileSync', String(args[0])])
    return origWriteSync.apply(fs, args)
  })
  syncBuiltinESMExports()
  try {
    await rt.closeWorkAsync('child-fail', 'Tester', LONG_BODY)
  } finally {
    patchOpen.mock.restore()
    patchWrite.mock.restore()
    syncBuiltinESMExports()
  }

  assert.deepEqual(syncWrites, [], `closeWorkAsync failure must not fall back to sync keepResult, saw: ${syncWrites.join(', ')}`)
  await rt.waitForResultPrunes()
  const resultPath = join(home, 'handoff-results', 'child-fail.txt')
  assert.equal(existsSync(resultPath), false, 'failed async persist must not leave a file behind')
  assert.equal(db.getWork('child-fail').resultRef, null, 'SQLite must not record a dangling resultRef on write failure')
  assert.ok(
    rt.answerText('parent-fail', 'done', 'Writer').includes(LONG_BODY),
    'unbackedWhole must retain full body after async persist failure',
  )

  // Close parent-fail so child-fail.txt is no longer referenced by any active parent, then
  // plant a file with the same name; if stagedResultFiles refcount was properly released on
  // failure, pruneOrphanResultFiles will delete it.
  rt.closeWork('parent-fail', 'Writer', 'done')
  writeFileSync(resultPath, 'orphan', 'utf8')
  settledListener?.({ work: { workId: 'w-prune-trigger', status: 'done' }, outcome: 'done', settledCalls: [] })
  await rt.waitForResultPrunes()
  assert.equal(existsSync(resultPath), false, 'stagedResultFiles refcount must be released after async persist failure')
})

test('pendingAttachWorks protects in-flight async pre-staging from adoptQueuedDelivery and resume.js reconciliation', async (t) => {
  const { rt, home, agentsMap, sessionController } = makeAdapterHost(t, 'pending-attach-race')
  installResume(rt)
  const { parentTask, childWork } = seedNestedDelegation(rt, { parentId: 'w-race-parent', childId: 'w-race-child' })
  await rt.kickScheduler({ workId: childWork.workId })
  const runningWork = rt.coordDb.getWork(childWork.workId)
  assert.equal(runningWork.status, 'running')
  const dispatchedInfo = agentsMap.get('sess-worker').calls.at(-1)[1].source

  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const origKeepAsync = rt.keepResultAsync
  rt.keepResultAsync = async (id, text, opts) => {
    entered.resolve()
    await gate.promise
    return origKeepAsync(id, text, opts)
  }

  // Trigger primary turn settlement, which enters pendingAttachWorks while awaiting keepResultAsync.
  rt.notifyTurnLifecycle({
    type: 'turn/ended',
    sessionId: 'sess-worker',
    turn: 1,
    reasonKind: 'completed',
    text: LONG_BODY,
    toolCount: 0,
    toolNames: [],
    workToolCount: 0,
    uiToolCount: 0,
    info: dispatchedInfo,
    isUserTurn: false,
    hadUserMessage: false,
  })
  await entered.promise
  assert.equal(rt.isPendingAttachWork(childWork.workId), true, 'work must be tracked in pendingAttachWorks during pre-staging')

  // Simulate D2 reporting completed while pre-staging is still in flight.
  sessionController.deliveryStatus = async () => ({
    status: 'completed',
    consumed: true,
    turn: 1,
    assistantText: 'truncated or competing summary',
  })

  // 1) adoptQueuedDelivery must back off with stale_snapshot rather than racing settlement.
  const adoptRes = await rt.adoptQueuedDelivery(runningWork, 'sess-worker')
  assert.equal(adoptRes.adopted, false)
  assert.equal(adoptRes.reconciled?.action, 'stale_snapshot')
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running', 'adoptQueuedDelivery must not settle while pendingAttachWorks holds work')

  // 2) resume.js startup reconciliation (adoptLiveWork) must also see isPendingAttachWork and back off.
  await rt.adoptLiveWork()
  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'running', 'resume.js reconciliation must not settle while pendingAttachWorks holds work')

  // Unblock primary pre-staging and verify normal settlement with full result file.
  gate.resolve()
  await waitUntil(() => rt.coordDb.getWork(childWork.workId).status === 'done' && !rt.isPendingAttachWork(childWork.workId))

  assert.equal(rt.coordDb.getWork(childWork.workId).status, 'done')
  const call = rt.coordDb.listCalls({ parentWorkId: parentTask.workId }).find(c => c.childWorkId === childWork.workId)
  assert.equal(call.resultRef, `${childWork.workId}.txt`)
  assert.equal(readFileSync(join(home, 'handoff-results', call.resultRef), 'utf8'), LONG_BODY)
})

test('concurrent keepResultAsync and losing discardStagedResultFile are serialized and generation-fenced', async (t) => {
  const home = makeTempHome('result-file-gen-fence')
  const db = openCoordinationDb({ home })
  const rt = { home, coordDb: db, state: {}, botOf: () => undefined, readOnly: () => undefined, warn() {}, save: async () => {} }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })

  const parent = rt.openWork('parent-fence', { from: 'a', to: 'b' })
  const child = rt.openWork('child-fence', { from: 'b', to: 'c', parent: parent.workId ?? 'parent-fence' })
  const workId = child.workId ?? 'child-fence'

  // Two overlapping async stages for the same workId produce two refs on the same deterministic file.
  const bodyA = `${LONG_BODY}-winner`
  const bodyB = `${LONG_BODY}-loser`
  const [refA, refB] = await Promise.all([
    rt.keepResultAsync(workId, bodyA, { stage: true }),
    rt.keepResultAsync(workId, bodyB, { stage: true }),
  ])
  assert.equal(refA, `${workId}.txt`)
  assert.equal(refB, `${workId}.txt`)

  // Even when a discard is issued right as a newer stage begins (generation bump), the loser
  // discard must never delete the winning file or the newer generation's file.
  const refC = rt.keepResultAsync(workId, bodyA, { stage: true })
  const discardedLoser = await rt.discardStagedResultFile(workId, refB)
  assert.equal(discardedLoser, false, 'losing discard while another ref is active must return false')
  assert.equal(await refC, `${workId}.txt`)

  // Commit winner in SQLite and fire another stale discard after commit; committed resultRef protects it.
  db.settleWork({ workId, outcome: 'done', force: true, summary: 'done', resultRef: `${workId}.txt` })
  rt.commitStagedResultFile(workId, refA, bodyA)
  const discardedAfterCommit = await rt.discardStagedResultFile(workId, refC ? await refC : refA)
  assert.equal(discardedAfterCommit, false, 'discard must never unlink a committed resultRef')
  assert.equal(readFileSync(join(home, 'handoff-results', `${workId}.txt`), 'utf8'), bodyA)
})

test('finalizeDone throw never double-releases an overlapping pendingAttachWorks refcount', async (t) => {
  const { rt, agentsMap, sessionController } = makeAdapterHost(t, 'pending-attach-double-release')
  const { childWork } = seedNestedDelegation(rt, { parentId: 'w-dbl-parent', childId: 'w-dbl-child' })
  await rt.kickScheduler({ workId: childWork.workId })
  const workId = childWork.workId
  const dispatchedInfo = agentsMap.get('sess-worker').calls.at(-1)[1].source

  sessionController.deliveryStatus = async () => ({
    status: 'completed',
    consumed: true,
    turn: 1,
    assistantText: LONG_BODY,
  })

  const recoverGate = Promise.withResolvers()
  const primaryGate = Promise.withResolvers()
  const recoverEntered = Promise.withResolvers()
  const primaryEntered = Promise.withResolvers()
  let stageCalls = 0
  const origKeepAsync = rt.keepResultAsync
  rt.keepResultAsync = async (id, text, opts) => {
    if (id === workId) {
      stageCalls += 1
      if (stageCalls === 1) {
        recoverEntered.resolve()
        await recoverGate.promise
      } else {
        primaryEntered.resolve()
        await primaryGate.promise
      }
    }
    return origKeepAsync(id, text, opts)
  }

  // Stage 1: recoverStrandedRunningWorkAsync enters pendingAttachWorks (refcount = 1).
  const recoverPromise = rt.recoverStrandedRunningWorkAsync(workId, { reason: 'periodic_reconcile', kick: false })
  await recoverEntered.promise
  assert.equal(rt.isPendingAttachWork(workId), true)

  // Stage 2: primary notifyTurnLifecycle overlaps on the same workId (refcount = 2).
  rt.notifyTurnLifecycle({
    type: 'turn/ended',
    sessionId: 'sess-worker',
    turn: 1,
    reasonKind: 'completed',
    text: LONG_BODY,
    toolCount: 0,
    toolNames: [],
    workToolCount: 0,
    uiToolCount: 0,
    info: dispatchedInfo,
    isUserTurn: false,
    hadUserMessage: false,
  })
  await primaryEntered.promise
  assert.equal(rt.isPendingAttachWork(workId), true)

  // Force finalizeDone's transaction to throw a non-lease error into .catch().
  const origTx = rt.coordDb.transaction
  let threw = false
  rt.coordDb.transaction = (...args) => {
    if (!threw) {
      threw = true
      throw new Error('simulated sqlite busy error')
    }
    return origTx.apply(rt.coordDb, args)
  }
  const origWarn = rt.warn
  const warnings = []
  rt.warn = (...args) => { warnings.push(args); origWarn?.(...args) }

  // Release primary stage: releaseOnce decrements 2 -> 1 (NOT 2 -> 0) even though finalizeDone throws into .catch().
  primaryGate.resolve()
  await waitUntil(() => threw && warnings.some(w => String(w[0]).includes('settling long answer')))
  assert.equal(rt.isPendingAttachWork(workId), true, 'throwing finalizeDone must not double-release overlapping refcount')

  // Release recovery stage: refcount drops cleanly 1 -> 0.
  rt.coordDb.transaction = origTx
  recoverGate.resolve()
  await recoverPromise
  assert.equal(rt.isPendingAttachWork(workId), false)
})

test('discardStagedResultFile fails closed on readOnly, dispose, closed coordDb, and throwing getWork', async (t) => {
  const home = makeTempHome('discard-fail-closed')
  const db = openCoordinationDb({ home })
  const ctx = fakeContext()
  let readOnlyReason
  const rt = {
    ctx,
    home,
    coordDb: db,
    state: { bots: {}, rooms: {}, exchanges: [] },
    botOf: () => undefined,
    readOnly: () => readOnlyReason,
    warn: () => {},
    load: async () => {},
    save: async () => {},
  }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    await ctx.dispose?.()
    try { db.close() } catch {}
    rmSync(home, { recursive: true, force: true })
  })

  const makeWork = (workId) => {
    db.createWork({
      workId,
      workRef: `W-${workId}`,
      botId: 'worker',
      kind: 'task',
      logicalAddress: `task:${workId}`,
      sessionId: `sess-${workId}`,
    })
  }

  // 1. Write-lease lost at entry (!writes()): must return false and NOT unlink the file.
  const wReadOnly = 'w-discard-ro'
  makeWork(wReadOnly)
  const refRO = await rt.keepResultAsync(wReadOnly, LONG_BODY, { stage: true })
  assert.equal(refRO, `${wReadOnly}.txt`)
  const pathRO = join(home, 'handoff-results', refRO)
  assert.equal(existsSync(pathRO), true)
  readOnlyReason = 'another host holds state.lock'
  assert.equal(await rt.discardStagedResultFile(wReadOnly, refRO), false, 'readOnly discard must return false')
  assert.equal(existsSync(pathRO), true, 'readOnly discard must never unlink result file')
  readOnlyReason = undefined

  // 2. Write-lease lost while queued behind another op on the same name: must return false and NOT unlink.
  const wQueued = 'w-discard-queued-ro'
  makeWork(wQueued)
  const refQueued = await rt.keepResultAsync(wQueued, LONG_BODY, { stage: true })
  const pathQueued = join(home, 'handoff-results', refQueued)
  const queuedDiscard = rt.discardStagedResultFile(wQueued, refQueued)
  readOnlyReason = 'lost lease while queued'
  assert.equal(await queuedDiscard, false, 'queued discard after lease loss must return false')
  assert.equal(existsSync(pathQueued), true, 'queued discard after lease loss must never unlink result file')
  readOnlyReason = undefined

  // 3. coordDb.getWork(id) throws (e.g. SQLITE_BUSY): must fail closed and NOT unlink.
  const wThrow = 'w-discard-throw'
  makeWork(wThrow)
  const refThrow = await rt.keepResultAsync(wThrow, LONG_BODY, { stage: true })
  const pathThrow = join(home, 'handoff-results', refThrow)
  const origGetWork = db.getWork.bind(db)
  db.getWork = () => { throw new Error('SQLITE_BUSY: database is locked') }
  assert.equal(await rt.discardStagedResultFile(wThrow, refThrow), false, 'throwing getWork must fail closed')
  assert.equal(existsSync(pathThrow), true, 'throwing getWork must never unlink result file')
  db.getWork = origGetWork

  // 4. Positive control: open writable coordDb + uncommitted workId still unlinks cleanly.
  const wOrphan = 'w-discard-orphan'
  makeWork(wOrphan)
  const refOrphan = await rt.keepResultAsync(wOrphan, LONG_BODY, { stage: true })
  const pathOrphan = join(home, 'handoff-results', refOrphan)
  assert.equal(await rt.discardStagedResultFile(wOrphan, refOrphan), true, 'uncommitted orphan must unlink when writable and DB is healthy')
  assert.equal(existsSync(pathOrphan), false)

  // 5. coordDb closed (!hasCoordDb()): must fail closed and NOT unlink.
  const wClosed = 'w-discard-closed'
  makeWork(wClosed)
  const refClosed = await rt.keepResultAsync(wClosed, LONG_BODY, { stage: true })
  const pathClosed = join(home, 'handoff-results', refClosed)
  db.close()
  assert.equal(await rt.discardStagedResultFile(wClosed, refClosed), false, 'closed coordDb must fail closed')
  assert.equal(existsSync(pathClosed), true, 'closed coordDb must never unlink result file')

  // 6. Disposed plugin: must return false and NOT unlink.
  await ctx.dispose()
  assert.equal(await rt.discardStagedResultFile(wThrow, refThrow), false, 'disposed discard must return false')
  assert.equal(existsSync(pathThrow), true, 'disposed discard must never unlink result file')
})

test('closeWorkAsync and closeWork do not terminally settle SQLite work without resultRef when disposed flips during keepResultAsync', async (t) => {
  const home = makeTempHome('close-dispose-race')
  const db = openCoordinationDb({ home })
  const ctx = fakeContext()
  const rt = {
    ctx,
    home,
    coordDb: db,
    state: {
      bots: {
        main: { id: 'main', name: 'Chief', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Worker', sessionId: 'sess-worker' },
      },
      rooms: {},
      exchanges: [],
    },
    botOf: id => rt.state.bots[id],
    chatOf: id => rt.state.bots[id]?.sessionId,
    readOnly: () => undefined,
    warn: () => {},
    load: async () => {},
    save: async () => {},
  }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    await ctx.dispose?.()
    try { db.close() } catch {}
    rmSync(home, { recursive: true, force: true })
  })

  const fg = db.ensureForegroundWork({
    botId: 'main', workId: 'fg:main', logicalAddress: 'foreground:main', sessionId: 'sess-main',
  }).work
  const workId = 'w-dispose-after-replace'
  db.createWork({
    workId,
    workRef: 'W99',
    botId: 'worker',
    kind: 'task',
    logicalAddress: `task:${workId}`,
    sessionId: 'sess-worker',
    parentWorkId: fg.workId,
  })
  db.createCall({
    callId: `c-${workId}`,
    parentWorkId: fg.workId,
    childWorkId: workId,
    callerBotId: 'main',
    calleeBotId: 'worker',
    returnAddress: fg.logicalAddress,
  })

  let disposePromise
  const origRenameSync = fs.renameSync
  const patchRename = t.mock.method(fs, 'renameSync', (...args) => {
    const res = origRenameSync.apply(fs, args)
    if (String(args[1]).endsWith(`${workId}.txt`)) {
      // Flip disposed = true right after replaceFile completes while coordDb is still open
      // and rt.readOnly() is still undefined.
      disposePromise = ctx.dispose()
    }
    return res
  })
  syncBuiltinESMExports()
  t.after(() => {
    patchRename.mock.restore()
    syncBuiltinESMExports()
  })

  const parentId = await rt.closeWorkAsync(workId, 'Worker', LONG_BODY)
  assert.ok(disposePromise, 'expected dispose to trigger immediately after replaceFile rename')
  await disposePromise

  assert.equal(parentId, undefined, 'closeWorkAsync must bail out when disposed flips during keepResultAsync')
  const afterAsync = db.getWork(workId)
  assert.notEqual(afterAsync.status, 'done', 'must never terminally settle SQLite work without resultRef after dispose')
  assert.equal(afterAsync.status, 'idle')

  // Direct synchronous closeWork after dispose must also refuse to settle SQLite.
  assert.equal(rt.closeWork(workId, 'Worker', LONG_BODY), undefined)
  assert.equal(db.getWork(workId).status, 'idle')
})

test('R3 P1 #2: keepResultAsync(stage:true) and closeWorkAsync cannot overwrite disk or poison resultText cache when sync keepResult/closeWork wins mid-flight', async (t) => {
  const home = makeTempHome('staged-sync-gen-fence')
  const db = openCoordinationDb({ home })
  const ctx = fakeContext()
  const rt = {
    ctx,
    home,
    coordDb: db,
    state: {
      bots: {
        main: { id: 'main', name: 'Chief', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Worker', sessionId: 'sess-worker' },
      },
      rooms: {},
      exchanges: [],
    },
    botOf: id => rt.state.bots[id],
    chatOf: id => rt.state.bots[id]?.sessionId,
    readOnly: () => undefined,
    warn: () => {},
    load: async () => {},
    save: async () => {},
  }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    await ctx.dispose?.()
    try { db.close() } catch {}
    rmSync(home, { recursive: true, force: true })
  })

  const stalePreview = `STALE-PREVIEW-${'P'.repeat(2500)}-END`
  const fullSyncBody = `FULL-SYNC-BODY-${'F'.repeat(3000)}-END`

  // Case 1: closeWorkAsync yields right after writeFileFlushed (immediately before replaceFile rename)
  // while a synchronous closeWork -> keepResult writes fullSyncBody and settles SQLite.
  rt.openWork('parent-sync-race', { from: 'main', to: 'worker' })
  rt.openWork('child-sync-race', { from: 'worker', to: 'worker', parent: 'parent-sync-race' })

  const writeEntered = Promise.withResolvers()
  const writeGate = Promise.withResolvers()
  const origWriteFile = fs.promises.writeFile
  const patchWrite = t.mock.method(fs.promises, 'writeFile', async (...args) => {
    const res = await origWriteFile(...args)
    if (String(args[0]).includes('child-sync-race.txt.')) {
      writeEntered.resolve()
      await writeGate.promise
    }
    return res
  })
  syncBuiltinESMExports()
  try {
    const asyncClosePromise = rt.closeWorkAsync('child-sync-race', 'Worker', stalePreview)
    await writeEntered.promise

    // Synchronous closeWork -> keepResult runs while keepResultAsync(stage:true) is paused right before replaceFile.
    rt.closeWork('child-sync-race', 'Worker', fullSyncBody)

    writeGate.resolve()
    await asyncClosePromise
  } finally {
    patchWrite.mock.restore()
    syncBuiltinESMExports()
  }

  const canonicalPath1 = join(home, 'handoff-results', 'child-sync-race.txt')
  assert.equal(readFileSync(canonicalPath1, 'utf8'), fullSyncBody, 'stale staged replaceFile must NOT overwrite canonical file written by sync closeWork/keepResult')
  const answerWithDisk1 = rt.answerText('parent-sync-race', 'done', 'Chief', { consume: false })
  assert.ok(answerWithDisk1.includes(fullSyncBody), 'answerText must return newer synchronous fullSyncBody')
  assert.ok(!answerWithDisk1.includes(stalePreview), 'answerText must NOT contain stale preview text')
  // Remove the file on disk to prove the in-memory `whole` cache (read by resultText()) also holds fullSyncBody.
  rmSync(canonicalPath1)
  const answerFromCache1 = rt.answerText('parent-sync-race', 'done', 'Chief', { consume: false })
  assert.ok(answerFromCache1.includes(fullSyncBody), 'in-memory whole cache must keep fullSyncBody (not poisoned by commitStagedResultFile)')
  assert.ok(!answerFromCache1.includes(stalePreview), 'in-memory whole cache must NOT contain stale preview text')

  // Case 2: keepResultAsync(stage:true) yields before temp write (during mkdir) while sync closeWork/keepResult writes fullSyncBody.
  rt.openWork('parent-pretemp-race', { from: 'main', to: 'worker' })
  rt.openWork('child-pretemp-race', { from: 'worker', to: 'worker', parent: 'parent-pretemp-race' })
  const mkdirEntered = Promise.withResolvers()
  const mkdirGate = Promise.withResolvers()
  const origMkdir = fs.promises.mkdir
  const patchMkdir = t.mock.method(fs.promises, 'mkdir', async (...args) => {
    const res = await origMkdir(...args)
    if (String(args[0]).endsWith('handoff-results')) {
      mkdirEntered.resolve()
      await mkdirGate.promise
    }
    return res
  })
  syncBuiltinESMExports()
  let stagedRef2
  try {
    const stagedPromise = rt.keepResultAsync('child-pretemp-race', stalePreview, { stage: true })
    await mkdirEntered.promise

    rt.closeWork('child-pretemp-race', 'Worker', fullSyncBody)

    mkdirGate.resolve()
    stagedRef2 = await stagedPromise
  } finally {
    patchMkdir.mock.restore()
    syncBuiltinESMExports()
  }

  assert.equal(stagedRef2, undefined, 'superseded keepResultAsync(stage:true) must abort and return undefined')
  const canonicalPath2 = join(home, 'handoff-results', 'child-pretemp-race.txt')
  assert.equal(readFileSync(canonicalPath2, 'utf8'), fullSyncBody, 'superseded keepResultAsync(stage:true) must NOT overwrite disk after sync keepResult')
  const answer2 = rt.answerText('parent-pretemp-race', 'done', 'Chief', { consume: false })
  assert.ok(answer2.includes(fullSyncBody), 'answerText must keep fullSyncBody after superseded pre-temp keepResultAsync')
  assert.ok(!answer2.includes(stalePreview), 'answerText must NOT contain stale preview text')
})

test('R4 P1 #1 Case A: queued staged keepResultAsync cannot overwrite disk after Op 1 commits SQLite and commitStagedResultFile', async (t) => {
  const home = makeTempHome('staged-case-a-committed-fence')
  const db = openCoordinationDb({ home })
  const ctx = fakeContext()
  const rt = {
    ctx,
    home,
    coordDb: db,
    state: {
      bots: {
        main: { id: 'main', name: 'Chief', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Worker', sessionId: 'sess-worker' },
      },
      rooms: {},
      exchanges: [],
    },
    botOf: id => rt.state.bots[id],
    chatOf: id => rt.state.bots[id]?.sessionId,
    readOnly: () => undefined,
    warn: () => {},
    load: async () => {},
    save: async () => {},
  }
  installHandoffs(rt)
  t.after(async () => {
    await rt.waitForResultPrunes?.()
    await ctx.dispose?.()
    try { db.close() } catch {}
    rmSync(home, { recursive: true, force: true })
  })

  const parent = rt.openWork('parent-case-a', { from: 'main', to: 'worker' })
  const child = rt.openWork('child-case-a', { from: 'worker', to: 'worker', parent: parent.workId ?? 'parent-case-a' })
  const workId = child.workId ?? 'child-case-a'

  const text1 = `WINNER-TEXT1-${'A'.repeat(2600)}-END1`
  const text2 = `LOSER-TEXT2-${'B'.repeat(2900)}-END2`

  // Op 1 and Op 2 both start staging concurrently; Op 1 finishes first and commits SQLite + commitStagedResultFile
  // while Op 2 is queued behind Op 1 on the same filename.
  const op1Promise = rt.keepResultAsync(workId, text1, { stage: true })
  const op2Promise = rt.keepResultAsync(workId, text2, { stage: true })

  const ref1 = await op1Promise
  assert.equal(ref1, `${workId}.txt`)

  // Op 1 commits in SQLite and marks staged result committed before Op 2 executes its rename.
  db.settleWork({ workId, outcome: 'done', force: true, summary: text1.slice(0, 120), resultRef: ref1 })
  rt.commitStagedResultFile(workId, ref1, text1)

  const ref2 = await op2Promise
  assert.equal(ref2, undefined, 'queued Op 2 staged write must abort once Op 1 has committed')

  const diskPath = join(home, 'handoff-results', ref1)
  assert.equal(readFileSync(diskPath, 'utf8'), text1, 'queued Op 2 must NOT overwrite committed result file on disk')
  assert.equal(rt.readResultFile(ref1), text1, 'readResultFile must return Op 1 committed text')
  // Verify disk-only read via resultText() on a fresh handoffs instance (empty in-memory whole cache).
  const rtCold = {
    home,
    coordDb: db,
    state: rt.state,
    botOf: rt.botOf,
    chatOf: rt.chatOf,
    readOnly: () => undefined,
    warn: () => {},
    load: async () => {},
    save: async () => {},
  }
  installHandoffs(rtCold)
  const coldAnswer = rtCold.answerText(parent.workId ?? 'parent-case-a', 'done', 'Chief', { consume: false })
  assert.ok(coldAnswer.includes(text1), 'cold resultText() disk read must return Op 1 text1')
  assert.ok(!coldAnswer.includes(text2), 'cold resultText() disk read must NOT return Op 2 text2')
})

test('R4 P1 #1 Case B: competing staged write before Op 1 SQLite commit is repaired so disk and resultText match SQLite winner', async (t) => {
  const { rt, home, agentsMap } = makeAdapterHost(t, 'staged-case-b-republish-winner')
  const { parentTask, childWork } = seedNestedDelegation(rt, { parentId: 'w-caseb-parent', childId: 'w-caseb-child' })
  await rt.kickScheduler({ workId: childWork.workId })
  const workId = childWork.workId
  const dispatchedInfo = agentsMap.get('sess-worker').calls.at(-1)[1].source

  // Long enough (> MESSAGE_INLINE_MAX = 20000) so notifyTurnLifecycle runs Promise.all([attachLong, keepResultAsync]).
  const text1 = `WINNER-PRIMARY-${'W'.repeat(21_000)}-END1`
  const text2 = `COMPETING-STAGED-${'C'.repeat(22_500)}-END2`

  const attachEntered = Promise.withResolvers()
  const attachGate = Promise.withResolvers()
  rt.attachLong = async (text) => {
    attachEntered.resolve()
    await attachGate.promise
    return { text: `${text.slice(0, 80)}…`, files: [{ attachmentId: 'att-case-b' }], length: text.length }
  }

  const keep1Done = Promise.withResolvers()
  const origKeepAsync = rt.keepResultAsync
  let interceptedFirst = false
  rt.keepResultAsync = async (id, text, opts) => {
    const ref = await origKeepAsync(id, text, opts)
    if (id === workId && !interceptedFirst) {
      interceptedFirst = true
      keep1Done.resolve(ref)
    }
    return ref
  }

  // Op 1 (primary turn settlement) starts Promise.all([attachLong, keepResultAsync(workId, text1, { stage: true })]).
  rt.notifyTurnLifecycle({
    type: 'turn/ended',
    sessionId: 'sess-worker',
    turn: 1,
    reasonKind: 'completed',
    text: text1,
    toolCount: 0,
    toolNames: [],
    workToolCount: 0,
    uiToolCount: 0,
    info: dispatchedInfo,
    isUserTurn: false,
    hadUserMessage: false,
  })

  await attachEntered.promise
  const ref1 = await keep1Done.promise
  assert.equal(ref1, `${workId}.txt`)

  // While Op 1 is still paused before its SQLite commit, competing Op 2 overwrites <workId>.txt with text2!
  const ref2 = await origKeepAsync(workId, text2, { stage: true })
  assert.equal(ref2, `${workId}.txt`)
  assert.equal(readFileSync(join(home, 'handoff-results', ref1), 'utf8'), text2, 'precondition: Op 2 overwrote disk before Op 1 SQLite commit')

  // Unblock Op 1: Op 1 wins SQLite commit with text1's summary/length and MUST ensure disk matches text1.
  attachGate.resolve()
  await waitUntil(() => rt.coordDb.getWork(workId)?.status === 'done' && !rt.isPendingAttachWork(workId))

  const settledWork = rt.coordDb.getWork(workId)
  assert.equal(settledWork.status, 'done')
  assert.equal(settledWork.resultRef, `${workId}.txt`)
  assert.equal(settledWork.apiMeta?.resultLength, text1.length)

  const diskContent = readFileSync(join(home, 'handoff-results', settledWork.resultRef), 'utf8')
  assert.equal(diskContent, text1, 'disk bytes must match SQLite winner text1, NOT competing staged text2')
  assert.equal(rt.readResultFile(settledWork.resultRef), text1)

  // Disk-only read via resultText() on a fresh handoffs instance (empty in-memory whole cache)
  // proves fromDisk.length === resultLength and returns text1 whole.
  const rtCold = {
    home,
    coordDb: rt.coordDb,
    state: rt.state,
    botOf: rt.botOf,
    chatOf: rt.chatOf,
    readOnly: () => undefined,
    warn: () => {},
    load: async () => {},
    save: async () => {},
  }
  installHandoffs(rtCold)
  const coldAnswer = rtCold.answerText(parentTask.workId, 'done', 'Chief', { consume: false })
  assert.ok(coldAnswer.includes(text1), 'cold resultText() disk read must return SQLite winner text1')
  assert.ok(!coldAnswer.includes(text2), 'cold resultText() disk read must NOT return competing text2')

  // Cached answerText on parent must also include text1, not text2.
  const answer = rt.answerText(parentTask.workId, 'done', 'Chief', { consume: false })
  assert.ok(answer.includes(text1))
  assert.ok(!answer.includes(text2))

  // Losing Op 2 discards its staged ref after Op 1 committed; must NOT unlink the committed file.
  assert.equal(await rt.discardStagedResultFile(workId, ref2), false)
  assert.equal(readFileSync(join(home, 'handoff-results', settledWork.resultRef), 'utf8'), text1)
})
