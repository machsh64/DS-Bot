// Regression tests for delivery durability when `ctx.sessions.flush()` returns `false`.
// A non-throwing `false` flush means the target session was NOT durably persisted, so
// `rt.deliver()` must fail with `{ code: 'session/flush-failed', delivered: true }`,
// skip writing `{ event: 'delivered' }` to `pair-*.jsonl`, and keep `undeliveredReplyOf()`
// pending for recovery, while still accepting `true` and `undefined` (legacy/minimal mocks).
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { format } from 'node:util'
import { install as installDelivery } from '../src/host/delivery.js'
import { bookFile, install as installLedger, parseBook } from '../src/host/ledger.js'

const tempDirs = []
const cleanups = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-flush-false-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true, maxRetries: 5 })
  }
})

function makeFakeAgent(id) {
  const followups = []
  const steers = []
  const notes = []
  return {
    id,
    status: 'idle',
    session: { id, snapshotEvents: () => [] },
    inbox: { nextStep: [], nextTurn: [] },
    followups,
    steers,
    notes,
    followup(msg, opts) { followups.push({ msg, opts }) },
    steer(msg, opts) { steers.push({ msg, opts }) },
    appendNote(msg, opts) { notes.push({ msg, opts }) },
  }
}

function makeHarness(tag, { flush, dispatchFlushTimeoutMs } = {}) {
  const home = makeHome(tag)
  const agents = new Map([
    ['dm-a', makeFakeAgent('dm-a')],
    ['dm-b', makeFakeAgent('dm-b')],
    ['gb', makeFakeAgent('gb')],
  ])
  const warns = []
  const flushes = []
  const leaseState = { acquired: 0, released: 0, active: new Set() }
  const effects = []
  const ctx = {
    get: name => (name === 'agents' ? agents : undefined),
    sessions: {
      flush: flush ?? (async (session) => {
        flushes.push(session?.id)
        return true
      }),
    },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
  }
  cleanups.push(() => {
    while (effects.length > 0) effects.pop()()
  })

  const state = {
    bots: {
      a: { id: 'a', name: 'Chief', sessionId: 'dm-a' },
      b: { id: 'b', name: 'Writer', sessionId: 'dm-b' },
    },
    rooms: {
      r1: { id: 'r1', name: 'Team', members: ['a', 'b'], sessions: { a: 'ga', b: 'gb' } },
    },
    exchanges: [],
    works: {},
  }

  const rt = {
    ctx,
    home,
    state,
    warn: (...args) => warns.push(format(...args)),
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    chatOf: id => state.bots[id]?.sessionId,
    chatOwners: new Map([['dm-a', 'a'], ['dm-b', 'b']]),
    groupOwners: new Map([['ga', { roomId: 'r1', botId: 'a' }], ['gb', { roomId: 'r1', botId: 'b' }]]),
    selfOf: sid => (sid === 'dm-a' || sid === 'ga' ? 'a' : sid === 'dm-b' || sid === 'gb' ? 'b' : undefined),
    isBotSession: sid => ['dm-a', 'dm-b', 'ga', 'gb'].includes(sid),
    withSessionLease: async (sid, fn) => {
      leaseState.acquired += 1
      leaseState.active.add(sid)
      try {
        return await fn()
      } finally {
        leaseState.active.delete(sid)
        leaseState.released += 1
      }
    },
    resolveAgent: async (id) => {
      const agent = agents.get(id)
      if (!agent) throw Object.assign(new Error(`Session ${id} not found`), { code: 'session/not-found' })
      return agent
    },
    ...(dispatchFlushTimeoutMs !== undefined ? { dispatchFlushTimeoutMs } : {}),
  }

  installLedger(rt)
  installDelivery(rt)
  cleanups.push(async () => { await rt.ledger?.flush?.() })
  return { home, rt, ctx, agents, warns, flushes, leaseState }
}

function readPairBookRecords(home, book = 'pair-a-b') {
  return parseBook(readFileSync(join(home, 'ledger', bookFile(book)), 'utf8'))
}

function trackUnhandledRejections() {
  const rejections = []
  const onRejection = (reason) => { rejections.push(reason) }
  process.on('unhandledRejection', onRejection)
  cleanups.push(() => { process.off('unhandledRejection', onRejection) })
  return rejections
}

async function waitUntil(check, maxMs, label) {
  const deadline = performance.now() + maxMs
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(`Timed out after ${maxMs}ms: ${label}`)
    await delay(5)
  }
}

test('deliver() rejects with delivered=true and skips pair ledger delivered mark when sessions.flush() returns false', async () => {
  const unhandled = trackUnhandledRejections()
  let flushCalls = 0
  const { home, rt, agents, leaseState } = makeHarness('async-false', {
    flush: async () => {
      flushCalls += 1
      return false
    },
  })

  const settledCalls = []
  await assert.rejects(
    () => rt.deliver({
      fromId: 'a',
      toId: 'b',
      role: 'reply',
      replyTo: 'req-1',
      exchangeId: 'ex-flush-false',
      text: 'Finished the report.',
      onFlushSettled: info => settledCalls.push(info),
    }),
    (err) => {
      assert.equal(err?.code, 'session/flush-failed')
      assert.equal(err?.delivered, true)
      assert.equal(err?.sessionId, 'dm-b')
      assert.match(String(err?.message ?? ''), /flush/i)
      return true
    },
  )

  assert.equal(flushCalls, 1)
  assert.deepEqual(settledCalls, [], 'in-time false flush rejects directly instead of invoking late-settle callback')
  assert.equal(agents.get('dm-b').followups.length, 1, 'message was enqueued before flush returned false')
  assert.equal(leaseState.acquired, 1)
  assert.equal(leaseState.released, 1)
  assert.equal(leaseState.active.size, 0)

  await rt.ledger.written('pair-a-b')
  const records = readPairBookRecords(home)
  assert.equal(records.filter(r => r.id === 'ex-flush-false' && r.event === undefined).length, 1, 'pre-delivery message record must exist')
  assert.equal(records.filter(r => r.id === 'ex-flush-false' && r.event === 'delivered').length, 0, 'delivered event must NOT be written when flush returns false')
  assert.equal(rt.wasReplyDelivered('a', 'b', 'req-1'), false)
  assert.equal(rt.deliveredReplyOf('a', 'b', 'req-1'), undefined)
  assert.equal(rt.undeliveredReplyOf('a', 'b', 'req-1')?.id, 'ex-flush-false')
  assert.deepEqual(unhandled, [])
})

test('deliver() rejects sync false flush and silent appendNote false flush without marking delivered', async () => {
  const unhandled = trackUnhandledRejections()
  const { home, rt, agents, leaseState } = makeHarness('sync-and-note-false', {
    flush: () => false,
  })

  // 1. Synchronous `false` return on a wake delivery.
  await assert.rejects(
    () => rt.deliver({
      fromId: 'a',
      toId: 'b',
      role: 'reply',
      replyTo: 'req-sync',
      exchangeId: 'ex-sync-false',
      text: 'Sync false reply.',
    }),
    (err) => err?.code === 'session/flush-failed' && err?.delivered === true && err?.sessionId === 'dm-b',
  )
  assert.equal(rt.wasReplyDelivered('a', 'b', 'req-sync'), false)
  assert.equal(rt.undeliveredReplyOf('a', 'b', 'req-sync')?.id, 'ex-sync-false')

  // 2. Fallback `wake: false` (`agent.appendNote`) path when `rt.dispatchNote` is absent.
  await assert.rejects(
    () => rt.deliver({
      fromId: 'a',
      toId: 'b',
      role: 'note',
      wake: false,
      exchangeId: 'ex-note-false',
      text: 'Silent note.',
    }),
    (err) => err?.code === 'session/flush-failed' && err?.delivered === true && err?.sessionId === 'dm-b',
  )
  assert.equal(agents.get('dm-b').notes.length, 1)

  // 3. Group delivery (`role: 'room'`) rejects with `session/flush-failed` (not `coordination/dispatch-timeout`)
  // so `groups.js` never treats it as a timeout or confirms `flushConfirmed = true`.
  await assert.rejects(
    () => rt.deliver({
      fromId: undefined,
      toId: 'b',
      sessionId: 'gb',
      roomId: 'r1',
      role: 'room',
      exchangeId: 'ex-room-false',
      text: 'Room prompt.',
    }),
    (err) => err?.code === 'session/flush-failed' && err?.delivered === true && err?.sessionId === 'gb',
  )

  await rt.ledger.written('pair-a-b')
  const records = readPairBookRecords(home)
  assert.equal(records.filter(r => r.event === 'delivered').length, 0)
  assert.equal(leaseState.active.size, 0)
  assert.deepEqual(unhandled, [])
})

test('deliver() continues to succeed and mark delivered when sessions.flush() returns true or undefined', async () => {
  const unhandled = trackUnhandledRejections()
  let returnValue = true
  const { home, rt } = makeHarness('true-and-undefined', {
    flush: async () => returnValue,
  })

  const idTrue = await rt.deliver({
    fromId: 'a',
    toId: 'b',
    role: 'reply',
    replyTo: 'req-true',
    exchangeId: 'ex-flush-true',
    text: 'Flushed true.',
  })
  assert.equal(idTrue, 'ex-flush-true')
  assert.equal(rt.wasReplyDelivered('a', 'b', 'req-true'), true)
  assert.equal(rt.undeliveredReplyOf('a', 'b', 'req-true'), undefined)

  returnValue = undefined
  const idUndef = await rt.deliver({
    fromId: 'a',
    toId: 'b',
    role: 'reply',
    replyTo: 'req-undef',
    exchangeId: 'ex-flush-undef',
    text: 'Flushed undefined (mock compatibility).',
  })
  assert.equal(idUndef, 'ex-flush-undef')
  assert.equal(rt.wasReplyDelivered('a', 'b', 'req-undef'), true)
  assert.equal(rt.undeliveredReplyOf('a', 'b', 'req-undef'), undefined)

  await rt.ledger.written('pair-a-b')
  const records = readPairBookRecords(home)
  const deliveredIds = records.filter(r => r.event === 'delivered').map(r => r.id)
  assert.deepEqual(deliveredIds, ['ex-flush-true', 'ex-flush-undef'])
  assert.deepEqual(unhandled, [])
})

test('deliver() timed-out flush late-settling with false still withholds ledger delivered mark and reports ok=false', async () => {
  const unhandled = trackUnhandledRejections()
  const lateFalse = Promise.withResolvers()
  const lateTrue = Promise.withResolvers()
  let call = 0
  const { home, rt, leaseState } = makeHarness('late-settle', {
    dispatchFlushTimeoutMs: 25,
    flush: () => {
      call += 1
      return call === 1 ? lateFalse.promise : lateTrue.promise
    },
  })

  // Case 1: flush times out, then late-settles to `false` -> MUST NOT mark ledger delivered.
  const settledFalse = []
  await assert.rejects(
    () => rt.deliver({
      fromId: 'a',
      toId: 'b',
      role: 'reply',
      replyTo: 'req-late-false',
      exchangeId: 'ex-late-false',
      text: 'Slow false flush.',
      onFlushSettled: info => settledFalse.push(info),
    }),
    (err) => err?.code === 'coordination/dispatch-timeout' && err?.stage === 'session flush' && err?.delivered === true,
  )
  assert.equal(rt.wasReplyDelivered('a', 'b', 'req-late-false'), false)
  assert.equal(rt.undeliveredReplyOf('a', 'b', 'req-late-false')?.id, 'ex-late-false')

  lateFalse.resolve(false)
  await waitUntil(() => settledFalse.length === 1, 1000, 'onFlushSettled invoked for late false flush')
  assert.deepEqual(settledFalse, [{ ok: false, rejected: false }])
  await delay(30)
  await rt.ledger.written('pair-a-b')
  assert.equal(rt.wasReplyDelivered('a', 'b', 'req-late-false'), false)
  assert.equal(rt.undeliveredReplyOf('a', 'b', 'req-late-false')?.id, 'ex-late-false')
  assert.equal(readPairBookRecords(home).filter(r => r.id === 'ex-late-false' && r.event === 'delivered').length, 0)

  // Case 2: flush times out, then late-settles to `true` -> marks ledger delivered and reports ok=true.
  const settledTrue = []
  await assert.rejects(
    () => rt.deliver({
      fromId: 'a',
      toId: 'b',
      role: 'reply',
      replyTo: 'req-late-true',
      exchangeId: 'ex-late-true',
      text: 'Slow true flush.',
      onFlushSettled: info => settledTrue.push(info),
    }),
    (err) => err?.code === 'coordination/dispatch-timeout' && err?.stage === 'session flush' && err?.delivered === true,
  )
  lateTrue.resolve(true)
  await waitUntil(
    () => settledTrue.length === 1 && rt.wasReplyDelivered('a', 'b', 'req-late-true'),
    1000,
    'late true flush marks ledger delivered',
  )
  assert.deepEqual(settledTrue, [{ ok: true, rejected: false }])
  assert.equal(rt.undeliveredReplyOf('a', 'b', 'req-late-true'), undefined)
  assert.equal(leaseState.active.size, 0)
  assert.deepEqual(unhandled, [])
})
