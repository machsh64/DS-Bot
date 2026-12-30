import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import * as coordDbMod from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'

const { CoordinationError, install: installCoordDb, isSqliteBusyError, openCoordinationDb } = coordDbMod

function wrapRealSqlite(realDb, { onExec } = {}) {
  return new Proxy(realDb, {
    get(target, prop) {
      if (prop === 'exec') {
        return (sql) => {
          if (typeof onExec === 'function') {
            return onExec(sql, () => target.exec(sql))
          }
          return target.exec(sql)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function makeTempDir(t, prefix = 'dsb-coord-busy-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch { /* ignore temp cleanup failure */ }
  })
  return dir
}

// Spawns a real OS-thread SQLite connection holding either a RESERVED write lock
// (`BEGIN IMMEDIATE`) or a SHARED read lock (`BEGIN DEFERRED; SELECT ...`) for `holdMs`
// (or until `release()` is explicitly called), synchronized with the main thread via
// SharedArrayBuffer so tests never rely on fragile startup sleeps.
async function startLockHolder(t, { dbPath, mode, holdMs = 0 }) {
  const ctrl = new Int32Array(new SharedArrayBuffer(16))
  // ctrl[0]: 0=starting, 1=locked, 2=released, -1=error
  // ctrl[1]: 0=hold, 1=release-now
  const workerScript = `
    const { parentPort, workerData } = require('node:worker_threads')
    const { DatabaseSync } = require('node:sqlite')
    const { dbPath, mode, holdMs, ctrlBuf } = workerData
    const ctrl = new Int32Array(ctrlBuf)
    let db
    try {
      db = mode === 'read'
        ? new DatabaseSync(dbPath, { readOnly: true })
        : new DatabaseSync(dbPath)
      db.exec('PRAGMA busy_timeout = 5000;')
      if (mode === 'read') {
        db.exec('BEGIN DEFERRED;')
        db.prepare('SELECT COUNT(*) AS n FROM works').get()
      } else {
        db.exec('BEGIN IMMEDIATE;')
      }
      Atomics.store(ctrl, 0, 1)
      Atomics.notify(ctrl, 0)
      parentPort.postMessage({ type: 'locked' })
      if (holdMs > 0) {
        Atomics.wait(ctrl, 1, 0, holdMs)
      } else {
        while (Atomics.load(ctrl, 1) === 0) {
          Atomics.wait(ctrl, 1, 0, 100)
        }
      }
      if (mode === 'read') {
        db.exec('ROLLBACK;')
      } else {
        db.exec('COMMIT;')
      }
      db.close()
      Atomics.store(ctrl, 0, 2)
      Atomics.notify(ctrl, 0)
      parentPort.postMessage({ type: 'released' })
    } catch (error) {
      try { if (db && db.isTransaction) db.exec('ROLLBACK;') } catch {}
      try { db?.close() } catch {}
      Atomics.store(ctrl, 0, -1)
      Atomics.notify(ctrl, 0)
      parentPort.postMessage({ type: 'error', message: error?.message ?? String(error) })
    }
  `
  const worker = new Worker(workerScript, {
    eval: true,
    workerData: { dbPath, mode, holdMs, ctrlBuf: ctrl.buffer },
  })
  let settledReleased
  const released = new Promise((resolve) => { settledReleased = resolve })
  const locked = new Promise((resolve, reject) => {
    worker.on('message', (msg) => {
      if (msg?.type === 'locked') resolve()
      else if (msg?.type === 'released') settledReleased()
      else if (msg?.type === 'error') {
        settledReleased()
        reject(new Error(`lock holder worker failed: ${msg.message}`))
      }
    })
    worker.on('error', (err) => {
      settledReleased()
      reject(err)
    })
  })
  const triggerRelease = () => {
    Atomics.store(ctrl, 1, 1)
    Atomics.notify(ctrl, 1)
  }
  const release = async () => {
    triggerRelease()
    await released
    await worker.terminate().catch(() => {})
  }
  t.after(async () => {
    await release()
  })
  await locked
  return { triggerRelease, release, released }
}

function makeFakeAdapterEnv(t, coordDb, { schedulerRetryInitialMs = 30, schedulerRetryMaxMs = 80, schedulerReconcileIntervalMs = 0 } = {}) {
  const dir = makeTempDir(t, 'dsb-adapter-busy-')
  const followups = []
  const cleanups = []
  const warnings = []
  const agent = {
    id: 'sess-worker',
    status: 'idle',
    session: { id: 'sess-worker', snapshotEvents: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    capabilities: { zeroWakeNote: false },
    followup(msg, opts) { followups.push({ msg, opts }) },
    steer(msg, opts) { followups.push({ msg, opts }) },
    cancel() {},
  }
  const agentsMap = new Map([['sess-worker', agent]])
  const ctx = {
    sessionController: {
      capabilities: {},
      async resolveAgent(sessionId) {
        const found = agentsMap.get(sessionId)
        return found ? { agent: found } : { error: { code: 'session/not-found', message: `missing ${sessionId}` } }
      },
    },
    sessions: { async flush() {} },
    on() { return () => {} },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') {
        return { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] }
      }
      return undefined
    },
  }
  const rt = {
    ctx,
    home: dir,
    coordDb,
    existingCoordDb: () => coordDb,
    readOnly: () => undefined,
    schedulerRetryInitialMs,
    schedulerRetryMaxMs,
    schedulerReconcileIntervalMs,
    resolveAgent: async (sessionId) => agentsMap.get(sessionId),
    chatOf: () => 'sess-worker',
    botOf: () => ({ id: 'bot-worker', name: 'Worker', sessionId: 'sess-worker' }),
    warn: (...args) => warnings.push(args.map(a => String(a)).join(' ')),
  }
  installAdapter(rt)
  t.after(() => {
    while (cleanups.length > 0) cleanups.pop()()
  })
  return { rt, agent, followups, warnings }
}

test('isSqliteBusyError classifies SQLITE_BUSY / SQLITE_LOCKED accurately without catching corrupt, disk, constraint, or lease-loss errors', () => {
  // True positives: primary and extended SQLITE_BUSY (5) / SQLITE_LOCKED (6)
  assert.equal(isSqliteBusyError(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })), true)
  assert.equal(isSqliteBusyError(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 261 })), true) // SQLITE_BUSY_RECOVERY
  assert.equal(isSqliteBusyError(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 517 })), true) // SQLITE_BUSY_SNAPSHOT
  assert.equal(isSqliteBusyError(Object.assign(new Error('database table is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 6 })), true)
  assert.equal(isSqliteBusyError(Object.assign(new Error('database table is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 262 })), true) // SQLITE_LOCKED_SHAREDCACHE
  assert.equal(isSqliteBusyError(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' })), true)
  assert.equal(isSqliteBusyError(Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' })), true)
  assert.equal(isSqliteBusyError(Object.assign(new Error('locked'), { code: 'SQLITE_LOCKED' })), true)
  assert.equal(
    isSqliteBusyError(new CoordinationError('coordination/open_failed', 'open failed', {
      cause: Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }),
    })),
    true,
  )

  // True negatives: non-lock SQLite errors, corrupt recovery failures, disk I/O, write lease loss
  assert.equal(isSqliteBusyError(Object.assign(new Error('database disk image is malformed'), { code: 'ERR_SQLITE_ERROR', errcode: 11 })), false)
  assert.equal(isSqliteBusyError(Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 10 })), false)
  assert.equal(isSqliteBusyError(Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 })), false)
  assert.equal(isSqliteBusyError(Object.assign(new Error('UNIQUE constraint failed'), { code: 'ERR_SQLITE_ERROR', errcode: 19 })), false)
  assert.equal(isSqliteBusyError(Object.assign(new Error('attempt to write a readonly database'), { code: 'ERR_SQLITE_ERROR', errcode: 8 })), false)
  assert.equal(
    isSqliteBusyError(new CoordinationError('coordination/corrupt_backup_failed', 'backup failed', {
      cause: Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }),
    })),
    false,
  )
  assert.equal(isSqliteBusyError(Object.assign(new Error('write lease lost'), { code: 'ELOCKLOST' })), false)
  assert.equal(isSqliteBusyError(Object.assign(new Error('readonly'), { code: 'coordination/readonly' })), false)
  assert.equal(isSqliteBusyError(Object.assign(new Error('disk error'), { code: 'EIO' })), false)
  assert.equal(isSqliteBusyError(new Error('database is locked')), false)
  assert.equal(isSqliteBusyError(null), false)
  assert.equal(isSqliteBusyError(undefined), false)
})

test('real dual-connection write lock contention on BEGIN IMMEDIATE recovers via bounded backoff retry', async (t) => {
  const dir = makeTempDir(t, 'dsb-busy-begin-')
  const dbPath = join(dir, 'coordination.sqlite')
  const retries = []
  let holder
  const db = openCoordinationDb({
    path: dbPath,
    journalMode: 'DELETE',
    busyTimeoutMs: 15,
    busyRetries: 5,
    busyRetryBaseMs: 20,
    busyRetryBudgetMs: 1000,
    onBusyRetry(ev) {
      retries.push(ev)
      // Deterministic handshake: hold the external lock until attempt 1 has actually
      // hit SQLITE_BUSY and entered the backoff retry path, then release immediately.
      if (ev.attempt === 1) holder?.triggerRelease()
    },
  })
  t.after(() => db.close())

  const { work: created } = db.createWork({
    workId: 'w-busy-begin',
    botId: 'bot-worker',
    kind: 'task',
    logicalAddress: 'task:w-busy-begin',
    sessionId: 'sess-worker',
    title: 'Busy BEGIN test',
  })
  db.receiveMessage({
    workId: created.workId,
    kind: 'request',
    dedupKey: 'req-busy-begin',
    senderAddress: 'user',
    bodyPreview: 'run task',
    payload: { text: 'run task' },
    wake: true,
  })

  // Hold indefinitely (`holdMs: 0`) so CI scheduling jitter can never let the lock expire
  // before `claimReady` hits SQLITE_BUSY on `BEGIN IMMEDIATE`.
  holder = await startLockHolder(t, { dbPath, mode: 'write', holdMs: 0 })
  const claimed = db.claimReady({ workId: created.workId, owner: 'test-runner' })
  await holder.released

  assert.ok(retries.length >= 1, 'must deterministically exercise at least one BEGIN IMMEDIATE busy retry')
  assert.equal(retries[0].label, 'BEGIN IMMEDIATE')
  assert.equal((retries[0].error?.errcode ?? 0) & 0xff, 5)
  assert.ok(claimed, 'claimReady must succeed after transient write lock clears')
  assert.equal(claimed.work.workId, created.workId)
  assert.equal(claimed.work.status, 'running')
})

test('real dual-connection reader lock under DELETE journal mode retries COMMIT on SQLITE_BUSY without re-executing transaction body', async (t) => {
  const dir = makeTempDir(t, 'dsb-busy-commit-')
  const dbPath = join(dir, 'coordination.sqlite')
  const retries = []
  let holder
  const db = openCoordinationDb({
    path: dbPath,
    journalMode: 'DELETE',
    busyTimeoutMs: 15,
    busyRetries: 5,
    busyRetryBaseMs: 20,
    busyRetryBudgetMs: 1000,
    onBusyRetry(ev) {
      retries.push(ev)
      if (ev.attempt === 1) holder?.triggerRelease()
    },
  })
  t.after(() => db.close())

  // Seed initial row so the readonly worker holds a real SHARED lock on the DB pages.
  db.createWork({
    workId: 'w-seed',
    botId: 'bot-worker',
    kind: 'task',
    logicalAddress: 'task:w-seed',
    sessionId: 'sess-worker',
    title: 'Seed work',
  })

  // Under DELETE journal mode, BEGIN IMMEDIATE acquires RESERVED (compatible with SHARED),
  // fn() runs once, and COMMIT hits SQLITE_BUSY upgrading RESERVED -> EXCLUSIVE until
  // onBusyRetry deterministically releases the concurrent reader's SHARED lock.
  holder = await startLockHolder(t, { dbPath, mode: 'read', holdMs: 0 })
  let bodyExecutions = 0
  const result = db.transaction(() => {
    bodyExecutions += 1
    return db.createWork({
      workId: 'w-commit-retry',
      botId: 'bot-worker',
      kind: 'task',
      logicalAddress: 'task:w-commit-retry',
      sessionId: 'sess-worker',
      title: 'Committed after SHARED lock released',
    })
  })
  await holder.released

  assert.ok(retries.length >= 1, 'must deterministically exercise at least one COMMIT busy retry')
  assert.equal(retries[0].label, 'COMMIT')
  assert.equal((retries[0].error?.errcode ?? 0) & 0xff, 5)
  assert.equal(bodyExecutions, 1, 'transaction body must execute strictly once when COMMIT retries on SQLITE_BUSY')
  assert.equal(result.work.workId, 'w-commit-retry')
  assert.equal(db.getWork('w-commit-retry')?.title, 'Committed after SHARED lock released')
})

test('non-lock errors (SQLITE_CONSTRAINT, ELOCKLOST writeFence, domain throw) are never retried by transaction()', (t) => {
  const dir = makeTempDir(t, 'dsb-busy-nonlock-')
  const dbPath = join(dir, 'coordination.sqlite')
  let leaseLost = false
  const db = openCoordinationDb({
    path: dbPath,
    journalMode: 'DELETE',
    busyTimeoutMs: 20,
    busyRetries: 5,
    busyRetryBaseMs: 50,
    writeFence: () => {
      if (leaseLost) throw Object.assign(new Error('write lease lost'), { code: 'ELOCKLOST' })
    },
  })
  t.after(() => db.close())

  db.createWork({
    workId: 'w-dup',
    botId: 'bot-worker',
    kind: 'task',
    logicalAddress: 'task:w-dup',
    sessionId: 'sess-worker',
    title: 'Original',
  })

  // 1. Real SQLite constraint failure (ERR_SQLITE_ERROR errcode 19) inside transaction -> 0 retries, immediate throw.
  let realConstraintErr
  const rawProbe = new DatabaseSync(dbPath)
  try {
    rawProbe.prepare(
      "INSERT INTO works (work_id, bot_id, kind, logical_address, status, priority, revision, root_work_id, created_at, updated_at) VALUES ('w-dup', 'bot-worker', 'task', 'task:w-dup', 'idle', 'background', 1, 'w-dup', 1, 1)",
    ).run()
  } catch (err) {
    realConstraintErr = err
  } finally {
    rawProbe.close()
  }
  assert.equal(realConstraintErr?.code, 'ERR_SQLITE_ERROR')
  assert.equal((realConstraintErr?.errcode ?? 0) & 0xff, 19, 'must capture real SQLITE_CONSTRAINT error')
  assert.equal(isSqliteBusyError(realConstraintErr), false)

  let constraintAttempts = 0
  const t0 = performance.now()
  assert.throws(
    () => {
      db.transaction(() => {
        constraintAttempts += 1
        throw realConstraintErr
      })
    },
    err => err === realConstraintErr,
  )
  assert.equal(constraintAttempts, 1, 'constraint error must not retry transaction body')
  assert.ok(performance.now() - t0 < 200, 'non-lock error must fail immediately without retry backoff')

  // 2. Write fence loss (ELOCKLOST) -> 0 retries, immediate throw.
  leaseLost = true
  let fenceBodyRuns = 0
  const t1 = performance.now()
  assert.throws(
    () => db.transaction(() => { fenceBodyRuns += 1 }),
    err => err?.code === 'ELOCKLOST',
  )
  assert.equal(fenceBodyRuns, 0)
  assert.ok(performance.now() - t1 < 100, 'write lease loss must fail immediately without retry backoff')
})

test('sustained SQLITE_BUSY past sync budget does not crash host via void kickScheduler/reconcileScheduler, logs warning, and recovers automatically via scheduler backoff', async (t) => {
  const dir = makeTempDir(t, 'dsb-busy-sustained-')
  const dbPath = join(dir, 'coordination.sqlite')
  const dbWarnings = []
  const db = openCoordinationDb({
    path: dbPath,
    journalMode: 'DELETE',
    busyTimeoutMs: 15,
    busyRetries: 2,
    busyRetryBaseMs: 10,
    busyRetryBudgetMs: 70,
    onWarn: (...args) => dbWarnings.push(args.map(a => String(a)).join(' ')),
  })
  t.after(() => db.close())

  const { work: created } = db.createWork({
    workId: 'w-sustained-busy',
    botId: 'bot-worker',
    kind: 'task',
    logicalAddress: 'task:w-sustained-busy',
    sessionId: 'sess-worker',
    title: 'Recover after sustained lock',
  })
  db.receiveMessage({
    workId: created.workId,
    kind: 'request',
    dedupKey: 'req-sustained-busy',
    senderAddress: 'user',
    bodyPreview: 'execute after lock clears',
    payload: { text: 'execute after lock clears' },
    wake: true,
  })

  const { rt, followups, warnings } = makeFakeAdapterEnv(t, db, {
    schedulerRetryInitialMs: 40,
    schedulerRetryMaxMs: 80,
    schedulerReconcileIntervalMs: 0,
  })

  const unhandledRejections = []
  const onUnhandled = (reason) => unhandledRejections.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  // Hold the write lock manually well beyond syncBusyBudgetMs (70ms) so BOTH
  // reconcileRuntimeInvariants and claimReady fail with real ERR_SQLITE_ERROR (code 5).
  const holder = await startLockHolder(t, { dbPath, mode: 'write', holdMs: 0 })

  // Exact Issue #4574 crash trigger: reconcile hits SQLITE_BUSY and fire-and-forget
  // `void rt.kickScheduler()` hits claimReady -> SQLITE_BUSY without an attached `.catch()`.
  const reconcileRes = rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: true })
  assert.equal(reconcileRes.busy, true, 'reconcileScheduler must report busy state when SQLITE_BUSY occurs')

  void rt.kickScheduler()
  await delay(130)

  assert.equal(unhandledRejections.length, 0, 'transient SQLITE_BUSY must never escape as an unhandledRejection')
  assert.ok(
    warnings.some(msg => /database is locked/i.test(msg)),
    `adapter must log visible database-is-locked warning (got: ${JSON.stringify(warnings)})`,
  )
  assert.ok(
    dbWarnings.some(msg => /lock contention/i.test(msg)),
    `coordination-db must log lock contention when sync retries exhaust (got: ${JSON.stringify(dbWarnings)})`,
  )
  assert.equal(followups.length, 0, 'work must not have dispatched while lock was held')

  // Release the external lock and verify the scheduler backoff timer automatically
  // claims and dispatches the durable ready work with zero manual intervention.
  await holder.release()
  const deadline = Date.now() + 2000
  while (followups.length === 0 && Date.now() < deadline) {
    await delay(25)
  }

  assert.equal(unhandledRejections.length, 0, 'recovery path must not emit unhandledRejections')
  assert.equal(followups.length, 1, 'work must automatically claim and dispatch once SQLITE_BUSY clears')
  assert.equal(db.getWork(created.workId)?.status, 'running')
})

test('non-lock fatal SQLite errors (SQLITE_CORRUPT / SQLITE_FULL) still propagate to explicit kickScheduler callers while periodic reconcile logs without killing the timer', async (t) => {
  const corruptError = Object.assign(new Error('database disk image is malformed'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 11,
  })
  let reconcileCalls = 0
  const fakeDb = {
    readonly: false,
    isClosed: () => false,
    claimReady() { throw corruptError },
    listWorks: () => [],
    peekReady: () => [],
    reconcileRuntimeInvariants() {
      reconcileCalls += 1
      throw corruptError
    },
  }
  const { rt, warnings } = makeFakeAdapterEnv(t, fakeDb, {
    schedulerRetryInitialMs: 40,
    schedulerRetryMaxMs: 80,
    schedulerReconcileIntervalMs: 50,
  })

  // Explicit awaiter MUST receive the non-lock fatal SQLite error (never swallowed as busy).
  await assert.rejects(
    () => rt.kickScheduler(),
    err => err === corruptError && err.errcode === 11,
  )
  assert.ok(
    warnings.some(msg => /malformed/i.test(msg)),
    `non-lock fatal error must still be logged visibly (got: ${JSON.stringify(warnings)})`,
  )

  // Periodic reconcile timer keeps running across non-lock errors instead of crashing or dying.
  const deadline = Date.now() + 1000
  while (reconcileCalls < 2 && Date.now() < deadline) {
    await delay(25)
  }
  assert.ok(reconcileCalls >= 2, `periodic reconcile timer must stay alive after errors (got ${reconcileCalls} calls)`)
})

test('P1-1: adapter detects SQLITE_BUSY exposed via null openHandle + rt.coordDbError() and recovers scheduler, reconciler, direct continuations, and transient retries', async (t) => {
  const dir = makeTempDir(t, 'dsb-busy-open-null-')
  const dbPath = join(dir, 'coordination.sqlite')
  const realDb = openCoordinationDb({ path: dbPath, journalMode: 'DELETE' })
  t.after(() => realDb.close())

  // 1. Ready work for kickScheduler / reconcileScheduler
  const { work: readyWork } = realDb.createWork({
    workId: 'w-open-ready',
    botId: 'bot-worker',
    kind: 'task',
    logicalAddress: 'task:w-open-ready',
    sessionId: 'sess-worker',
    title: 'Recover after null busy open',
  })
  realDb.receiveMessage({
    workId: readyWork.workId,
    kind: 'request',
    dedupKey: 'req-open-ready',
    senderAddress: 'user',
    bodyPreview: 'run after open recovers',
    payload: { text: 'run after open recovers' },
    wake: true,
  })

  // 2. Durable direct continuation for scanPendingDirectContinuations
  const { work: contWork } = realDb.createWork({
    workId: 'w-open-cont',
    botId: 'bot-cont',
    kind: 'task',
    logicalAddress: 'task:w-open-cont',
    sessionId: 'sess-cont',
    title: 'Direct continuation after busy open',
  })
  realDb.updateWorkMeta(contWork.workId, meta => ({
    ...meta,
    pendingDirectContinuations: [{
      idempotencyKey: 'cont-open-1',
      continuationToken: 'tok-open-1',
      sessionId: 'sess-cont',
      workId: contWork.workId,
      content: 'continue after busy open',
      source: { kind: 'reply', coordDirectContinuation: true, coordWorkId: contWork.workId, idempotencyKey: 'cont-open-1', coordContinuationToken: 'tok-open-1' },
      state: 'pending',
      createdAt: Date.now(),
    }],
  }))

  // 3. Paused work waiting for transient_failure_retry timer
  const { work: pausedWork } = realDb.createWork({
    workId: 'w-open-transient',
    botId: 'bot-transient',
    kind: 'task',
    logicalAddress: 'task:w-open-transient',
    sessionId: 'sess-transient',
    title: 'Transient retry across busy open',
  })
  realDb.pauseWork(pausedWork.workId, {
    status: 'paused',
    reason: 'transient_failure_retry',
    detail: { retryId: 'retry-open-1', retryAt: Date.now() + 35 },
  })

  const busyOpenErr = Object.assign(new Error('database is locked'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: 5,
  })
  let openBlocked = false
  let leaseHeld = true
  const followups = []
  const cleanups = []
  const warnings = []
  const makeAgent = (id) => ({
    id,
    status: 'idle',
    session: { id, snapshotEvents: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    capabilities: { zeroWakeNote: false },
    followup(msg, opts) { followups.push({ sessionId: id, msg, opts }) },
    steer(msg, opts) { followups.push({ sessionId: id, msg, opts }) },
    cancel() {},
  })
  const agentsMap = new Map([
    ['sess-worker', makeAgent('sess-worker')],
    ['sess-cont', makeAgent('sess-cont')],
    ['sess-transient', makeAgent('sess-transient')],
  ])
  const ctx = {
    sessionController: {
      capabilities: {},
      async resolveAgent(sessionId) {
        const found = agentsMap.get(sessionId)
        return found ? { agent: found } : { error: { code: 'session/not-found', message: `missing ${sessionId}` } }
      },
    },
    sessions: { async flush() {} },
    on() { return () => {} },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') {
        return { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] }
      }
      return undefined
    },
  }
  const rt = {
    ctx,
    home: dir,
    get coordDb() { return openBlocked ? null : realDb },
    existingCoordDb: () => (openBlocked ? null : realDb),
    coordDbError: () => (openBlocked ? busyOpenErr : null),
    readOnly: () => undefined,
    teamWriteLease: () => (leaseHeld ? { epoch: 1, serial: 1, access: 'write' } : undefined),
    assertTeamWriteLease: () => {
      if (!leaseHeld) throw Object.assign(new Error('write lease lost'), { code: 'ELOCKLOST' })
    },
    schedulerRetryInitialMs: 30,
    schedulerRetryMaxMs: 60,
    schedulerReconcileIntervalMs: 0,
    resolveAgent: async (sessionId) => agentsMap.get(sessionId),
    chatOf: botId => (botId === 'bot-cont' ? 'sess-cont' : botId === 'bot-transient' ? 'sess-transient' : 'sess-worker'),
    botOf: botId => ({
      id: botId,
      name: botId,
      sessionId: botId === 'bot-cont' ? 'sess-cont' : botId === 'bot-transient' ? 'sess-transient' : 'sess-worker',
    }),
    warn: (...args) => warnings.push(args.map(a => String(a)).join(' ')),
  }
  installAdapter(rt)
  t.after(() => {
    while (cleanups.length > 0) cleanups.pop()()
  })

  // Allow initial restoreTransientRetries microtask to arm the transient retry timer
  // for `w-open-transient`, then block DB opens (matching openHandle() returning null + lastError).
  // Not a timer: on a slow disk the 35 ms retry is already due and would run before the block.
  await new Promise(resolve => setImmediate(resolve))
  openBlocked = true

  // Lease-lost host must NOT treat readonly busy open as a writable scheduler busy retry.
  leaseHeld = false
  const noLeaseRes = rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: true })
  assert.equal(noLeaseRes.busy, undefined, 'host without write lease must not enter busy retry mode')
  leaseHeld = true

  // Reconcile, kickScheduler (both silent & throwOnError), and scanPendingDirectContinuations
  // must all surface busy-open state and arm backoff timers instead of silently bailing out.
  const recRes = rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: true })
  assert.equal(recRes.busy, true, 'reconcileScheduler must report busy: true when existingCoordDb() returns null with SQLITE_BUSY coordDbError')

  await assert.rejects(
    () => rt.kickScheduler({ throwOnError: true }),
    err => err === busyOpenErr,
    'kickScheduler({ throwOnError: true }) must reject with coordDbError when openHandle returns null on SQLITE_BUSY',
  )
  await rt.kickScheduler()
  await rt.scanPendingDirectContinuations()

  // Let the transient retry timer fire at least once while openBlocked === true so it hits
  // coordDbBusyOpenError and re-arms itself instead of being dropped.
  await delay(60)
  assert.equal(followups.length, 0, 'nothing should dispatch while coordDb open is blocked')
  assert.equal(realDb.getWork(pausedWork.workId)?.status, 'paused')
  assert.ok(warnings.some(msg => /database is locked/i.test(msg)))

  // Unblock DB opens WITHOUT calling kickScheduler / scanPendingDirectContinuations again:
  // all three paths (ready work, direct continuation, transient retry) must self-recover via backoff timers.
  openBlocked = false
  const deadline = Date.now() + 2500
  while (Date.now() < deadline) {
    const readyDone = followups.some(f => f.sessionId === 'sess-worker')
    const contDone = followups.some(f => f.sessionId === 'sess-cont')
    const transientResumed = realDb.getWork(pausedWork.workId)?.status !== 'paused'
    if (readyDone && contDone && transientResumed) break
    await delay(25)
  }

  assert.ok(followups.some(f => f.sessionId === 'sess-worker'), 'scheduler backoff must auto-dispatch ready work after busy open clears')
  assert.ok(followups.some(f => f.sessionId === 'sess-cont'), 'pending continuation backoff must auto-pump after busy open clears')
  assert.notEqual(realDb.getWork(pausedWork.workId)?.status, 'paused', 'transient retry timer must re-arm across busy open and resume work')
})

test('P1-1: claimAndDispatch detects mid-pump null rt.coordDb with SQLITE_BUSY coordDbError and recovers via retry timer', async (t) => {
  const dir = makeTempDir(t, 'dsb-busy-midpump-')
  const dbPath = join(dir, 'coordination.sqlite')
  const realDb = openCoordinationDb({ path: dbPath, journalMode: 'DELETE' })
  t.after(() => realDb.close())

  const { work } = realDb.createWork({
    workId: 'w-midpump',
    botId: 'bot-worker',
    kind: 'task',
    logicalAddress: 'task:w-midpump',
    sessionId: 'sess-worker',
    title: 'Mid-pump null busy recovery',
  })
  realDb.receiveMessage({
    workId: work.workId,
    kind: 'request',
    dedupKey: 'req-midpump',
    senderAddress: 'user',
    bodyPreview: 'run midpump',
    payload: { text: 'run midpump' },
    wake: true,
  })

  const busyErr = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
  let midPumpNull = true
  const { rt, followups, warnings } = makeFakeAdapterEnv(t, realDb, {
    schedulerRetryInitialMs: 30,
    schedulerRetryMaxMs: 60,
    schedulerReconcileIntervalMs: 0,
  })
  // Entry `existingCoordDb()` succeeds so kickScheduler enters `pumping`, then `rt.coordDb`
  // inside `claimAndDispatch` returns `null` with `coordDbError()` exposing SQLITE_BUSY.
  Object.defineProperty(rt, 'coordDb', {
    configurable: true,
    get() { return midPumpNull ? null : realDb },
  })
  rt.coordDbError = () => (midPumpNull ? busyErr : null)

  await rt.kickScheduler()
  assert.equal(followups.length, 0)
  assert.ok(warnings.some(msg => /claiming or dispatching coordination work.*database is locked/i.test(msg)))

  // Release the simulated mid-pump open failure; retry timer must automatically claim & dispatch.
  midPumpNull = false
  const deadline = Date.now() + 2000
  while (followups.length === 0 && Date.now() < deadline) {
    await delay(25)
  }
  assert.equal(followups.length, 1, 'mid-pump null busy open must schedule backoff and auto-dispatch once cleared')
})

test('P1-2: retryHeldAdoptions and collectBusySessions guard pruneStaleActiveClaim against SQLITE_BUSY without crashing microtask and recover held adoption', async (t) => {
  const dir = makeTempDir(t, 'dsb-busy-held-adoption-')
  const dbPath = join(dir, 'coordination.sqlite')
  const realDb = openCoordinationDb({ path: dbPath, journalMode: 'DELETE' })
  t.after(() => realDb.close())

  // Seed two running works on the same session: `w-occ` occupies the active claim,
  // `w-held` is held in `heldAdoptions` waiting for `sess-worker` to clear.
  const { work: wOcc } = realDb.createWork({
    workId: 'w-occ',
    botId: 'bot-worker',
    kind: 'task',
    logicalAddress: 'task:w-occ',
    sessionId: 'sess-worker',
    title: 'Occupying work',
  })
  realDb.receiveMessage({
    workId: wOcc.workId,
    kind: 'request',
    dedupKey: 'req-occ',
    senderAddress: 'user',
    bodyPreview: 'occ',
    payload: { text: 'occ' },
    wake: true,
  })
  const occClaim = realDb.claimReady({ workId: wOcc.workId, owner: 'test' })
  realDb.beginDeliveryAttempt({
    workId: wOcc.workId,
    claimToken: occClaim.work.claimToken,
    deliveryKey: 'del-occ-1',
    throughSeq: 1,
  })
  const occRunning = realDb.getWork(wOcc.workId)

  const { work: wHeld } = realDb.createWork({
    workId: 'w-held',
    botId: 'bot-worker',
    kind: 'task',
    logicalAddress: 'task:w-held',
    sessionId: 'sess-worker',
    title: 'Held adoption work',
  })
  realDb.receiveMessage({
    workId: wHeld.workId,
    kind: 'request',
    dedupKey: 'req-held',
    senderAddress: 'user',
    bodyPreview: 'held',
    payload: { text: 'held' },
    wake: true,
  })
  const heldClaim = realDb.claimReady({ workId: wHeld.workId, owner: 'test' })
  realDb.beginDeliveryAttempt({
    workId: wHeld.workId,
    claimToken: heldClaim.work.claimToken,
    deliveryKey: 'del-held-1',
    throughSeq: 1,
  })
  const heldRunning = realDb.getWork(wHeld.workId)

  const busyErr = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
  let busyOnGetWork = false
  const dbProxy = new Proxy(realDb, {
    get(target, prop) {
      if (prop === 'getWork') {
        return (id) => {
          if (busyOnGetWork) throw busyErr
          return target.getWork(id)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  const { rt, warnings } = makeFakeAdapterEnv(t, dbProxy, {
    schedulerRetryInitialMs: 30,
    schedulerRetryMaxMs: 60,
    schedulerReconcileIntervalMs: 0,
  })

  // 1. Adopt `w-occ` onto `sess-worker` so `activeClaims.get('sess-worker')` is populated.
  const firstAdopt = await rt.adoptActiveDelivery(occRunning, 'sess-worker', { status: 'running', consumed: true })
  assert.equal(firstAdopt.adopted, true)
  assert.equal(rt.hasActiveWorkClaim(wOcc.workId), true)

  // 2. Adopt `w-held` on the same session -> session claim is occupied and enters `heldAdoptions`.
  const secondAdopt = await rt.adoptActiveDelivery(heldRunning, 'sess-worker', { status: 'running', consumed: true })
  assert.equal(secondAdopt.adopted, false)
  assert.equal(secondAdopt.held, true)

  const uncaught = []
  const onUncaughtMonitor = (err) => uncaught.push(err)
  process.on('uncaughtExceptionMonitor', onUncaughtMonitor)
  t.after(() => process.off('uncaughtExceptionMonitor', onUncaughtMonitor))

  // 3. Inject SQLITE_BUSY on `getWork` and trigger `reconcileScheduler`:
  //    - `collectBusySessions()` hits `pruneStaleActiveClaim` -> must NOT throw out of reconcileScheduler
  //    - `retryHeldAdoptions('sess-worker')` microtask hits `pruneStaleActiveClaim` -> must NOT crash
  //      with uncaughtException and MUST schedule `scheduleHeldAdoptionRetry`.
  busyOnGetWork = true
  const rec = rt.reconcileScheduler({ reason: 'periodic_reconcile', kick: false })
  assert.equal(rec.busyCount >= 1, true, 'collectBusySessions must conservatively keep session busy on SQLITE_BUSY')

  await delay(50)
  assert.equal(uncaught.length, 0, 'retryHeldAdoptions microtask must never leak uncaught SQLITE_BUSY')
  assert.ok(
    warnings.some(msg => /checking held adoption claim.*database is locked/i.test(msg)),
    `must log held adoption busy warning (got: ${JSON.stringify(warnings)})`,
  )

  // 4. Finish `w-occ` and clear SQLITE_BUSY WITHOUT triggering reconcile again:
  //    the scheduled held-adoption retry timer must prune stale `w-occ` and adopt `w-held`.
  realDb.settleWork({ workId: wOcc.workId, outcome: 'done', force: true })
  busyOnGetWork = false

  const deadline = Date.now() + 2000
  while (!rt.hasActiveWorkClaim(wHeld.workId) && Date.now() < deadline) {
    await delay(25)
  }
  assert.equal(uncaught.length, 0)
  assert.equal(rt.hasActiveWorkClaim(wHeld.workId), true, 'held adoption retry timer must automatically adopt w-held once lock clears')
})

test('P1-3: transaction ROLLBACK retries transient SQLITE_BUSY (including after ELOCKLOST), invalidates wedged handle on exhaustion, and install() reopens cleanly', async (t) => {
  // (a) Transient ROLLBACK SQLITE_BUSY retries and cleanly resets txDepth = 0
  {
    const dir = makeTempDir(t, 'dsb-rollback-retry-')
    const dbPath = join(dir, 'coordination.sqlite')
    const retries = []
    let realSqlite
    let failRollbackCount = 1
    const db = openCoordinationDb({
      path: dbPath,
      journalMode: 'DELETE',
      busyTimeoutMs: 15,
      busyRetries: 3,
      busyRetryBaseMs: 5,
      busyRetryBudgetMs: 500,
      onBusyRetry: ev => retries.push(ev),
      openDatabase: (p, opts) => {
        realSqlite = opts ? new DatabaseSync(p, opts) : new DatabaseSync(p)
        return wrapRealSqlite(realSqlite, {
          onExec(sql, run) {
            if (sql === 'ROLLBACK' && failRollbackCount > 0) {
              failRollbackCount -= 1
              throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
            }
            return run()
          },
        })
      },
    })
    t.after(() => db.close())

    const boom = new Error('domain failure inside tx')
    assert.throws(
      () => db.transaction(() => {
        db.createWork({
          workId: 'w-rb-retry-aborted',
          botId: 'bot-worker',
          kind: 'task',
          logicalAddress: 'task:w-rb-retry-aborted',
          sessionId: 'sess-worker',
          title: 'Should roll back',
        })
        throw boom
      }),
      err => err === boom,
    )

    assert.ok(retries.some(ev => ev.label === 'ROLLBACK'), 'ROLLBACK must retry transient SQLITE_BUSY')
    assert.equal(realSqlite.isTransaction, false, 'real SQLite connection must leave transaction after ROLLBACK retry')
    assert.equal(db.isClosed(), false, 'recovered handle must remain open')
    assert.equal(db.getWork('w-rb-retry-aborted'), undefined, 'aborted write must have rolled back')

    // Subsequent transaction succeeds cleanly (txDepth === 0)
    db.transaction(() => db.createWork({
      workId: 'w-rb-retry-after',
      botId: 'bot-worker',
      kind: 'task',
      logicalAddress: 'task:w-rb-retry-after',
      sessionId: 'sess-worker',
      title: 'After rollback recovery',
    }))
    assert.equal(db.getWork('w-rb-retry-after')?.title, 'After rollback recovery')
  }

  // (b) ELOCKLOST inside transaction still completes ROLLBACK across transient SQLITE_BUSY
  //     without failing on assertWriteFence()
  {
    const dir = makeTempDir(t, 'dsb-rollback-elocklost-')
    const dbPath = join(dir, 'coordination.sqlite')
    const retries = []
    let leaseLost = false
    let realSqlite
    let failRollbackCount = 1
    const db = openCoordinationDb({
      path: dbPath,
      journalMode: 'DELETE',
      busyTimeoutMs: 15,
      busyRetries: 3,
      busyRetryBaseMs: 5,
      busyRetryBudgetMs: 500,
      onBusyRetry: ev => retries.push(ev),
      writeFence: () => {
        if (leaseLost) throw Object.assign(new Error('write lease lost'), { code: 'ELOCKLOST' })
      },
      openDatabase: (p, opts) => {
        realSqlite = opts ? new DatabaseSync(p, opts) : new DatabaseSync(p)
        return wrapRealSqlite(realSqlite, {
          onExec(sql, run) {
            if (sql === 'ROLLBACK' && failRollbackCount > 0) {
              failRollbackCount -= 1
              throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
            }
            return run()
          },
        })
      },
    })
    t.after(() => db.close())

    assert.throws(
      () => db.transaction(() => {
        db.createWork({
          workId: 'w-elocklost',
          botId: 'bot-worker',
          kind: 'task',
          logicalAddress: 'task:w-elocklost',
          sessionId: 'sess-worker',
          title: 'Lost lease before commit',
        })
        leaseLost = true
      }),
      err => err?.code === 'ELOCKLOST',
    )

    assert.ok(retries.some(ev => ev.label === 'ROLLBACK'), 'ROLLBACK after ELOCKLOST must still retry transient SQLITE_BUSY')
    assert.equal(realSqlite.isTransaction, false, 'transaction must be rolled back even after ELOCKLOST')
    assert.equal(db.isClosed(), false)
  }

  // (c) Exhausted ROLLBACK SQLITE_BUSY leaves isTransaction === true -> invalidates & closes handle
  //     instead of resetting txDepth = 0 and corrupting future transactions.
  {
    const dir = makeTempDir(t, 'dsb-rollback-wedged-')
    const dbPath = join(dir, 'coordination.sqlite')
    const warnings = []
    let realSqlite
    let blockCommitAndRollback = false
    const db = openCoordinationDb({
      path: dbPath,
      journalMode: 'DELETE',
      busyTimeoutMs: 10,
      busyRetries: 2,
      busyRetryBaseMs: 5,
      busyRetryBudgetMs: 80,
      onWarn: (...args) => warnings.push(args.map(a => String(a)).join(' ')),
      openDatabase: (p, opts) => {
        realSqlite = opts ? new DatabaseSync(p, opts) : new DatabaseSync(p)
        return wrapRealSqlite(realSqlite, {
          onExec(sql, run) {
            if (blockCommitAndRollback && (sql === 'COMMIT' || sql === 'ROLLBACK')) {
              throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
            }
            return run()
          },
        })
      },
    })
    t.after(() => db.close())

    blockCommitAndRollback = true
    assert.throws(
      () => db.transaction(() => {
        db.createWork({
          workId: 'w-wedged',
          botId: 'bot-worker',
          kind: 'task',
          logicalAddress: 'task:w-wedged',
          sessionId: 'sess-worker',
          title: 'Must not commit',
        })
      }),
      err => isSqliteBusyError(err),
    )

    assert.equal(db.isClosed(), true, 'handle with unresolved ROLLBACK must immediately mark itself closed/invalidated')
    assert.ok(
      warnings.some(msg => /ROLLBACK failed.*closed handle/i.test(msg)),
      `must warn visibly when invalidating wedged handle (got: ${JSON.stringify(warnings)})`,
    )
    assert.throws(
      () => db.transaction(() => {}),
      err => err instanceof CoordinationError && err.code === 'coordination/closed',
      'subsequent writes on wedged handle must fail closed with coordination/closed, never SQLITE transaction corruption',
    )

    // Fresh handle (and installCoordDb auto-reopen) opens cleanly without uncommitted data
    const cleanups = []
    const rt = {
      home: dir,
      readOnly: () => undefined,
      warn: () => {},
      ctx: { effect(fn) { const c = fn(); if (typeof c === 'function') cleanups.push(c); return () => c?.() } },
    }
    installCoordDb(rt)
    t.after(() => { while (cleanups.length > 0) cleanups.pop()() })
    const h1 = rt.coordDb
    assert.ok(h1 && !h1.isClosed())
    assert.equal(h1.getWork('w-wedged'), undefined, 'uncommitted wedged write must not persist on reopened handle')
    h1.close()
    const h2 = rt.coordDb
    assert.ok(h2 && h2 !== h1 && !h2.isClosed(), 'install(rt) must transparently reopen a fresh handle once previous handle isClosed()')
    h2.createWork({
      workId: 'w-reopened-ok',
      botId: 'bot-worker',
      kind: 'task',
      logicalAddress: 'task:w-reopened-ok',
      sessionId: 'sess-worker',
      title: 'Reopened handle works',
    })
    assert.equal(h2.getWork('w-reopened-ok')?.title, 'Reopened handle works')
  }

  // (d) PRAGMA busy_timeout temporary cap during retry is restored to configured value in finally
  {
    const dir = makeTempDir(t, 'dsb-busy-timeout-restore-')
    const dbPath = join(dir, 'coordination.sqlite')
    const pragmaCalls = []
    let realSqlite
    let failCommitOnce = false
    const db = openCoordinationDb({
      path: dbPath,
      journalMode: 'DELETE',
      busyTimeoutMs: 60,
      busyRetries: 3,
      busyRetryBaseMs: 25,
      busyRetryBudgetMs: 70,
      openDatabase: (p, opts) => {
        realSqlite = opts ? new DatabaseSync(p, opts) : new DatabaseSync(p)
        return wrapRealSqlite(realSqlite, {
          onExec(sql, run) {
            if (typeof sql === 'string' && sql.startsWith('PRAGMA busy_timeout')) {
              pragmaCalls.push(sql)
            }
            if (sql === 'COMMIT' && failCommitOnce) {
              failCommitOnce = false
              throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
            }
            return run()
          },
        })
      },
    })
    t.after(() => db.close())

    pragmaCalls.length = 0
    failCommitOnce = true
    db.transaction(() => db.createWork({
      workId: 'w-pragma-restore',
      botId: 'bot-worker',
      kind: 'task',
      logicalAddress: 'task:w-pragma-restore',
      sessionId: 'sess-worker',
      title: 'Pragma restore test',
    }))

    assert.ok(
      pragmaCalls.some(sql => /^PRAGMA busy_timeout = (\d+)$/.test(sql) && Number(sql.match(/(\d+)/)[1]) < 60),
      `expected temporary lowered PRAGMA busy_timeout cap during retry (got: ${JSON.stringify(pragmaCalls)})`,
    )
    assert.equal(pragmaCalls.at(-1), 'PRAGMA busy_timeout = 60', 'finally must restore configured PRAGMA busy_timeout')
    assert.equal(realSqlite.prepare('PRAGMA busy_timeout').get()?.timeout, 60)
  }
})
