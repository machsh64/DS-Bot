import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const SCAN_METHODS = new Set([
  'some', 'every', 'filter', 'forEach', 'map', 'find', 'findIndex', 'findLast', 'findLastIndex',
  'reduce', 'reduceRight', 'flatMap', 'indexOf', 'includes', 'join',
])

async function startHost(t, services = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-inc-cache-'))
  const ctx = fakeContext({ services })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => {
    await ctx.dispose?.()
    rt.coordDb?.close?.()
    rmSync(home, { recursive: true, force: true })
  })
  return { ctx, rt, home }
}

function installRoom(rt, id, { sessionId }) {
  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  const writer = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
  rt.state.bots = { [admin.id]: admin, [writer.id]: writer }
  rt.state.mainBotId = admin.id
  rt.state.mainBotIds = [admin.id]
  const room = {
    id,
    name: `Cache ${id}`,
    sessionId,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id, writer.id],
    sessions: { [admin.id]: 'm-b1', [writer.id]: 'm-b2' },
    seen: {},
    seq: 0,
    log: [],
  }
  rt.state.rooms = { [id]: room }
  rt.roomOwners?.set?.(sessionId, id)
  rt.indexSessions?.()
  return { room, admin, writer }
}

// Wraps rt.ledger.records(book) while preserving Proxy identity per underlying array,
// counting both full-array scans (iterator / array methods) and numeric index reads
// so incremental advances can be distinguished from full-history rebuilds.
function instrumentLedgerReads(rt, book) {
  const realRecords = rt.ledger.records
  const wrappers = new WeakMap()
  let fullScans = 0
  let indexReads = 0
  rt.ledger.records = function records(requested) {
    const arr = realRecords.call(this, requested)
    if (requested !== book) return arr
    let wrapped = wrappers.get(arr)
    if (wrapped === undefined) {
      wrapped = new Proxy(arr, {
        get(target, property, receiver) {
          if (property === Symbol.iterator) {
            return function* iterate() {
              fullScans += 1
              indexReads += target.length
              yield* target
            }
          }
          if (typeof property === 'string' && SCAN_METHODS.has(property)) {
            return (...args) => {
              fullScans += 1
              indexReads += target.length
              return Array.prototype[property].apply(target, args)
            }
          }
          if (typeof property === 'string' && /^(?:0|[1-9]\d*)$/.test(property)) {
            indexReads += 1
          }
          return Reflect.get(target, property, receiver)
        },
      })
      wrappers.set(arr, wrapped)
    }
    return wrapped
  }
  return {
    fullScans: () => fullScans,
    indexReads: () => indexReads,
    reset: () => { fullScans = 0; indexReads = 0 },
    restore: () => { rt.ledger.records = realRecords },
  }
}

function attachDurableMemberDelivery(ctx, rt, delivered, { onDeliver } = {}) {
  const memberEvents = new Map()
  ctx.sessionPersistence = {
    open: async sid => ({
      read: async () => ({ events: [...(memberEvents.get(sid) ?? [])] }),
      close: async () => {},
    }),
  }
  rt.readSessionEvidence = async sid => ({ status: 'ok', persisted: true, events: [...(memberEvents.get(sid) ?? [])] })
  const realDeliver = rt.deliver
  rt.deliver = async (args) => {
    delivered.push(args)
    const list = memberEvents.get(args.sessionId) ?? []
    list.push({
      seq: list.length + 1,
      type: 'user/message',
      time: Date.now(),
      data: {
        content: [{ type: 'text', text: args.text }],
        source: {
          kind: 'bot',
          role: 'room',
          roomId: args.roomId,
          ledgerDispatchSeqs: args.ledgerDispatchSeqs,
          roomMessageIdentities: args.roomMessageIdentities,
        },
      },
    })
    memberEvents.set(args.sessionId, list)
    if (typeof onDeliver === 'function') {
      await onDeliver(args)
    } else {
      setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    }
    return { ok: true }
  }
  return () => { rt.deliver = realDeliver }
}

// Populates a realistic ~5,000-record group room with completed rounds, anchors,
// user/bot lines, dispatched markers, and matching live session events.
// Seeds the ledger JSONL in a single write so Windows NTFS does not spend >120s
// running thousands of individual per-record fsync calls before the benchmark starts.
function seedLargeRoomHistory(rt, room, admin, { rounds = 1000 } = {}) {
  const book = `group-${room.id}`
  const base = 1_734_000_000_000
  const lines = []
  const events = []
  let seq = 0
  let evSeq = 0
  for (let i = 0; i < rounds; i += 1) {
    const at = base + i * 1000
    const rpcId = `rpc-h-${i}`
    const inboxId = `msg-h-${i}`
    const anchor = `anc-h-${i}`
    const callId = `call-h-${i}`
    const from = seq + 1
    lines.push(JSON.stringify({ event: 'anchor', id: anchor, from, time: at }))
    seq += 1
    const userSeq = seq
    lines.push(JSON.stringify({
      seq: userSeq,
      who: 'User',
      text: `Prompt ${i}`,
      dispatch: 'pending',
      rpcId,
      messageId: inboxId,
      time: at + 1,
    }))
    seq += 1
    lines.push(JSON.stringify({
      seq,
      who: 'Chief',
      botId: admin.id,
      text: `Reply ${i}`,
      time: at + 2,
    }))
    lines.push(JSON.stringify({
      event: 'dispatched',
      targetSeq: userSeq,
      all: true,
      time: at + 3,
    }))
    lines.push(JSON.stringify({
      event: 'round',
      from,
      to: seq,
      anchor,
      userIdentities: [`inbox:${inboxId}`, `rpc:${rpcId}`],
      passed: [],
      failed: [],
      time: at + 4,
    }))
    events.push({
      seq: ++evSeq,
      type: 'user/message',
      time: at,
      data: { id: inboxId, content: [{ type: 'text', text: `Prompt ${i}` }], source: { kind: 'user', rpcId } },
    })
    events.push({
      seq: ++evSeq,
      type: 'tool/call',
      time: at + 1,
      data: { callId, name: 'group_relay', arguments: '{}' },
    })
    events.push({
      seq: ++evSeq,
      type: 'tool/result',
      time: at + 2,
      data: {
        callId,
        message: { toolCallId: callId, content: [{ type: 'text', text: JSON.stringify({ from, anchor, ok: true }) }] },
      },
    })
    events.push({ seq: ++evSeq, type: 'turn/end', time: at + 3, data: { reason: { kind: 'completed' } } })
  }
  const ledgerDir = join(rt.home, 'ledger')
  mkdirSync(ledgerDir, { recursive: true })
  writeFileSync(join(ledgerDir, `${book}.jsonl`), `${lines.join('\n')}\n`, 'utf8')
  rt.ledger.records(book)
  room.seq = seq
  return { book, events, seq, evSeq }
}

// Baseline uncached full-history scan (6 passes + nested records.some over unhandled turns)
// matching the pre-optimization behavior of hasBlockingPendingLedgerHead.
function baselineUncachedPendingHeadScan(rt, book, events) {
  const records = rt.ledger.records(book)
  const snapshot = [...events]
  const unhandled = []
  let pendingUsers = []
  let sawPlain = false
  let sawAsync = false
  for (const ev of snapshot) {
    if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') {
      pendingUsers.push({ rpcId: ev.data.source.rpcId, inboxId: ev.data.id })
    } else if (ev.type === 'tool/result') {
      sawAsync = true
    } else if (ev.type === 'turn/end') {
      if ((sawAsync || ev.data?.reason?.kind === 'interrupted') && pendingUsers.length > 0) {
        unhandled.push(...pendingUsers)
      }
      pendingUsers = []
      sawPlain = false
      sawAsync = false
    }
  }
  void sawPlain
  // Six full-history passes (dispatched, cancelled, history summary x3, legacy index)
  const dispatchedAll = new Set()
  for (const rec of records) {
    if (rec?.event === 'dispatched' && rec.all === true && Number.isInteger(rec.targetSeq)) dispatchedAll.add(rec.targetSeq)
  }
  const cancelledRpc = new Set()
  for (const rec of records) {
    if (rec?.event === 'dispatched' && rec.all === true && rec.cancelled === true && typeof rec.rpcId === 'string') cancelledRpc.add(rec.rpcId)
  }
  const coldSeqs = new Set()
  for (const rec of records) {
    if (rec?.event === undefined && rec?.dispatch === 'pending' && Number.isFinite(rec.originTime)) coldSeqs.add(rec.seq)
  }
  let minSeq
  for (const rec of records) {
    if (Number.isInteger(rec?.seq) && (minSeq === undefined || rec.seq < minSeq)) minSeq = rec.seq
  }
  const modernKeys = new Set()
  for (const rec of records) {
    if (rec?.event === 'round' && Array.isArray(rec.userIdentities)) {
      for (const k of rec.userIdentities) modernKeys.add(k)
    }
  }
  // Nested records.some(...) check over unhandled turns
  let blocked = false
  for (const turn of unhandled) {
    if (cancelledRpc.has(turn.rpcId)) continue
    if (modernKeys.has(`rpc:${turn.rpcId}`)) continue
    const hasRow = records.some(rec => rec?.event === undefined && rec?.session !== true && rec?.rpcId === turn.rpcId)
    if (!hasRow) {
      blocked = true
      break
    }
  }
  return { blocked, minSeq, dispatchedSize: dispatchedAll.size, coldSize: coldSeqs.size }
}

test('5,000-record room benchmark: optimized pending-head and empty-inbox round checks avoid rescans and stay significantly faster on unchanged rooms', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-bench', { sessionId: 'room-s-bench' })
  // 1,000 rounds * 5 records/round = 5,000 ledger records plus 20 plain interrupted turns
  // with persisted non-session user rows (triggering the nested records.some() path in baseline).
  const { book, events, seq: baseSeq, evSeq: baseEvSeq } = seedLargeRoomHistory(rt, room, admin, { rounds: 1000 })
  let seq = baseSeq
  let evSeq = baseEvSeq
  for (let i = 0; i < 20; i += 1) {
    const at = 1_735_000_000_000 + i * 1000
    const rpcId = `rpc-plain-${i}`
    const inboxId = `msg-plain-${i}`
    seq += 1
    rt.ledger.append(book, { seq, who: 'User', text: `Plain ${i}`, rpcId, messageId: inboxId, time: at })
    events.push({
      seq: ++evSeq,
      type: 'user/message',
      time: at,
      data: { id: inboxId, content: [{ type: 'text', text: `Plain ${i}` }], source: { kind: 'user', rpcId } },
    })
    events.push({ seq: ++evSeq, type: 'turn/end', time: at + 1, data: { reason: { kind: 'interrupted' } } })
  }
  room.seq = seq
  await rt.ledger.written(book)
  const records = rt.ledger.records(book)
  assert.ok(records.length >= 5000, `benchmark room should hold >= 5,000 ledger records, got ${records.length}`)

  let snapshotCalls = 0
  const session = {
    id: room.sessionId,
    get seq() {
      return events.length
    },
    snapshotEvents() {
      snapshotCalls += 1
      return [...events]
    },
  }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [] },
  }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }

  // Warm the incremental cache and liveHeadCleanCache before timing.
  const delivered = []
  attachDurableMemberDelivery(ctx, rt, delivered)
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay')
  rt.roomInbox.set(room.id, [{ text: 'Warm check', rpcId: 'rpc-warm' }])
  await relay.execute({ roundId: 'bench-warm' }, { agent })
  await Promise.all(rt.roomRounds(room.id))
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)

  // Measure median across 3 interleaved trials to avoid single-stall CI wall-clock jitter.
  // Also count ledger lookups during optimized checks so any regression that re-introduces
  // redundant open/records/state.lock reads on an unchanged room fails deterministically.
  const origRecords = rt.ledger.records
  const origOpenAsync = rt.ledger.openAsync
  const origHasBookAsync = rt.ledger.hasBookAsync
  let optRecordsCalls = 0
  let optOpenAsyncCalls = 0
  let optHasBookAsyncCalls = 0
  let measuringOpt = false
  rt.ledger.records = function records(requested) {
    if (measuringOpt && requested === book) optRecordsCalls += 1
    return origRecords.call(this, requested)
  }
  rt.ledger.openAsync = function openAsync(requested) {
    if (measuringOpt && requested === book) optOpenAsyncCalls += 1
    return origOpenAsync.call(this, requested)
  }
  rt.ledger.hasBookAsync = function hasBookAsync(requested) {
    if (measuringOpt && requested === book) optHasBookAsyncCalls += 1
    return origHasBookAsync.call(this, requested)
  }

  const trials = 3
  const iterations = 25
  const baselineSamples = []
  const optSamples = []
  snapshotCalls = 0
  try {
    for (let trial = 0; trial < trials; trial += 1) {
      const baselineStart = performance.now()
      for (let i = 0; i < iterations; i += 1) {
        const res = baselineUncachedPendingHeadScan(rt, book, events)
        assert.equal(res.blocked, false)
      }
      baselineSamples.push(performance.now() - baselineStart)

      measuringOpt = true
      const optStart = performance.now()
      for (let i = 0; i < iterations; i += 1) {
        assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
      }
      optSamples.push(performance.now() - optStart)
      measuringOpt = false
    }
  } finally {
    measuringOpt = false
    rt.ledger.records = origRecords
    rt.ledger.openAsync = origOpenAsync
    rt.ledger.hasBookAsync = origHasBookAsync
  }
  const median = values => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)]
  const baselineMs = median(baselineSamples)
  const optMs = median(optSamples)
  const speedup = baselineMs / Math.max(optMs, 0.01)

  assert.equal(snapshotCalls, 0, `unchanged session.seq must perform 0 snapshotEvents() calls, got ${snapshotCalls}`)
  assert.equal(
    optOpenAsyncCalls,
    0,
    `clean cache hit must not redundantly call openAsync(), got ${optOpenAsyncCalls}`,
  )
  assert.equal(
    optHasBookAsyncCalls,
    0,
    `clean cache hit must not redundantly call hasBookAsync(), got ${optHasBookAsyncCalls}`,
  )
  assert.ok(
    optRecordsCalls <= trials * iterations,
    `unchanged room must perform at most 1 ledger.records() lookup per check, got ${optRecordsCalls} across ${trials * iterations} checks`,
  )
  assert.ok(
    speedup >= 5,
    `expected >= 5x median speedup on 5,000-record room (baseline=${baselineMs.toFixed(2)}ms, optimized=${optMs.toFixed(2)}ms, speedup=${speedup.toFixed(1)}x)`,
  )

  // Also verify with Proxy instrumentation that repeated checks perform 0 full ledger scans.
  const probe = instrumentLedgerReads(rt, book)
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  probe.reset()
  for (let i = 0; i < 10; i += 1) {
    assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  }
  assert.equal(probe.fullScans(), 0, `unchanged room must perform 0 full ledger scans, got ${probe.fullScans()}`)
  assert.ok(
    probe.indexReads() <= 100,
    `unchanged room must not rescan 5,000 records, got ${probe.indexReads()} index reads across 10 checks`,
  )
})

test('hasDrainableInbox short-circuits empty inboxes during an active round without snapshotting session events or rescanning ledger', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-empty-inbox', { sessionId: 'room-s-empty' })
  const { book, events } = seedLargeRoomHistory(rt, room, admin, { rounds: 400 })
  await rt.ledger.written(book)

  let snapshotCalls = 0
  const session = {
    id: room.sessionId,
    get seq() {
      return events.length
    },
    snapshotEvents() {
      snapshotCalls += 1
      return [...events]
    },
  }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [] },
  }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }

  let releaseTurn
  const turnStarted = new Promise(resolve => {
    attachDurableMemberDelivery(ctx, rt, [], {
      onDeliver: async (args) => {
        resolve(args)
        await new Promise(r => { releaseTurn = r })
        rt.roomWaiters.get(args.exchangeId)?.resolve('done')
      },
    })
  })

  // Start a round, then reset counters once the member turn is in flight and inbox is empty.
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay')
  rt.roomInbox.set(room.id, [{ text: 'Kick off active round', rpcId: 'rpc-active-1' }])
  await relay.execute({ roundId: 'empty-inbox-round' }, { agent })
  await turnStarted

  const probe = instrumentLedgerReads(rt, book)
  snapshotCalls = 0

  // Trigger multiple round loop iterations while inbox is empty.
  const activeRound = [...rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(activeRound, 'round should be active')
  for (let i = 0; i < 10; i += 1) {
    activeRound.nudge?.()
    await new Promise(resolve => setImmediate(resolve))
  }

  assert.equal(snapshotCalls, 0, `empty-inbox round nudges must not call snapshotEvents(), got ${snapshotCalls}`)
  assert.equal(probe.fullScans(), 0, `empty-inbox round nudges must not scan the ledger, got ${probe.fullScans()}`)

  releaseTurn()
  await Promise.all(rt.roomRounds(room.id))
})

test('incremental ledger cache advances on append and invalidates accurately on prepend, mergeRecords, drop, and persistedGen updates', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-mutations', { sessionId: 'room-s-mut' })
  const { book, events, seq: startSeq, evSeq: startEvSeq } = seedLargeRoomHistory(rt, room, admin, { rounds: 300 })
  await rt.ledger.written(book)

  let seq = startSeq
  let evSeq = startEvSeq
  const session = {
    id: room.sessionId,
    get seq() {
      return events.length
    },
    snapshotEvents: () => [...events],
  }
  const agent = { id: room.sessionId, status: 'idle', session, inbox: { nextStep: [], nextTurn: [] } }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }
  attachDurableMemberDelivery(ctx, rt, [])
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay')

  // Install probe BEFORE warming so WeakMap keys match the proxied records array.
  const probe = instrumentLedgerReads(rt, book)
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  rt.groupRows(room.id, 1, room.seq)
  probe.reset()

  // 1. Append a single new record -> incremental advance must touch only the appended tail, not all 1,500 records.
  seq += 1
  const appendedSeq = seq
  room.seq = appendedSeq
  rt.ledger.append(book, {
    seq: appendedSeq,
    who: 'User',
    text: 'Appended turn',
    rpcId: 'rpc-appended',
    messageId: 'msg-appended',
    time: Date.now(),
  })
  events.push({
    seq: ++evSeq,
    type: 'user/message',
    time: Date.now(),
    data: { id: 'msg-appended', content: [{ type: 'text', text: 'Appended turn' }], source: { kind: 'user', rpcId: 'rpc-appended' } },
  })
  events.push({ seq: ++evSeq, type: 'turn/end', time: Date.now() + 1, data: { reason: { kind: 'interrupted' } } })

  // Before persistence completes (persistedGen hasn't bumped yet), the unpersisted appended row must block relay.
  rt.roomInbox.set(room.id, [{ text: 'Blocked by unpersisted append', rpcId: 'rpc-after-append' }])
  await relay.execute({ roundId: 'mut-before-persist' }, { agent })
  assert.equal(rt.roomActive(room.id), false, 'unpersisted appended row must block group_relay')
  assert.equal(probe.fullScans(), 0, 'incremental append must not trigger a full-history scan')
  assert.ok(probe.indexReads() < 50, `incremental append should only inspect newly appended records, got ${probe.indexReads()} reads`)

  // 2. persistedGen advances once write flushes to disk -> must immediately unblock without stale cache!
  const genBefore = rt.ledger.persistedGen(book)
  await rt.ledger.written(book)
  assert.ok(rt.ledger.persistedGen(book) > genBefore, 'persistedGen should advance after ledger.written()')
  probe.reset()
  await relay.execute({ roundId: 'mut-after-persist' }, { agent })
  assert.equal(rt.roomActive(room.id), true, 'persistedGen advance must unblock group_relay')
  await Promise.all(rt.roomRounds(room.id))

  // 3. prepend replaces the records array -> cache rebuilds and sees prepended records.
  const prependedCount = rt.ledger.prepend(book, [{
    seq: 0,
    who: 'User',
    text: 'Prepended row',
    rpcId: 'rpc-prepended',
    messageId: 'msg-prepended',
    time: 1_733_999_000_000,
  }])
  assert.equal(prependedCount, 1)
  await rt.ledger.written(book)
  events.push({
    seq: ++evSeq,
    type: 'user/message',
    time: Date.now(),
    data: { id: 'msg-prepended', content: [{ type: 'text', text: 'Prepended row' }], source: { kind: 'user', rpcId: 'rpc-prepended' } },
  })
  events.push({ seq: ++evSeq, type: 'turn/end', time: Date.now() + 1, data: { reason: { kind: 'interrupted' } } })
  rt.roomInbox.set(room.id, [{ text: 'After prepend', rpcId: 'rpc-after-prepend' }])
  await relay.execute({ roundId: 'mut-after-prepend' }, { agent })
  assert.equal(rt.roomActive(room.id), true, 'prepended persisted user row must be visible after cache rebuild')
  await Promise.all(rt.roomRounds(room.id))

  // 4. mergeRecords replaces the records array -> cache rebuilds and sees merged records.
  const merged = await rt.ledger.mergeRecords(book, [{
    id: 'merged-rec-1',
    seq: -1,
    who: 'User',
    text: 'Merged row',
    rpcId: 'rpc-merged',
    messageId: 'msg-merged',
    time: 1_733_998_000_000,
  }])
  assert.equal(merged, true)
  events.push({
    seq: ++evSeq,
    type: 'user/message',
    time: Date.now(),
    data: { id: 'msg-merged', content: [{ type: 'text', text: 'Merged row' }], source: { kind: 'user', rpcId: 'rpc-merged' } },
  })
  events.push({ seq: ++evSeq, type: 'turn/end', time: Date.now() + 1, data: { reason: { kind: 'interrupted' } } })
  rt.roomInbox.set(room.id, [{ text: 'After merge', rpcId: 'rpc-after-merge' }])
  await relay.execute({ roundId: 'mut-after-merge' }, { agent })
  assert.equal(rt.roomActive(room.id), true, 'merged persisted user row must be visible after cache rebuild')
  await Promise.all(rt.roomRounds(room.id))

  // 5. drop clears the book -> cache invalidates and sees missing row as blocking again.
  rt.ledger.drop(book)
  rt.roomInbox.set(room.id, [{ text: 'After drop', rpcId: 'rpc-after-drop' }])
  await relay.execute({ roundId: 'mut-after-drop' }, { agent })
  assert.equal(rt.roomActive(room.id), false, 'dropping ledger must invalidate cached persisted rows')
})

test('cancelPendingDispatches avoids nested records.some() scans and per-item index rebuilds on a long ledger', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-cancel', { sessionId: 'room-s-cancel' })
  const { book, events, evSeq: startEvSeq } = seedLargeRoomHistory(rt, room, admin, { rounds: 600 })
  let evSeq = startEvSeq
  // Append 30 unlanded / interrupted turns (no non-session ledger row) so cancelPendingDispatches
  // loops over all of them and checks coverage + non-session row existence.
  for (let i = 0; i < 30; i += 1) {
    const rpcId = `rpc-unlanded-${i}`
    const inboxId = `msg-unlanded-${i}`
    events.push({
      seq: ++evSeq,
      type: 'user/message',
      time: Date.now() + i,
      data: { id: inboxId, content: [{ type: 'text', text: `Unlanded ${i}` }], source: { kind: 'user', rpcId } },
    })
    events.push({ seq: ++evSeq, type: 'turn/end', time: Date.now() + i + 1, data: { reason: { kind: 'interrupted' } } })
  }
  await rt.ledger.written(book)

  const session = {
    id: room.sessionId,
    get seq() {
      return events.length
    },
    snapshotEvents: () => [...events],
  }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [] },
    cancel() {},
  }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }

  // Install probe BEFORE warming so WeakMap keys match the proxied records array,
  // then measure stopRoomWork (which calls cancelAllPendingRoomLedgerDispatches).
  const probe = instrumentLedgerReads(rt, book)
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  probe.reset()

  await rt.stopRoomWork(room.id)
  assert.equal(probe.fullScans(), 0, `stopRoomWork cancellation must not run full-history scans or records.some(), got ${probe.fullScans()}`)
  // Cancellation appends 30 cancelled identity markers, so incremental reads stay proportional to
  // the 30 appended records rather than 30 * 3,000 records.
  assert.ok(
    probe.indexReads() < 500,
    `stopRoomWork cancellation must stay O(M) instead of O(M * R), got ${probe.indexReads()} index reads`,
  )
})

test('out-of-order cold-reconstructed lifecycle records do not falsely mark hasLifecycleEvents in history summary', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-cold-order', { sessionId: 'room-s-cold-order' })
  const book = `group-${room.id}`
  const base = 1_736_000_000_000

  // Legacy room with a persisted ID-less user row (seq 1) and bot reply (seq 2),
  // plus an out-of-order merge where `dispatched` / `supersede` for cold-reconstructed
  // seq 3 appear BEFORE the `dispatch: 'pending'` + `originTime` record itself.
  await rt.ledger.mergeRecords(book, [
    { seq: 1, who: 'User', text: 'Legacy prompt', time: base },
    { seq: 2, who: 'Chief', botId: admin.id, text: 'Legacy reply', time: base + 1 },
    { event: 'supersede', targetSeq: 3, time: base + 2 },
    { event: 'dispatched', targetSeq: 3, all: true, time: base + 3 },
    {
      seq: 3,
      who: 'User',
      text: 'Cold reconstructed prompt',
      dispatch: 'pending',
      originTime: base + 1,
      rpcId: 'rpc-cold-3',
      messageId: 'msg-cold-3',
      time: base + 4,
    },
  ])
  room.seq = 3
  await rt.ledger.written(book)

  const events = [
    {
      seq: 1,
      type: 'user/message',
      time: base,
      data: { id: 'msg-legacy-1', content: [{ type: 'text', text: 'Legacy prompt' }], source: { kind: 'user', rpcId: 'rpc-legacy-1' } },
    },
    {
      seq: 2,
      type: 'tool/call',
      time: base + 1,
      data: { callId: 'call-legacy-1', name: 'group_relay', arguments: '{}' },
    },
    {
      seq: 3,
      type: 'tool/result',
      time: base + 2,
      data: {
        callId: 'call-legacy-1',
        message: { toolCallId: 'call-legacy-1', content: [{ type: 'text', text: JSON.stringify({ from: 1, anchor: 'anc-legacy-1', ok: true }) }] },
      },
    },
    { seq: 4, type: 'turn/end', time: base + 3, data: { reason: { kind: 'completed' } } },
  ]
  const session = {
    id: room.sessionId,
    get seq() {
      return events.length
    },
    snapshotEvents: () => [...events],
  }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [] },
  }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }

  const beforeCount = rt.ledger.records(book).length
  // Because `hasLifecycleEvents` must stay false (all lifecycle records belong to cold-reconstructed seq 3),
  // the historical async relay at `from: 1 <= maxLegacySettledSeq` is treated as settled and must NOT be reconstructed.
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  assert.equal(
    rt.ledger.records(book).length,
    beforeCount,
    'out-of-order cold-only lifecycle events must not falsely mark hasLifecycleEvents and reconstruct settled legacy turns',
  )
})

test('stopRoomWork and onRoomDelete clear room scan caches so subsequent checks re-snapshot', async (t) => {
  const { ctx, rt } = await startHost(t)
  const roomId = 'r-cache-invalidation'
  const { room } = installRoom(rt, roomId, { sessionId: 'sess-cache-inv' })
  const book = `group-${roomId}`
  const base = Date.now() - 10_000

  rt.ledger.append(book, {
    seq: 1,
    who: 'You',
    text: 'hello',
    dispatch: 'delivered',
    originTime: base,
    rpcId: 'rpc-1',
    time: base,
  })
  room.seq = 1
  await rt.ledger.written(book)

  const events = [
    {
      seq: 1,
      type: 'user/message',
      time: base,
      data: { id: 'm1', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user', rpcId: 'rpc-1' } },
    },
    { seq: 2, type: 'turn/end', time: base + 1, data: { reason: { kind: 'completed' } } },
  ]
  let snapshotCalls = 0
  const session = {
    id: room.sessionId,
    get seq() { return events.length },
    snapshotEvents: () => {
      snapshotCalls += 1
      return [...events]
    },
  }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [] },
  }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }

  // Prime clean head cache via recovery.
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  const afterPrime = snapshotCalls
  assert.ok(afterPrime >= 1)

  // stopRoomWork clears both scan caches so a subsequent check re-reads session events even
  // when neither room.seq nor session.seq moved.
  await rt.stopRoomWork(room.id)
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  assert.ok(snapshotCalls > afterPrime, 'stopRoomWork must clear room scan caches so next check re-snapshots')

  // Verify room delete hook runs cleanly without throwing or leaking cache state.
  rt.emitRoomDelete?.(room.id)
})

test('recoverPendingRoomLedgerDispatches does not stamp cleanLiveRoomScans when session.seq advances during await', async (t) => {
  const { ctx, rt } = await startHost(t)
  const roomId = 'r-seq-race'
  const { room } = installRoom(rt, roomId, { sessionId: 'sess-seq-race' })
  const book = `group-${roomId}`
  const base = Date.now()

  const events = []
  let snapshotCalls = 0
  let seqReads = 0
  let injectOnNextCheck = true
  const racingSession = {
    id: room.sessionId,
    get seq() {
      seqReads += 1
      // Simulate a new native turn landing between snapshotEvents() and the post-await clean check.
      if (injectOnNextCheck && snapshotCalls === 1 && seqReads >= 3) {
        injectOnNextCheck = false
        events.push(
          {
            seq: 1,
            type: 'user/message',
            time: base,
            data: { id: 'm2', content: [{ type: 'text', text: 'landed mid-await' }], source: { kind: 'user', rpcId: 'rpc-2' } },
          },
          { seq: 2, type: 'turn/end', time: base + 1, data: { reason: { kind: 'completed' } } },
        )
      }
      return events.length
    },
    snapshotEvents: () => {
      snapshotCalls += 1
      return [...events]
    },
  }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session: racingSession,
    inbox: { nextStep: [], nextTurn: [] },
  }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? racingSession : undefined),
    flush: async () => true,
  }
  rt.readSessionEvidence = async sid => (
    sid === room.sessionId
      ? { status: 'ok', persisted: true, events: [...events] }
      : { status: 'ok', persisted: true, events: [] }
  )
  rt.deliver = async () => ({ ok: true })

  // First recovery sees empty snapshot while seq advances to 2 before post-await check:
  // it must NOT stamp cleanLiveRoomScans with seq=2.
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  const callsAfterFirst = snapshotCalls
  assert.equal(events.length, 2, 'mid-await event must have been injected during first recovery')

  // Second recovery must re-snapshot and reconstruct the mid-await orphan turn (rpc-2).
  await rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  assert.ok(snapshotCalls > callsAfterFirst, 'must re-snapshot instead of trusting stale seq=2 clean cache')
  const reconstructed = rt.ledger.records(book).find(r => r.rpcId === 'rpc-2')
  assert.ok(reconstructed, 'mid-await orphan turn rpc-2 must be reconstructed on next recovery')
  assert.equal(reconstructed.text, 'landed mid-await')
})

test('recoverPendingRoomLedgerDispatches preserves retry when an unpersisted open pending record finishes persisting during post-initial hasBookAsync', async (t) => {
  const { ctx, rt } = await startHost(t)
  const roomId = 'r-p1-toctou'
  const { room } = installRoom(rt, roomId, { sessionId: 'sess-p1-toctou' })
  const book = `group-${roomId}`
  const delivered = []
  attachDurableMemberDelivery(ctx, rt, delivered)

  const session = { id: room.sessionId, seq: 0, snapshotEvents: () => [] }
  const agent = { id: room.sessionId, status: 'idle', session, inbox: { nextStep: [], nextTurn: [] } }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = { ...ctx.sessions, get: sid => (sid === room.sessionId ? session : undefined), flush: async () => true }

  // Append a pending record without awaiting `written(book)` yet so `openPendingBySeq.size === 1`
  // while `persisted(record)` is still `false` during the initial `pendingRoomLedgerDispatches` scan.
  room.seq = 1
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text: 'Pending unpersisted before hasBookAsync yield',
    dispatch: 'pending',
    rpcId: 'rpc-p1-toctou',
    messageId: 'msg-p1-toctou',
    time: Date.now(),
  })

  // Hold the post-initial `hasBookAsync` check until the in-flight append finishes fsyncing
  // (`unpersisted.delete(record)` runs without changing `records.length`).
  const origHasBookAsync = rt.ledger.hasBookAsync
  let hasBookCalls = 0
  rt.ledger.hasBookAsync = async function hasBookAsync(requested) {
    const res = await origHasBookAsync.call(this, requested)
    if (requested === book) {
      hasBookCalls += 1
      if (hasBookCalls === 2) {
        await rt.ledger.written(book)
      }
    }
    return res
  }
  t.after(() => { rt.ledger.hasBookAsync = origHasBookAsync })

  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  assert.equal(hasBookCalls, 2, 'test fixture must exercise the post-initial hasBookAsync yield')

  // Because `initialHasOpenPending` was true and an await elapsed, recovery MUST re-check
  // `hasPendingRoomLedgerWork(room)` and arm the retry timer instead of clearing it and
  // permanently stranding the newly persisted pending record.
  const deadline = Date.now() + 3_000
  while (delivered.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  await Promise.all(rt.roomRounds(room.id))
  await rt.ledger.written(book)
  assert.ok(
    delivered.some(d => d.text.includes('Pending unpersisted before hasBookAsync yield')),
    `expected scheduled recovery retry to deliver rpc-p1-toctou, got ${JSON.stringify(delivered.map(d => d.text))}`,
  )
})

test('recoverPendingRoomLedgerDispatches detects a room book appended concurrently while hasBookAsync async stat is in flight', async (t) => {
  const { ctx, rt } = await startHost(t)
  const roomId = 'r-p2-concurrent-book'
  const { room } = installRoom(rt, roomId, { sessionId: 'sess-p2-concurrent' })
  const book = `group-${roomId}`
  const delivered = []
  attachDurableMemberDelivery(ctx, rt, delivered)

  const session = { id: room.sessionId, seq: 0, snapshotEvents: () => [] }
  const agent = { id: room.sessionId, status: 'idle', session, inbox: { nextStep: [], nextTurn: [] } }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = { ...ctx.sessions, get: sid => (sid === room.sessionId ? session : undefined), flush: async () => true }

  // Book does not exist on disk when `hasBookAsync`'s async stat runs (`exists === false`),
  // but a concurrent `rt.ledger.append()` creates it in memory before `hasBookAsync` returns.
  const origHasBookAsync = rt.ledger.hasBookAsync
  let racedOnce = false
  rt.ledger.hasBookAsync = async function hasBookAsync(requested) {
    const exists = await origHasBookAsync.call(this, requested)
    if (requested === book && !racedOnce) {
      racedOnce = true
      assert.equal(exists, false, 'fixture precondition: book must be absent when initial stat runs')
      room.seq = 1
      rt.ledger.append(book, {
        seq: 1,
        who: 'User',
        text: 'Created during async stat',
        dispatch: 'pending',
        rpcId: 'rpc-p2-concurrent',
        messageId: 'msg-p2-concurrent',
        time: Date.now(),
      })
      await rt.ledger.written(book)
    }
    return exists
  }
  t.after(() => { rt.ledger.hasBookAsync = origHasBookAsync })

  const recovered = await rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  await Promise.all(rt.roomRounds(room.id))
  await rt.ledger.written(book)
  assert.equal(racedOnce, true)
  assert.equal(recovered, 1, 'must recover the concurrently appended pending record instead of ignoring the book')
  assert.ok(
    delivered.some(d => d.text.includes('Created during async stat')),
    `expected delivery of concurrently created pending record, got ${JSON.stringify(delivered.map(d => d.text))}`,
  )
})
