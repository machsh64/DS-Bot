import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createTestSession } from './test-session.js'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import { apply } from '../index.js'
import { foldCalls, install as installUsage, sqliteLedger } from '../src/host/usage.js'
import { DAY_MS, HOUR as ROW_HOUR, MODEL as ROW_MODEL, OWNER as ROW_OWNER, RANGES, spanRange, summarize, tokensOf } from '../src/shared/usage-data.js'
import { fakeContext } from './fake-ctx.js'

const header = (provider, model) => ({ type: 'request/header', data: { header: { config: { provider, model } }, reason: 'change' } })
const message = (turn, step, usage, time = 0) => ({ type: 'assistant/message', time, data: { turn, step, message: { role: 'assistant', content: [] }, stream: [], usage } })
const streamed = (type, turn, step, usage, time = 0) => ({ type, time, data: { turn, step, stream: [{ type: 'chunk', chunk: { type: 'usage', usage } }] } })
const usage = (inputTokens, outputTokens, cacheReadTokens = 0) => ({ inputTokens, outputTokens, cacheReadTokens })
const tokens = row => [row.model, row.input, row.cacheRead, row.output]

test('each billed attempt is one row, on the model its request named', () => {
  const { rows, state } = foldCalls([
    header('deepseek', 'v4-flash'),
    // A failed attempt, then its retry: two billed attempts in one step.
    streamed('assistant/attempt', 1, 0, usage(10, 0)),
    { type: 'llm/retry-started', data: { turn: 1, step: 0 } },
    message(1, 0, usage(20, 3, 5)),
    // A later sample of the same attempt replaces the earlier one.
    streamed('assistant/message', 1, 1, usage(30, 1)),
    message(1, 1, usage(30, 4, 2)),
    header('deepseek', 'v4-pro'),
    streamed('assistant/message', 2, 0, usage(7, 7)),
    // No usage reported: nothing billed to count.
    message(2, 1, undefined),
  ])
  assert.deepEqual(rows.map(tokens), [['v4-flash', 10, 0, 0], ['v4-flash', 20, 5, 3], ['v4-flash', 30, 2, 4], ['v4-pro', 7, 0, 7]])
  assert.deepEqual(state, { provider: 'deepseek', model: 'v4-pro', retry: { turn: 1, step: 0, count: 1 } })
})

test('a fold goes on from where the last read stopped', () => {
  const first = foldCalls([header('p', 'm'), streamed('assistant/attempt', 3, 2, usage(1, 0)), { type: 'llm/retry-started', data: { turn: 3, step: 2 } }])
  const { rows } = foldCalls([message(3, 2, usage(2, 2))], first.state)
  assert.deepEqual(rows.map(row => [row.key, ...tokens(row)]), [['3:2:1', 'm', 2, 0, 2]])
})

test('a fork does not count the calls it inherited from its parent', () => {
  const { rows, reset } = foldCalls([header('p', 'm'), message(1, 0, usage(100, 100)), { type: 'session/end-seed', data: { inherited: true } }, message(2, 0, usage(1, 1))])
  assert.equal(reset, true)
  assert.deepEqual(rows.map(tokens), [['m', 1, 0, 1]])
})

const HOUR = 3_600_000
const LONG_AGO = 1_000

async function openBook(t) {
  const { DatabaseSync } = await import('node:sqlite')
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-slots-'))
  const path = join(home, 'usage.sqlite')
  const ledger = sqliteLedger(DatabaseSync, path)
  const db = new DatabaseSync(path)
  t.after(() => { db.close(); ledger.close(); rmSync(home, { recursive: true, force: true }) })
  return { ledger, db, path, DatabaseSync }
}

function checkSlots(ledger, db) {
  const expected = db.prepare('SELECT session, provider, model, kind, time / 900000 AS slot, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output, SUM(calls) AS calls FROM calls GROUP BY session, provider, model, kind, slot').all()
  assert.deepEqual(ledger.groups(), expected.map(row => ({ ...row })))
}

const callRow = (key, extra = {}) => ({ key, session: 's', time: 0, provider: 'p', model: 'm', kind: 'turn', input: 10, cacheRead: 2, cacheWrite: 3, output: 4, ...extra })
const callMark = { through: 1, fold: {}, sealed: false }

test('SQLite slots track live calls and replacements across slots and models', async (t) => {
  const { ledger, db } = await openBook(t)
  checkSlots(ledger, db)
  ledger.add(callRow('one'))
  ledger.add(callRow('two'))
  checkSlots(ledger, db)
  ledger.add(callRow('one', { time: HOUR, session: 'other', provider: 'q', model: 'n', kind: 'compaction', input: 20, cacheRead: 7, cacheWrite: 8, output: 9 }))
  checkSlots(ledger, db)
  ledger.add(callRow('two', { output: 0 }))
  checkSlots(ledger, db)
})

test('SQLite slots track plain inserts and v3/v4 named-column replacements from another connection', async (t) => {
  const { ledger, db } = await openBook(t)
  ledger.add(callRow('one'))
  db.prepare("INSERT INTO calls (key, session, time, provider, model, kind, live, input, cache_read, cache_write, output) VALUES ('two', 's', 0, 'p', 'm', 'turn', 1, 20, 3, 4, 5)").run()
  checkSlots(ledger, db)
  const replace = db.prepare("INSERT OR REPLACE INTO calls (key, session, time, provider, model, kind, live, input, cache_read, cache_write, output) VALUES ('one', 'other', ?, 'q', 'n', 'compaction', 1, 50, 6, 7, 8)")
  replace.run(HOUR)
  checkSlots(ledger, db)
  replace.run(2 * HOUR)
  checkSlots(ledger, db)
})

test('SQLite rebuilds stale slots left when v3/v4 recreates the ledger', async (t) => {
  const { ledger, db, path, DatabaseSync } = await openBook(t)
  ledger.add(callRow('stale'))
  db.exec(`
    DROP TRIGGER IF EXISTS calls_insert;
    DROP TRIGGER IF EXISTS calls_delete;
    DROP TRIGGER IF EXISTS calls_replace;
    DROP TABLE calls; DROP TABLE marks; DROP TABLE owners; DROP TABLE kinds;
    CREATE TABLE calls (key TEXT PRIMARY KEY, session TEXT NOT NULL, time INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL, live INTEGER NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL);
    CREATE INDEX calls_session ON calls (session);
    CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, fold TEXT NOT NULL, sealed INTEGER NOT NULL, listed INTEGER);
    CREATE TABLE owners (session TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE kinds (session TEXT PRIMARY KEY, kind TEXT NOT NULL);
    INSERT INTO calls VALUES ('fresh', 's', 3600000, 'p', 'm', 'turn', 1, 20, 3, 4, 5);
    PRAGMA user_version = 3;
  `)
  const migrated = sqliteLedger(DatabaseSync, path)
  try {
    checkSlots(migrated, db)
    assert.equal(migrated.groups()[0].input, 20)
    assert.equal(migrated.groups()[0].calls, 1)
  } finally { migrated.close() }
})

test('SQLite slots track committed rows, resets and failed transactions', async (t) => {
  const { ledger, db } = await openBook(t)
  ledger.add(callRow('live'))
  ledger.commit('s', { rows: [callRow('one'), callRow('two', { time: HOUR })], mark: callMark })
  checkSlots(ledger, db)
  ledger.commit('s', { rows: [callRow('one', { input: 50, time: 2 * HOUR })], mark: callMark })
  checkSlots(ledger, db)
  assert.throws(() => ledger.commit('s', { reset: true, rows: [callRow('bad', { model: null })], mark: callMark }))
  checkSlots(ledger, db)
  ledger.commit('s', { reset: true, rows: [callRow('new')], mark: callMark })
  checkSlots(ledger, db)
  ledger.commit('s', { reset: true, rows: [], mark: callMark })
  checkSlots(ledger, db)
  assert.equal(ledger.groups()[0].calls, 1)
})

for (const version of [2, 3, 4, 5]) test(`SQLite v${version} backfills slots without losing calls or marks`, async (t) => {
  const { ledger, db, path, DatabaseSync } = await openBook(t)
  ledger.add(callRow('live'))
  ledger.commit('s', { rows: [callRow('logged', { time: HOUR })], mark: callMark })
  if (version === 5) {
    db.exec('DROP INDEX IF EXISTS call_slots_slot; ALTER TABLE marks DROP COLUMN revision; PRAGMA user_version = 5')
  } else {
    db.exec(`DROP TRIGGER calls_insert; DROP TRIGGER calls_delete; DROP TRIGGER calls_replace; DROP TABLE call_slots; ALTER TABLE calls DROP COLUMN calls; ALTER TABLE marks DROP COLUMN revision; PRAGMA user_version = ${version}`)
    if (version === 2) db.exec('ALTER TABLE marks DROP COLUMN listed')
  }
  const migrated = sqliteLedger(DatabaseSync, path)
  try {
    checkSlots(migrated, db)
    // Stay on user_version = 5 with additive revision column + call_slots_slot index so downgrades never drop metered calls.
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5)
    assert.ok(db.prepare('PRAGMA table_info(marks)').all().some(col => col.name === 'revision'))
    assert.ok(db.prepare('PRAGMA index_list(call_slots)').all().some(idx => idx.name === 'call_slots_slot'))
    assert.equal(migrated.mark('s').through, 1)
    assert.equal(migrated.mark('s').revision, null)
    migrated.add(callRow('live', { time: 2 * HOUR, calls: 4 }))
    checkSlots(migrated, db)
  } finally { migrated.close() }
})

function start(home, { listedExtra, logsExtra, subagentsExtra, background = false } = {}) {
  const fresh = home === undefined
  home ??= mkdtempSync(join(tmpdir(), 'ds-bot-usage-'))
  if (fresh) writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 's-b1', segments: [{ sessionId: 'b1', endedAt: LONG_AGO }], name: 'Chief', instructions: '', createdAt: 1, ...(background ? { openParts: [{ sessionId: 's-bg2', segments: [{ sessionId: 's-bg1', endedAt: LONG_AGO }] }] } : {}) },
      b2: { id: 'b2', sessionId: 'b2', name: 'Writer', instructions: '', createdAt: 2 },
    },
    rooms: { r1: { id: 'r1', name: '研发群', named: true, members: ['b1', 'b2'], admin: 'b1', mode: 'everyone', notice: '', sessions: { b1: 's-g1' }, log: [], createdAt: 3 } },
    agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['s-a1'], createdAt: 4 } },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    whaleStored: true,
  }))
  const logs = {
    'b1': [header('deepseek', 'v4-flash'), message(1, 0, usage(100, 10, 50), 0)],
    's-b1': [header('deepseek', 'v4-flash'), message(1, 0, usage(200, 20), HOUR)],
    's-g1': [header('deepseek', 'v4-pro'), message(1, 0, usage(300, 30), HOUR)],
    's-sub': [header('deepseek', 'v4-flash'), message(1, 0, usage(5, 5), HOUR)],
    's-x': [header('kimi', 'k3'), message(1, 0, usage(40, 4), 2 * HOUR)],
    's-a1': [header('deepseek', 'v4-flash'), message(1, 0, usage(70, 7), HOUR)],
    ...logsExtra,
  }
  for (const log of Object.values(logs)) log.forEach((event, seq) => { event.seq = seq })
  // Child Session → the parent its header names, as DSH checks a page address.
  const subagents = { 's-sub': 's-b1', ...subagentsExtra }
  const pages = []
  const warnings = []
  const ctx = fakeContext()
  ctx.logger.warn = (template, ...args) => {
    const text = [template, ...args].map(v => String(v ?? '')).join(' ')
    // Headless Linux environments without Chromium log a startup browser-slot fallback
    // unrelated to usage ledger diagnostics.
    if (text.includes('plugin slot browser fell back')) return
    warnings.push([template, ...args])
  }
  ctx.sessionController = {
    list: async () => ({ items: [
      { sessionId: 's-x', projections: { kind: 'cached', asOfSeq: 1, values: {} } },
      { sessionId: 's-sub', parentSessionId: 's-b1', origin: 'subagent', projections: { kind: 'cached', asOfSeq: 1, values: {} } },
      { sessionId: 's-empty', blank: true },
      ...(listedExtra ?? []),
    ] }),
    projections: async ({ sessionId }) => (logs[sessionId] ? { asOfSeq: logs[sessionId].length - 1, values: {} } : null),
    page: async ({ address, throughSeq, beforeSeq }) => {
      const sessionId = address.kind === 'session' ? address.sessionId : address.childSessionId
      if (address.kind === 'session' && sessionId in subagents) throw new Error('subagent Sessions require their durable parent address')
      if (address.kind === 'subagent' && subagents[sessionId] !== address.parentSessionId) throw new Error('subagent does not belong to the supplied parent')
      if (logs[sessionId] === undefined) throw new Error(`no log for ${sessionId}`)
      pages.push(sessionId)
      const events = logs[sessionId].filter(event => event.seq <= throughSeq && (beforeSeq === undefined || event.seq < beforeSeq))
      return { records: events.map(event => ({ event })), hasMore: false }
    },
  }
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  apply(ctx, { home, browserExecutablePath: process.execPath })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const meter = ctx.listeners.get('llm/stream').at(-1)
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { call, ctx, home, meter, pages, stop, warnings }
}

// Total tokens per owner name and use.
const totals = (view) => {
  const sums = {}
  for (const [, owner, , kind, input, cacheRead, cacheWrite, output] of view.rows) {
    const name = view.owners[owner].name ?? view.owners[owner].key
    const key = `${name}/${view.kinds[kind]}`
    sums[key] = (sums[key] ?? 0) + input + cacheRead + cacheWrite + output
  }
  return sums
}

// Sessions whose owner the ledger holds; none until the ledger has its table.
async function journaledSessions(home) {
  const path = join(home, 'usage.sqlite')
  if (!existsSync(path)) return []
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path)
  try {
    if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'owners'").all().length === 0) return []
    return db.prepare('SELECT session FROM owners').all().map(row => row.session)
  } finally {
    db.close()
  }
}

async function drain(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

test('the usage view counts every Session under its owner, by hour in the asked time zone', async (t) => {
  const { call, meter, pages, stop } = start()
  t.after(stop)
  const view = (await call('usage', { timeZone: 'Asia/Shanghai' })).value
  // Chief: both parts of its own chat and its subagent; its group Session counts as group use.
  // The DSH Agent's Sessions count beside the Bots, not with the other sessions.
  assert.deepEqual(totals(view), { 'Chief/chat': 160 + 220 + 10, 'Chief/group': 330, 'DSH Agent/chat': 77, 'other/chat': 44 })
  assert.deepEqual(view.rows.map(row => row[0]), ['1970-01-01 08', '1970-01-01 09', '1970-01-01 09', '1970-01-01 09', '1970-01-01 10'])
  assert.deepEqual(view.models.map(model => model.key).sort(), ['deepseek/v4-flash', 'deepseek/v4-pro', 'kimi/k3'])
  assert.equal(view.scanning, false)
  assert.ok(!pages.includes('s-empty'))

  // A Session's own requests are in its log, so the meter lets them through untouched.
  const passed = (async function* () { yield { type: 'usage', usage: usage(1, 1) } })()
  assert.equal(meter({ sessionId: 's-b1', messages: [] }, () => passed), passed)
  // A checkpoint is outside every log: the meter counts it, once.
  const chunk = { type: 'usage', usage: usage(1000, 100) }
  const chunks = await drain(meter({ sessionId: 's-b1', purpose: 'compaction', provider: 'deepseek', model: 'v4-flash', messages: [] }, async function* () { yield chunk }))
  assert.deepEqual(chunks, [chunk])
  await drain(meter({ sessionId: 's-b1', purpose: 'compaction', provider: 'deepseek', model: 'v4-flash', messages: [] }, async function* () { yield chunk }))
  const again = (await call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(again)['Chief/compaction'], 1100)
})

test('a call made in a group chat stays group use after the room is gone', async (t) => {
  const first = start()
  const { home } = first
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const before = (await first.call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(before)['Chief/group'], 330)
  await first.ctx.dispose()

  const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  state.rooms = {}
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))

  const second = start(home)
  const after = (await second.call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(after)['Chief/group'], 330)
  await second.ctx.dispose()
})

test('a plain chat journals its owner before the first scan, so a deleted Bot keeps its name', async (t) => {
  const first = start()
  const { home } = first
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  // Writer talks once, Usage is never opened: the meter lets the request
  // through, but the Session's owner lands in the ledger on its own.
  const passed = (async function* () { yield { type: 'text', text: 'hi' } })()
  assert.equal(first.meter({ sessionId: 'b2', messages: [] }, () => passed), passed)
  // The owner is written once the team and the ledger have loaded behind the meter:
  // wait for its row, not for a fixed time, before the shutdown closes the ledger.
  for (let tries = 0; !(await journaledSessions(home)).includes('b2'); tries += 1) {
    assert.ok(tries < 200, 'the owner of b2 was never journaled')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  await first.ctx.dispose()

  const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  delete state.bots.b2
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))

  // Writer's old Session is still listed (archived, not deleted), so the scan
  // reads its log and the journaled owner attributes it to the deleted Bot.
  const second = start(home, {
    listedExtra: [{ sessionId: 'b2', projections: { kind: 'cached', asOfSeq: 1, values: {} } }],
    logsExtra: { b2: [header('deepseek', 'v4-flash'), message(1, 0, usage(50, 5), HOUR)] },
  })
  const view = (await second.call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(view)['Writer/chat'], 55)
  await second.ctx.dispose()
})

test('a subagent Session is read through its parent, even a parent that is gone; one that cannot be read warns once', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10 * HOUR })
  const { call, pages, stop, warnings } = start(undefined, {
    listedExtra: [
      { sessionId: 's-orphan', parentSessionId: 's-gone', origin: 'subagent', projections: { kind: 'cached', asOfSeq: 1, values: {} } },
      { sessionId: 's-lost', origin: 'subagent', projections: { kind: 'cached', asOfSeq: 1, values: {} } },
      { sessionId: 's-broken', projections: { kind: 'sequenced', asOfSeq: 1, values: {} } },
      { sessionId: 's-broken2', projections: { kind: 'sequenced', asOfSeq: 1, values: {} } },
    ],
    logsExtra: {
      's-orphan': [header('deepseek', 'v4-flash'), message(1, 0, usage(8, 1), HOUR)],
      's-lost': [header('deepseek', 'v4-flash'), message(1, 0, usage(9, 9), HOUR)],
    },
    subagentsExtra: { 's-orphan': 's-gone', 's-lost': 's-gone' },
  })
  t.after(stop)
  const view = (await call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(view)['Chief/chat'], 160 + 220 + 10)
  assert.equal(totals(view)['other/chat'], 44 + 9)
  // No parent on record: it cannot be addressed, so it is not asked for.
  assert.ok(!pages.includes('s-lost'))
  // A scan reports one summarized line, not one per Session it could not read.
  const unread = () => warnings
    .map(([template, ...args]) => template === '%s' ? args[0] : template)
    .filter(line => line.includes('usage could not read'))
  assert.equal(unread().length, 1)
  assert.match(unread()[0], /usage could not read 2 Sessions: s-broken, s-broken2 \(first error: /)

  t.mock.timers.tick(60_000)
  await call('usage', { timeZone: 'Asia/Shanghai' })
  assert.equal(pages.filter(sessionId => sessionId === 's-orphan').length, 1)
  assert.equal(unread().length, 1)
})

test('usage diagnostics omit unavailable subagent descriptors but still report corrupt ones', async (t) => {
  const { call, ctx, stop } = start(undefined, {
    listedExtra: [
      { sessionId: 's-unsupported', parentSessionId: 's-b1', origin: 'subagent', projections: { kind: 'sequenced', asOfSeq: 1, values: {} } },
      { sessionId: 's-corrupt', parentSessionId: 's-b1', origin: 'subagent', projections: { kind: 'sequenced', asOfSeq: 1, values: {} } },
    ],
  })
  t.after(stop)
  const page = ctx.sessionController.page
  ctx.sessionController.page = async (request) => {
    const { childSessionId } = request.address
    if (childSessionId === 's-unsupported' || childSessionId === 's-corrupt') {
      const reason = childSessionId === 's-unsupported' ? 'unsupported' : 'corrupt'
      throw Object.assign(new Error(`subagent descriptor is ${reason === 'unsupported' ? 'unavailable' : 'corrupt'}`), {
        code: 'subagent/catalog-diagnostic',
        details: { reason },
      })
    }
    return page(request)
  }
  const view = (await call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(view)['Chief/chat'], 160 + 220 + 10)
  const { entries } = (await call('diagnostics', {})).value
  assert.deepEqual(entries.map(entry => entry.text).filter(line => line.startsWith('usage could not read')), [
    'usage could not read 1 Session: s-corrupt (first error: Error: subagent descriptor is corrupt)',
  ])
})

// #654: a Session with no Agent attached seals once read to its tip, at the checkpoint
// watermark its listing shows. Later scans skip it without a read while that watermark
// stands; a warm scan clears the seal, and a moved watermark means the log grew.
test('a cold Session seals at its checkpoint watermark and is read again once it warms or the watermark moves', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10 * HOUR })
  const logX = [header('kimi', 'k3'), message(1, 0, usage(40, 4), 2 * HOUR)]
  const { call, ctx, stop } = start(undefined, { logsExtra: { 's-x': logX } })
  t.after(stop)
  let reads = 0
  const projections = ctx.sessionController.projections
  ctx.sessionController.projections = async (request) => {
    if (request.sessionId === 's-x') reads += 1
    return projections(request)
  }
  let agentAvailable = false
  let watermark = 1
  ctx.sessionController.list = async () => ({
    items: [{ sessionId: 's-x', agentAvailable, running: false, projections: { kind: 'cached', asOfSeq: watermark, values: {} } }],
  })
  const scan = async () => {
    t.mock.timers.tick(60_000)
    return (await call('usage', { timeZone: 'Asia/Shanghai' })).value
  }
  // First scan: cold but never read, so read once and sealed.
  await call('usage', { timeZone: 'Asia/Shanghai' })
  assert.equal(reads, 1)
  // Still cold at the same watermark: the seal skips it without any read.
  await scan()
  assert.equal(reads, 1)
  // Listed warm, a scan reads it and clears the seal, since it may run.
  agentAvailable = true
  await scan()
  assert.equal(reads, 2)
  // Cold again: read once more, then sealed at the watermark and skipped.
  agentAvailable = false
  await scan()
  assert.equal(reads, 3)
  await scan()
  assert.equal(reads, 3)
  // The log grew and its checkpoint moved on: read again, and the new calls count.
  logX.push({ ...message(2, 0, usage(7, 7)), seq: 2 })
  watermark = 2
  const view = await scan()
  assert.equal(reads, 4)
  assert.equal(totals(view)['other/chat'], 44 + 14)
  await scan()
  assert.equal(reads, 4)
})

// The ledger of the previous version has no seal watermark; it is kept, not rebuilt.
test('a ledger from the previous version keeps its metered calls and gains the seal watermark', async (t) => {
  const first = start()
  const { home } = first
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const chunk = { type: 'usage', usage: usage(1000, 100) }
  await drain(first.meter({ sessionId: 's-b1', purpose: 'compaction', provider: 'deepseek', model: 'v4-flash', messages: [] }, async function* () { yield chunk }))
  await first.call('usage', { timeZone: 'Asia/Shanghai' })
  await first.ctx.dispose()
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'usage.sqlite'))
  db.exec('DROP TRIGGER calls_insert; DROP TRIGGER calls_delete; DROP TRIGGER calls_replace; DROP TABLE call_slots; ALTER TABLE marks DROP COLUMN listed; PRAGMA user_version = 2')
  db.close()

  const second = start(home)
  const view = (await second.call('usage', { timeZone: 'Asia/Shanghai' })).value
  await second.ctx.dispose()
  assert.equal(totals(view)['Chief/compaction'], 1100)
  assert.equal(totals(view)['Chief/chat'], 160 + 220 + 10)
  assert.deepEqual(second.warnings, [])
})

test('a cached projection watermark beyond the log is not used as a page cursor', async (t) => {
  const { call, ctx, stop, warnings } = start(undefined, {
    listedExtra: [{ sessionId: 's-x', projections: { kind: 'cached', asOfSeq: 202, values: {} } }],
  })
  t.after(stop)
  const page = ctx.sessionController.page
  ctx.sessionController.page = async (request) => {
    if (request.address.sessionId === 's-x' && request.throughSeq > 1) throw new Error(`session page through seq ${request.throughSeq} is past cursor 1`)
    return page(request)
  }
  const view = (await call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(view)['other/chat'], 44)
  assert.deepEqual(warnings, [])
})

test('a cached projection watermark behind the log does not omit later usage', async (t) => {
  const { call, stop, warnings } = start(undefined, {
    listedExtra: [{ sessionId: 's-x', projections: { kind: 'cached', asOfSeq: 0, values: {} } }],
  })
  t.after(stop)
  const view = (await call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(view)['other/chat'], 44)
  assert.deepEqual(warnings, [])
})

test('a sequenced projection watermark cuts the page without another projection read', async (t) => {
  const { call, ctx, stop } = start(undefined, {
    listedExtra: [{ sessionId: 's-x', projections: { kind: 'sequenced', asOfSeq: 1, values: {} } }],
  })
  t.after(stop)
  const projections = ctx.sessionController.projections
  ctx.sessionController.projections = async (request) => {
    assert.notEqual(request.sessionId, 's-x')
    return projections(request)
  }
  const view = (await call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(view)['other/chat'], 44)
})

test('a projection hint without a sequence space is not used as a page cursor', async (t) => {
  const { call, stop } = start(undefined, {
    listedExtra: [{ sessionId: 's-x', projections: { asOfSeq: 0, values: {} } }],
  })
  t.after(stop)
  const view = (await call('usage', { timeZone: 'Asia/Shanghai' })).value
  assert.equal(totals(view)['other/chat'], 44)
})

test('foldCalls preserves multi-step local CLI usage.calls and recovers pre-PR local stream steps without inflating non-local providers', () => {
  const localClaude = foldCalls([
    header('local-claude-code', 'sonnet'),
    message(1, 0, { inputTokens: 120_000, cacheReadTokens: 4_800_000, cacheWriteTokens: 80_000, outputTokens: 15_000, calls: 24 }, 1000),
  ])
  assert.equal(localClaude.rows.length, 1)
  assert.equal(localClaude.rows[0].input, 120_000)
  assert.equal(localClaude.rows[0].cacheRead, 4_800_000)
  assert.equal(localClaude.rows[0].cacheWrite, 80_000)
  assert.equal(localClaude.rows[0].output, 15_000)
  assert.equal(localClaude.rows[0].calls, 24)

  // Historical local-agent log (before `usage.calls` existed): Codex emitted one
  // cumulative running-sum usage chunk per internal step, plus a possible duplicate.
  const prePrCodex = foldCalls([
    header('local-codex-cli', 'gpt-5'),
    {
      type: 'assistant/message',
      time: 2000,
      data: {
        turn: 1,
        step: 0,
        usage: { inputTokens: 45_000, cacheReadTokens: 120_000, outputTokens: 900 },
        stream: [
          { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 15_000, cacheReadTokens: 30_000, outputTokens: 200 } } },
          { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 30_000, cacheReadTokens: 70_000, outputTokens: 500 } } },
          // Duplicate unchanged chunk must not inflate calls.
          { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 30_000, cacheReadTokens: 70_000, outputTokens: 500 } } },
          { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 45_000, cacheReadTokens: 120_000, outputTokens: 900 } } },
        ],
      },
    },
  ])
  assert.equal(prePrCodex.rows[0].calls, 3)
  assert.equal(prePrCodex.rows[0].input, 45_000)

  // Non-local provider (Anthropic emits message_start + message_delta usage chunks
  // for a single API call): must remain calls = 1.
  const anthropicSingle = foldCalls([
    header('anthropic', 'claude-sonnet'),
    {
      type: 'assistant/message',
      time: 3000,
      data: {
        turn: 1,
        step: 0,
        usage: { inputTokens: 10_000, outputTokens: 400 },
        stream: [
          { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 10_000, outputTokens: 0 } } },
          { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 10_000, outputTokens: 400 } } },
        ],
      },
    },
  ])
  assert.equal(anthropicSingle.rows[0].calls, 1)
})

test('SQLite v5 call_slots triggers and usageView accurately sum, replace, and delete multi-call rows', async (t) => {
  const { ledger, db } = await openBook(t)
  ledger.commit('s-cli', {
    rows: [
      callRow('cli-1', { session: 's-cli', provider: 'local-claude-code', model: 'sonnet', input: 50_000, cacheRead: 2_000_000, output: 4_000, calls: 15 }),
      callRow('cli-2', { session: 's-cli', provider: 'local-claude-code', model: 'sonnet', input: 10_000, cacheRead: 400_000, output: 1_000, calls: 3 }),
    ],
    mark: callMark,
  })
  checkSlots(ledger, db)
  assert.equal(ledger.groups()[0].calls, 18)
  assert.equal(ledger.groups()[0].cacheRead, 2_400_000)

  // Replacing a multi-call row updates call_slots by the exact delta.
  ledger.commit('s-cli', {
    rows: [callRow('cli-1', { session: 's-cli', provider: 'local-claude-code', model: 'sonnet', input: 60_000, cacheRead: 2_500_000, output: 5_000, calls: 20 })],
    mark: callMark,
  })
  checkSlots(ledger, db)
  assert.equal(ledger.groups()[0].calls, 23)

  // Resetting deletes logged rows and prunes call_slots when calls drops to 0.
  ledger.commit('s-cli', { reset: true, rows: [], mark: callMark })
  checkSlots(ledger, db)
  assert.deepEqual(ledger.groups(), [])

  // End-to-end usageView carries summed multi-step calls for local CLI sessions.
  const { call, stop } = start(undefined, {
    listedExtra: [{ sessionId: 's-local-cli', projections: { kind: 'sequenced', asOfSeq: 2, values: {} } }],
    logsExtra: {
      's-local-cli': [
        header('local-claude-code', 'sonnet'),
        message(1, 0, { inputTokens: 80_000, cacheReadTokens: 3_000_000, outputTokens: 6_000, calls: 19 }, HOUR),
      ],
    },
  })
  t.after(stop)
  const view = (await call('usage', { timeZone: 'Asia/Shanghai' })).value
  const cliModelIdx = view.models.findIndex(m => m.provider === 'local-claude-code' && m.model === 'sonnet')
  assert.ok(cliModelIdx >= 0)
  const cliRow = view.rows.find(r => r[2] === cliModelIdx)
  assert.ok(cliRow)
  assert.equal(cliRow[4], 80_000)
  assert.equal(cliRow[5], 3_000_000)
  assert.equal(cliRow[7], 6_000)
  assert.equal(cliRow[8], 19)
})

test('usage ledger does not open or leak usage.sqlite while or after disposing', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-dispose-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const ctx = fakeContext()
  ctx.sessionController = { list: async () => ({ items: [] }), page: async () => ({ records: [], hasMore: false }), projections: async () => null }
  const rt = {
    ctx,
    home,
    state: { revision: 1, bots: {}, rooms: {}, agents: {} },
    load: async () => {},
    hasLoaded: () => true,
    chatOf: id => id,
    roomOf: () => undefined,
    botOf: () => undefined,
    own: () => undefined,
    cachedCatalog: () => [],
    warn: (...args) => assert.fail(`unexpected warn: ${args.join(' ')}`),
  }
  installUsage(rt)
  // recordUsage() invokes openLedger() synchronously so `opening` is genuinely in flight when dispose() runs.
  rt.recordUsage({ sessionId: 'b', kind: 'chat', provider: 'deepseek', model: 'v4', usage: usage(10, 5) })
  const viewInFlight = rt.usageView({ timeZone: 'UTC' })
  await ctx.dispose()
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  await viewInFlight
  // Post-dispose calls must fall back cleanly without recreating home or usage.sqlite.
  rt.recordUsage({ sessionId: 'b', kind: 'chat', provider: 'deepseek', model: 'v4', usage: usage(20, 10) })
  const after = await rt.usageView({ timeZone: 'UTC' })
  assert.deepEqual(after.rows, [])
  assert.equal(existsSync(join(home, 'usage.sqlite')), false)
  assert.equal(existsSync(home), false)
})

test('usage scan aborting on dispose never touches closed ledger or warns, and active metered streams flush before close', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-scan-dispose-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  let releasePage
  const ctx = fakeContext()
  ctx.sessionController = {
    list: async () => ({ items: [{ sessionId: 's-slow', projections: { kind: 'sequenced', asOfSeq: 1 } }] }),
    projections: async () => ({ asOfSeq: 1 }),
    page: async (_req, signal) => new Promise((resolve, reject) => {
      releasePage = () => resolve({ records: [{ event: header('deepseek', 'v4') }, { event: message(1, 0, usage(50, 5), HOUR) }], hasMore: false })
      signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
    }),
  }
  const rt = {
    ctx,
    home,
    state: { revision: 1, bots: {}, rooms: {}, agents: {} },
    load: async () => {},
    hasLoaded: () => true,
    chatOf: id => id,
    roomOf: () => undefined,
    botOf: () => undefined,
    own: () => undefined,
    cachedCatalog: () => [],
    warn: (...args) => assert.fail(`unexpected warn during dispose: ${args.join(' ')}`),
  }
  installUsage(rt)
  // Start a metered auxiliary stream (e.g. image reading) and receive its usage chunk before finalization.
  const meter = ctx.listeners.get('llm/stream').at(-1)
  let releaseStream
  const stream = meter(
    { sessionId: 'b1', purpose: 'image', provider: 'deepseek', model: 'v4-vision', messages: [] },
    async function* () {
      yield { type: 'usage', usage: usage(600, 20) }
      await new Promise(resolve => { releaseStream = resolve })
    },
  )
  // Kick off usageView() so openLedger() opens usage.sqlite and scan() blocks inside sessionController.page().
  const scanning = rt.usageView({ timeZone: 'UTC' })
  const firstChunk = await stream.next()
  assert.equal(firstChunk.value.type, 'usage')
  const streamDone = stream.next()
  while (releasePage === undefined || releaseStream === undefined) await new Promise(resolve => setTimeout(resolve, 5))
  // Disposing must flush the active meter's 600 tokens before closing SQLite and abort scan() without warning.
  await ctx.dispose()
  releasePage()
  releaseStream()
  await streamDone
  await scanning

  // Reopen usage.sqlite directly and verify the 600 tokens from the active metered stream survived unload.
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'usage.sqlite'))
  try {
    const row = db.prepare("SELECT input, output FROM calls WHERE kind = 'image'").get()
    assert.deepEqual({ input: row?.input, output: row?.output }, { input: 600, output: 20 })
  } finally {
    db.close()
  }
})

test('usage incrementally syncs a session on turn/end into usage.sqlite without waiting for usageView', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-turn-sync-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  let pageCalls = 0
  ctx.sessionController = {
    list: async () => ({ items: [] }),
    projections: async ({ sessionId }) => (sessionId === 's-live' ? { asOfSeq: 1 } : null),
    page: async ({ address }) => {
      pageCalls += 1
      assert.equal(address.sessionId, 's-live')
      return {
        records: [
          { event: { ...header('openai-chatgpt', 'gpt-6.2-sol'), seq: 0 } },
          { event: { ...message(1, 0, { inputTokens: 10_000, cacheReadTokens: 9_800, outputTokens: 120 }, HOUR), seq: 1 } },
        ],
        hasMore: false,
      }
    },
  }
  const rt = {
    ctx,
    home,
    config: { usageTurnSyncDelayMs: 0 },
    state: { revision: 1, bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's-live' } }, rooms: {}, agents: {} },
    load: async () => {},
    hasLoaded: () => true,
    readOnly: () => undefined,
    chatOf: id => (id === 'b1' ? 's-live' : id),
    roomOf: () => undefined,
    botOf: id => (id === 'b1' ? rt.state.bots.b1 : undefined),
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    cachedCatalog: () => [],
    warn: (...args) => assert.fail(`unexpected warn: ${args.join(' ')}`),
  }
  installUsage(rt)
  const onEvent = ctx.listeners.get('session/event').at(-1)
  assert.equal(typeof onEvent, 'function')
  // Subagent turn/end must be skipped without calling projections/page on a root address.
  onEvent({ id: 's-sub', origin: 'subagent' }, { type: 'turn/end' })
  // Two rapid turn/end events coalesce into one incremental sync.
  onEvent({ id: 's-live' }, { type: 'turn/end' })
  onEvent({ id: 's-live' }, { type: 'turn/end' })
  const deadline = Date.now() + 2000
  while (pageCalls === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(pageCalls, 1)

  // A turn/end arriving while a sync is in flight queues a follow-up sync instead of dropping.
  let releaseSecondPage
  let inFlightCalls = 0
  ctx.sessionController.projections = async () => ({ asOfSeq: inFlightCalls === 0 ? 2 : 3 })
  ctx.sessionController.page = async ({ throughSeq }) => {
    inFlightCalls += 1
    if (inFlightCalls === 1) {
      await new Promise(resolve => { releaseSecondPage = resolve })
      return { records: [{ event: { ...message(2, 0, { inputTokens: 1000, cacheReadTokens: 900, outputTokens: 20 }, HOUR), seq: 2 } }], hasMore: false }
    }
    assert.equal(throughSeq, 3)
    return { records: [{ event: { ...message(3, 0, { inputTokens: 2000, cacheReadTokens: 1900, outputTokens: 30 }, HOUR), seq: 3 } }], hasMore: false }
  }
  onEvent({ id: 's-live' }, { type: 'turn/end' })
  while (releaseSecondPage === undefined) await new Promise(resolve => setTimeout(resolve, 5))
  onEvent({ id: 's-live' }, { type: 'turn/end' })
  releaseSecondPage()
  const deadline2 = Date.now() + 2000
  while (inFlightCalls < 2 && Date.now() < deadline2) await new Promise(resolve => setTimeout(resolve, 10))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(inFlightCalls, 2)

  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'usage.sqlite'))
  try {
    const rows = db.prepare("SELECT session, provider, model, kind, input, cache_read, output FROM calls WHERE kind = 'turn' ORDER BY key").all()
    assert.equal(rows.length, 3)
    assert.deepEqual(
      { session: rows[0]?.session, provider: rows[0]?.provider, model: rows[0]?.model, kind: rows[0]?.kind, input: rows[0]?.input, cache_read: rows[0]?.cache_read, output: rows[0]?.output },
      { session: 's-live', provider: 'openai-chatgpt', model: 'gpt-6.2-sol', kind: 'turn', input: 10_000, cache_read: 9_800, output: 120 },
    )
    assert.equal(rows[2]?.input, 2000)
    const owner = db.prepare('SELECT owner, name FROM owners WHERE session = ?').get('s-live')
    assert.deepEqual({ owner: owner?.owner, name: owner?.name }, { owner: 'b1', name: 'Chief' })
  } finally {
    db.close()
  }
})

// #2668: helper mounting realistic DSH sessionPersistence + sessionQuery.observeSession.
function startWithPersistence(home, { sessions, config = {}, liveIds = new Set(), corruptIds = new Map(), missingIds = new Set(), observeDelayMs = 0, observeGate } = {}) {
  home ??= mkdtempSync(join(tmpdir(), 'ds-bot-usage-inc-'))
  const warnings = []
  const observed = []
  let controllerProjectionsCalls = 0
  let controllerPageCalls = 0
  const liveMap = {
    get: id => (liveIds.has(id) ? { id } : undefined),
  }
  const persistence = {
    list: async () => Object.entries(sessions).map(([id, entry]) => ({
      header: { id, createdAt: entry.updatedAt ?? 1, cwd: '/workspace' },
      revision: entry.revision,
      sizeBytes: entry.sizeBytes ?? 1024,
    })),
  }
  const sessionQuery = {
    observeSession: async (sessionId, options) => {
      assert.equal(options?.projectionMode, 'none', 'usage scan must observe cold sessions without hydrating projections')
      if (observeGate) {
        await new Promise((resolve) => {
          if (options?.signal?.aborted) { resolve(); return }
          const onAbort = () => resolve()
          options?.signal?.addEventListener('abort', onAbort, { once: true })
          Promise.resolve(observeGate).then(() => {
            options?.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
      }
      if (observeDelayMs > 0) await new Promise(resolve => setTimeout(resolve, observeDelayMs))
      if (options?.signal?.aborted) {
        const err = new Error('aborted')
        err.code = 'SESSION_QUERY_ABORTED'
        throw err
      }
      observed.push(sessionId)
      if (missingIds.has(sessionId) || !Object.hasOwn(sessions, sessionId)) {
        const err = new Error(`session "${sessionId}" not found`)
        err.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
        throw err
      }
      if (corruptIds.has(sessionId)) {
        const err = new Error(`stored session "${sessionId}" is corrupt: ${corruptIds.get(sessionId)}`)
        err.code = 'SESSION_QUERY_CORRUPT_SESSION'
        throw err
      }
      const entry = sessions[sessionId]
      const events = entry.events.map((event, seq) => ({ ...event, seq }))
      let disposed = false
      return {
        source: liveIds.has(sessionId) ? 'live' : 'prepared',
        header: { id: sessionId, createdAt: entry.updatedAt ?? 1, cwd: '/workspace' },
        events,
        cursor: events.length - 1,
        revision: liveIds.has(sessionId) ? undefined : entry.revision,
        [Symbol.dispose]() { disposed = true },
        get disposed() { return disposed },
      }
    },
  }
  const ctx = fakeContext({
    services: {
      sessionPersistence: persistence,
      sessionQuery,
      sessions: liveMap,
    },
  })
  ctx.logger.warn = (template, ...args) => warnings.push([template, ...args])
  ctx.sessionController = {
    list: async () => ({
      items: Object.entries(sessions).map(([sessionId, entry]) => ({
        sessionId,
        updatedAt: entry.updatedAt ?? 1,
        agentAvailable: liveIds.has(sessionId),
        running: false,
        blank: entry.blank === true,
        ...(entry.projections ? { projections: entry.projections } : {}),
      })),
    }),
    projections: async () => { controllerProjectionsCalls += 1; return null },
    page: async () => { controllerPageCalls += 1; return { records: [], hasMore: false } },
  }
  const rt = {
    ctx,
    home,
    config: { usageRescanAfterMs: 0, ...config },
    state: { revision: 1, bots: {}, rooms: {}, agents: {} },
    load: async () => {},
    hasLoaded: () => true,
    readOnly: () => undefined,
    chatOf: id => id,
    roomOf: () => undefined,
    botOf: () => undefined,
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    cachedCatalog: () => [],
    warn: (...args) => warnings.push(args),
  }
  installUsage(rt)
  return {
    rt,
    ctx,
    home,
    observed,
    warnings,
    controllerCalls: () => ({ projections: controllerProjectionsCalls, page: controllerPageCalls }),
    stop: async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('usage persists file-revision marks so unchanged cold sessions without cached projections are skipped across scans and restarts', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-rev-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const sessions = {
    's-1': { revision: '1:101:512:1000:1000', updatedAt: 100, events: [header('deepseek', 'v4-flash'), message(1, 0, usage(100, 10, 50), HOUR)] },
    's-2': { revision: '1:102:640:2000:2000', updatedAt: 200, events: [header('deepseek', 'v4-pro'), message(1, 0, usage(200, 20), 2 * HOUR)] },
    's-empty-log': { revision: '1:103:64:3000:3000', updatedAt: 300, events: [] },
  }
  const first = startWithPersistence(home, { sessions })
  const view1 = await first.rt.usageView({ timeZone: 'UTC' })
  assert.equal(view1.scanning, false)
  assert.equal(totals(view1)['other/chat'], 160 + 220)
  assert.equal(first.observed.length, 3)
  assert.deepEqual(first.controllerCalls(), { projections: 0, page: 0 })

  // Second scan in same process: every cold session hits the persisted revision cache with 0 reads.
  first.observed.length = 0
  const view2 = await first.rt.usageView({ timeZone: 'UTC' })
  assert.equal(totals(view2)['other/chat'], 160 + 220)
  assert.deepEqual(first.observed, [])
  await first.ctx.dispose()

  // Cold restart on the same home: still 0 log reads for unchanged sessions.
  const second = startWithPersistence(home, { sessions })
  const view3 = await second.rt.usageView({ timeZone: 'UTC' })
  assert.equal(totals(view3)['other/chat'], 160 + 220)
  assert.deepEqual(second.observed, [])
  assert.deepEqual(second.warnings, [])
  await second.ctx.dispose()
})

test('incremental re-scan reads only modified sessions and matches a cold full scan with exact numerical parity', async (t) => {
  const sessions = {}
  for (let i = 0; i < 40; i += 1) {
    sessions[`s-old-${i}`] = {
      revision: `1:${i}:400:1000:1000`,
      updatedAt: 1000 + i,
      events: [header('deepseek', 'v4-flash'), message(1, 0, usage(50 + i, 5, 10), HOUR)],
    }
  }
  sessions['s-grow'] = {
    revision: '1:999:500:5000:5000',
    updatedAt: 5000,
    events: [
      header('deepseek', 'v4-flash'),
      streamed('assistant/attempt', 1, 0, usage(10, 0), HOUR),
      { type: 'llm/retry-started', time: HOUR, data: { turn: 1, step: 0 } },
    ],
  }
  const incremental = startWithPersistence(undefined, { sessions })
  t.after(incremental.stop)
  await incremental.rt.usageView({ timeZone: 'UTC' })
  assert.equal(incremental.observed.length, 41)

  // Grow only `s-grow`: retry settles, model changes, and a second turn lands.
  incremental.observed.length = 0
  sessions['s-grow'] = {
    revision: '1:999:920:6000:6000',
    updatedAt: 6000,
    events: [
      ...sessions['s-grow'].events,
      message(1, 0, usage(25, 4, 8), HOUR),
      header('deepseek', 'v4-pro'),
      message(2, 0, usage(120, 30, 40), 2 * HOUR),
    ],
  }
  const incView = await incremental.rt.usageView({ timeZone: 'UTC' })
  assert.deepEqual(incremental.observed, ['s-grow'], 'only the modified session must be re-read')

  // Compare against a fresh cold-cache full scan of the exact same final sessions.
  const fresh = startWithPersistence(undefined, { sessions })
  t.after(fresh.stop)
  const coldView = await fresh.rt.usageView({ timeZone: 'UTC' })
  assert.deepEqual(incView.rows, coldView.rows)
  assert.deepEqual(incView.models, coldView.models)
  assert.deepEqual(incView.owners, coldView.owners)
  assert.deepEqual(incView.kinds, coldView.kinds)
})

test('truncated or replaced session files reset stale logged rows while keeping metered calls', async (t) => {
  const sessions = {
    's-trunc': {
      revision: '1:50:1000:1000:1000',
      updatedAt: 1000,
      events: [
        header('deepseek', 'v4-flash'),
        message(1, 0, usage(400, 40, 60), HOUR),
        message(2, 0, usage(500, 50, 50), 2 * HOUR),
      ],
    },
  }
  const env = startWithPersistence(undefined, { sessions })
  t.after(env.stop)
  env.rt.recordUsage({ sessionId: 's-trunc', kind: 'compaction', provider: 'deepseek', model: 'v4-flash', usage: usage(300, 30) })
  const before = await env.rt.usageView({ timeZone: 'UTC' })
  assert.equal(totals(before)['other/chat'], 1100)
  assert.equal(totals(before)['other/compaction'], 330)

  // Truncate/replace `s-trunc` to fewer events with a new revision.
  sessions['s-trunc'] = {
    revision: '1:50:320:2000:2000',
    updatedAt: 2000,
    events: [
      header('deepseek', 'v4-flash'),
      message(1, 0, usage(100, 10, 0), HOUR),
    ],
  }
  const after = await env.rt.usageView({ timeZone: 'UTC' })
  assert.equal(totals(after)['other/chat'], 110)
  assert.equal(totals(after)['other/compaction'], 330)

  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(env.home, 'usage.sqlite'))
  try {
    const logged = db.prepare("SELECT SUM(input + cache_read + cache_write + output) AS total FROM calls WHERE session = 's-trunc' AND live = 0").get()
    assert.equal(logged.total, 110)
  } finally {
    db.close()
  }
})

test('deleted sessions prune stale marks cleanly and corrupt files are skipped until their revision changes', async (t) => {
  const corruptIds = new Map([['s-corrupt', 'bad zstd frame']])
  const missingIds = new Set()
  const sessions = {
    's-keep': { revision: '1:1:400:1000:1000', updatedAt: 1000, events: [header('deepseek', 'v4-flash'), message(1, 0, usage(100, 10), HOUR)] },
    's-del': { revision: '1:2:400:1000:1000', updatedAt: 1000, events: [header('deepseek', 'v4-flash'), message(1, 0, usage(200, 20), HOUR)] },
    's-mid-del': { revision: '1:3:400:1000:1000', updatedAt: 1000, events: [header('deepseek', 'v4-flash'), message(1, 0, usage(50, 5), HOUR)] },
    's-corrupt': { revision: '1:4:400:1000:1000', updatedAt: 1000, events: [] },
  }
  const env = startWithPersistence(undefined, { sessions, corruptIds, missingIds })
  t.after(env.stop)

  const view1 = await env.rt.usageView({ timeZone: 'UTC' })
  assert.equal(totals(view1)['other/chat'], 110 + 220 + 55)
  assert.equal(env.warnings.length, 1)

  // Second scan with unchanged corrupt revision: corrupt file is NOT re-read and does NOT warn again.
  env.observed.length = 0
  await env.rt.usageView({ timeZone: 'UTC' })
  assert.deepEqual(env.observed, [])
  assert.equal(env.warnings.length, 1)

  // Delete `s-del` from persistence/list, vanish `s-mid-del` mid-scan, and repair `s-corrupt` at a new revision.
  delete sessions['s-del']
  sessions['s-mid-del'].revision = '1:3:401:2000:2000'
  missingIds.add('s-mid-del')
  corruptIds.delete('s-corrupt')
  sessions['s-corrupt'] = {
    revision: '1:4:512:3000:3000',
    updatedAt: 3000,
    events: [header('deepseek', 'v4-flash'), message(1, 0, usage(70, 7), HOUR)],
  }
  const view2 = await env.rt.usageView({ timeZone: 'UTC' })
  // Historical calls of deleted sessions remain billed, and the repaired session's tokens now count.
  assert.equal(totals(view2)['other/chat'], 110 + 220 + 55 + 77)
  assert.equal(env.warnings.length, 1, 'deleted mid-scan session must not warn')

  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(env.home, 'usage.sqlite'))
  try {
    const marked = db.prepare('SELECT session FROM marks ORDER BY session').all().map(row => row.session)
    assert.deepEqual(marked, ['s-corrupt', 's-keep'])
  } finally {
    db.close()
  }
})

test('usage scan prioritizes live and newest sessions, yields cooperatively without blocking startup, and skips 2,600 cached sessions in O(1)', async (t) => {
  // Part A: Non-blocking startup + newest/live priority + cooperative event-loop yielding.
  const slowSessions = {}
  for (let i = 0; i < 20; i += 1) {
    slowSessions[`s-${i}`] = {
      revision: `1:${i}:500:${i}:${i}`,
      updatedAt: i * 1000,
      events: [header('deepseek', 'v4-flash'), message(1, 0, usage(10, 1), HOUR)],
    }
  }
  let releaseGate
  const observeGate = new Promise((resolve) => { releaseGate = resolve })
  const slowEnv = startWithPersistence(undefined, {
    sessions: slowSessions,
    liveIds: new Set(['s-0']),
    observeDelayMs: 8,
    observeGate,
    config: { usageScanParallel: 2, usageViewWaitMs: 25, usageScanSliceMs: 1 },
  })

  let timerTicks = 0
  const ticker = setInterval(() => { timerTicks += 1 }, 5)
  t.after(async () => {
    clearInterval(ticker)
    releaseGate()
    await slowEnv.stop()
  })
  // Cold call opens the SQLite ledger while the scan is held at observeGate; returning
  // with scanning=true and 0 completed observations proves usageView does not block on
  // the scan even if cold SQLite WAL setup on Windows CI exceeds 500ms.
  const started = performance.now()
  const partial = await slowEnv.rt.usageView({ timeZone: 'UTC' })
  const viewElapsed = performance.now() - started
  assert.equal(partial.scanning, true, 'usageView must return early while a large scan continues in background')
  assert.equal(slowEnv.observed.length, 0, 'usageView must return while gated scan is still in progress')
  assert.ok(viewElapsed < 5_000, `cold usageView waited too long (${viewElapsed}ms)`)

  // Warm call with the ledger already open and the scan still gated must respect viewWaitMs.
  const warmViewStart = performance.now()
  const warmPartial = await slowEnv.rt.usageView({ timeZone: 'UTC' })
  const warmViewElapsed = performance.now() - warmViewStart
  assert.equal(warmPartial.scanning, true, 'warm usageView must return early while scan continues')
  assert.ok(warmViewElapsed < 1_000, `warm usageView waited too long (${warmViewElapsed}ms)`)

  // Release the gate and verify the background scan finishes while keeping the event loop responsive.
  timerTicks = 0
  releaseGate()
  const finishDeadline = Date.now() + 5000
  let done = warmPartial
  while (done.scanning && Date.now() < finishDeadline) {
    await new Promise(resolve => setTimeout(resolve, 15))
    done = await slowEnv.rt.usageView({ timeZone: 'UTC' })
  }
  clearInterval(ticker)
  assert.equal(done.scanning, false)
  assert.ok(timerTicks >= 2, `event loop was starved during scan (ticks=${timerTicks})`)
  assert.equal(slowEnv.observed[0], 's-0', 'live sessions must be prioritized first')
  assert.equal(slowEnv.observed[1], 's-19', 'newest cold sessions must be scanned before older ones')
  assert.equal(totals(done)['other/chat'], 20 * 11)

  // Part B: 2,600-session scale benchmark matching #2668.
  const many = {}
  for (let i = 0; i < 2600; i += 1) {
    many[`sess-${i}`] = {
      revision: `2:${i}:1024:${i}:${i}`,
      updatedAt: 10_000 + i,
      events: [header('deepseek', 'v4-flash'), message(1, 0, usage(100, 10), HOUR)],
    }
  }
  const scaleEnv = startWithPersistence(undefined, {
    sessions: many,
    config: { usageViewWaitMs: 10_000 },
  })
  t.after(scaleEnv.stop)

  const coldStart = performance.now()
  const cold = await scaleEnv.rt.usageView({ timeZone: 'UTC' })
  const coldMs = performance.now() - coldStart
  assert.equal(cold.scanning, false)
  assert.equal(totals(cold)['other/chat'], 2600 * 110)
  assert.equal(scaleEnv.observed.length, 2600)
  assert.ok(coldMs < 15_000, `2600-session cold scan took ${coldMs}ms`)

  // Warm rescan of 2,600 unchanged sessions: 0 log reads, fast O(1) cache hit.
  scaleEnv.observed.length = 0
  const warmStart = performance.now()
  const warm = await scaleEnv.rt.usageView({ timeZone: 'UTC' })
  const warmMs = performance.now() - warmStart
  assert.equal(warm.scanning, false)
  assert.equal(totals(warm)['other/chat'], 2600 * 110)
  assert.equal(scaleEnv.observed.length, 0, 'warm scan must read 0 unchanged sessions')
  assert.ok(warmMs < 2_000, `2600-session warm scan took ${warmMs}ms`)
})

test('upgraded v5 sealed marks backfill disk revision without re-reading unchanged logs', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-v5-backfill-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const sessions = {
    's-legacy': {
      revision: '1:77:512:1000:1000',
      updatedAt: 1000,
      projections: { kind: 'cached', asOfSeq: 1, values: {} },
      events: [header('deepseek', 'v4-flash'), message(1, 0, usage(90, 10), HOUR)],
    },
  }
  // Seed a v5-style ledger where `s-legacy` was sealed by `listed` watermark without `revision`.
  const first = startWithPersistence(home, { sessions })
  await first.rt.usageView({ timeZone: 'UTC' })
  await first.ctx.dispose()
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'usage.sqlite'))
  db.exec('ALTER TABLE marks DROP COLUMN revision; PRAGMA user_version = 5')
  db.close()

  // Reopen on v6: matches legacy `listed` watermark, backfills `revision` with 0 log reads.
  const second = startWithPersistence(home, { sessions })
  const view = await second.rt.usageView({ timeZone: 'UTC' })
  assert.equal(totals(view)['other/chat'], 100)
  assert.deepEqual(second.observed, [])
  await second.ctx.dispose()

  const dbAfter = new DatabaseSync(join(home, 'usage.sqlite'))
  try {
    const row = dbAfter.prepare('SELECT revision FROM marks WHERE session = ?').get('s-legacy')
    assert.equal(row?.revision, '1:77:512:1000:1000')
  } finally {
    dbAfter.close()
  }
})

test('same-length replaced files and repaired ended segments re-fold when disk revision changes', async (t) => {
  const sessions = {
    'b1': {
      revision: '1:59:400:1000:1000',
      updatedAt: 1000,
      events: [header('deepseek', 'v4-flash'), message(1, 0, usage(10, 1), HOUR)],
    },
    's-same-len': {
      revision: '1:60:500:1000:1000',
      updatedAt: 1000,
      events: [header('deepseek', 'v4-flash'), message(1, 0, usage(100, 10), HOUR)],
    },
    's-ended': {
      revision: '1:61:500:1000:1000',
      updatedAt: 1000,
      events: [header('deepseek', 'v4-flash'), message(1, 0, usage(200, 20), HOUR)],
    },
  }
  const env = startWithPersistence(undefined, { sessions })
  t.after(env.stop)
  env.rt.state.bots = {
    b1: { id: 'b1', name: 'Chief', sessionId: 'b1', segments: [{ sessionId: 's-ended', endedAt: LONG_AGO }] },
  }
  env.rt.botOf = id => env.rt.state.bots[id]

  const before = await env.rt.usageView({ timeZone: 'UTC' })
  assert.equal(totals(before)['other/chat'], 110)
  assert.equal(totals(before)['Chief/chat'], 11 + 220)

  // Replace both files with the exact same event count (through === 1) at new revisions.
  env.observed.length = 0
  sessions['s-same-len'] = {
    revision: '1:60:520:2000:2000',
    updatedAt: 2000,
    events: [header('deepseek', 'v4-flash'), message(1, 0, usage(300, 30), HOUR)],
  }
  sessions['s-ended'] = {
    revision: '1:61:520:2000:2000',
    updatedAt: 2000,
    events: [header('deepseek', 'v4-flash'), message(1, 0, usage(500, 50), HOUR)],
  }
  const after = await env.rt.usageView({ timeZone: 'UTC' })
  assert.deepEqual(env.observed.sort(), ['s-ended', 's-same-len'])
  assert.equal(totals(after)['other/chat'], 330)
  assert.equal(totals(after)['Chief/chat'], 11 + 550)
})

test('direct persistence+sessions listing skips redundant sessionController.list and avoids reading lazy live events on no-op checks', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-direct-'))
  let disposeCtx
  t.after(async () => {
    await disposeCtx?.()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  let controllerListCalls = 0
  let liveEventsMaterialized = 0
  const coldEvents = [
    { ...header('deepseek', 'v4-flash'), seq: 0 },
    { ...message(1, 0, usage(80, 8), HOUR), seq: 1 },
  ]
  const liveEvents = [
    { ...header('deepseek', 'v4-pro'), seq: 0 },
    { ...message(1, 0, usage(40, 4), HOUR), seq: 1 },
  ]
  const liveSession = {
    id: 's-live',
    header: { id: 's-live', createdAt: 2000, cwd: '/workspace' },
    seq: liveEvents.length,
  }
  const ctx = fakeContext({
    services: {
      sessionPersistence: {
        list: async () => [
          { header: { id: 's-cold', createdAt: 1000, cwd: '/workspace' }, revision: '1:10:400:1000:1000' },
          { header: { id: 's-child', createdAt: 1500, cwd: '/workspace', parentSession: 's-live', origin: 'subagent' }, revision: '1:11:400:1000:1000' },
          { header: { id: 's-live', createdAt: 2000, cwd: '/workspace' }, revision: '1:12:400:1000:1000' },
        ],
      },
      sessions: {
        list: () => [liveSession],
        get: id => (id === 's-live' ? liveSession : undefined),
      },
      sessionQuery: {
        observeSession: async (sessionId) => {
          if (sessionId === 's-live') {
            return {
              source: 'live',
              header: liveSession.header,
              cursor: liveEvents.length - 1,
              get events() {
                liveEventsMaterialized += 1
                return liveEvents
              },
              [Symbol.dispose]() {},
            }
          }
          if (sessionId !== 's-cold' && sessionId !== 's-child') {
            const err = new Error(`session "${sessionId}" not found`)
            err.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
            throw err
          }
          return {
            source: 'prepared',
            header: { id: sessionId, createdAt: 1000, cwd: '/workspace' },
            cursor: coldEvents.length - 1,
            revision: sessionId === 's-cold' ? '1:10:400:1000:1000' : '1:11:400:1000:1000',
            events: coldEvents,
            [Symbol.dispose]() {},
          }
        },
      },
    },
  })
  ctx.sessionController = {
    list: async () => { controllerListCalls += 1; return { items: [] } },
    projections: async () => null,
    page: async () => ({ records: [], hasMore: false }),
  }
  const rt = {
    ctx,
    home,
    config: { usageRescanAfterMs: 0 },
    state: { revision: 1, bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's-live' } }, rooms: {}, agents: {} },
    load: async () => {},
    hasLoaded: () => true,
    readOnly: () => undefined,
    chatOf: id => (id === 'b1' ? 's-live' : id),
    roomOf: () => undefined,
    botOf: id => rt.state.bots[id],
    own: (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined),
    cachedCatalog: () => [],
    warn: (...args) => assert.fail(`unexpected warn: ${args.join(' ')}`),
  }
  installUsage(rt)
  disposeCtx = () => ctx.dispose()

  const view1 = await rt.usageView({ timeZone: 'UTC' })
  assert.equal(controllerListCalls, 0, 'direct persistence+sessions listing must not call sessionController.list')
  // Live session (44) + its subagent child (88) belong to Chief; cold session (88) is other.
  assert.equal(totals(view1)['Chief/chat'], 44 + 88)
  assert.equal(totals(view1)['other/chat'], 88)
  assert.equal(liveEventsMaterialized, 1)

  // Live session cursor unchanged: second scan hits cache and never materializes live events.
  await rt.usageView({ timeZone: 'UTC' })
  assert.equal(controllerListCalls, 0)
  assert.equal(liveEventsMaterialized, 1)

  // Even when `observeSession` is invoked directly on an unchanged live session (e.g. turn/end),
  // checking `cursor` first avoids materializing the lazy `events` getter.
  liveSession.seq = liveEvents.length
  const onEvent = ctx.listeners.get('session/event').at(-1)
  onEvent({ id: 's-live' }, { type: 'turn/end' })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(liveEventsMaterialized, 1)
})

test('real DSH zstd persistence + sessionQuery contract: incremental revision cache skips unchanged sessions across restarts', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-usage-dsh-contract-'))
  const home = join(root, 'home')
  const sessionsRoot = join(root, 'sessions')
  const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default
  const host = new Context()
  t.after(async () => {
    await host.fiber.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await host.plugin(PersistedSessionDataService)
  await host.plugin(SessionProjectionRegistry)
  await host.plugin(SessionStore)
  await host.plugin(SessionPersistence, { root: sessionsRoot })
  await host.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DSH services did not start')), 5000)
    host.inject(['sessions', 'sessionPersistence', 'sessionQuery'], () => {
      clearTimeout(timer)
      resolve()
    })
  })

  const makeHeader = (id, createdAt) => ({
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt,
    cwd: root,
    isSeeded: false,
    delegationDepth: 0,
  })
  const appendTurn = (session, turn, provider, model, inputTokens, outputTokens) => {
    session.append('turn/start', { turn })
    session.append('request/header', { reason: 'change', header: { config: { provider, model } } })
    session.append('step/start', { turn, step: 1 })
    session.append('assistant/message', {
      turn,
      step: 1,
      message: { id: `m-${turn}`, role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model', provider, model } },
      stream: [],
      usage: { inputTokens, outputTokens },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1, reason: 'done' })
    session.append('turn/end', { turn, reason: 'done' })
  }
  const writeSession = async (id, createdAt, build) => {
    const hdr = makeHeader(id, createdAt)
    const session = await createTestSession(t, hdr.id, { header: hdr })
    build(session)
    const handle = await host.sessionPersistence.create(hdr)
    try {
      await handle.append(session.snapshotEvents())
      await handle.flush()
    } finally {
      await handle.close()
    }
    return session
  }

  await writeSession('dsh-s1', 1000, s => appendTurn(s, 1, 'deepseek', 'v4-flash', 100, 20))
  const s2 = await writeSession('dsh-s2', 2000, s => appendTurn(s, 1, 'deepseek', 'v4-pro', 300, 40))

  const observed = []
  const origObserve = host.sessionQuery.observeSession.bind(host.sessionQuery)
  host.sessionQuery.observeSession = async (id, opts) => {
    observed.push(id)
    return origObserve(id, opts)
  }

  const mountUsage = () => {
    const ctx = fakeContext({
      services: {
        sessions: host.sessions,
        sessionPersistence: host.sessionPersistence,
        sessionQuery: host.sessionQuery,
      },
    })
    const rt = {
      ctx,
      home,
      config: { usageRescanAfterMs: 0 },
      state: { revision: 1, bots: {}, rooms: {}, agents: {} },
      load: async () => {},
      hasLoaded: () => true,
      readOnly: () => undefined,
      chatOf: id => id,
      roomOf: () => undefined,
      botOf: () => undefined,
      own: () => undefined,
      cachedCatalog: () => [],
      warn: (...args) => assert.fail(`unexpected warn: ${args.join(' ')}`),
    }
    installUsage(rt)
    return { rt, ctx }
  }

  // First cold scan reads both real zstd sessions.
  const run1 = mountUsage()
  const v1 = await run1.rt.usageView({ timeZone: 'UTC' })
  assert.equal(v1.scanning, false)
  assert.equal(totals(v1)['other/chat'], 120 + 340)
  assert.deepEqual(observed.sort(), ['dsh-s1', 'dsh-s2'])

  // Second scan in same process: 0 zstd reads.
  observed.length = 0
  const v2 = await run1.rt.usageView({ timeZone: 'UTC' })
  assert.equal(totals(v2)['other/chat'], 120 + 340)
  assert.deepEqual(observed, [])
  await run1.ctx.dispose()

  // Cold restart on same usage.sqlite: still 0 zstd reads.
  const run2 = mountUsage()
  const v3 = await run2.rt.usageView({ timeZone: 'UTC' })
  assert.equal(totals(v3)['other/chat'], 120 + 340)
  assert.deepEqual(observed, [])

  // Append a new turn to dsh-s2 on disk: only dsh-s2 is re-read and totals update cleanly.
  const beforeLen = s2.snapshotEvents().length
  appendTurn(s2, 2, 'deepseek', 'v4-pro', 50, 10)
  const delta = s2.snapshotEvents().slice(beforeLen)
  const handle = await host.sessionPersistence.open(SessionId('dsh-s2'), 'write')
  try {
    await handle.append(delta)
    await handle.flush()
  } finally {
    await handle.close()
  }

  const v4 = await run2.rt.usageView({ timeZone: 'UTC' })
  assert.deepEqual(observed, ['dsh-s2'])
  assert.equal(totals(v4)['other/chat'], 120 + 340 + 60)
  await run2.ctx.dispose()
})

test('Cordis-style throwing optional service access falls back to sessionController cleanly', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-cordis-'))
  let disposeBase
  t.after(async () => {
    await disposeBase?.()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const base = fakeContext()
  const strictOptional = new Set(['sessionPersistence', 'sessions', 'sessionProjectionCache', 'sessionProjections', 'sessionQuery'])
  const ctx = new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && strictOptional.has(prop)) {
        throw new Error(`cannot get property "${prop}" without inject`)
      }
      if (prop === 'get') {
        return name => (strictOptional.has(name) ? undefined : target.get?.(name))
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  const events = [
    { ...header('deepseek', 'v4-flash'), seq: 0 },
    { ...message(1, 0, usage(70, 5), HOUR), seq: 1 },
  ]
  base.sessionController = {
    list: async () => ({
      items: [{ sessionId: 's-ctrl', updatedAt: 1000, agentAvailable: false, running: false, blank: false }],
    }),
    projections: async () => ({ asOfSeq: 1, values: {} }),
    page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
  }
  const rt = {
    ctx,
    home,
    config: { usageRescanAfterMs: 0 },
    state: { revision: 1, bots: {}, rooms: {}, agents: {} },
    load: async () => {},
    hasLoaded: () => true,
    readOnly: () => undefined,
    chatOf: id => id,
    roomOf: () => undefined,
    botOf: () => undefined,
    own: () => undefined,
    cachedCatalog: () => [],
    warn: (...args) => assert.fail(`unexpected warn: ${args.join(' ')}`),
  }
  installUsage(rt)
  disposeBase = () => base.dispose()

  const view = await rt.usageView({ timeZone: 'UTC' })
  assert.equal(view.scanning, false)
  assert.equal(totals(view)['other/chat'], 75)
})

test('replacement log that grows and alters earlier events re-folds cleanly while preserving metered calls', async (t) => {
  const sessions = {
    's-grow': {
      revision: '1:80:400:1000:1000',
      updatedAt: 1000,
      events: [
        header('deepseek', 'v4-flash'),
        message(1, 0, usage(100, 0), HOUR),
      ],
    },
  }
  const env = startWithPersistence(undefined, { sessions })
  t.after(env.stop)

  const before = await env.rt.usageView({ timeZone: 'UTC' })
  assert.equal(totals(before)['other/chat'], 100)

  // Replace the log at a new revision: longer (seq 0..2), AND seq 1 changed from 100 to 40 tokens.
  env.observed.length = 0
  sessions['s-grow'] = {
    revision: '1:81:600:2000:2000',
    updatedAt: 2000,
    events: [
      header('deepseek', 'v4-flash'),
      message(1, 0, usage(40, 0), HOUR),
      message(2, 0, usage(20, 0), HOUR + 1000),
    ],
  }
  const after = await env.rt.usageView({ timeZone: 'UTC' })
  assert.deepEqual(env.observed, ['s-grow'])
  assert.equal(totals(after)['other/chat'], 60)
})

test('legacy v5 ended mark without revision reconciles modified ended log once then seals', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-legacy-ended-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const sessions = {
    b1: {
      revision: '1:90:400:1000:1000',
      updatedAt: 1000,
      events: [header('deepseek', 'v4-flash'), message(1, 0, usage(10, 0), HOUR)],
    },
    's-old-ended': {
      revision: '1:91:400:1000:1000',
      updatedAt: 1000,
      events: [header('deepseek', 'v4-flash'), message(1, 0, usage(100, 0), HOUR)],
    },
  }
  const first = startWithPersistence(home, { sessions })
  first.rt.state.bots = {
    b1: { id: 'b1', name: 'Chief', sessionId: 'b1', segments: [{ sessionId: 's-old-ended', endedAt: LONG_AGO }] },
  }
  first.rt.botOf = id => first.rt.state.bots[id]
  await first.rt.usageView({ timeZone: 'UTC' })
  await first.ctx.dispose()

  // Simulate legacy v5 database (no `revision` column) and an ended log modified before upgrade.
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'usage.sqlite'))
  db.exec('ALTER TABLE marks DROP COLUMN revision; PRAGMA user_version = 5')
  db.close()
  sessions['s-old-ended'] = {
    revision: '1:92:550:2000:2000',
    updatedAt: 2000,
    events: [
      header('deepseek', 'v4-flash'),
      message(1, 0, usage(100, 0), HOUR),
      message(2, 0, usage(150, 0), HOUR + 1000),
    ],
  }

  const second = startWithPersistence(home, { sessions })
  second.rt.state.bots = {
    b1: { id: 'b1', name: 'Chief', sessionId: 'b1', segments: [{ sessionId: 's-old-ended', endedAt: LONG_AGO }] },
  }
  second.rt.botOf = id => second.rt.state.bots[id]
  const v1 = await second.rt.usageView({ timeZone: 'UTC' })
  assert.ok(second.observed.includes('s-old-ended'))
  assert.equal(totals(v1)['Chief/chat'], 10 + 250)

  // Next scan seals on the new revision with 0 reads.
  second.observed.length = 0
  const v2 = await second.rt.usageView({ timeZone: 'UTC' })
  assert.deepEqual(second.observed, [])
  assert.equal(totals(v2)['Chief/chat'], 10 + 250)
  await second.ctx.dispose()
})

test('bounded usageView with sinceMs, untilMs, ownerKey, focusKey, and includeMeta matches unfiltered results across time zones and DST', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-bounded-'))
  let env
  t.after(async () => {
    try {
      await env?.ctx?.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    }
  })

  // Anchor around US spring-forward DST (2026-03-08 02:00 America/New_York) and recent window.
  const now = Date.now()
  const dstBefore = Date.parse('2026-03-08T06:30:00Z') // 01:30 EST
  const dstAfter = Date.parse('2026-03-08T07:30:00Z')  // 03:30 EDT
  const oldTime = now - 400 * DAY_MS // Older than 53 weeks (exercises activeSlotsBefore)
  const midTime = now - 40 * DAY_MS  // Within 53 weeks, outside 7d+comparison
  const prevWeek = now - 10 * DAY_MS // Inside 7d comparison window
  const recent = now - 2 * DAY_MS    // Inside 7d current window

  const sessions = {
    's-b1': {
      revision: '1:1:100:1000:1000',
      updatedAt: 1000,
      events: [
        header('deepseek', 'v4-pro'),
        // Large old usage so v4-pro is #1 all-time even when absent in recent 7d window.
        message(1, 0, usage(50_000, 10_000), oldTime),
        message(2, 0, usage(400, 100), dstBefore),
        message(3, 0, usage(500, 100), dstAfter),
        message(4, 0, usage(300, 50), midTime),
        header('deepseek', 'v4-flash'),
        message(5, 0, usage(200, 40, 20), prevWeek),
        message(6, 0, usage(150, 30, 10), recent),
      ],
    },
    's-b2': {
      revision: '1:2:100:1000:1000',
      updatedAt: 1000,
      events: [
        header('anthropic', 'claude-4'),
        message(1, 0, usage(1000, 200), midTime),
        message(2, 0, usage(600, 100), prevWeek),
        message(3, 0, usage(800, 150), recent),
      ],
    },
    's-other': {
      revision: '1:3:100:1000:1000',
      updatedAt: 1000,
      events: [
        header('kimi', 'k3'),
        message(1, 0, usage(90, 10), recent),
      ],
    },
  }
  env = startWithPersistence(home, { sessions })
  env.rt.state.bots = {
    b1: { id: 'b1', name: 'Chief', sessionId: 's-b1', segments: [] },
    b2: { id: 'b2', name: 'Writer', sessionId: 's-b2', segments: [] },
  }
  env.rt.botOf = id => env.rt.state.bots[id]
  env.rt.chatOf = id => env.rt.state.bots[id]?.sessionId ?? id

  const rankModelsFromRows = (view) => {
    const totalsByKey = new Map()
    for (const row of view.rows) {
      const key = view.models[row[ROW_MODEL]].key
      totalsByKey.set(key, (totalsByKey.get(key) ?? 0) + tokensOf(row))
    }
    return [...totalsByKey.entries()].sort((a, b) => b[1] - a[1]).map(([key]) => key)
  }

  const dailyFromRows = (view, keep = () => true) => {
    const todayMs = Date.UTC(Number(view.now.slice(0, 4)), Number(view.now.slice(5, 7)) - 1, Number(view.now.slice(8, 10)))
    const mondayMs = todayMs - ((new Date(todayMs).getUTCDay() + 6) % 7) * DAY_MS
    const fromDay = new Date(mondayMs - 52 * 7 * DAY_MS).toISOString().slice(0, 10)
    const map = {}
    for (const row of view.rows) {
      if (!keep(row)) continue
      const day = row[ROW_HOUR].slice(0, 10)
      if (day >= fromDay) map[day] = (map[day] ?? 0) + tokensOf(row)
    }
    return map
  }

  const activeDaysFromRows = (view, keep = () => true) => {
    const days = new Set()
    for (const row of view.rows) {
      if (keep(row) && tokensOf(row) > 0) days.add(row[ROW_HOUR].slice(0, 10))
    }
    return [...days].sort()
  }

  for (const timeZone of ['UTC', 'America/New_York', 'Asia/Shanghai', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
    const full = await env.rt.usageView({ timeZone })
    // Unfiltered call preserves legacy shape with no extra meta properties.
    assert.equal('firstHour' in full, false)
    assert.equal('modelTotals' in full, false)
    assert.equal('dailyTotals' in full, false)
    assert.equal('activeDays' in full, false)

    const bounded7d = await env.rt.usageView({
      timeZone,
      sinceMs: now - 14 * DAY_MS,
      includeMeta: true,
    })
    assert.ok(bounded7d.rows.length < full.rows.length)

    // 7d summarize + previous comparison must match unfiltered exactly.
    const range7d = RANGES.find(r => r.id === '7d')
    const fullSum = summarize(full, range7d)
    const boundedSum = summarize(bounded7d, range7d)
    assert.deepEqual(boundedSum.total, fullSum.total)
    assert.equal(boundedSum.previous, fullSum.previous)
    assert.deepEqual(boundedSum.buckets.map(b => b.sum), fullSum.buckets.map(b => b.sum))

    // Lifetime metadata parity: firstHour, modelTotals rank, dailyTotals (53w), activeDays.
    assert.equal(bounded7d.firstHour, full.rows[0][ROW_HOUR])
    const boundedRanks = Object.entries(bounded7d.modelTotals).sort((a, b) => b[1] - a[1]).map(([key]) => key)
    assert.deepEqual(boundedRanks, rankModelsFromRows(full))
    assert.deepEqual({ ...bounded7d.dailyTotals }, dailyFromRows(full))
    assert.deepEqual(bounded7d.activeDays, activeDaysFromRows(full))

    // Custom span spanning the DST boundary matches unfiltered exactly.
    const dstSpan = spanRange('2026-03-07', '2026-03-09')
    const boundedDst = await env.rt.usageView({
      timeZone,
      sinceMs: Date.parse('2026-03-04T00:00:00Z'),
      untilMs: Date.parse('2026-03-10T00:00:00Z'),
      includeMeta: true,
    })
    const fullDstSum = summarize(full, dstSpan)
    const boundedDstSum = summarize(boundedDst, dstSpan)
    assert.deepEqual(boundedDstSum.total, fullDstSum.total)
    assert.equal(boundedDstSum.previous, fullDstSum.previous)

    // Focus drill-down by owner and model (including a model absent in recent 7d).
    const fullB1At = full.owners.findIndex(o => o.key === 'b1')
    const focusedOwner = await env.rt.usageView({
      timeZone,
      sinceMs: now - 14 * DAY_MS,
      focusKey: 'owner:b1',
      includeMeta: true,
    })
    assert.deepEqual({ ...focusedOwner.dailyTotals }, dailyFromRows(full, r => r[ROW_OWNER] === fullB1At))
    assert.deepEqual(focusedOwner.activeDays, activeDaysFromRows(full, r => r[ROW_OWNER] === fullB1At))

    const fullProAt = full.models.findIndex(m => m.key === 'deepseek/v4-pro')
    const focusedModel = await env.rt.usageView({
      timeZone,
      sinceMs: now - 14 * DAY_MS,
      focusKey: 'model:deepseek/v4-pro',
      includeMeta: true,
    })
    assert.ok(focusedModel.models.some(m => m.key === 'deepseek/v4-pro'))
    assert.deepEqual({ ...focusedModel.dailyTotals }, dailyFromRows(full, r => r[ROW_MODEL] === fullProAt))
    assert.deepEqual(focusedModel.activeDays, activeDaysFromRows(full, r => r[ROW_MODEL] === fullProAt))

    // ownerKey filter returns only that owner's rows.
    const onlyB2 = await env.rt.usageView({ timeZone, sinceMs: now - 30 * DAY_MS, ownerKey: 'b2' })
    assert.deepEqual(onlyB2.owners.map(o => o.key), ['b2'])
    assert.ok(onlyB2.rows.length > 0)
  }

  // Empty selected window with older usage still returns non-null firstHour.
  const emptyWindow = await env.rt.usageView({
    timeZone: 'UTC',
    sinceMs: Date.parse('2020-01-01T00:00:00Z'),
    untilMs: Date.parse('2020-01-02T00:00:00Z'),
    includeMeta: true,
  })
  assert.deepEqual(emptyWindow.rows, [])
  assert.equal(typeof emptyWindow.firstHour, 'string')
})

test('usage channel endpoint forwards optional filter parameters', async (t) => {
  const { call, stop } = start()
  t.after(stop)
  const full = (await call('usage', { timeZone: 'UTC' })).value
  const filtered = (await call('usage', {
    timeZone: 'UTC',
    ownerKey: 'b1',
    sinceMs: 0,
    untilMs: 2 * HOUR,
    includeMeta: true,
  })).value
  assert.deepEqual(filtered.owners.map(o => o.key), ['b1'])
  assert.equal(filtered.firstHour, full.rows[0][ROW_HOUR])
  assert.ok(Object.keys(filtered.modelTotals).length > 0)
  assert.ok(Array.isArray(filtered.activeDays))
})

test('sqliteLedger.owner fetches a single stored owner row by session id', async (t) => {
  const { ledger } = await openBook(t)
  assert.equal(ledger.owner('missing'), undefined)
  ledger.setOwner('s-parent', { owner: 'b-old', name: 'OldBot' })
  assert.deepEqual(ledger.owner('s-parent'), { owner: 'b-old', name: 'OldBot' })
  assert.equal(ledger.owner('other'), undefined)
})

test('routine non-ownership saves keep ownershipRevision and cached owner/group maps intact', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-ownrev-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 's-b1', segments: [{ sessionId: 'b1', endedAt: LONG_AGO }], name: 'Chief', instructions: '', createdAt: 1 },
      b2: { id: 'b2', sessionId: 's-b2', name: 'Writer', instructions: '', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Design', named: true, members: ['b1', 'b2'], admin: 'b1', mode: 'everyone', notice: '', sessions: { b1: 's-g1' }, segments: {}, log: [], createdAt: 3 },
    },
    agents: {
      a1: { id: 'a1', name: 'DSH Agent', sessions: ['s-a1'], createdAt: 4 },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    whaleStored: true,
  }))
  const ctx = fakeContext()
  ctx.sessionController = {
    list: async () => ({ items: [] }),
    projections: async () => ({ asOfSeq: -1, values: {} }),
    page: async () => ({ records: [], hasMore: false }),
  }
  const rt = apply(ctx, { home, usageRescanAfterMs: 0 })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  const meter = ctx.listeners.get('llm/stream').at(-1)
  const triggerStream = (sessionId) => meter({ sessionId, messages: [] }, () => 'ok')

  // First journal populates the ownership snapshot cache and SQLite owners/kinds.
  triggerStream('s-b1')
  await new Promise(resolve => setTimeout(resolve, 30))

  // Wrap chatOf and sessionOfRoom to detect any rebuild of ownershipSnapshot / inGroup.
  let chatOfCalls = 0
  let roomOfCalls = 0
  const origChatOf = rt.chatOf
  const origSessionOfRoom = rt.sessionOfRoom
  rt.chatOf = (id) => { chatOfCalls += 1; return origChatOf(id) }
  rt.sessionOfRoom = (room) => { roomOfCalls += 1; return origSessionOfRoom(room) }

  const revBefore = rt.ownershipRevision()
  const stateRevBefore = rt.state.revision
  for (let i = 0; i < 5; i += 1) {
    rt.state.prefs.counter = i
    rt.state.exchanges.push({ id: `ex-${i}`, from: 'b1', to: 'b2', text: 'hi', time: i })
    await rt.save()
    // Repeated calls on an already-journaled session and a brand-new session both hit the cache.
    triggerStream('s-b1')
    triggerStream('s-g1')
    triggerStream('s-b2')
    rt.recordUsage({ sessionId: 's-a1', kind: 'title', provider: 'deepseek', model: 'v4-flash', usage: { inputTokens: 5, outputTokens: 2 } })
    await new Promise(resolve => setTimeout(resolve, 15))
  }

  assert.ok(rt.state.revision > stateRevBefore, 'routine saves must still advance state.revision')
  assert.equal(rt.ownershipRevision(), revBefore, 'routine non-ownership saves must not advance ownershipRevision')
  assert.equal(chatOfCalls, 0, 'routine saves must not rebuild owner map cache')
  assert.equal(roomOfCalls, 0, 'routine saves must not rebuild group session set')

  // Verify owners and group kind were still journaled accurately for all sessions.
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'usage.sqlite'))
  try {
    const ownerRow = id => db.prepare('SELECT owner, name FROM owners WHERE session = ?').get(id)
    const kindRow = id => db.prepare('SELECT kind FROM kinds WHERE session = ?').get(id)
    assert.deepEqual({ ...ownerRow('s-b1') }, { owner: 'b1', name: 'Chief' })
    assert.deepEqual({ ...ownerRow('s-g1') }, { owner: 'b1', name: 'Chief' })
    assert.deepEqual({ ...ownerRow('s-b2') }, { owner: 'b2', name: 'Writer' })
    assert.deepEqual({ ...ownerRow('s-a1') }, { owner: 'agent:a1', name: 'DSH Agent' })
    assert.equal(kindRow('s-g1')?.kind, 'group')
  } finally {
    db.close()
  }
})

test('bot rename, segment rotation, room session addition, agent changes, and external adopt advance ownershipRevision and update journaled records', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-ownmut-'))
  const statePath = join(home, 'state.json')
  writeFileSync(statePath, JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 's-b1', segments: [], name: 'Chief', instructions: '', createdAt: 1 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Alpha', named: true, members: ['b1'], admin: 'b1', mode: 'everyone', notice: '', sessions: {}, segments: {}, log: [], createdAt: 2 },
    },
    agents: {
      a1: { id: 'a1', name: 'DSH Agent', sessions: ['s-a1'], createdAt: 3 },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    whaleStored: true,
  }))
  const ctx = fakeContext()
  ctx.sessionController = {
    list: async () => ({ items: [] }),
    projections: async () => ({ asOfSeq: -1, values: {} }),
    page: async () => ({ records: [], hasMore: false }),
  }
  const rt = apply(ctx, { home, usageRescanAfterMs: 0 })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  const meter = ctx.listeners.get('llm/stream').at(-1)
  const triggerStream = (sessionId) => meter({ sessionId, messages: [] }, () => 'ok')
  const readLedger = async (sessionId) => {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(home, 'usage.sqlite'))
    try {
      const owner = db.prepare('SELECT owner, name FROM owners WHERE session = ?').get(sessionId)
      const kind = db.prepare('SELECT kind FROM kinds WHERE session = ?').get(sessionId)
      return { owner: owner ? { ...owner } : undefined, kind: kind?.kind }
    } finally {
      db.close()
    }
  }

  triggerStream('s-b1')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual((await readLedger('s-b1')).owner, { owner: 'b1', name: 'Chief' })

  // 1. Bot rename
  let rev = rt.ownershipRevision()
  rt.state.bots.b1.name = 'Commander'
  await rt.save()
  assert.ok(rt.ownershipRevision() > rev, 'bot rename must advance ownershipRevision')
  triggerStream('s-b1')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual((await readLedger('s-b1')).owner, { owner: 'b1', name: 'Commander' })

  // 2. Segment rotation
  rev = rt.ownershipRevision()
  rt.state.bots.b1.segments.push({ sessionId: 's-b1', endedAt: LONG_AGO })
  rt.state.bots.b1.sessionId = 's-b1-v2'
  await rt.save()
  assert.ok(rt.ownershipRevision() > rev, 'segment rotation must advance ownershipRevision')
  triggerStream('s-b1-v2')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual((await readLedger('s-b1-v2')).owner, { owner: 'b1', name: 'Commander' })

  // 3. Adding a room session
  rev = rt.ownershipRevision()
  rt.state.rooms.r1.sessions.b1 = 's-r1-b1'
  await rt.save()
  assert.ok(rt.ownershipRevision() > rev, 'adding a room session must advance ownershipRevision')
  triggerStream('s-r1-b1')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(await readLedger('s-r1-b1'), { owner: { owner: 'b1', name: 'Commander' }, kind: 'group' })

  // 4. Agent session & name update
  rev = rt.ownershipRevision()
  rt.state.agents.a1.sessions.push('s-a2')
  rt.state.agents.a1.name = 'Renamed Agent'
  await rt.save()
  assert.ok(rt.ownershipRevision() > rev, 'agent session/name update must advance ownershipRevision')
  triggerStream('s-a2')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual((await readLedger('s-a2')).owner, { owner: 'agent:a1', name: 'Renamed Agent' })

  // 5. External state adoption updates ownershipRevision immediately
  rev = rt.ownershipRevision()
  const external = JSON.parse(readFileSync(statePath, 'utf8'))
  external.revision += 10
  external.bots.b1.name = 'AdoptedChief'
  external.rooms.r1.sessions.b1 = 's-r1-adopted'
  writeFileSync(statePath, JSON.stringify(external))
  // Simulate losing and reclaiming lock / external change detection on refresh.
  await rt.refresh()
  // If this host held the lock, force adoption via a save that sees the changed file stamp.
  if (rt.ownershipRevision() === rev) {
    await rt.save().catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  assert.ok(rt.ownershipRevision() > rev, 'adopting external ownership change must advance ownershipRevision')
  triggerStream('s-r1-adopted')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(await readLedger('s-r1-adopted'), { owner: { owner: 'b1', name: 'AdoptedChief' }, kind: 'group' })
})

test('deleted-parent child session resolves inherited owner via single-row lookup without calling book.owners()', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-usage-child-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 's-b1', segments: [], name: 'Chief', instructions: '', createdAt: 1 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    whaleStored: true,
  }))
  const listedItems = [
    { sessionId: 's-mid', parentSessionId: 's-deleted-root', origin: 'subagent', projections: { kind: 'cached', asOfSeq: 0, values: {} } },
    { sessionId: 's-leaf', parentSessionId: 's-mid', origin: 'subagent', projections: { kind: 'cached', asOfSeq: 0, values: {} } },
  ]
  const ctx = fakeContext()
  ctx.sessionController = {
    list: async () => ({ items: listedItems }),
    projections: async () => ({ asOfSeq: -1, values: {} }),
    page: async () => ({ records: [], hasMore: false }),
  }
  const rt = apply(ctx, { home, usageRescanAfterMs: 0 })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  // Prime `listed` with the child chain while `s-deleted-root` is not yet in SQLite owners.
  await rt.usageView({ timeZone: 'UTC' })

  // Seed `s-deleted-root` in SQLite owners (simulating a previously journaled deleted bot).
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'usage.sqlite'))
  db.prepare("INSERT OR REPLACE INTO owners (session, owner, name) VALUES ('s-deleted-root', 'b-gone', 'GoneBot')").run()
  db.close()

  // Trigger a model stream for `s-leaf`: journal must walk `s-leaf -> s-mid -> s-deleted-root`
  // via the cached parent map and resolve `s-deleted-root` via single-row lookup.
  const meter = ctx.listeners.get('llm/stream').at(-1)
  meter({ sessionId: 's-leaf', messages: [] }, () => 'ok')
  await new Promise(resolve => setTimeout(resolve, 30))

  const verifyDb = new DatabaseSync(join(home, 'usage.sqlite'))
  try {
    const row = verifyDb.prepare('SELECT owner, name FROM owners WHERE session = ?').get('s-leaf')
    assert.deepEqual(row ? { ...row } : undefined, { owner: 'b-gone', name: 'GoneBot' })
  } finally {
    verifyDb.close()
  }
})

test('usageView falls back to overview metadata with metaFocus null for unknown or zero-token focusKey', async (t) => {
  const { call, stop } = start()
  t.after(stop)
  const overview = (await call('usage', { timeZone: 'UTC', includeMeta: true })).value
  assert.equal(overview.metaFocus, null)
  assert.ok(overview.activeDays.length > 0)

  for (const focusKey of ['owner:nonexistent', 'model:unknown/model', 'malformed']) {
    const fallback = (await call('usage', { timeZone: 'UTC', includeMeta: true, focusKey })).value
    assert.equal(fallback.metaFocus, null, `expected metaFocus null for ${focusKey}`)
    assert.deepEqual(fallback.dailyTotals, overview.dailyTotals, `expected overview dailyTotals for ${focusKey}`)
    assert.deepEqual(fallback.activeDays, overview.activeDays, `expected overview activeDays for ${focusKey}`)
  }
})

test('usageView scopes includeMeta (firstHour, modelTotals, dailyTotals, activeDays) and focusKey by ownerKey', async (t) => {
  const { call, stop } = start()
  t.after(stop)
  // In start():
  // - b1 (Chief): b1 (t=0, deepseek/v4-flash, 160), s-b1 (t=1h, deepseek/v4-flash, 220), s-sub (t=1h, deepseek/v4-flash, 10), s-g1 (t=1h, deepseek/v4-pro, 330)
  // - a1 (DSH Agent): s-a1 (t=1h, deepseek/v4-flash, 77)
  // - other: s-x (t=2h, kimi/k3, 44)
  const otherMeta = (await call('usage', { timeZone: 'UTC', ownerKey: 'other', includeMeta: true })).value
  assert.equal(otherMeta.firstHour, '1970-01-01 02')
  assert.deepEqual(otherMeta.modelTotals, { 'kimi/k3': 44 })
  assert.deepEqual(otherMeta.activeDays, ['1970-01-01'])

  const agentMeta = (await call('usage', { timeZone: 'UTC', ownerKey: 'agent:a1', includeMeta: true })).value
  assert.equal(agentMeta.firstHour, '1970-01-01 01')
  assert.deepEqual(agentMeta.modelTotals, { 'deepseek/v4-flash': 77 })
  assert.deepEqual(agentMeta.activeDays, ['1970-01-01'])

  // focusKey targeting a different owner must not bypass ownerKey or inject that owner into owners.
  const crossOwner = (await call('usage', { timeZone: 'UTC', ownerKey: 'other', focusKey: 'owner:b1', includeMeta: true })).value
  assert.equal(crossOwner.metaFocus, null)
  assert.equal(crossOwner.firstHour, '1970-01-01 02')
  assert.deepEqual(crossOwner.modelTotals, { 'kimi/k3': 44 })
  assert.deepEqual(crossOwner.owners.map(o => o.key), ['other'])

  // focusKey targeting a model unused by ownerKey must not inject that model or leak another owner's activeDays.
  const unusedModel = (await call('usage', { timeZone: 'UTC', ownerKey: 'other', focusKey: 'model:deepseek/v4-pro', includeMeta: true })).value
  assert.equal(unusedModel.metaFocus, null)
  assert.deepEqual(unusedModel.models.map(m => m.key), ['kimi/k3'])
  assert.deepEqual(unusedModel.modelTotals, { 'kimi/k3': 44 })

  // focusKey targeting a model used by ownerKey intersects both filters.
  const usedModel = (await call('usage', { timeZone: 'UTC', ownerKey: 'b1', focusKey: 'model:deepseek/v4-pro', includeMeta: true })).value
  assert.equal(usedModel.metaFocus, 'model:deepseek/v4-pro')
  assert.equal(usedModel.firstHour, '1970-01-01 00')
  assert.deepEqual(usedModel.modelTotals, { 'deepseek/v4-flash': 390, 'deepseek/v4-pro': 330 })
  assert.deepEqual(usedModel.activeDays, ['1970-01-01'])
})

test('usageView excludeAgents strips DSH agents from rows, dailyTotals, activeDays, modelTotals, firstHour, and metaFocus', async (t) => {
  const { usageRoutes } = await import('../src/host/channel-routes/history.js')
  const { call, stop } = start(undefined, {
    logsExtra: {
      // Give DSH Agent a1 an earlier day (1970-01-02) and an agent-only model, while non-agent b1 has 1970-01-03.
      'b1': [header('deepseek', 'v4-flash'), message(1, 0, usage(100, 10, 50), 2 * DAY_MS)],
      's-b1': [header('deepseek', 'v4-flash'), message(1, 0, usage(200, 20), 2 * DAY_MS + HOUR)],
      's-g1': [header('deepseek', 'v4-pro'), message(1, 0, usage(300, 30), 2 * DAY_MS + HOUR)],
      's-sub': [header('deepseek', 'v4-flash'), message(1, 0, usage(5, 5), 2 * DAY_MS + HOUR)],
      's-x': [header('kimi', 'k3'), message(1, 0, usage(40, 4), 2 * DAY_MS + 2 * HOUR)],
      's-a1': [header('anthropic', 'agent-secret'), message(1, 0, usage(70, 7), DAY_MS)],
    },
  })
  t.after(stop)
  // Warm up ledger scan via normal usage call.
  const full = (await call('usage', { timeZone: 'UTC', includeMeta: true })).value
  assert.equal(full.owners.some(o => o.kind === 'agent'), true)
  assert.equal(full.activeDays.includes('1970-01-02'), true, 'unfiltered view includes agent-only day')
  assert.equal(full.firstHour, '1970-01-02 00', 'unfiltered firstHour comes from earlier agent slot')
  assert.equal(full.modelTotals['anthropic/agent-secret'], 77)

  // Install usage on a dedicated fresh home with timestamped session logs and drive usageRoutes directly.
  const home2 = mkdtempSync(join(tmpdir(), 'ds-bot-usage-excl-'))
  const ctx2 = fakeContext()
  t.after(async () => {
    await ctx2.dispose()
    rmSync(home2, { recursive: true, force: true, maxRetries: 5 })
  })
  const nowDayMs = Date.UTC(2026, 11, 20, 10, 0, 0)
  const agentOnlyDayMs = nowDayMs - 2 * DAY_MS
  const botHistoryDayMs = nowDayMs - 5 * DAY_MS
  const logs2 = {
    's-b1': [
      header('deepseek', 'v4-flash'),
      message(1, 0, usage(100, 50), botHistoryDayMs),
      message(2, 0, usage(200, 100), nowDayMs),
    ],
    's-a1': [
      header('anthropic', 'agent-secret'),
      message(1, 0, usage(500, 200), agentOnlyDayMs),
      header('deepseek', 'v4-flash'),
      message(2, 0, usage(90, 10), nowDayMs),
    ],
  }
  for (const log of Object.values(logs2)) log.forEach((event, seq) => { event.seq = seq })
  ctx2.sessionController = {
    list: async () => ({ items: [] }),
    projections: async ({ sessionId }) => (logs2[sessionId] ? { asOfSeq: logs2[sessionId].length - 1, values: {} } : null),
    page: async ({ address, throughSeq, beforeSeq }) => {
      const events = (logs2[address.sessionId] ?? []).filter(event => event.seq <= throughSeq && (beforeSeq === undefined || event.seq < beforeSeq))
      return { records: events.map(event => ({ event })), hasMore: false }
    },
  }
  const state2 = {
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', sessionId: 's-b1', name: 'Chief', instructions: '', createdAt: 1 } },
    rooms: {},
    agents: { a1: { id: 'a1', name: 'Secret Agent', sessions: ['s-a1'], createdAt: 2 } },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  const rt2 = {
    home: home2,
    ctx: ctx2,
    state: state2,
    config: {},
    warn: () => {},
    load: async () => {},
    botOf: id => state2.bots[id],
    chatOf: id => state2.bots[id]?.sessionId ?? id,
    roomOf: () => undefined,
    sessionOfRoom: room => room?.sessionId,
    onSessionReleased: () => () => {},
    originalSessionId: id => id,
    isRetiring: () => false,
    own: (map, id) => map[id],
    cachedCatalog: () => [],
  }
  installUsage(rt2)

  const routeHandler = usageRoutes(rt2).usage.handler
  const browserView = await routeHandler({
    body: { timeZone: 'UTC', sinceMs: nowDayMs - DAY_MS, includeMeta: true },
    meta: { browser: true, allowBrowserAgents: false },
  })
  assert.deepEqual(browserView.owners.map(o => o.key), ['b1'])
  assert.deepEqual(browserView.models.map(m => m.key), ['deepseek/v4-flash'])
  assert.equal(browserView.firstHour, '2026-12-15 10')
  assert.deepEqual({ ...browserView.modelTotals }, { 'deepseek/v4-flash': 450 })
  assert.deepEqual(browserView.activeDays, ['2026-12-15', '2026-12-20'], 'agent-only Dec 18 day must be excluded while non-agent Dec 15 history stays intact')
  assert.equal(browserView.dailyTotals['2026-12-18'], undefined)
  assert.equal(browserView.dailyTotals['2026-12-15'], 150)
  assert.equal(browserView.dailyTotals['2026-12-20'], 300, 'Dec 20 total must exclude agent tokens')
  assert.equal(browserView.metaFocus, null)

  // Attempting to focus an agent owner or agent-only model fails closed to non-agent overview with metaFocus: null.
  for (const focusKey of ['owner:agent:a1', 'model:anthropic/agent-secret']) {
    const focused = await routeHandler({
      body: { timeZone: 'UTC', includeMeta: true, focusKey },
      meta: { browser: true, allowBrowserAgents: false },
    })
    assert.equal(focused.metaFocus, null, `browser without agent access must ignore ${focusKey}`)
    assert.deepEqual(focused.owners.map(o => o.key), ['b1'])
    assert.deepEqual(focused.activeDays, ['2026-12-15', '2026-12-20'])
  }

  // Attempting to query ownerKey: 'agent:a1' directly returns empty data and zero agent metadata.
  const directAgent = await routeHandler({
    body: { timeZone: 'UTC', ownerKey: 'agent:a1', includeMeta: true },
    meta: { browser: true, allowBrowserAgents: false },
  })
  assert.deepEqual(directAgent.rows, [])
  assert.deepEqual(directAgent.owners, [])
  assert.deepEqual(directAgent.activeDays, [])
  assert.equal(directAgent.firstHour, null)

  // Desktop-app browser (`allowBrowserAgents: true`) still receives full agent usage.
  const desktopBrowser = await routeHandler({
    body: { timeZone: 'UTC', includeMeta: true },
    meta: { browser: true, allowBrowserAgents: true },
  })
  assert.equal(desktopBrowser.owners.some(o => o.key === 'agent:a1'), true)
  assert.equal(desktopBrowser.activeDays.includes('2026-12-18'), true)
})

test('sqliteLedger applies excludeSessions even when sessions filter is also provided', async (t) => {
  const { ledger } = await openBook(t)
  const slotMs = 15 * 60_000
  const slotEarly = Math.floor(Date.parse('2026-12-10T10:00:00Z') / slotMs)
  const slotMid = Math.floor(Date.parse('2026-12-15T10:00:00Z') / slotMs)
  const slotLate = Math.floor(Date.parse('2026-12-20T10:00:00Z') / slotMs)
  ledger.add({ key: 'c1', session: 's-agent', time: slotEarly * slotMs, provider: 'anthropic', model: 'agent-only', kind: 'chat', input: 400, cacheRead: 0, cacheWrite: 0, output: 100, calls: 1 })
  ledger.add({ key: 'c2', session: 's-bot', time: slotMid * slotMs, provider: 'deepseek', model: 'chat', kind: 'chat', input: 100, cacheRead: 0, cacheWrite: 0, output: 50, calls: 1 })
  ledger.add({ key: 'c3', session: 's-bot', time: slotLate * slotMs, provider: 'deepseek', model: 'chat', kind: 'chat', input: 200, cacheRead: 0, cacheWrite: 0, output: 50, calls: 1 })
  const combined = { sessions: new Set(['s-agent', 's-bot']), excludeSessions: new Set(['s-agent']) }
  assert.equal(ledger.minSlot(combined), slotMid)
  assert.deepEqual(ledger.modelTotals(combined), [{ provider: 'deepseek', model: 'chat', total: 400 }])
  assert.deepEqual(ledger.slotTotals(slotEarly, combined), [{ slot: slotMid, total: 150 }, { slot: slotLate, total: 250 }])
  assert.deepEqual(ledger.activeSlotsBefore(slotLate, combined), [slotMid])
})


