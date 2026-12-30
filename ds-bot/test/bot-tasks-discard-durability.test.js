import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'
import { afterRound } from './relay-rows.js'

const seed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 },
  },
  rooms: {
    r2: {
      id: 'r2',
      name: 'Lab',
      members: ['b', 'c'],
      mode: 'admin',
      admin: 'b',
      named: true,
      sessions: { b: 'lb', c: 'lc' },
      log: [],
      seq: 0,
      seen: {},
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function settle(predicate, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(predicate(), `timed out waiting for ${label}`)
}

async function startHost(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-discard-durability-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed()))
  const agents = new Map()
  let flushResult = true
  const ctx = fakeContext({ services: { agents } })

  const emit = (evName, payload) => {
    for (const listener of ctx.listeners.get(evName) ?? []) listener(payload)
  }

  let nextMsgId = 0
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const nextStep = []
      const nextTurn = []
      const events = []
      let sessionSeq = 0
      const session = {
        id: sessionId,
        events,
        snapshotEvents: () => [...events],
      }
      const recordSplice = (target, start, removedCount, inserted) => {
        events.push({
          type: 'agent/inbox/spliced',
          seq: ++sessionSeq,
          data: { target, start, removedCount, inserted },
        })
      }
      const inbox = {
        nextStep,
        nextTurn,
        remove(id) {
          for (const [target, list] of [['next-step', nextStep], ['next-turn', nextTurn]]) {
            const at = list.findIndex(item => item?.id === id)
            if (at === -1) continue
            const [removed] = list.splice(at, 1)
            recordSplice(target, at, 1, [])
            emit('agent/inbox/discarded', { agent, message: removed })
            return true
          }
          return false
        },
      }
      const enqueue = (target, list) => (raw) => {
        const message = raw?.id !== undefined ? raw : { ...raw, id: `msg-${sessionId}-${++nextMsgId}` }
        const start = list.length
        calls.push(message)
        list.push(message)
        recordSplice(target, start, 0, [message])
        emit('agent/inbox/inserted', { agent, message })
        return message
      }
      const agent = {
        id: sessionId,
        status: 'idle',
        session,
        calls,
        inbox,
        followup: enqueue('next-turn', nextTurn),
        steer: enqueue('next-step', nextStep),
        cancel() {},
      }
      agents.set(sessionId, agent)
    }
    return agents.get(sessionId)
  }

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: {
      get: sessionId => agents.get(sessionId)?.session,
      flush: async () => flushResult,
    },
  })

  const rt = createRuntime(ctx, { home, browserPlugin: false })
  const roundStops = []
  t.after(async () => {
    for (const stop of roundStops) stop.abort()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  let seq = 0
  const turns = new Map()
  const emitSessionEvent = (id, type, data) => {
    const ev = { type, seq: ++seq, data }
    agentOf(id).session.events.push(ev)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, ev)
    }
  }

  const tool = (name, args, sessionId, exec = {}) =>
    (rt.teamTools.find(def => def.name === name) ?? ctx.registeredTools.get(name))
      .execute(args, { agent: { id: sessionId }, ...exec })

  const begin = (sessionId) => {
    const agent = agentOf(sessionId)
    const message = agent.calls.at(-1)
    agent.inbox.nextTurn.length = 0
    agent.inbox.nextStep.length = 0
    const turn = (turns.get(sessionId) ?? 0) + 1
    turns.set(sessionId, turn)
    emitSessionEvent(sessionId, 'turn/start', { turn })
    emitSessionEvent(sessionId, 'user/message', { content: message.content, source: message.source })
    return message
  }

  const finish = (sessionId, reply) => {
    emitSessionEvent(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: reply }] } })
    emitSessionEvent(sessionId, 'turn/end', { turn: turns.get(sessionId), reason: { kind: 'completed' } })
  }

  const startRound = (callId, message, roomId = 'r2') => {
    emitSessionEvent(roomId, 'user/message', message)
    const stop = new AbortController()
    roundStops.push(stop)
    return tool('group_relay', {}, roomId, { callId, signal: stop.signal })
      .then(value => afterRound(rt, roomId, value))
  }

  const activeRoomReports = roomId => rt.coordDb
    .listWorks({ kind: 'room_work', roomId, activeOnly: true, limit: 20 })
    .filter(work => work.meta?.kind === 'room_report' || work.workId?.startsWith('room-report:'))

  // Bootstrap runtime load before running assertions.
  await tool('list_bots', {}, 'a')

  return {
    rt,
    ctx,
    agentOf,
    emit,
    emitSessionEvent,
    tool,
    begin,
    finish,
    startRound,
    activeRoomReports,
    setFlushResult(value) { flushResult = value },
  }
}

test('discarded role: "goal" room relay clears queuedRelays so settleRoomReports does not deadlock', async (t) => {
  const host = await startHost(t)
  const { rt } = host

  // 1) Chief requests Lab to start a goal; the first round opens a tracking room-report
  //    and goalDrive queues a real `role: 'goal', goal: 'nudge'` relay on Lab's room session.
  const oneStage = [{ title: 'Ship', acceptance: 'green', tasks: [{ bot: 'Tester', task: 'verify' }] }]
  await host.tool('post_to_group', { group: 'Lab', intent: 'request', message: 'Kick off goal work' }, 'a')
  const openingPost = host.agentOf('r2').calls.shift()
  assert.equal(openingPost?.source?.role, 'post')
  host.agentOf('r2').inbox.nextTurn.length = 0

  const roundDone = host.startRound('call-goal-1', { content: openingPost.content, source: openingPost.source }, 'r2')
  await settle(() => host.agentOf('lb').calls.length === 1, 2000, 'admin turn queued')
  host.begin('lb')
  assert.match(
    await host.tool('group_goal', { action: 'start', title: 'Ship v4', objective: 'Deliver', acceptance: 'green', stages: oneStage }, 'lb'),
    /Started\./,
  )
  host.finish('lb', 'Goal started.')
  await roundDone

  await settle(
    () => host.agentOf('r2').inbox.nextTurn.some(msg => msg.source?.role === 'goal' && msg.source?.goal === 'nudge'),
    2000,
    'goal nudge queued in room inbox',
  )
  const nudgeMsg = host.agentOf('r2').inbox.nextTurn.find(msg => msg.source?.role === 'goal' && msg.source?.goal === 'nudge')
  assert.ok(nudgeMsg?.id, 'nudge inbox message must have an id')
  assert.ok(nudgeMsg.source?.exchangeId, 'nudge relay must carry an exchangeId')

  // Mark the goal idle so ONLY the queued goal relay holds settleRoomReports open.
  const room = rt.roomOf('r2')
  room.goal.idle = true
  await rt.settleRoomReports('r2')
  assert.equal(host.activeRoomReports('r2').length, 1, 'queued goal relay must keep tracking report open while still pending')
  assert.equal(host.agentOf('a').calls.length, 0, 'Chief must not receive report before the queued goal relay settles')

  // Also queue a synthetic `goal: 'resume'` relay to ensure multiple non-draft goal relays
  // are each tracked and cleaned up independently on genuine discard.
  const resumeExchangeId = 'ex-goal-resume-1'
  rt.noteRoomRelayQueued('r2', resumeExchangeId)
  const resumeMsg = host.agentOf('r2').followup({
    content: [{ type: 'text', text: '[Goal resumed]' }],
    source: {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'goal',
      goal: 'resume',
      goalId: room.goal.id,
      exchangeId: resumeExchangeId,
      roomId: 'r2',
    },
  })

  // 2) Discard the nudge relay: resume is still queued so the report stays open.
  assert.equal(host.agentOf('r2').inbox.remove(nudgeMsg.id), true)
  for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(host.activeRoomReports('r2').length, 1, 'remaining queued resume relay keeps report open')

  // 3) Discard the resume relay: queuedRelays becomes empty and settleRoomReports must settle!
  assert.equal(host.agentOf('r2').inbox.remove(resumeMsg.id), true)
  await settle(() => host.activeRoomReports('r2').length === 0, 2000, 'room report settles after all discarded goal relays')
  await settle(() => host.agentOf('a').calls.length === 1, 2000, 'Chief receives settled report after goal relay discard')
})

test('dropAdmittedRpc clears volatile sessionRpcDurability on discard and stale-hit cleanup while preserving user/message durability', async (t) => {
  const host = await startHost(t)
  const { rt } = host
  const sessionId = 'a'
  const agent = host.agentOf(sessionId)

  // 1) Pending inbox message flushed -> durable: true (volatile, userMessage: false).
  const reqVolatile = 'req-volatile-discard-1'
  const firstPending = agent.followup({
    content: [{ type: 'text', text: 'first attempt' }],
    source: { kind: 'user', rpcId: reqVolatile },
  })
  assert.equal(await rt.confirmSessionFlushed(sessionId, reqVolatile), true)
  assert.equal(rt.isUserMessageDurable(sessionId, reqVolatile, { liveFrame: true }), true)

  // Discard before it ever becomes a user/message.
  assert.equal(agent.inbox.remove(firstPending.id), true)
  assert.equal(
    rt.isUserMessageDurable(sessionId, reqVolatile, { liveFrame: true }),
    false,
    'discarding a volatile pending inbox entry must immediately clear sessionRpcDurability',
  )

  // Retry with the same requestId while flush has NOT run (or fails): must NOT inherit stale durable: true.
  host.setFlushResult(false)
  agent.followup({
    content: [{ type: 'text', text: 'retry attempt' }],
    source: { kind: 'user', rpcId: reqVolatile },
  })
  assert.equal(
    rt.isUserMessageDurable(sessionId, reqVolatile, { liveFrame: true }),
    false,
    'retried message before flush must not report liveFrame durable: true from discarded attempt',
  )
  assert.equal(
    rt.isUserMessageDurable(sessionId, reqVolatile, { liveFrame: false }),
    false,
    'retried message before flush must not inherit stale durable: true in sessionRpcDurability',
  )
  assert.equal(await rt.confirmSessionFlushed(sessionId, reqVolatile), false)
  assert.equal(rt.isUserMessageDurable(sessionId, reqVolatile, { liveFrame: true }), false)

  // Once flush succeeds on the retry, durability becomes true cleanly.
  host.setFlushResult(true)
  assert.equal(await rt.confirmSessionFlushed(sessionId, reqVolatile), true)
  assert.equal(rt.isUserMessageDurable(sessionId, reqVolatile, { liveFrame: true }), true)

  // 2) Stale-hit cleanup via findAdmittedForSend (claimed & lost without agent/inbox/discarded).
  const reqClaimLost = 'req-claim-lost-1'
  const claimPending = agent.followup({
    content: [{ type: 'text', text: 'will be claimed and lost' }],
    source: { kind: 'user', rpcId: reqClaimLost },
  })
  assert.equal(await rt.confirmSessionFlushed(sessionId, reqClaimLost), true)
  assert.equal(rt.isUserMessageDurable(sessionId, reqClaimLost, { liveFrame: true }), true)

  // Simulate turn claim + abort without firing agent/inbox/discarded and without user/message.
  const at = agent.inbox.nextTurn.findIndex(item => item.id === claimPending.id)
  assert.notEqual(at, -1)
  agent.inbox.nextTurn.splice(at, 1)
  agent.session.events.push({
    type: 'agent/inbox/spliced',
    seq: 9001,
    data: { target: 'next-turn', start: at, removedCount: 1, inserted: [] },
  })
  const probe = await rt.findAdmittedForSend({ ref: sessionId, sessionId, requestId: reqClaimLost })
  assert.equal(probe.admitted, false)
  assert.equal(
    rt.isUserMessageDurable(sessionId, reqClaimLost, { liveFrame: true }),
    false,
    'stale-hit dropAdmittedRpc must also clear volatile sessionRpcDurability',
  )

  // 3) Same-session isolation: dropping one volatile rpcId must not drop another live rpcId.
  const reqKeep = 'req-keep-1'
  const reqDrop = 'req-drop-1'
  agent.followup({ content: [{ type: 'text', text: 'keep' }], source: { kind: 'user', rpcId: reqKeep } })
  const dropMsg = agent.followup({ content: [{ type: 'text', text: 'drop' }], source: { kind: 'user', rpcId: reqDrop } })
  assert.equal(await rt.confirmSessionFlushed(sessionId, reqKeep), true)
  assert.equal(await rt.confirmSessionFlushed(sessionId, reqDrop), true)
  assert.equal(agent.inbox.remove(dropMsg.id), true)
  assert.equal(rt.isUserMessageDurable(sessionId, reqDrop, { liveFrame: true }), false)
  assert.equal(rt.isUserMessageDurable(sessionId, reqKeep, { liveFrame: true }), true)

  // 4) Real landed user/message durability (userMessage: true) must NEVER be dropped by dropAdmittedRpc.
  const reqLanded = 'req-landed-1'
  host.emitSessionEvent(sessionId, 'user/message', {
    content: [{ type: 'text', text: 'already landed' }],
    source: { kind: 'user', rpcId: reqLanded },
  })
  assert.equal(await rt.confirmSessionFlushed(sessionId, reqLanded), true)
  assert.equal(rt.isUserMessageDurable(sessionId, reqLanded, { liveFrame: true }), true)

  // Emit a late discard with a snapshot lacking the user/message event so the listener invokes
  // dropAdmittedRpc(sessionId, reqLanded) directly and tests the userMessage: true guard inside it.
  host.emit('agent/inbox/discarded', {
    agent: { id: sessionId, session: { id: sessionId, snapshotEvents: () => [] } },
    message: { id: 'late-dup-msg', source: { kind: 'user', rpcId: reqLanded } },
  })
  assert.equal(
    rt.isUserMessageDurable(sessionId, reqLanded, { liveFrame: true }),
    true,
    'dropAdmittedRpc must never delete a userMessage: true durability entry',
  )
})
