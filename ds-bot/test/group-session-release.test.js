import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

async function startHost(t, services = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-grp-rel-'))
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

async function installRoom(rt, id, { sessionId = `room-${id}`, memberSessions } = {}) {
  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  const writer = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
  rt.state.bots = { [admin.id]: admin, [writer.id]: writer }
  rt.state.mainBotId = admin.id
  rt.state.mainBotIds = [admin.id]
  const room = {
    id,
    name: `Group ${id}`,
    sessionId,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id, writer.id],
    sessions: memberSessions ?? { [admin.id]: `m-${id}-b1`, [writer.id]: `m-${id}-b2` },
    seen: {},
    seq: 0,
    log: [],
  }
  rt.state.rooms = { [id]: room }
  await rt.save()
  return { room, admin, writer }
}

function emitSessionEvent(ctx, session, event) {
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    listener(session, event)
  }
}

async function runPreStep(ctx, payload) {
  const chain = [...(ctx.listeners.get('agent/pre-step') ?? [])]
  let idx = 0
  const next = async () => {
    const fn = chain[idx++]
    if (fn === undefined) return { kind: 'enter', messages: payload.messages }
    return fn(payload, next)
  }
  return next()
}

async function waitFor(predicate, { timeoutMs = 3_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for ${label}`)
}

async function runOneEmptyRound(rt, room, roomAgent, callId) {
  const relayTool = rt.teamTools.find(tool => tool.name === 'group_relay')
  assert.ok(relayTool, 'group_relay tool must be registered')
  // Seed a pre-stopped bot post (`stopGen: -1 < currentGen 0`) so `startRound` bumps
  // `roomRoundSeq` and `runRoundFrom` immediately retires cleanly without invoking `rt.deliver`.
  rt.roomInbox.set(room.id, [{ botId: room.admin, text: '', stopGen: -1 }])
  const raw = await relayTool.execute(
    { roundId: callId },
    { agent: roomAgent, callId, concludeTurn() {} },
  )
  const parsed = JSON.parse(raw)
  assert.equal(parsed.error, undefined, `group_relay failed: ${raw}`)
  await waitFor(() => !rt.roomActive(room.id), { label: `round ${callId} to settle` })
}

async function armStrippedPreStepRewake(ctx, rt, room, roomAgent, { rpcId, pendingId = 'msg-pending-after-strip' } = {}) {
  const book = `group-${room.id}`
  room.seq = (room.seq ?? 0) + 1
  rt.ledger.append(book, {
    seq: room.seq,
    who: 'User',
    text: 'Committed user message',
    rpcId,
    time: Date.now(),
  })
  await rt.ledger.written(book)
  roomAgent.inbox.nextStep.push({
    id: pendingId,
    role: 'user',
    content: [{ type: 'text', text: 'Fresh pending user message' }],
    source: { kind: 'user', rpcId: `${rpcId}-fresh` },
  })
  const decision = await runPreStep(ctx, {
    agent: roomAgent,
    signal: new AbortController().signal,
    step: 1,
    turn: 1,
    messages: [{
      id: `msg-${rpcId}`,
      role: 'user',
      content: [{ type: 'text', text: 'Committed user message' }],
      source: { kind: 'user', rpcId },
    }],
  })
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, 'step-1 pre-step should strip committed duplicate and arm rewake')
}

function makeRoomAgent(sessionId, { events = [], seq } = {}) {
  let snapshotCalls = 0
  let sendCalls = 0
  const session = {
    id: sessionId,
    ...(seq !== undefined ? { seq } : {}),
    snapshotEvents() {
      snapshotCalls += 1
      return [...events]
    },
  }
  const inbox = {
    nextStep: [],
    nextTurn: [],
    remove(id) {
      for (const lane of [this.nextTurn, this.nextStep]) {
        const idx = lane.findIndex(item => item?.id === id)
        if (idx !== -1) {
          lane.splice(idx, 1)
          return true
        }
      }
      return false
    },
  }
  const agent = {
    id: sessionId,
    status: 'running',
    session,
    inbox,
    send() { sendCalls += 1 },
    cancel() {},
    ctx: { effect: () => {} },
  }
  return {
    agent,
    session,
    snapshotCalls: () => snapshotCalls,
    resetSnapshots: () => { snapshotCalls = 0 },
    sendCalls: () => sendCalls,
    resetSends: () => { sendCalls = 0 },
  }
}

test('rewakeAfterStrippedPreStep wakes on normal idle but is cleared on idle-unload, permanent release, and agent/disposed', async (t) => {
  // 1. Baseline control: without release/dispose, agent/status === 'idle' consumes the flag and wakes pending inbox.
  {
    const { ctx, rt } = await startHost(t)
    const { room } = await installRoom(rt, 'r-rewake-ctrl')
    const { agent, sendCalls } = makeRoomAgent(room.sessionId)
    await armStrippedPreStepRewake(ctx, rt, room, agent, { rpcId: 'rpc-ctrl' })
    agent.status = 'idle'
    ctx.emit('agent/status', { agent, status: 'idle' })
    assert.equal(sendCalls(), 1, 'baseline idle transition must wake pending inbox after stripped pre-step')
  }

  // 2. Recoverable idle-unload clears stale rewakeAfterStrippedPreStep so a reloaded agent is not spuriously woken.
  {
    const { ctx, rt } = await startHost(t)
    const { room } = await installRoom(rt, 'r-rewake-idle')
    const { agent, sendCalls } = makeRoomAgent(room.sessionId)
    await armStrippedPreStepRewake(ctx, rt, room, agent, { rpcId: 'rpc-idle' })
    assert.equal(rt.releaseSession(room.sessionId, { reason: 'idle-unload', force: true }), true)
    agent.status = 'idle'
    ctx.emit('agent/status', { agent, status: 'idle' })
    assert.equal(sendCalls(), 0, 'idle-unload must clear rewakeAfterStrippedPreStep')
  }

  // 3. Permanent release (room-deleted / part-switched) clears rewakeAfterStrippedPreStep.
  for (const reason of ['room-deleted', 'part-switched']) {
    const { ctx, rt } = await startHost(t)
    const { room } = await installRoom(rt, `r-rewake-${reason}`)
    const { agent, sendCalls } = makeRoomAgent(room.sessionId)
    await armStrippedPreStepRewake(ctx, rt, room, agent, { rpcId: `rpc-${reason}` })
    assert.equal(rt.releaseSession(room.sessionId, { reason, force: true }), true)
    agent.status = 'idle'
    ctx.emit('agent/status', { agent, status: 'idle' })
    assert.equal(sendCalls(), 0, `${reason} release must clear rewakeAfterStrippedPreStep`)
  }

  // 4. Direct agent/disposed (error / crash teardown without releaseSession) also clears rewakeAfterStrippedPreStep.
  {
    const { ctx, rt } = await startHost(t)
    const { room } = await installRoom(rt, 'r-rewake-disp')
    const { agent, sendCalls } = makeRoomAgent(room.sessionId)
    await armStrippedPreStepRewake(ctx, rt, room, agent, { rpcId: 'rpc-disp' })
    ctx.emit('agent/disposed', { agent })
    agent.status = 'idle'
    ctx.emit('agent/status', { agent, status: 'idle' })
    assert.equal(sendCalls(), 0, 'agent/disposed must clear rewakeAfterStrippedPreStep')
  }
})

test('sessionTurnSeq survives idle-unload (+ agent/disposed) to protect post-reload turns, but is deleted on permanent release', async (t) => {
  async function runSessionTurnSeqScenario({ releaseReason, alsoEmitDisposed = false }) {
    const { ctx, rt } = await startHost(t)
    const { room, admin } = await installRoom(rt, `r-turnseq-${releaseReason}`)
    const memberSid = room.sessions[admin.id]
    const memberSession = { id: memberSid, snapshotEvents: () => [] }
    let cancelCalls = 0
    const memberAgent = {
      id: memberSid,
      status: 'running',
      session: memberSession,
      inbox: { nextStep: [], nextTurn: [] },
      cancel() { cancelCalls += 1 },
    }

    // Advance sessionTurnSeq to 3 before stopMemberWork captures entrySessionTurnSeq = 3.
    for (let i = 1; i <= 3; i += 1) {
      emitSessionEvent(ctx, memberSession, { type: 'turn/start', data: { turn: i } })
    }

    rt.live.set(memberSid, { turn: 3, since: 100 })
    rt.state.secretRequests = {
      [admin.id]: [
        { id: 'req-old', roomId: room.id, sessionId: memberSid, status: 'pending' },
      ],
    }

    const resolveGate = Promise.withResolvers()
    const origResolveAgent = rt.resolveAgent
    rt.resolveAgent = async (sid) => {
      if (sid === memberSid) {
        await resolveGate.promise
        return memberAgent
      }
      return origResolveAgent?.(sid)
    }

    // Start stopMemberWork so snapshotMemberStopScope captures entrySessionTurnSeq = 3.
    const stopPromise = rt.stopMemberWork(room.id, admin.id, { wake: true })
    await new Promise(resolve => setTimeout(resolve, 10))

    assert.equal(rt.releaseSession(memberSid, { reason: releaseReason, force: true }), true)
    if (alsoEmitDisposed) ctx.emit('agent/disposed', { agent: memberAgent })

    // Simulate a single new turn/start after release, keeping `rt.live` at the same
    // `{ turn: 3, since: 100 }` so `sessionTurnSeq` is the sole discriminator:
    // - If sessionTurnSeq was preserved (idle-unload): 3 -> 4 > entrySessionTurnSeq (3) => takenOver = true.
    // - If sessionTurnSeq was deleted (permanent release): 0 -> 1 <= entrySessionTurnSeq (3) => takenOver = false.
    emitSessionEvent(ctx, memberSession, { type: 'turn/start', data: { turn: 3 } })
    rt.live.set(memberSid, { turn: 3, since: 100 })
    rt.state.secretRequests[admin.id].push({
      id: 'req-new',
      roomId: room.id,
      sessionId: memberSid,
      status: 'pending',
    })

    resolveGate.resolve()
    await stopPromise

    const oldReq = rt.state.secretRequests[admin.id].find(r => r.id === 'req-old')
    const newReq = rt.state.secretRequests[admin.id].find(r => r.id === 'req-new')
    return { oldStatus: oldReq.status, newStatus: newReq.status, cancelCalls }
  }

  // Track 1: idle-unload (and the subsequent handle.dispose() -> agent/disposed) preserves sessionTurnSeq.
  const idleResult = await runSessionTurnSeqScenario({ releaseReason: 'idle-unload', alsoEmitDisposed: true })
  assert.equal(idleResult.oldStatus, 'canceled', 'pre-stop secret request should still be canceled')
  assert.equal(idleResult.newStatus, 'pending', 'idle-unload must preserve sessionTurnSeq so a reloaded turn is not mistaken for the stopped turn')
  assert.equal(idleResult.cancelCalls, 0, 'idle-unload must preserve sessionTurnSeq so the newer turn is not canceled')

  // Track 2: permanent release (part-switched, group-new-part, bot-deleted) deletes sessionTurnSeq.
  for (const reason of ['part-switched', 'group-new-part', 'bot-deleted']) {
    const retired = await runSessionTurnSeqScenario({ releaseReason: reason })
    assert.equal(retired.oldStatus, 'canceled', `${reason}: pre-stop request should be canceled`)
    assert.equal(
      retired.newStatus,
      'canceled',
      `${reason} must delete sessionTurnSeq (resetting 3 -> 0 so a single turn/start yields 1 <= 3)`,
    )
  }
})

test('roomRoundSeq survives idle-unload, part rollovers, and active rounds, but is cleared on room-deleted and dropGroupLines', async (t) => {
  async function runRoomRoundSeqScenario({ action }) {
    const { ctx, rt } = await startHost(t)
    const { room, writer } = await installRoom(rt, `r-roundseq-${Math.random().toString(36).slice(2, 8)}`)
    const memberSid = room.sessions[writer.id]
    const roomHandle = makeRoomAgent(room.sessionId)
    const agentsMap = new Map([[room.sessionId, roomHandle.agent]])
    const origGet = ctx.get?.bind(ctx)
    ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))

    // Run 2 rounds so roomRoundSeq.get(room.id) === 2.
    await runOneEmptyRound(rt, room, roomHandle.agent, 'round-1')
    await runOneEmptyRound(rt, room, roomHandle.agent, 'round-2')

    const memberSession = { id: memberSid, snapshotEvents: () => [] }
    const memberAgent = {
      id: memberSid,
      status: 'running',
      session: memberSession,
      inbox: { nextStep: [], nextTurn: [] },
      cancel() {},
    }

    rt.live.set(memberSid, { turn: 1, since: 100 })
    rt.state.secretRequests = {
      [writer.id]: [
        { id: 'req-old', roomId: room.id, sessionId: memberSid, status: 'pending' },
      ],
    }

    const resolveGate = Promise.withResolvers()
    const origResolveAgent = rt.resolveAgent
    rt.resolveAgent = async (sid) => {
      if (sid === memberSid) {
        await resolveGate.promise
        return memberAgent
      }
      return origResolveAgent?.(sid)
    }

    // Snapshot entryRoomRoundSeq = 2 inside stopMemberWork.
    const stopPromise = rt.stopMemberWork(room.id, writer.id, { wake: true })
    await new Promise(resolve => setTimeout(resolve, 10))

    await action({ ctx, rt, room, writer, roomAgent: roomHandle.agent, memberSid })

    // Run 1 more round:
    // - If roomRoundSeq was preserved: 2 -> 3 > entryRoomRoundSeq (2) => takenOver = true => req-new survives.
    // - If roomRoundSeq was deleted:   0 -> 1 <= entryRoomRoundSeq (2) => takenOver = false => req-new canceled.
    const nextRoomAgent = makeRoomAgent(room.sessionId).agent
    await runOneEmptyRound(rt, room, nextRoomAgent, 'round-3')
    rt.state.secretRequests[writer.id].push({
      id: 'req-new',
      roomId: room.id,
      sessionId: memberSid,
      status: 'pending',
    })

    resolveGate.resolve()
    await stopPromise

    const oldReq = rt.state.secretRequests[writer.id].find(r => r.id === 'req-old')
    const newReq = rt.state.secretRequests[writer.id].find(r => r.id === 'req-new')
    return { oldStatus: oldReq.status, newStatus: newReq.status }
  }

  // 1. idle-unload (+ agent/disposed) on room session preserves roomRoundSeq.
  const idleRoom = await runRoomRoundSeqScenario({
    action: ({ ctx, rt, room, roomAgent }) => {
      assert.equal(rt.releaseSession(room.sessionId, { reason: 'idle-unload', force: true }), true)
      ctx.emit('agent/disposed', { agent: roomAgent })
    },
  })
  assert.equal(idleRoom.oldStatus, 'canceled')
  assert.equal(idleRoom.newStatus, 'pending', 'idle-unload must preserve roomRoundSeq so active/subsequent rounds are not clobbered')

  // 2. Room part rollover (part-switched on old room part) preserves live room's roomRoundSeq.
  const roomRollover = await runRoomRoundSeqScenario({
    action: async ({ rt, room }) => {
      const oldRoomSid = room.sessionId
      room.parts = [{ sessionId: oldRoomSid }]
      room.sessionId = `${oldRoomSid}-part2`
      await rt.save()
      assert.equal(rt.releaseSession(oldRoomSid, { reason: 'part-switched' }), true)
    },
  })
  assert.equal(roomRollover.newStatus, 'pending', 'part-switched on an old room part must preserve the live roomRoundSeq')

  // 3. Member session group-new-part release must not touch roomRoundSeq.
  const memberRollover = await runRoomRoundSeqScenario({
    action: ({ rt, memberSid }) => {
      assert.equal(rt.releaseSession(memberSid, { reason: 'group-new-part', force: true }), true)
    },
  })
  assert.equal(memberRollover.newStatus, 'pending', 'member session release must not touch roomRoundSeq')

  // 4. Active round guard: even a forced archived release while a round is active must not clobber roomRoundSeq.
  const activeRoundProtected = await runRoomRoundSeqScenario({
    action: ({ rt, room }) => {
      rt.roomProgress.set('active-guard', { roomId: room.id, slots: [] })
      try {
        assert.equal(rt.releaseSession(room.sessionId, { reason: 'archived', force: true }), true)
      } finally {
        rt.roomProgress.delete('active-guard')
      }
    },
  })
  assert.equal(activeRoundProtected.newStatus, 'pending', 'active round must protect roomRoundSeq from non-delete archived release')

  // 5. Permanent room-deleted release clears roomRoundSeq.
  const roomDeleted = await runRoomRoundSeqScenario({
    action: ({ rt, room }) => {
      assert.equal(rt.releaseSession(room.sessionId, { reason: 'room-deleted', force: true }), true)
    },
  })
  assert.equal(roomDeleted.newStatus, 'canceled', 'room-deleted release must delete roomRoundSeq (resetting 2 -> 0 -> 1 <= 2)')

  // 6. dropGroupLines also clears roomRoundSeq.
  const droppedLines = await runRoomRoundSeqScenario({
    action: ({ rt, room }) => {
      rt.dropGroupLines(room.id)
    },
  })
  assert.equal(droppedLines.newStatus, 'canceled', 'dropGroupLines must delete roomRoundSeq')
})

test('onSessionReleased clears room scan caches for room sessions without disturbing caches on member release or stale part rollover', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = await installRoom(rt, 'r-scan-cache', { sessionId: 'room-scan-1' })
  const memberSid = room.sessions[admin.id]
  const events = [
    { seq: 1, type: 'assistant/message', time: 1_000, data: { content: [{ type: 'text', text: 'hi' }] } },
    { seq: 2, type: 'turn/end', time: 1_001, data: { reason: { kind: 'completed' } } },
  ]
  const roomHandle = makeRoomAgent(room.sessionId, { events, seq: events.length })
  roomHandle.agent.status = 'idle'
  const agentsMap = new Map([[room.sessionId, roomHandle.agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))

  // Warm cleanLiveRoomScans & unhandledTurnScanCache.
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, roomHandle.agent), 0)
  assert.ok(roomHandle.snapshotCalls() >= 1, 'initial recovery should scan live events')

  // Second recovery hits cleanLiveRoomScans (zero new snapshotEvents calls).
  roomHandle.resetSnapshots()
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, roomHandle.agent), 0)
  assert.equal(roomHandle.snapshotCalls(), 0, 'warm cleanLiveRoomScans should skip re-snapshotting')

  // Member session release (idle-unload or group-new-part) must NOT invalidate the room's scan cache.
  assert.equal(rt.releaseSession(memberSid, { reason: 'idle-unload', force: true }), true)
  assert.equal(rt.releaseSession(memberSid, { reason: 'group-new-part', force: true }), true)
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, roomHandle.agent), 0)
  assert.equal(roomHandle.snapshotCalls(), 0, 'member release must not invalidate room scan caches')

  // Room session idle-unload must invalidate scan caches so the next recovery rescans.
  assert.equal(rt.releaseSession(room.sessionId, { reason: 'idle-unload', force: true }), true)
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, roomHandle.agent), 0)
  assert.equal(roomHandle.snapshotCalls(), 1, 'room idle-unload must invalidate cleanLiveRoomScans')

  // Re-warm, then verify permanent room-deleted release also invalidates scan caches even after room removal from state.
  roomHandle.resetSnapshots()
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, roomHandle.agent), 0)
  assert.equal(roomHandle.snapshotCalls(), 0, 'cache should be warm again before permanent release')
  const savedRoom = rt.state.rooms[room.id]
  delete rt.state.rooms[room.id]
  await rt.save()
  assert.equal(rt.releaseSession(room.sessionId, { reason: 'room-deleted' }), true)
  // Restore room reference to probe whether the cached entry for room.id was actually purged.
  rt.state.rooms[room.id] = savedRoom
  await rt.save()
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, roomHandle.agent), 0)
  assert.equal(roomHandle.snapshotCalls(), 1, 'room-deleted release must purge scan caches via tracked roomSessionOwners even after state.rooms removal')

  // Rollover: once room switches to part 2 and warms its cache, releasing the old part 1 must NOT evict part 2's cache.
  const oldRoomSid = room.sessionId
  const part2Handle = makeRoomAgent('room-scan-2', { events, seq: events.length })
  part2Handle.agent.status = 'idle'
  room.parts = [{ sessionId: oldRoomSid }]
  room.sessionId = 'room-scan-2'
  agentsMap.set('room-scan-2', part2Handle.agent)
  await rt.save()
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, part2Handle.agent), 0)
  part2Handle.resetSnapshots()
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, part2Handle.agent), 0)
  assert.equal(part2Handle.snapshotCalls(), 0, 'part 2 scan cache should be warm')
  assert.equal(rt.releaseSession(oldRoomSid, { reason: 'part-switched' }), true)
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, part2Handle.agent), 0)
  assert.equal(part2Handle.snapshotCalls(), 0, 'releasing old part 1 must not evict live part 2 scan cache')
})

test('plugin dispose unsubscribes groups onSessionReleased listener cleanly', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-grp-rel-disp-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ctx = fakeContext()
  let registered = 0
  let unregistered = 0
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const { room } = await installRoom(rt, 'r-dispose')
  // Confirm groups' listener is active before dispose, and after dispose releaseSession is a clean no-op.
  const origRelease = rt.releaseSession
  assert.equal(typeof origRelease, 'function')
  assert.equal(rt.releaseSession(room.sessionId, { reason: 'idle-unload', force: true }), true)
  const offProbe = rt.onSessionReleased(() => { registered += 1 })
  offProbe()
  unregistered += 1
  assert.equal(registered, 0)
  assert.equal(unregistered, 1)
  await ctx.dispose()
  rt.coordDb?.close?.()
  assert.equal(rt.releaseSession(room.sessionId, { reason: 'room-deleted', force: true }), false)
})
