import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { SCHEMA_VERSION, openCoordinationDb } from '../src/host/coordination-db.js'
import { createApiAuth } from '../src/host/api/auth.js'
import { MAX_MEM_RUNS, createRunCoordinator } from '../src/host/api/runs.js'

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})

function tempDir(prefix = 'dsb-coord-perf-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function wrapSqlite(realDb, hooks = {}) {
  return new Proxy(realDb, {
    get(target, prop) {
      if (prop === 'exec' && typeof hooks.onExec === 'function') {
        return sql => hooks.onExec(sql, () => target.exec(sql))
      }
      if (prop === 'prepare' && typeof hooks.onPrepare === 'function') {
        return sql => hooks.onPrepare(sql, () => target.prepare(sql))
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const IS_SCOPED_NOTE_SQL = "(kind = 'note' AND json_type(payload_json, '$.targetSessionId') IS 'text' AND json_extract(payload_json, '$.targetSessionId') IS NOT '')"
const IS_UNSCOPED_ROW_SQL = "(kind <> 'note' OR json_type(payload_json, '$.targetSessionId') IS NOT 'text' OR json_extract(payload_json, '$.targetSessionId') IS '')"

test('Fix A: ackInbox & ackInboxWaking use idx_inbox_unread, touch only unread rows, and preserve idempotency index plans', (t) => {
  const dir = tempDir('dsb-perf-fix-a-')
  const dbPath = join(dir, 'coordination.sqlite')
  let realSqlite
  const db = openCoordinationDb({
    path: dbPath,
    openDatabase: (p, opts) => {
      realSqlite = opts ? new DatabaseSync(p, opts) : new DatabaseSync(p)
      return realSqlite
    },
  })
  t.after(() => db.close())

  const { work: fg } = db.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-a' })

  // Seed 500 already-read historical inbox rows + 4 unread rows (3 unscoped + 1 session-scoped note)
  const raw = new DatabaseSync(dbPath)
  t.after(() => raw.close())
  raw.exec('BEGIN IMMEDIATE')
  const insertHist = raw.prepare(`
    INSERT INTO inbox (
      work_id, seq, dedup_key, kind, sender_address, sender_bot_id,
      body_preview, payload_json, read_at, archived, dsh_idempotency_key, created_at
    ) VALUES (?, ?, ?, 'request', 'user:1', NULL, 'hist', '{"k":"v"}', ?, 0, ?, ?)
  `)
  for (let i = 1; i <= 500; i += 1) {
    insertHist.run(fg.workId, i, `hist-${i}`, 1_700_000_000_000 + i, `idem-hist-${i}`, 1_700_000_000_000 + i)
  }
  raw.exec('COMMIT')

  // Add unread rows via public API
  const u1 = db.receiveMessage({ workId: fg.workId, kind: 'request', bodyPreview: 'u1', dshIdempotencyKey: 'idem-live-1' }).message
  const u2 = db.receiveMessage({ workId: fg.workId, kind: 'result', bodyPreview: 'u2', dshIdempotencyKey: 'idem-live-1' }).message
  const scopedNote = db.receiveMessage({
    workId: fg.workId,
    kind: 'note',
    bodyPreview: 'scoped',
    payload: { targetSessionId: 'sess-other' },
    dshIdempotencyKey: 'idem-scoped-1',
  }).message
  const u3 = db.receiveMessage({ workId: fg.workId, kind: 'note', bodyPreview: 'unscoped note', payload: { text: 'ok' } }).message

  const explain = (sql, args = []) => raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(r => String(r.detail ?? '')).join(' | ')

  // 1. EXPLAIN QUERY PLAN for ackInbox & ackInboxWaking must use idx_inbox_unread
  const ackInboxSql = `UPDATE inbox SET read_at = COALESCE(read_at, ?) WHERE work_id = ? AND seq <= ? AND read_at IS NULL AND ${IS_UNSCOPED_ROW_SQL}`
  const ackWakingSql = "UPDATE inbox SET read_at = COALESCE(read_at, ?) WHERE work_id = ? AND seq <= ? AND read_at IS NULL AND kind <> 'note'"
  const ackInboxPlan = explain(ackInboxSql, [1, fg.workId, u3.seq])
  const ackWakingPlan = explain(ackWakingSql, [1, fg.workId, u3.seq])
  assert.match(ackInboxPlan, /idx_inbox_unread/i, `ackInbox must use idx_inbox_unread: ${ackInboxPlan}`)
  assert.match(ackWakingPlan, /idx_inbox_unread/i, `ackInboxWaking must use idx_inbox_unread: ${ackWakingPlan}`)

  // 2. EXPLAIN QUERY PLAN for idempotency queries must use idx_inbox_idempotency
  const countIdemSql = "SELECT COUNT(*) AS n FROM inbox WHERE work_id = ? AND dsh_idempotency_key = ? AND kind <> 'note'"
  const ackIdemSql = "UPDATE inbox SET read_at = COALESCE(read_at, ?) WHERE work_id = ? AND dsh_idempotency_key = ? AND read_at IS NULL AND kind <> 'note'"
  const countIdemSessSql = `SELECT COUNT(*) AS n FROM inbox WHERE work_id = ? AND dsh_idempotency_key = ? AND ${IS_SCOPED_NOTE_SQL} AND json_extract(payload_json, '$.targetSessionId') = ?`
  const ackIdemSessSql = `UPDATE inbox SET read_at = COALESCE(read_at, ?) WHERE work_id = ? AND dsh_idempotency_key = ? AND read_at IS NULL AND ${IS_SCOPED_NOTE_SQL} AND json_extract(payload_json, '$.targetSessionId') = ?`
  for (const [label, sql, args] of [
    ['countInboxByIdempotencyKey', countIdemSql, [fg.workId, 'idem-live-1']],
    ['ackInboxByIdempotencyKey', ackIdemSql, [1, fg.workId, 'idem-live-1']],
    ['countInboxByIdempotencyKeyForSession', countIdemSessSql, [fg.workId, 'idem-scoped-1', 'sess-other']],
    ['ackInboxByIdempotencyKeyForSession', ackIdemSessSql, [1, fg.workId, 'idem-scoped-1', 'sess-other']],
  ]) {
    const plan = explain(sql, args)
    assert.match(plan, /idx_inbox_idempotency/i, `${label} must use idx_inbox_idempotency: ${plan}`)
  }

  // 3. Verify changes === unreadCount on first ackInbox and changes === 0 on repeat
  const firstChanges = raw.prepare(ackWakingSql).run(1_800_000_000_000, fg.workId, u3.seq).changes
  assert.equal(firstChanges, 2, 'ackInboxWaking must touch only the 2 unread waking rows (not 500 historical rows)')
  const repeatWakingChanges = raw.prepare(ackWakingSql).run(1_800_000_000_001, fg.workId, u3.seq).changes
  assert.equal(repeatWakingChanges, 0, 'repeat ackInboxWaking must touch 0 rows')

  // Unscoped note (u3) is still unread; session-scoped note is excluded by IS_UNSCOPED_ROW_SQL
  const noteChanges = raw.prepare(ackInboxSql).run(1_800_000_000_002, fg.workId, u3.seq).changes
  assert.equal(noteChanges, 1, 'ackInbox must touch only the 1 remaining unread unscoped note')
  const repeatInboxChanges = raw.prepare(ackInboxSql).run(1_800_000_000_003, fg.workId, u3.seq).changes
  assert.equal(repeatInboxChanges, 0, 'repeat ackInbox must touch 0 rows')

  // Historical read_at preserved, scoped note still unread
  assert.equal(raw.prepare('SELECT read_at FROM inbox WHERE work_id = ? AND seq = 1').get(fg.workId).read_at, 1_700_000_000_001)
  assert.equal(raw.prepare('SELECT read_at FROM inbox WHERE work_id = ? AND seq = ?').get(fg.workId, scopedNote.seq).read_at, null)

  // Session-scoped idempotency ack touches exactly 1 row first time, 0 on repeat
  const scopedFirst = raw.prepare(ackIdemSessSql).run(1_800_000_000_004, fg.workId, 'idem-scoped-1', 'sess-other').changes
  assert.equal(scopedFirst, 1)
  const scopedRepeat = raw.prepare(ackIdemSessSql).run(1_800_000_000_005, fg.workId, 'idem-scoped-1', 'sess-other').changes
  assert.equal(scopedRepeat, 0)

  // Verify db.ackInbox via instrumented total_changes touches only unread rows + 1 works update
  const u4 = db.receiveMessage({ workId: fg.workId, kind: 'request', bodyPreview: 'u4' }).message
  const u5 = db.receiveMessage({ workId: fg.workId, kind: 'request', bodyPreview: 'u5' }).message
  const totalChanges = () => realSqlite.prepare('SELECT total_changes() AS n').get().n
  const beforeFirst = totalChanges()
  db.ackInbox(fg.workId, u5.seq)
  const deltaFirst = totalChanges() - beforeFirst
  assert.equal(deltaFirst, 3, 'db.ackInbox with 2 unread rows should modify exactly 2 inbox rows + 1 works row')
  const beforeRepeat = totalChanges()
  db.ackInbox(fg.workId, u5.seq)
  const deltaRepeat = totalChanges() - beforeRepeat
  assert.equal(deltaRepeat, 1, 'repeat db.ackInbox should modify 0 inbox rows + 1 works row')
  assert.equal(u1.seq, 501)
  assert.equal(u2.seq, 502)
  assert.equal(u4.seq, 505)
})

test('Fix A/D migration: idx_inbox_idempotency and idx_works_api_run upgrade existing v4 DBs idempotently', (t) => {
  const dir = tempDir('dsb-perf-mig-')
  const dbPath = join(dir, 'coordination.sqlite')
  const first = openCoordinationDb({ path: dbPath })
  first.close()

  const listNewIndexes = conn => conn.prepare(
    "SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN ('idx_inbox_idempotency', 'idx_works_api_run') ORDER BY name ASC",
  ).all().map(row => row.name)

  const rawDrop = new DatabaseSync(dbPath)
  try {
    assert.deepEqual(listNewIndexes(rawDrop), ['idx_inbox_idempotency', 'idx_works_api_run'])
    rawDrop.exec('DROP INDEX idx_inbox_idempotency; DROP INDEX idx_works_api_run;')
    assert.deepEqual(listNewIndexes(rawDrop), [])
  } finally {
    rawDrop.close()
  }

  // Keep a concurrent readonly handle open during additive index creation
  const ro = openCoordinationDb({ path: dbPath, readonly: true })
  t.after(() => ro.close())
  assert.equal(ro.schemaVersion(), SCHEMA_VERSION)

  const upgraded = openCoordinationDb({ path: dbPath })
  t.after(() => upgraded.close())
  assert.equal(upgraded.schemaVersion(), SCHEMA_VERSION)

  const rawCheck = new DatabaseSync(dbPath)
  t.after(() => rawCheck.close())
  assert.equal(rawCheck.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)
  assert.deepEqual(listNewIndexes(rawCheck), ['idx_inbox_idempotency', 'idx_works_api_run'])
})

test('Fix B: hot coordination-db operations cache prepared statements and do not re-prepare on repeated calls', (t) => {
  const dir = tempDir('dsb-perf-fix-b-')
  let prepareCount = 0
  let counting = false
  const db = openCoordinationDb({
    home: dir,
    openDatabase: (p, opts) => {
      const real = opts ? new DatabaseSync(p, opts) : new DatabaseSync(p)
      return wrapSqlite(real, {
        onPrepare(_sql, run) {
          if (counting) prepareCount += 1
          return run()
        },
      })
    },
  })
  t.after(() => db.close())

  const { work: fg } = db.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-fg' })
  const { work: task } = db.createWork({
    workId: 'w-cache-test',
    botId: 'botA',
    kind: 'task',
    sessionId: 'sess-task',
    apiRunId: 'run_cache_1',
    apiMeta: { runStatus: 'queued' },
  })

  const runHotCycle = (iter) => {
    const m1 = db.receiveMessage({ workId: fg.workId, kind: 'request', bodyPreview: `req-${iter}` }).message
    const m2 = db.receiveMessage({ workId: fg.workId, kind: 'note', bodyPreview: `note-${iter}` }).message
    const m3 = db.receiveMessage({ workId: fg.workId, kind: 'request', bodyPreview: `drop-${iter}` }).message
    const claim = db.claimReady({ workId: fg.workId, owner: 'sched' })
    const delivery = db.beginDeliveryAttempt({ workId: fg.workId, claimToken: claim.claimToken, throughSeq: m1.seq })
    db.rotateDeliveryKey({
      workId: fg.workId,
      claimToken: claim.claimToken,
      expectedDeliveryKey: delivery.deliveryKey,
      nextDeliveryKey: `${delivery.deliveryKey}:retry`,
    })
    db.recordActiveTurn(fg.workId, iter + 1, { claimToken: claim.claimToken })
    db.markDelivered(fg.workId, m1.seq)
    db.ackInbox(fg.workId, m1.seq, { claimToken: claim.claimToken, turn: iter + 1, includeNotes: false })
    db.ackInboxSeq(fg.workId, m2.seq, { claimToken: claim.claimToken })
    db.yieldWork({
      workId: fg.workId,
      claimToken: claim.claimToken,
      expectedRevision: claim.claimedRevision,
      expectedInboxSeq: m3.seq,
    })
    db.dropUnreadInboxSeq(fg.workId, m3.seq)
    db.updateApiMeta(task.workId, { step: iter })
    db.updateWorkMeta(task.workId, { step: iter })
    db.noteForegroundTurn('botA', 'sess-fg', iter + 1)
    db.noteForegroundTurn('botA', 'sess-fg', iter + 1, { ended: true })
    db.recordProgressCheck({
      workId: task.workId,
      unresolvedKey: 'step',
      workspaceDigest: `ws-${iter}`,
      outputDigest: `out-${iter}`,
    })
    db.sweepStarvedWaitingWorks({ reason: 'cache_test', includeStrandedIdleChildren: false })
  }

  // Warmup iteration compiles every statement once into `preparedCache`
  runHotCycle(0)

  // Subsequent iterations must execute ZERO `db.prepare(...)` calls
  counting = true
  for (let i = 1; i <= 10; i += 1) {
    runHotCycle(i)
  }
  counting = false
  assert.equal(prepareCount, 0, `expected 0 db.prepare() calls across 10 hot cycles after warmup, got ${prepareCount}`)
})

test('Fix C: WAL mode sets journal_size_limit = 64 MiB and close() checkpoints WAL cleanly (best-effort)', (t) => {
  // 1. WAL mode applies PRAGMA journal_size_limit = 67108864 and runs wal_checkpoint(TRUNCATE) on close()
  const dir = tempDir('dsb-perf-fix-c-wal-')
  const dbPath = join(dir, 'coordination.sqlite')
  const execLog = []
  const checkpointLog = []
  const db = openCoordinationDb({
    path: dbPath,
    journalMode: 'WAL',
    openDatabase: (p, opts) => {
      const real = opts ? new DatabaseSync(p, opts) : new DatabaseSync(p)
      return wrapSqlite(real, {
        onExec(sql, run) {
          execLog.push(sql)
          return run()
        },
        onPrepare(sql, run) {
          if (sql.includes('wal_checkpoint')) checkpointLog.push(sql)
          return run()
        },
      })
    },
  })

  assert.ok(
    execLog.includes('PRAGMA journal_size_limit = 67108864'),
    `expected PRAGMA journal_size_limit = 67108864 in WAL mode, got: ${execLog.join('; ')}`,
  )

  // Write several rows while holding an idle secondary reader connection so `-wal` stays visible across close()
  const { work } = db.createWork({ botId: 'botA', kind: 'task', title: 'wal-test' })
  for (let i = 0; i < 20; i += 1) {
    db.receiveMessage({ workId: work.workId, kind: 'request', bodyPreview: 'x'.repeat(200) })
  }
  const idleReader = openCoordinationDb({ path: dbPath, readonly: true })
  t.after(() => idleReader.close())
  assert.equal(idleReader.getWork(work.workId)?.title, 'wal-test')

  db.close()
  assert.ok(
    checkpointLog.includes('PRAGMA wal_checkpoint(TRUNCATE)'),
    `expected PRAGMA wal_checkpoint(TRUNCATE) on close(), got: ${checkpointLog.join('; ')}`,
  )
  // Calling close() twice is a safe no-op
  assert.doesNotThrow(() => db.close())

  // WAL sidecar must be truncated to 0 bytes (or removed) after clean checkpoint on close
  const walPath = `${dbPath}-wal`
  if (existsSync(walPath)) {
    assert.equal(statSync(walPath).size, 0, 'WAL file must be truncated to 0 bytes after close()')
  }

  // 2. Readonly handle close() does NOT attempt wal_checkpoint(TRUNCATE)
  const roExecLog = []
  const ro = openCoordinationDb({
    path: dbPath,
    readonly: true,
    openDatabase: (p, opts) => {
      const real = opts ? new DatabaseSync(p, opts) : new DatabaseSync(p)
      return wrapSqlite(real, {
        onExec(sql, run) {
          roExecLog.push(sql)
          return run()
        },
      })
    },
  })
  ro.close()
  assert.equal(roExecLog.includes('PRAGMA wal_checkpoint(TRUNCATE)'), false)
  assert.equal(roExecLog.includes('PRAGMA journal_size_limit = 67108864'), false)

  // 3. DELETE journalMode does NOT set journal_size_limit or run wal_checkpoint(TRUNCATE)
  const delDir = tempDir('dsb-perf-fix-c-del-')
  const delExecLog = []
  const delDb = openCoordinationDb({
    home: delDir,
    journalMode: 'DELETE',
    openDatabase: (p, opts) => {
      const real = opts ? new DatabaseSync(p, opts) : new DatabaseSync(p)
      return wrapSqlite(real, {
        onExec(sql, run) {
          delExecLog.push(sql)
          return run()
        },
      })
    },
  })
  delDb.close()
  assert.equal(delExecLog.includes('PRAGMA journal_size_limit = 67108864'), false)
  assert.equal(delExecLog.includes('PRAGMA wal_checkpoint(TRUNCATE)'), false)

  // 4. close() swallows checkpoint failures cleanly, falls back to PASSIVE, and still closes the handle
  const errDir = tempDir('dsb-perf-fix-c-err-')
  const errCheckpointLog = []
  const errDb = openCoordinationDb({
    home: errDir,
    journalMode: 'WAL',
    openDatabase: (p, opts) => {
      const real = opts ? new DatabaseSync(p, opts) : new DatabaseSync(p)
      return wrapSqlite(real, {
        onPrepare(sql, run) {
          if (sql === 'PRAGMA wal_checkpoint(TRUNCATE)') {
            errCheckpointLog.push(sql)
            throw new Error('simulated busy checkpoint')
          }
          if (sql === 'PRAGMA wal_checkpoint(PASSIVE)') errCheckpointLog.push(sql)
          return run()
        },
      })
    },
  })
  assert.doesNotThrow(() => errDb.close())
  assert.equal(errDb.isClosed(), true)
  assert.deepEqual(errCheckpointLog, ['PRAGMA wal_checkpoint(TRUNCATE)', 'PRAGMA wal_checkpoint(PASSIVE)'])
})

test('close() checkpoint falls back to PASSIVE on busy TRUNCATE and never blocks when busy_timeout cannot be disabled', () => {
  // A busy TRUNCATE result must not be treated as success: close() still checkpoints
  // whatever frames are available through the non-blocking PASSIVE mode.
  const busyDir = tempDir('dsb-perf-close-busy-')
  const busyCheckpointLog = []
  const busyDb = openCoordinationDb({
    home: busyDir,
    journalMode: 'WAL',
    openDatabase: (p, opts) => {
      const real = opts ? new DatabaseSync(p, opts) : new DatabaseSync(p)
      return wrapSqlite(real, {
        onPrepare(sql, run) {
          if (sql === 'PRAGMA wal_checkpoint(TRUNCATE)') {
            busyCheckpointLog.push(sql)
            return { get: () => ({ busy: 1, log: 1, checkpointed: 0 }) }
          }
          if (sql === 'PRAGMA wal_checkpoint(PASSIVE)') busyCheckpointLog.push(sql)
          return run()
        },
      })
    },
  })
  busyDb.close()
  assert.deepEqual(busyCheckpointLog, ['PRAGMA wal_checkpoint(TRUNCATE)', 'PRAGMA wal_checkpoint(PASSIVE)'])

  // If busy_timeout cannot be disabled, close() must not issue a potentially blocking
  // TRUNCATE with the old timeout still active; PASSIVE remains safe and non-blocking.
  const timeoutDir = tempDir('dsb-perf-close-timeout-')
  const timeoutCheckpointLog = []
  const timeoutDb = openCoordinationDb({
    home: timeoutDir,
    journalMode: 'WAL',
    openDatabase: (p, opts) => {
      const real = opts ? new DatabaseSync(p, opts) : new DatabaseSync(p)
      return wrapSqlite(real, {
        onExec(sql, run) {
          if (sql === 'PRAGMA busy_timeout = 0') throw new Error('simulated busy_timeout failure')
          return run()
        },
        onPrepare(sql, run) {
          if (sql.includes('wal_checkpoint')) timeoutCheckpointLog.push(sql)
          return run()
        },
      })
    },
  })
  timeoutDb.close()
  assert.deepEqual(timeoutCheckpointLog, ['PRAGMA wal_checkpoint(PASSIVE)'])
})

test('Fix D: listApiRunWorks & findWorkByTaskId bypass >1000 non-API works via idx_works_api_run, and api/runs.js bounds memRuns', async (t) => {
  const dir = tempDir('dsb-perf-fix-d-')
  const dbPath = join(dir, 'coordination.sqlite')
  const db = openCoordinationDb({ path: dbPath })
  t.after(() => db.close())

  // Create 3 API runs BEFORE 1,200 newer non-API works (old `listWorks({ limit: 1000 })` would drop all 3!)
  db.createWork({
    workId: 'api:run_old_done',
    botId: 'b1',
    kind: 'task',
    status: 'done',
    originKind: 'api',
    apiRunId: 'run_old_done',
    apiMeta: { runId: 'run_old_done', target: { kind: 'bot', id: 'b1', name: 'Chief' }, runStatus: 'completed', createdAtMs: 1_000 },
  })
  db.createWork({
    workId: 'api:run_old_active',
    botId: 'b1',
    kind: 'task',
    status: 'running',
    originKind: 'api',
    apiRunId: 'run_old_active',
    apiMeta: { runId: 'run_old_active', target: { kind: 'bot', id: 'b1', name: 'Chief' }, runStatus: 'running', createdAtMs: 2_000 },
  })
  db.createWork({
    workId: 'api:run_linked_task',
    botId: 'b1',
    kind: 'task',
    status: 'running',
    originKind: 'api',
    apiRunId: 'run_linked_task',
    apiMeta: { runId: 'run_linked_task', mode: 'task', taskId: 'legacy-t-42', target: { kind: 'bot', id: 'b1', name: 'Chief' }, runStatus: 'running', createdAtMs: 3_000 },
  })
  db.createWork({
    workId: 'task:legacy-t-42',
    botId: 'b1',
    kind: 'task',
    status: 'running',
    meta: { taskId: 'legacy-t-42', apiRunId: 'run_linked_task' },
  })
  db.createWork({
    workId: 'w_custom_task_id',
    botId: 'b1',
    kind: 'task',
    status: 'done',
    meta: { taskId: 'custom-meta-99', apiRunId: 'run_custom_99' },
  })

  // Seed 1,200 newer non-API works directly in one transaction
  const raw = new DatabaseSync(dbPath)
  t.after(() => raw.close())
  raw.exec('BEGIN IMMEDIATE')
  const insWork = raw.prepare(`
    INSERT INTO works (
      work_id, bot_id, kind, logical_address, status, priority, revision,
      root_work_id, created_at, updated_at, finished_at
    ) VALUES (?, 'b1', 'task', ?, 'done', 'background', 1, ?, ?, ?, ?)
  `)
  const baseTs = Date.now() + 100_000
  for (let i = 0; i < 1_200; i += 1) {
    const wid = `non-api-work-${i}`
    const ts = baseTs + i
    insWork.run(wid, `task:${wid}`, wid, ts, ts, ts)
  }
  raw.exec('COMMIT')

  // Sanity: plain listWorks({ limit: 1000 }) misses ALL 3 API runs!
  assert.equal(db.listWorks({ limit: 1_000 }).filter(w => w.apiRunId !== null).length, 0)

  // listApiRunWorks returns ONLY and ALL API runs
  const allApi = db.listApiRunWorks({ limit: 100 })
  assert.deepEqual(
    allApi.map(w => w.apiRunId).sort(),
    ['run_linked_task', 'run_old_active', 'run_old_done'],
  )
  const activeApi = db.listApiRunWorks({ activeOnly: true, limit: 100 })
  assert.deepEqual(
    activeApi.map(w => w.apiRunId).sort(),
    ['run_linked_task', 'run_old_active'],
  )

  // EXPLAIN QUERY PLAN for listApiRunWorks uses idx_works_api_run with no temp B-tree sort
  const apiPlan = raw.prepare(
    'EXPLAIN QUERY PLAN SELECT * FROM works WHERE api_run_id IS NOT NULL ORDER BY updated_at DESC, work_id ASC LIMIT ?',
  ).all(100).map(r => String(r.detail ?? '')).join(' | ')
  assert.match(apiPlan, /idx_works_api_run/i, `listApiRunWorks must use idx_works_api_run: ${apiPlan}`)
  assert.doesNotMatch(apiPlan, /TEMP B-TREE FOR ORDER BY/i, `listApiRunWorks should avoid temp B-tree sort: ${apiPlan}`)

  // findWorkByTaskId finds linked tasks beyond 1,200 newer rows (both PK fast-path and meta JSON)
  assert.equal(db.findWorkByTaskId('legacy-t-42')?.workId, 'task:legacy-t-42')
  assert.equal(db.findWorkByTaskId('custom-meta-99')?.workId, 'w_custom_task_id')
  assert.equal(db.findWorkByTaskId(undefined, { linkedApiRunId: 'run_custom_99' })?.workId, 'w_custom_task_id')
  assert.equal(db.findWorkByTaskId('missing-task'), undefined)

  // Duplicate legacy/meta rows for one taskId keep the historical listWorks ordering:
  // newest updated_at wins even when the older row happens to use the task:<id> primary key.
  db.createWork({
    workId: 'task:duplicate-order',
    botId: 'b1',
    kind: 'task',
    status: 'running',
    meta: { taskId: 'duplicate-order', apiRunId: 'run_duplicate_old' },
  })
  db.createWork({
    workId: 'w_duplicate_order_newer',
    botId: 'b1',
    kind: 'task',
    status: 'running',
    meta: { taskId: 'duplicate-order', apiRunId: 'run_duplicate_new' },
  })
  raw.prepare('UPDATE works SET updated_at = ? WHERE work_id = ?').run(10_000, 'task:duplicate-order')
  raw.prepare('UPDATE works SET updated_at = ? WHERE work_id = ?').run(20_000, 'w_duplicate_order_newer')
  assert.equal(db.findWorkByTaskId('duplicate-order')?.workId, 'w_duplicate_order_newer')

  // Verify createRunCoordinator.listRunsForPrincipal sees the API runs beyond >1,200 non-API works
  const bots = { b1: { id: 'b1', name: 'Chief', private: false } }
  const rtWithDb = {
    home: dir,
    coordDb: db,
    existingCoordDb: () => db,
    hasExistingCoordDb: () => true,
    readOnly: () => undefined,
    ctx: { on: () => () => {} },
    state: { bots, rooms: {}, questions: {}, views: {}, secretRequests: {} },
    live: new Map(),
    chatOwners: new Map(),
    roomOwners: new Map(),
    groupOwners: new Map(),
    botOf: id => bots[id],
    roomOf: () => undefined,
    chatOf: id => id,
    isMain: () => false,
    own: () => false,
    sendUser: async () => {},
  }
  const authDb = createApiAuth(rtWithDb)
  const tokDb = authDb.createToken({ name: 'TestTok', scopes: ['read', 'message'], targetScope: 'all_public' })
  const principalDb = (await authDb.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tokDb.token}` }, socket: { remoteAddress: 'local' } })).token
  const runsWithDb = createRunCoordinator(rtWithDb, authDb)
  t.after(async () => {
    runsWithDb.dispose()
    await authDb.dispose()
  })
  const listed = runsWithDb.listRunsForPrincipal(principalDb, { limit: 50 })
  assert.deepEqual(
    listed.map(r => r.runId).sort(),
    ['run_linked_task', 'run_old_active', 'run_old_done'],
    'listRunsForPrincipal must surface API runs even when >1,000 newer non-API works exist',
  )
  assert.equal(
    listed.find(r => r.runId === 'run_linked_task')?.status,
    'running',
    'reconcileInterruptedApiRuns must locate linked task work beyond >1,000 non-API works via findWorkByTaskId',
  )
  assert.equal(
    listed.find(r => r.runId === 'run_old_active')?.status,
    'stopped',
    'reconcileInterruptedApiRuns must settle unlinked interrupted API run beyond >1,000 non-API works',
  )

  // Verify fallback memRuns LRU cap (default MAX_MEM_RUNS === 500) evicts oldest terminal runs first
  assert.equal(MAX_MEM_RUNS, 500)
  const memDir = tempDir('dsb-perf-memruns-')
  const rtMem = {
    home: memDir,
    coordDb: null,
    existingCoordDb: () => null,
    hasExistingCoordDb: () => false,
    readOnly: () => undefined,
    ctx: { on: () => () => {} },
    state: { bots, rooms: {}, questions: {}, views: {}, secretRequests: {} },
    live: new Map(),
    chatOwners: new Map(),
    roomOwners: new Map(),
    groupOwners: new Map(),
    botOf: id => bots[id],
    roomOf: () => undefined,
    chatOf: id => id,
    isMain: () => false,
    own: () => false,
    sendUser: async () => {},
  }
  const authMem = createApiAuth(rtMem)
  const tokMem = authMem.createToken({ name: 'MemTok', scopes: ['read', 'message'], targetScope: 'all_public' })
  const principalMem = (await authMem.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tokMem.token}` }, socket: { remoteAddress: 'local' } })).token
  const runsMem = createRunCoordinator(rtMem, authMem, { maxMemRuns: 4 })
  t.after(async () => {
    runsMem.dispose()
    await authMem.dispose()
  })

  // Start 2 runs and immediately cancel them (terminal), then start 1 active run (non-terminal), then 3 more terminal runs
  const r1 = (await runsMem.startBotRun({ principal: principalMem, bot: bots.b1, text: 't1', idempotencyKey: 'k1' })).run
  await runsMem.cancelRun(r1.runId, principalMem)
  const r2 = (await runsMem.startBotRun({ principal: principalMem, bot: bots.b1, text: 't2', idempotencyKey: 'k2' })).run
  await runsMem.cancelRun(r2.runId, principalMem)
  const rLive = (await runsMem.startBotRun({ principal: principalMem, bot: bots.b1, text: 'live', idempotencyKey: 'k-live' })).run
  const r3 = (await runsMem.startBotRun({ principal: principalMem, bot: bots.b1, text: 't3', idempotencyKey: 'k3' })).run
  await runsMem.cancelRun(r3.runId, principalMem)
  const r4 = (await runsMem.startBotRun({ principal: principalMem, bot: bots.b1, text: 't4', idempotencyKey: 'k4' })).run
  await runsMem.cancelRun(r4.runId, principalMem)
  const r5 = (await runsMem.startBotRun({ principal: principalMem, bot: bots.b1, text: 't5', idempotencyKey: 'k5' })).run
  await runsMem.cancelRun(r5.runId, principalMem)

  // Cap is 4: oldest terminal runs r1 & r2 evicted; live non-terminal rLive + newest terminal r3, r4, r5 retained!
  const remaining = runsMem.listRunsForPrincipal(principalMem, { limit: 50 }).map(r => r.runId)
  assert.equal(remaining.length, 4, `memRuns must stay bounded at cap=4, got ${remaining.length}`)
  assert.ok(remaining.includes(rLive.runId), 'non-terminal live run must never be evicted ahead of terminal runs')
  assert.ok(!remaining.includes(r1.runId), 'oldest terminal run r1 must be evicted')
  assert.ok(!remaining.includes(r2.runId), 'second-oldest terminal run r2 must be evicted')
  assert.ok(remaining.includes(r3.runId) && remaining.includes(r4.runId) && remaining.includes(r5.runId))

  // Evicted run's idempotency key was also cleaned up (reusing k1 with new payload succeeds instead of 409)
  const reused = await runsMem.startBotRun({ principal: principalMem, bot: bots.b1, text: 'fresh payload for k1', idempotencyKey: 'k1' })
  assert.equal(reused.replayed, false)
  assert.notEqual(reused.run.runId, r1.runId)

  // Retained run's idempotency key still detects payload conflict (409)
  await assert.rejects(
    () => runsMem.startBotRun({ principal: principalMem, bot: bots.b1, text: 'conflicting payload', idempotencyKey: 'k5' }),
    err => err?.status === 409 && err?.code === 'api/idempotency-conflict',
  )

  // Live keyed runs exceeding memRunCap must NOT have their idempotency keys evicted,
  // or a client retry while the run is still live would dispatch a duplicate prompt.
  let liveSendCount = 0
  const liveDir = tempDir('dsb-perf-memidem-live-')
  const rtLiveMem = {
    home: liveDir,
    coordDb: null,
    existingCoordDb: () => null,
    hasExistingCoordDb: () => false,
    readOnly: () => undefined,
    ctx: { on: () => () => {} },
    state: { bots, rooms: {}, questions: {}, views: {}, secretRequests: {} },
    live: new Map(),
    chatOwners: new Map(),
    roomOwners: new Map(),
    groupOwners: new Map(),
    botOf: id => bots[id],
    roomOf: () => undefined,
    chatOf: id => id,
    isMain: () => false,
    own: () => false,
    sendUser: async () => { liveSendCount += 1 },
  }
  const authLive = createApiAuth(rtLiveMem)
  const tokLive = authLive.createToken({ name: 'LiveMemTok', scopes: ['read', 'message'], targetScope: 'all_public' })
  const principalLive = (await authLive.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tokLive.token}` }, socket: { remoteAddress: 'local' } })).token
  const runsLive = createRunCoordinator(rtLiveMem, authLive, { maxMemRuns: 2 })
  t.after(async () => {
    runsLive.dispose()
    await authLive.dispose()
  })

  const liveRuns = []
  for (let i = 1; i <= 4; i += 1) {
    const res = await runsLive.startBotRun({
      principal: principalLive,
      bot: bots.b1,
      text: `live-prompt-${i}`,
      idempotencyKey: `live-key-${i}`,
    })
    assert.equal(res.replayed, false)
    liveRuns.push(res.run)
  }
  assert.equal(liveSendCount, 4)

  // Retrying the oldest live run's key (beyond maxMemRuns=2) must replay instead of dispatching again.
  const retryOldest = await runsLive.startBotRun({
    principal: principalLive,
    bot: bots.b1,
    text: 'live-prompt-1',
    idempotencyKey: 'live-key-1',
  })
  assert.equal(retryOldest.replayed, true, 'retrying oldest live run after overflowing memRunCap must replay')
  assert.equal(retryOldest.run.runId, liveRuns[0].runId)
  assert.equal(liveSendCount, 4, 'retrying oldest live run must NOT dispatch a duplicate prompt')

  // Conflicting payload on the oldest live run's key must still raise 409.
  await assert.rejects(
    () => runsLive.startBotRun({
      principal: principalLive,
      bot: bots.b1,
      text: 'different-prompt',
      idempotencyKey: 'live-key-1',
    }),
    err => err?.status === 409 && err?.code === 'api/idempotency-conflict',
  )

  // Once liveRuns[0] becomes terminal while over cap, it and its idempotency key are evicted,
  // while the remaining live runs and their keys stay protected.
  await runsLive.cancelRun(liveRuns[0].runId, principalLive)
  const retrySecond = await runsLive.startBotRun({
    principal: principalLive,
    bot: bots.b1,
    text: 'live-prompt-2',
    idempotencyKey: 'live-key-2',
  })
  assert.equal(retrySecond.replayed, true)
  assert.equal(retrySecond.run.runId, liveRuns[1].runId)
  assert.equal(liveSendCount, 4)

  const reusedSettled = await runsLive.startBotRun({
    principal: principalLive,
    bot: bots.b1,
    text: 'fresh-after-evict',
    idempotencyKey: 'live-key-1',
  })
  assert.equal(reusedSettled.replayed, false, 'evicted terminal run key must be released once settled while over cap')
  assert.notEqual(reusedSettled.run.runId, liveRuns[0].runId)
  assert.equal(liveSendCount, 5)
})

test('Fix B LRU: prepareCached promotes hits so hot statements survive >256 distinct dynamic queries', (t) => {
  const dir = tempDir('dsb-perf-lru-')
  const preparedSqls = []
  let tracking = false
  const db = openCoordinationDb({
    home: dir,
    openDatabase: (p, opts) => {
      const real = opts ? new DatabaseSync(p, opts) : new DatabaseSync(p)
      return wrapSqlite(real, {
        onPrepare(sql, run) {
          if (tracking) preparedSqls.push(String(sql))
          return run()
        },
      })
    },
  })
  t.after(() => db.close())

  const { work } = db.createWork({
    workId: 'w-lru-hot',
    botId: 'botA',
    kind: 'task',
    apiRunId: 'run_lru_hot',
    apiMeta: { step: 0 },
  })

  // Compile both a hot statement (`updateWorkMeta`) and a cold statement (`updateApiMeta`) first.
  db.updateWorkMeta(work.workId, { step: 0 })
  db.updateApiMeta(work.workId, { cold: 0 })

  // Push 300 (> MAX_PREPARED_CACHE = 256) distinct dynamic `listWorks` SQL strings through
  // `prepareCached`, periodically touching `updateWorkMeta` so true LRU keeps it hot while
  // never touching `updateApiMeta`.
  tracking = true
  for (let i = 1; i <= 300; i += 1) {
    db.listWorks({ statuses: Array.from({ length: i }, () => 'queued'), limit: 1 })
    if (i % 100 === 0) {
      db.updateWorkMeta(work.workId, { step: i })
    }
  }

  // After >256 distinct queries, the hot statement must STILL be cached (0 new db.prepare calls),
  // whereas the untouched cold statement must have been evicted and re-prepared once.
  preparedSqls.length = 0
  db.updateWorkMeta(work.workId, { step: 301 })
  assert.equal(preparedSqls.length, 0, `hot statement must survive >256 distinct queries under true LRU, got prepares: ${preparedSqls.join('; ')}`)

  db.updateApiMeta(work.workId, { cold: 1 })
  assert.equal(preparedSqls.length, 1, 'cold untouched statement should have been evicted once cache exceeded 256')
  tracking = false
})

test('Fix D recovery: releasePreDispatchIdempotency cleans memIdem even when coordDb recovers before api/client-closed', async (t) => {
  const dir = tempDir('dsb-perf-idem-recovery-')
  const recoveredDb = openCoordinationDb({ home: dir })
  t.after(() => recoveredDb.close())

  const bots = { b1: { id: 'b1', name: 'Chief', private: false } }
  let activeDb = null
  let shouldAbortAndRecover = true
  let sendCount = 0
  const abortController = new AbortController()

  const rt = {
    home: dir,
    get coordDb() { return activeDb },
    existingCoordDb: () => activeDb,
    hasExistingCoordDb: () => activeDb !== null,
    readOnly: () => undefined,
    ctx: { on: () => () => {} },
    state: { bots, rooms: {}, questions: {}, views: {}, secretRequests: {} },
    live: new Map(),
    chatOwners: new Map(),
    roomOwners: new Map(),
    groupOwners: new Map(),
    botOf: id => bots[id],
    roomOf: () => undefined,
    chatOf: id => id,
    isMain: () => false,
    own: () => false,
    sendUser: async () => {
      if (shouldAbortAndRecover) {
        shouldAbortAndRecover = false
        // Simulate coordDb recovering BEFORE client disconnects pre-dispatch.
        activeDb = recoveredDb
        abortController.abort()
        throw new DOMException('Aborted', 'AbortError')
      }
      sendCount += 1
    },
  }

  const auth = createApiAuth(rt)
  const tok = auth.createToken({ name: 'RecoverTok', scopes: ['read', 'message'], targetScope: 'all_public' })
  const principal = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok.token}` }, socket: { remoteAddress: 'local' } })).token
  const runs = createRunCoordinator(rt, auth)
  t.after(async () => {
    runs.dispose()
    await auth.dispose()
  })

  // 1. persistCreateWork writes to memRuns/memIdem (coordDb is null); then coordDb recovers
  //    before client aborts pre-dispatch (`api/client-closed`).
  await assert.rejects(
    () => runs.startBotRun({
      principal,
      bot: bots.b1,
      text: 'aborted pre-dispatch',
      idempotencyKey: 'transient-db-key',
      signal: abortController.signal,
    }),
    err => err?.code === 'api/client-closed' && err?.status === 499,
  )

  // 2. If coordDb becomes unavailable again, `memIdem` must NOT hold a stale entry for
  //    `transient-db-key` (neither replaying the failed run nor throwing 409 conflict).
  activeDb = null
  const retry = await runs.startBotRun({
    principal,
    bot: bots.b1,
    text: 'fresh retry payload after recovery cleanup',
    idempotencyKey: 'transient-db-key',
  })
  assert.equal(retry.replayed, false, 'stale memIdem entry must be purged even if coordDb recovered before api/client-closed')
  assert.equal(sendCount, 1)
})

test('Durability invariant: PRAGMA synchronous remains FULL (2) unconditionally', (t) => {
  const prevEnv = process.env.DSB_TEST_COORD_SYNC
  t.after(() => {
    if (prevEnv === undefined) delete process.env.DSB_TEST_COORD_SYNC
    else process.env.DSB_TEST_COORD_SYNC = prevEnv
  })

  const checkSyncMode = (opts) => {
    const dir = tempDir('dsb-perf-sync-')
    let realSqlite
    const execs = []
    const db = openCoordinationDb({
      home: dir,
      ...opts,
      openDatabase: (p, dbOpts) => {
        realSqlite = dbOpts ? new DatabaseSync(p, dbOpts) : new DatabaseSync(p)
        return wrapSqlite(realSqlite, {
          onExec(sql, run) {
            execs.push(sql)
            return run()
          },
        })
      },
    })
    const syncVal = realSqlite.prepare('PRAGMA synchronous').get().synchronous
    db.close()
    return { syncVal, execs }
  }

  delete process.env.DSB_TEST_COORD_SYNC
  const def = checkSyncMode({})
  assert.equal(def.syncVal, 2, 'default PRAGMA synchronous must be FULL (2)')
  assert.ok(def.execs.includes('PRAGMA synchronous = FULL'))

  // Neither DSB_TEST_COORD_SYNC nor a synchronous option may weaken durability.
  process.env.DSB_TEST_COORD_SYNC = 'OFF'
  const withEnv = checkSyncMode({})
  assert.equal(withEnv.syncVal, 2, 'DSB_TEST_COORD_SYNC must not override PRAGMA synchronous = FULL')
  assert.ok(withEnv.execs.includes('PRAGMA synchronous = FULL'))

  const withOpt = checkSyncMode({ synchronous: 'OFF' })
  assert.equal(withOpt.syncVal, 2, 'synchronous option must not override PRAGMA synchronous = FULL')
  assert.ok(withOpt.execs.includes('PRAGMA synchronous = FULL'))
})
