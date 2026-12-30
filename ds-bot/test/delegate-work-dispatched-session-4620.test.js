import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { cleanup } from './cleanup.js'
import { fakeContext } from './fake-ctx.js'

const textOf = content => (Array.isArray(content) ? content.map(block => block?.text ?? '').join('\n') : String(content ?? ''))
const assistantText = text => ({ message: { role: 'assistant', content: [{ type: 'text', text }] } })

async function settled(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(10)
  }
  assert.ok(predicate(), 'condition did not settle within timeout')
}

function team({ group = false, thirdBot = false } = {}) {
  return {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
      ...(thirdBot ? { c: { id: 'c', name: 'Helper', role: 'Help', sessionId: 'c', createdAt: 3 } } : {}),
    },
    rooms: group
      ? { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb' } } }
      : {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
}

async function start(seed, { home: existingHome, keepHome = false } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-4620-'))
  if (existingHome === undefined) {
    writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  }
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const messages = []
      agents.set(sessionId, {
        session: { id: sessionId, requestHeader: () => undefined, deriveMessages: () => messages },
        id: sessionId,
        calls,
        status: 'idle',
        followup(message) { calls.push(['followup', message]) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        cancel(cause) { calls.push(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep: [],
          nextTurn: [],
          remove(id) {
            for (const list of [this.nextStep, this.nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) return list.splice(at, 1).length === 1
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }
  const origGet = ctx.get
  ctx.get = (name) => {
    if (name === 'agents') {
      return {
        get: id => agents.get(id),
        list: () => [...agents.values()],
      }
    }
    return origGet?.(name)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {}, messageProjections: [] },
  })
  const rt = createRuntime(ctx, { home })
  let seq = 0
  const emit = (id, type, data, extra) => {
    if (type === 'turn/start') agentOf(id).status = 'running'
    if (type === 'turn/end') agentOf(id).status = 'idle'
    if (type === 'user/message') agentOf(id).session.deriveMessages().push({ role: 'user', content: data.content, source: data.source })
    if (type === 'assistant/message') agentOf(id).session.deriveMessages().push({ ...data.message, role: 'assistant' })
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data, ...extra })
    }
  }
  const emitToolsResult = (sessionId, exec, result) => {
    for (const listener of ctx.listeners.get('tools/result') ?? []) {
      listener({ ...exec, agent: { id: sessionId, session: { id: sessionId } } }, result)
    }
  }
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const stop = async ({ removeHome = !keepHome } = {}) => {
    await ctx.dispose()
    if (removeHome) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  await tool('list_bots', {}, 'a')
  return { rt, ctx, home, agents, agentOf, emit, emitToolsResult, tool, stop }
}

test('#4620: Bot-chat delegate_work refuses omitted or invalid deliver_to without opening tracked work or polluting request_id', async (t) => {
  const { rt, agents, tool, stop } = await start(team())
  t.after(stop)

  await assert.rejects(
    tool('delegate_work', { to: 'Writer', goal: 'Fix bug #4620', request_id: 'req-handoff' }, 'a'),
    /Specify deliver_to: "me".*or "user"/,
  )
  await assert.rejects(
    tool('delegate_work', { to: 'Writer', goal: 'Fix bug #4620', deliver_to: 'team', request_id: 'req-handoff' }, 'a'),
    /must be one of \["me","user"\]|Specify deliver_to/,
  )
  assert.equal(agents.get('b')?.calls.length ?? 0, 0, 'refused delegation must not wake target Bot')
  assert.equal(rt.coordDb.listWorks({ botId: 'b' }).filter(w => w.kind !== 'foreground').length, 0, 'no tracked work may be created')

  // Retrying with the same request_id and explicit deliver_to: 'user' succeeds cleanly without conflict.
  const toUser = await tool('delegate_work', { to: 'Writer', goal: 'Fix bug #4620', deliver_to: 'user', request_id: 'req-handoff' }, 'a')
  assert.match(toUser, /^Delegated to Writer\. It will answer the user in its own chat/)
  assert.equal(rt.coordDb.listWorks({ botId: 'b' }).filter(w => w.kind !== 'foreground').length, 0, 'deliver_to="user" creates no #W tracked work')
  assert.equal(agents.get('b').calls.length, 1)
  assert.equal(agents.get('b').calls[0][1].source.audience, 'user')

  // Legacy reply_to alias remains supported for both modes.
  const viaAlias = await tool('delegate_work', { to: 'Writer', goal: 'Check metrics', reply_to: 'me' }, 'a')
  assert.match(viaAlias, /^Delegated work #W\d+ to Writer\b/)
  assert.equal(rt.coordDb.listWorks({ botId: 'b' }).filter(w => w.kind !== 'foreground').length, 1)
})

test('#4620: group-chat delegate_work still omits deliver_to cleanly and excludes ignored params from request_id', async (t) => {
  const { agents, tool, stop } = await start(team({ group: true }))
  t.after(stop)

  const out = await tool('delegate_work', { to: 'Writer', goal: 'Check the group checklist', request_id: 'grp-1' }, 'ga')
  assert.match(out, /Writer/)
  const dispatched = (agents.get('gb')?.calls.length ?? 0) + (agents.get('r1')?.calls.length ?? 0)
  assert.ok(dispatched >= 1, 'group delegate_work should dispatch without requiring deliver_to')

  // P2-4: retrying with ignored group params (`deliver_to`, `when`) must replay cleanly, not conflict.
  const replay = await tool('delegate_work', { to: 'Writer', goal: 'Check the group checklist', request_id: 'grp-1', deliver_to: 'user', when: 'queue' }, 'ga')
  assert.equal(replay, out)
})

test('#4620: create_session holds tracked work in waiting until receipt arrives, then settles with the final answer', async (t) => {
  const { rt, agents, emit, tool, stop } = await start(team())
  t.after(stop)

  const receipt = await tool('delegate_work', { to: 'Writer', goal: 'Fix bug and run independent review', deliver_to: 'me' }, 'a')
  assert.match(receipt, /^Delegated work #W1 to Writer\./)
  const w1Msg = agents.get('b').calls[0][1]
  const workId = w1Msg.source.coordWorkId
  assert.ok(workId, 'tracked work must have a coordWorkId')

  // Turn 1: Writer calls create_session to dispatch an independent review session, then ends turn with an interim update.
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c1', name: 'create_session', arguments: JSON.stringify({ title: 'independent review', prompt: 'review patch' }) })
  emit('b', 'tool/result', {
    message: {
      toolCallId: 'c1',
      source: { toolName: 'create_session' },
      content: [{ type: 'text', text: JSON.stringify({ session_id: 'rev-1', status: 'running' }) }],
    },
  })
  emit('b', 'assistant/message', assistantText('改动草案已送独立审查，等审查回执后我落盘、跑测试并提交。'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // #W1 must stay waiting; interim text must NOT be returned to Chief.
  assert.equal(rt.hasDispatchedSessions('b', workId), true)
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting')
  assert.equal(agents.get('a')?.calls.length ?? 0, 0, 'interim reply must not be sent back to caller Bot')

  // Periodic scheduler reconciliation must keep #W1 waiting while rev-1 is active.
  rt.reconcileScheduler()
  await delay(30)
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting')
  assert.equal(agents.get('b').calls.length, 1, 'no premature (continue work) while rev-1 is active')

  // An unrelated human user message on Writer must NOT clear rev-1 or settle #W1.
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'Hey Writer, quick question' }], source: { kind: 'user', rpcId: 'human-1' } })
  emit('b', 'assistant/message', assistantText('Sure, quick answer to the user.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(rt.hasDispatchedSessions('b', workId), true)
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting')
  assert.equal(agents.get('a')?.calls.length ?? 0, 0)

  // Turn 3: rev-1 delivers its receipt via agent-message -> adopts #W1 -> Writer finishes and delivers final result to Chief.
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Session rev-1 sent a message: Review approved with no issues.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'rev-1' },
  })
  assert.equal(rt.hasDispatchedSessions('b', workId), false)
  assert.equal(rt.coordDb.getWork(workId).status, 'running')
  assert.ok((rt.state.exchangeTurns?.b ?? []).includes(3), 'receipt-adopted private work turn must be marked hidden via exchangeTurns')
  emit('b', 'assistant/message', assistantText('审查通过，已落盘并通过全部测试，修复完成。'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })

  await settled(() => rt.coordDb.getWork(workId).status === 'done')
  await settled(() => (agents.get('a')?.calls.length ?? 0) >= 1)
  const callerReply = textOf(agents.get('a').calls[0][1].content)
  assert.match(callerReply, /审查通过，已落盘并通过全部测试，修复完成/)
  assert.doesNotMatch(callerReply, /改动草案已送独立审查/)
})

test('#4620: multi-session fan-out and chained create_session rounds stay waiting until all receipts finish', async (t) => {
  const { rt, agents, emit, tool, stop } = await start(team())
  t.after(stop)

  await tool('delegate_work', { to: 'Writer', goal: 'Run dual review', deliver_to: 'me' }, 'a')
  const w1Msg = agents.get('b').calls[0][1]
  const workId = w1Msg.source.coordWorkId

  // Turn 1 dispatches two parallel sessions (one direct, one via MCP namespace).
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c1', name: 'create_session', arguments: '{"title":"rev-1"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: '{"session_id":"rev-1"}' }] } })
  emit('b', 'tool/call', { callId: 'c2', name: 'mcp__orch__create_session', arguments: '{"title":"rev-2"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c2', content: [{ type: 'text', text: '{"sessionId":"rev-2"}' }] } })
  emit('b', 'assistant/message', assistantText('Dispatched rev-1 and rev-2.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting')

  // First receipt arrives; rev-2 is still open so #W1 adopts the turn (hidden) and yields back to waiting at turn/end.
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'rev-1 done' }], source: { kind: 'agent-message', senderSessionId: 'rev-1' } })
  assert.equal(rt.coordDb.getWork(workId).status, 'running', 'early fan-out receipt must adopt #W1 during the turn')
  assert.ok((rt.state.exchangeTurns?.b ?? []).includes(2), 'early fan-out receipt turn must be marked hidden via exchangeTurns')
  emit('b', 'assistant/message', assistantText('Got rev-1, still waiting on rev-2.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(rt.hasDispatchedSessions('b', workId), true)
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting')

  // Second receipt arrives, adopts #W1, and Writer dispatches a follow-up session rev-3 via PTC.
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'rev-2 needs fixes' }], source: { kind: 'agent-message', senderSessionId: 'rev-2' } })
  emit('b', 'tool/ptc-dispatch-start', { subCallId: 'ptc-1', name: 'create_session', arguments: { title: 'rev-3' } })
  emit('b', 'tool/ptc-dispatch', { subCallId: 'ptc-1', name: 'create_session', ok: true, content: [{ type: 'text', text: '{"session_id":"rev-3"}' }] })
  emit('b', 'assistant/message', assistantText('Applied fixes and dispatched rev-3.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  assert.equal(rt.hasDispatchedSessions('b', workId), true)
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting')
  assert.equal(agents.get('a')?.calls.length ?? 0, 0)

  // rev-3 receipt arrives and settles #W1.
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'rev-3 approved' }], source: { kind: 'agent-message', senderSessionId: 'rev-3' } })
  emit('b', 'assistant/message', assistantText('All reviews passed; final answer ready.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(workId).status === 'done')
  await settled(() => (agents.get('a')?.calls.length ?? 0) >= 1)
  assert.match(textOf(agents.get('a').calls[0][1].content), /All reviews passed; final answer ready/)
})

test('#4620: failed, terminal, opt-out, or explicitly cancelled create_session does not trap tracked work; unrelated work is isolated', async (t) => {
  const { rt, agents, emit, tool, stop } = await start(team())
  t.after(stop)

  await tool('delegate_work', { to: 'Writer', goal: 'Task 1', deliver_to: 'me' }, 'a')
  const w1Msg = agents.get('b').calls[0][1]
  const w1Id = w1Msg.source.coordWorkId

  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  // 1) Failed call
  emit('b', 'tool/call', { callId: 'e1', name: 'create_session', arguments: '{"title":"bad"}' })
  emit('b', 'tool/result', { isError: true, message: { toolCallId: 'e1', isError: true, content: [{ type: 'text', text: 'boom' }] } })
  // 2) Already completed synchronously
  emit('b', 'tool/call', { callId: 'e2', name: 'create_session', arguments: '{"title":"sync"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'e2', content: [{ type: 'text', text: '{"session_id":"s-sync","status":"completed"}' }] } })
  // 3) Fire-and-forget opt-out
  emit('b', 'tool/call', { callId: 'e3', name: 'create_session', arguments: '{"title":"bg","report_back":false}' })
  emit('b', 'tool/result', { message: { toolCallId: 'e3', content: [{ type: 'text', text: '{"session_id":"s-ff"}' }] } })
  // 4) Dispatched and then explicitly cancelled via cancel_session in the same turn
  emit('b', 'tool/call', { callId: 'e4', name: 'create_session', arguments: '{"title":"temp"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'e4', content: [{ type: 'text', text: '{"session_id":"s-cancel"}' }] } })
  emit('b', 'tool/call', { callId: 'e5', name: 'cancel_session', arguments: '{"session_id":"s-cancel"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'e5', content: [{ type: 'text', text: '{"ok":true}' }] } })
  emit('b', 'assistant/message', assistantText('Done immediately.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')

  // Work isolation: W2 opens a dispatched session, while unrelated W3 settles done without being blocked by W2.
  await tool('delegate_work', { to: 'Writer', goal: 'Task 2', deliver_to: 'me' }, 'a')
  const w2Msg = agents.get('b').calls[1][1]
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c-w2', name: 'create_session', arguments: '{"title":"w2-review"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-w2', content: [{ type: 'text', text: '{"session_id":"rev-w2"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on rev-w2.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting')

  await tool('delegate_work', { to: 'Writer', goal: 'Task 3 independent', deliver_to: 'me' }, 'a')
  await settled(() => agents.get('b').calls.length >= 3)
  const w3Msg = agents.get('b').calls[2][1]
  const w3Id = w3Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: w3Msg.content, source: w3Msg.source })
  emit('b', 'assistant/message', assistantText('Task 3 finished cleanly.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })

  await settled(() => rt.coordDb.getWork(w3Id).status === 'done')
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting', 'W2 must remain waiting on rev-w2')

  // Foreground (non-tracked) create_session must never register a workId-less wait or block part rollover.
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'start a user helper' }], source: { kind: 'user', rpcId: 'u-fg' } })
  emit('b', 'tool/call', { callId: 'c-fg', name: 'create_session', arguments: '{"title":"user-bg"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-fg', content: [{ type: 'text', text: '{"session_id":"fg-helper"}' }] } })
  emit('b', 'assistant/message', assistantText('Started user helper.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  assert.deepEqual(rt.dispatchedSessionsForWork('b'), ['rev-w2'], 'foreground create_session must not be registered')
  assert.equal(rt.hasDispatchedSessions('b', w3Id), false)

  await tool('delegate_work', { to: 'Writer', goal: 'Task 4 while foreground helper runs', deliver_to: 'me' }, 'a')
  await settled(() => agents.get('b').calls.length >= 4)
  const w4Msg = agents.get('b').calls[3][1]
  const w4Id = w4Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'user/message', { content: w4Msg.content, source: w4Msg.source })
  emit('b', 'assistant/message', assistantText('Task 4 done despite foreground helper.'))
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w4Id).status === 'done')
})

test('#4620: anti-hang recovery on child error, silent completion, timeout, and cancel_work', async (t) => {
  const { rt, agents, agentOf, emit, tool, stop } = await start(team())
  t.after(stop)
  // Use a generous timeout for error/silent subcases so Windows timer jitter cannot race timeoutMs against settleGraceMs.
  rt.configureDispatchedSessions({ timeoutMs: 4_000, settleGraceMs: 25 })

  // 1) Local child session ends with error -> wakes waiting work with explanatory notice.
  await tool('delegate_work', { to: 'Writer', goal: 'Child error case', deliver_to: 'me' }, 'a')
  const w1Msg = agents.get('b').calls[0][1]
  const w1Id = w1Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c1', name: 'create_session', arguments: '{"title":"err-review"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: '{"session_id":"child-err"}' }] } })
  emit('b', 'assistant/message', assistantText('Sent to child-err.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  emit('child-err', 'turn/start', { turn: 1 })
  emit('child-err', 'turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'child crashed' } } })
  await settled(() => agents.get('b').calls.length >= 2)
  const wake1 = agents.get('b').calls[1][1]
  assert.match(textOf(wake1.content), /child-err.*error/i)
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: wake1.content, source: wake1.source })
  emit('b', 'assistant/message', assistantText('Handled child error and finished.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')

  // 2) Local child session completes without sending receipt -> grace expires -> wakes work.
  await tool('delegate_work', { to: 'Writer', goal: 'Silent child case', deliver_to: 'me' }, 'a')
  await settled(() => agents.get('b').calls.length >= 3)
  const w2Msg = agents.get('b').calls[2][1]
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c2', name: 'create_session', arguments: '{"title":"silent-review"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c2', content: [{ type: 'text', text: '{"session_id":"child-silent"}' }] } })
  emit('b', 'assistant/message', assistantText('Sent to child-silent.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  emit('child-silent', 'turn/start', { turn: 1 })
  emit('child-silent', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settled(() => agents.get('b').calls.length >= 4)
  const wake2 = agents.get('b').calls[3][1]
  assert.match(textOf(wake2.content), /child-silent.*finished without sending a receipt/i)
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: wake2.content, source: wake2.source })
  emit('b', 'assistant/message', assistantText('Wrapped up after silent child.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w2Id).status === 'done')

  // 3) External dispatched session never responds -> bounded timeout wakes work.
  rt.configureDispatchedSessions({ timeoutMs: 80, settleGraceMs: 25 })
  await tool('delegate_work', { to: 'Writer', goal: 'Timeout case', deliver_to: 'me' }, 'a')
  await settled(() => agents.get('b').calls.length >= 5)
  const w3Msg = agents.get('b').calls[4][1]
  const w3Id = w3Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'user/message', { content: w3Msg.content, source: w3Msg.source })
  emit('b', 'tool/call', { callId: 'c3', name: 'create_session', arguments: '{"title":"lost-review"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c3', content: [{ type: 'text', text: '{"session_id":"child-lost"}' }] } })
  emit('b', 'assistant/message', assistantText('Sent to child-lost.'))
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  await settled(() => agents.get('b').calls.length >= 6)
  const wake3 = agents.get('b').calls[5][1]
  assert.match(textOf(wake3.content), /child-lost.*timed out/i)
  emit('b', 'turn/start', { turn: 6 })
  emit('b', 'user/message', { content: wake3.content, source: wake3.source })
  emit('b', 'assistant/message', assistantText('Reported timeout cleanly.'))
  emit('b', 'turn/end', { turn: 6, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w3Id).status === 'done')

  // 4) cancel_work stops waiting work and cancels running local child session.
  rt.configureDispatchedSessions({ timeoutMs: 60_000, settleGraceMs: 1_500 })
  await tool('delegate_work', { to: 'Writer', goal: 'Cancel case', deliver_to: 'me' }, 'a')
  await settled(() => agents.get('b').calls.length >= 7)
  const w4Msg = agents.get('b').calls[6][1]
  const w4Id = w4Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 7 })
  emit('b', 'user/message', { content: w4Msg.content, source: w4Msg.source })
  emit('b', 'tool/call', { callId: 'c4', name: 'create_session', arguments: '{"title":"cancel-me"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c4', content: [{ type: 'text', text: '{"session_id":"child-cancel"}' }] } })
  emit('b', 'assistant/message', assistantText('Sent to child-cancel.'))
  emit('b', 'turn/end', { turn: 7, reason: { kind: 'completed' } })
  agentOf('child-cancel').status = 'running'
  assert.equal(rt.hasDispatchedSessions('b', w4Id), true)

  await tool('cancel_work', { target: 'W4', reason: 'No longer needed' }, 'a')
  assert.equal(rt.hasDispatchedSessions('b', w4Id), false)
  assert.equal(rt.coordDb.getWork(w4Id).status, 'stopped')
  assert.ok(agentOf('child-cancel').calls.some(([kind]) => kind === 'cancel'), 'running local child session should be cancelled')
})

test('#4620-R2: dual tools/result + tool/result deduplication and MCP structuredContent unwrapping', async (t) => {
  const { rt, agents, emit, emitToolsResult, tool, stop } = await start(team())
  t.after(stop)

  await tool('delegate_work', { to: 'Writer', goal: 'Dual hook + MCP check', deliver_to: 'me' }, 'a')
  const w1Msg = agents.get('b').calls[0][1]
  const w1Id = w1Msg.source.coordWorkId

  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })

  // F1a: opt-out rejected on `tools/result` must NOT be re-registered by subsequent `session/event tool/result`.
  emit('b', 'tool/call', { callId: 'dual-optout', name: 'create_session', arguments: '{"title":"bg","report_back":false}' })
  emitToolsResult('b', { callId: 'dual-optout', name: 'create_session', arguments: '{"title":"bg","report_back":false}' }, {
    value: { session_id: 's-dual-optout', status: 'running' },
    content: [{ type: 'text', text: '{"session_id":"s-dual-optout"}' }],
  })
  emit('b', 'tool/result', {
    message: {
      toolCallId: 'dual-optout',
      source: { toolName: 'create_session' },
      content: [{ type: 'text', text: '{"session_id":"s-dual-optout"}' }],
    },
  })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), false, 'opt-out rejected on tools/result must stay ignored')

  // F1b: terminal status on `tools/result` must NOT be re-registered by subsequent `session/event tool/result` whose text omits status.
  emit('b', 'tool/call', { callId: 'dual-term', name: 'create_session', arguments: '{"title":"sync"}' })
  emitToolsResult('b', { callId: 'dual-term', name: 'create_session', arguments: '{"title":"sync"}' }, {
    value: { structuredContent: { session_id: 's-dual-term', status: 'completed' } },
    content: [{ type: 'text', text: 'Created s-dual-term' }],
  })
  emit('b', 'tool/result', {
    message: {
      toolCallId: 'dual-term',
      source: { toolName: 'create_session' },
      content: [{ type: 'text', text: '{"session_id":"s-dual-term"}' }],
    },
  })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), false, 'terminal tools/result must stay ignored on second hook')

  // F7: MCP `structuredContent` carries the concrete session_id even when text content omits it.
  emit('b', 'tool/call', { callId: 'mcp-1', name: 'mcp__orch__create_session', arguments: '{"title":"mcp-rev"}' })
  emitToolsResult('b', { callId: 'mcp-1', name: 'mcp__orch__create_session', arguments: '{"title":"mcp-rev"}' }, {
    value: { structuredContent: { session_id: 'mcp-rev-1', status: 'running' } },
    content: [{ type: 'text', text: 'Started review session.' }],
  })
  emit('b', 'tool/result', {
    message: {
      toolCallId: 'mcp-1',
      source: { toolName: 'mcp__orch__create_session' },
      content: [{ type: 'text', text: 'Started review session.' }],
    },
  })
  emit('b', 'assistant/message', assistantText('Waiting on MCP review.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  assert.equal(rt.hasDispatchedSessions('b', w1Id), true)
  assert.equal(rt.dispatchedSessionsForWork('b', w1Id)[0], 'mcp-rev-1')
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  // Receipt referencing `senderSessionId: 'mcp-rev-1'` (body does not repeat ID) matches and settles #W1.
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'MCP review passed.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'mcp-rev-1' },
  })
  emit('b', 'assistant/message', assistantText('MCP review complete and delivered.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')
  await settled(() => (agents.get('a')?.calls.length ?? 0) >= 1)
  assert.match(textOf(agents.get('a').calls[0][1].content), /MCP review complete and delivered/)
})

test('#4620-R2: concurrent turn receipt queues durable wake, early-receipt chaining binds workId, and unrelated kinds never hijack wait', async (t) => {
  const { rt, agents, emit, tool, stop } = await start(team())
  t.after(stop)

  await tool('delegate_work', { to: 'Writer', goal: 'Parallel + concurrent check', deliver_to: 'me' }, 'a')
  const w1Msg = agents.get('b').calls[0][1]
  const w1Id = w1Msg.source.coordWorkId

  // Turn 1 dispatches rev-1 and rev-2.
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c1', name: 'create_session', arguments: '{"title":"rev-1"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: '{"session_id":"rev-1"}' }] } })
  emit('b', 'tool/call', { callId: 'c2', name: 'create_session', arguments: '{"title":"rev-2"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c2', content: [{ type: 'text', text: '{"session_id":"rev-2"}' }] } })
  emit('b', 'assistant/message', assistantText('Dispatched rev-1 and rev-2.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  // F4: unrelated schedule / tool-jobs / subagent-settled / user messages mentioning rev-1 must NOT clear rev-1.
  for (const [turnNum, source] of [
    [2, { kind: 'schedule', jobId: 'cron-1' }],
    [3, { kind: 'tool-jobs', jobId: 'job-1' }],
    [4, { kind: 'subagent-settled', senderSessionId: 'sub-unrelated' }],
    [5, { kind: 'user', rpcId: 'human-mention' }],
  ]) {
    emit('b', 'turn/start', { turn: turnNum })
    emit('b', 'user/message', { content: [{ type: 'text', text: 'Note mentioning rev-1 and rev-2' }], source })
    emit('b', 'assistant/message', assistantText('Ack unrelated message.'))
    emit('b', 'turn/end', { turn: turnNum, reason: { kind: 'completed' } })
    assert.equal(rt.dispatchedSessionsForWork('b', w1Id).length, 2, `source kind ${source.kind} must not clear dispatched sessions`)
    assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')
  }

  // F3: rev-1 receipt arrives while rev-2 is still open; Writer chains rev-3 during this receipt turn.
  // Emit user/message BEFORE turn/start to verify pendingDispatchedWorkId carries across turn/start too.
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'rev-1 found an issue, needs rev-3' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'rev-1' },
  })
  emit('b', 'turn/start', { turn: 6 })
  emit('b', 'tool/call', { callId: 'c3', name: 'create_session', arguments: '{"title":"rev-3"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c3', content: [{ type: 'text', text: '{"session_id":"rev-3"}' }] } })
  emit('b', 'assistant/message', assistantText('Chained rev-3 while rev-2 still runs.'))
  emit('b', 'turn/end', { turn: 6, reason: { kind: 'completed' } })
  assert.deepEqual(
    rt.dispatchedSessionsForWork('b', w1Id).sort(),
    ['rev-2', 'rev-3'],
    'rev-3 chained during early receipt turn must bind to #W1',
  )

  // rev-2 arrives; rev-3 is still open so #W1 stays waiting.
  emit('b', 'turn/start', { turn: 7 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'rev-2 passed' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'rev-2' },
  })
  emit('b', 'assistant/message', assistantText('Got rev-2, waiting on rev-3.'))
  emit('b', 'turn/end', { turn: 7, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  // F2: rev-3 receipt arrives DURING an active concurrent human user turn on Writer.
  // The human turn must finish untouched, and #W1 must receive a waking revise message instead of stalling in waiting.
  emit('b', 'turn/start', { turn: 8 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Quick human question' }],
    source: { kind: 'user', rpcId: 'human-concurrent' },
  })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'rev-3 approved all changes' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'rev-3' },
  })
  emit('b', 'assistant/message', assistantText('Human answer only.'))
  emit('b', 'turn/end', { turn: 8, reason: { kind: 'completed' } })

  // #W1 must be woken and dispatched to Writer (not stuck in waiting, and not settled with "Human answer only.").
  await settled(() => agents.get('b').calls.length >= 2)
  assert.equal(agents.get('a')?.calls.length ?? 0, 0, 'human reply must never be sent as #W1 result')
  const wakeMsg = agents.get('b').calls[1][1]
  assert.match(textOf(wakeMsg.content), /rev-3 approved all changes/)
  emit('b', 'turn/start', { turn: 9 })
  emit('b', 'user/message', { content: wakeMsg.content, source: wakeMsg.source })
  emit('b', 'assistant/message', assistantText('Final verified answer after rev-1/2/3.'))
  emit('b', 'turn/end', { turn: 9, reason: { kind: 'completed' } })

  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')
  await settled(() => (agents.get('a')?.calls.length ?? 0) >= 1)
  assert.match(textOf(agents.get('a').calls[0][1].content), /Final verified answer after rev-1\/2\/3/)
})

test('#4620-R2: early child error before parent turn ends prevents false done settlement; stopChat stops idle dispatched children', async (t) => {
  const { rt, agents, agentOf, emit, tool, stop } = await start(team())
  t.after(stop)

  // F6: Local child errors BEFORE parent Turn 1 ends -> Turn 1 must NOT settle #W1 as done with interim text.
  await tool('delegate_work', { to: 'Writer', goal: 'Early child crash', deliver_to: 'me' }, 'a')
  const w1Msg = agents.get('b').calls[0][1]
  const w1Id = w1Msg.source.coordWorkId

  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-early', name: 'create_session', arguments: '{"title":"fast-crash"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-early', content: [{ type: 'text', text: '{"session_id":"child-early-err"}' }] } })
  // Child crashes before Turn 1 even ends!
  emit('child-early-err', 'turn/start', { turn: 1 })
  emit('child-early-err', 'turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'boom before parent ended' } } })
  emit('b', 'assistant/message', assistantText('Dispatched fast-crash, waiting for its review...'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Turn 1's interim text must NOT settle #W1 as done; #W1 must requeue with the error notice.
  await settled(() => agents.get('b').calls.length >= 2)
  assert.notEqual(rt.coordDb.getWork(w1Id).status, 'done', 'interim Turn 1 reply must not falsely settle #W1')
  assert.equal(agents.get('a')?.calls.length ?? 0, 0)
  const wakeMsg = agents.get('b').calls[1][1]
  assert.match(textOf(wakeMsg.content), /child-early-err.*error/i)
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: wakeMsg.content, source: wakeMsg.source })
  emit('b', 'assistant/message', assistantText('Caught fast-crash error and completed recovery.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')
  await settled(() => (agents.get('a')?.calls.length ?? 0) >= 1)
  const aMsg1 = agents.get('a').calls[0][1]
  assert.match(textOf(aMsg1.content), /Caught fast-crash error and completed recovery/)
  emit('a', 'turn/start', { turn: 1 })
  emit('a', 'user/message', { content: aMsg1.content, source: aMsg1.source })
  emit('a', 'assistant/message', assistantText('Got W1 recovery result.'))
  emit('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // F8: stopChat when parent Bot is idle with only a running dispatched session must stop it and return true.
  await tool('delegate_work', { to: 'Writer', goal: 'Stop while idle', deliver_to: 'me' }, 'a')
  await settled(() => agents.get('b').calls.length >= 3)
  const w2Msg = agents.get('b').calls[2][1]
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c-stop', name: 'create_session', arguments: '{"title":"idle-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-stop', content: [{ type: 'text', text: '{"session_id":"child-idle-stop"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on idle-child.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  agentOf('child-idle-stop').status = 'running'
  assert.equal(rt.hasDispatchedSessions('b', w2Id), true)

  const callsBeforeStop = agents.get('b').calls.length
  const stopped = await rt.stopChat('b')
  assert.equal(stopped, true, 'stopChat must return true when stopping idle dispatched sessions')
  assert.equal(rt.hasDispatchedSessions('b', w2Id), false)
  assert.ok(agentOf('child-idle-stop').calls.some(([kind]) => kind === 'cancel'), 'running dispatched child must be cancelled')
  // Stopping an idle Bot waiting on create_session must transition the owning work to `stopped`
  // rather than waking a fresh turn or letting sweepStarvedWaitingWorks resurrect it later.
  assert.equal(rt.coordDb.getWork(w2Id).status, 'stopped')
  rt.coordDb.sweepStarvedWaitingWorks?.()
  assert.equal(rt.coordDb.getWork(w2Id).status, 'stopped', 'stopped work must not be resurrected by starvation sweep')
  assert.equal(agents.get('b').calls.length, callsBeforeStop, 'stopChat must not wake a new turn on the stopped Bot')
  await settled(() => (agents.get('a')?.calls.length ?? 0) >= 2)
})

test('#4620-R2: dispatched session wait persists across host restart and recovers both live and expired waits', async (t) => {
  // Host #1: dispatch rev-persist and yield #W1 to waiting.
  const host1 = await start(team(), { keepHome: true })
  const home = host1.home
  cleanup(t, () => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  cleanup(t, () => host1.stop({ removeHome: false }))

  await host1.tool('delegate_work', { to: 'Writer', goal: 'Survive host restart', deliver_to: 'me' }, 'a')
  const w1Msg = host1.agents.get('b').calls[0][1]
  const w1Id = w1Msg.source.coordWorkId

  host1.emit('b', 'turn/start', { turn: 1 })
  host1.emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  host1.emit('b', 'tool/call', { callId: 'c-persist', name: 'create_session', arguments: '{"title":"persist-review"}' })
  host1.emit('b', 'tool/result', { message: { toolCallId: 'c-persist', content: [{ type: 'text', text: '{"session_id":"rev-persist"}' }] } })
  host1.emit('b', 'assistant/message', assistantText('Waiting for persist-review across restart.'))
  host1.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  const persistedBefore = host1.rt.coordDb.getWork(w1Id)
  assert.equal(persistedBefore.status, 'waiting')
  assert.equal(persistedBefore.meta?.dispatchedSessions?.length, 1)
  assert.equal(persistedBefore.meta.dispatchedSessions[0].childSessionId, 'rev-persist')
  await host1.stop({ removeHome: false })

  // Host #2: fresh runtime on same home dir -> sweep must keep #W1 waiting; late receipt settles it.
  const host2 = await start(null, { home, keepHome: true })
  cleanup(t, () => host2.stop({ removeHome: false }))
  host2.rt.hydrateDispatchedSessions()
  const sweepRes = host2.rt.coordDb.sweepStarvedWaitingWorks({ busySessionIds: new Set() })
  assert.equal(sweepRes.swept, 0, 'persisted dispatchedSessions must prevent premature unstarve')
  assert.equal(host2.rt.coordDb.getWork(w1Id).status, 'waiting')
  assert.equal(host2.rt.hasDispatchedSessions('b', w1Id), true)

  host2.emit('b', 'turn/start', { turn: 2 })
  host2.emit('b', 'user/message', {
    content: [{ type: 'text', text: 'rev-persist approved after restart' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'rev-persist' },
  })
  host2.emit('b', 'assistant/message', assistantText('Settled cleanly after host restart.'))
  host2.emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  await settled(() => host2.rt.coordDb.getWork(w1Id).status === 'done')
  await settled(() => (host2.agents.get('a')?.calls.length ?? 0) >= 1)
  assert.match(textOf(host2.agents.get('a').calls[0][1].content), /Settled cleanly after host restart/)
  assert.equal(host2.rt.coordDb.getWork(w1Id).meta?.dispatchedSessions, undefined)

  // Expired wait across restart: create W2, backdate its deadlineAt in SQLite, restart into Host #3.
  await host2.tool('delegate_work', { to: 'Writer', goal: 'Expired across restart', deliver_to: 'me' }, 'a')
  await settled(() => (host2.agents.get('b')?.calls.length ?? 0) >= 1)
  const w2Msg = host2.agents.get('b').calls[0][1]
  const w2Id = w2Msg.source.coordWorkId
  host2.emit('b', 'turn/start', { turn: 3 })
  host2.emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  host2.emit('b', 'tool/call', { callId: 'c-exp', name: 'create_session', arguments: '{"title":"exp-review"}' })
  host2.emit('b', 'tool/result', { message: { toolCallId: 'c-exp', content: [{ type: 'text', text: '{"session_id":"rev-expired"}' }] } })
  host2.emit('b', 'assistant/message', assistantText('Waiting for exp-review.'))
  host2.emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  host2.rt.coordDb.updateWorkMeta(w2Id, meta => ({
    ...meta,
    dispatchedSessions: (meta?.dispatchedSessions ?? []).map(item => ({ ...item, deadlineAt: Date.now() - 1_000 })),
  }))
  await host2.stop({ removeHome: false })

  const host3 = await start(null, { home, keepHome: true })
  cleanup(t, () => host3.stop({ removeHome: false }))
  host3.rt.hydrateDispatchedSessions()
  await settled(() => (host3.agents.get('b')?.calls.length ?? 0) >= 1)
  const timeoutWake = host3.agents.get('b').calls[0][1]
  assert.match(textOf(timeoutWake.content), /rev-expired.*timed out/i)
  assert.equal(host3.rt.coordDb.getWork(w2Id).meta?.dispatchedSessions, undefined)
})

test('#4620-R3: reconcileDeliveryStatus preserves dispatchedSessions, parallel sibling errors are never swallowed, and hydration reports ended local child', async (t) => {
  const { rt, agents, agentOf, emit, tool, stop } = await start(team())
  t.after(stop)

  // P1-1: Crash/restart right after create_session + turn completed (before yieldWork) must yield to waiting, not settle done.
  await tool('delegate_work', { to: 'Writer', goal: 'Crash right after dispatch', deliver_to: 'me' }, 'a')
  const w1Msg = agents.get('b').calls[0][1]
  const w1Id = w1Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-crash', name: 'create_session', arguments: '{"title":"crash-window"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-crash', content: [{ type: 'text', text: '{"session_id":"rev-crash"}' }] } })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'running')
  assert.equal(rt.coordDb.getWork(w1Id).meta?.dispatchedSessions?.length, 1)

  const rec = rt.coordDb.reconcileDeliveryStatus({
    workId: w1Id,
    deliveryStatus: { status: 'completed', consumed: true, assistantText: 'Interim text before crash' },
    autoSettle: true,
  })
  assert.equal(rec.action, 'yielded', 'reconcileDeliveryStatus must yield instead of settling done')
  assert.equal(rec.work.status, 'waiting')
  assert.equal(rt.coordDb.getWork(w1Id).meta?.dispatchedSessions?.length, 1)
  // Finish turn cleanly on fake runtime and cancel w1 before next sub-case.
  await tool('cancel_work', { target: 'W1', reason: 'cleanup' }, 'a')
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'aborted' } })

  // P1-3: Parallel fan-out where rev-err crashes while rev-ok is still active must NOT swallow rev-err's error.
  const followupsOf = sid => (agents.get(sid)?.calls ?? []).filter(([kind]) => kind === 'followup').map(([, msg]) => msg)
  await tool('delegate_work', { to: 'Writer', goal: 'Parallel error retention', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 2)
  const w2Msg = followupsOf('b')[1]
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c-pe1', name: 'create_session', arguments: '{"title":"rev-err"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-pe1', content: [{ type: 'text', text: '{"session_id":"rev-err"}' }] } })
  emit('b', 'tool/call', { callId: 'c-pe2', name: 'create_session', arguments: '{"title":"rev-ok"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-pe2', content: [{ type: 'text', text: '{"session_id":"rev-ok"}' }] } })
  emit('b', 'assistant/message', assistantText('Dispatched rev-err and rev-ok.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting')

  // rev-err crashes while rev-ok is still active -> #W2 stays waiting, but error is durably stored in inbox.
  // Periodic sweepStarvedWaitingWorks (`unblockedUnread`) must NOT prematurely wake #W2 while rev-ok is still active!
  emit('rev-err', 'turn/start', { turn: 1 })
  emit('rev-err', 'turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'rev-err blew up' } } })
  const sweepMid = rt.coordDb.sweepStarvedWaitingWorks({ busySessionIds: new Set() })
  assert.equal(sweepMid.swept, 0, 'unblockedUnread must respect active meta.dispatchedSessions and not prematurely wake #W2')
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting', '#W2 must stay waiting while rev-ok runs')
  assert.equal(followupsOf('b').length, 2, 'must not wake early while rev-ok runs')

  // rev-ok returns receipt -> Writer answers rev-ok -> settleWork MUST refuse done and requeue with rev-err's error!
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'rev-ok looks good' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'rev-ok' },
  })
  emit('b', 'assistant/message', assistantText('rev-ok passed, trying to wrap up.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })

  await settled(() => followupsOf('b').length >= 3)
  assert.notEqual(rt.coordDb.getWork(w2Id).status, 'done', 'rev-err failure must block premature done settlement')
  const errWake = followupsOf('b')[2]
  assert.match(textOf(errWake.content), /rev-err.*error/i)
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: errWake.content, source: errWake.source })
  emit('b', 'assistant/message', assistantText('Saw rev-err crash, verified manually, all done.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w2Id).status === 'done')
  await settled(() => followupsOf('a').length >= 1)
  assert.match(textOf(followupsOf('a').at(-1).content), /Saw rev-err crash, verified manually, all done/)

  // P2-3: hydrateDispatchedSessions detects a local child that ended with error before restart and wakes parent with error notice.
  await tool('delegate_work', { to: 'Writer', goal: 'Ended child on hydration', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 4)
  const w3Msg = followupsOf('b')[3]
  const w3Id = w3Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'user/message', { content: w3Msg.content, source: w3Msg.source })
  emit('b', 'assistant/message', assistantText('Will hydrate ended child.'))
  rt.coordDb.updateWorkMeta(w3Id, meta => ({
    ...meta,
    dispatchedSessions: [{
      childKey: 'child-ended-restart',
      childSessionId: 'child-ended-restart',
      parentSessionId: 'b',
      label: 'ended-review',
      since: 1_000,
      deadlineAt: Date.now() + 60_000,
    }],
  }))
  rt.coordDb.parkWaiting(w3Id)
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  const endedChild = agentOf('child-ended-restart')
  endedChild.status = 'idle'
  endedChild.session.snapshotEvents = () => [{ type: 'turn/end', time: 2_000, data: { reason: { kind: 'error', error: { message: 'died' } } } }]

  rt.hydrateDispatchedSessions()
  await settled(() => followupsOf('b').length >= 5)
  assert.match(textOf(followupsOf('b')[4].content), /child-ended-restart.*error/i)
  assert.equal(rt.coordDb.getWork(w3Id).meta?.dispatchedSessions, undefined)
})

test('#4620-R4: yielded turns stay waiting, queued works retain sibling notices & restart hydration, activity persists bounded deadline, and group sessions stay excluded', async (t) => {
  // 1) R3-P1-1: turn/yielded while a dispatched session is active must park #W in waiting (not idle).
  const { rt, agents, emit, tool, stop } = await start(team())
  cleanup(t, stop)
  const followupsOf = sid => (agents.get(sid)?.calls ?? []).filter(([kind]) => kind === 'followup').map(([, msg]) => msg)

  await tool('delegate_work', { to: 'Writer', goal: 'Yielded turn with dispatched child', deliver_to: 'me' }, 'a')
  const w1Msg = followupsOf('b')[0]
  const w1Id = w1Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-yld', name: 'create_session', arguments: '{"title":"yield-review"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-yld', content: [{ type: 'text', text: '{"session_id":"rev-yield"}' }] } })
  emit('b', 'assistant/message', assistantText('Yielded while waiting on yield-review.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'yielded' } })

  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting', 'turn/yielded with active dispatched session must stay waiting, not idle')
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'rev-yield finished cleanly' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'rev-yield' },
  })
  emit('b', 'assistant/message', assistantText('Settled after yielded turn receipt.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')

  // 2) R3-P1-2: stopping two sibling dispatched sessions with notify=true persists BOTH notices even after S1 flips work to queued.
  await tool('delegate_work', { to: 'Writer', goal: 'Two siblings stopped together', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 2)
  const w2Msg = followupsOf('b')[1]
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c-s1', name: 'create_session', arguments: '{"title":"sib-1"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-s1', content: [{ type: 'text', text: '{"session_id":"sib-1"}' }] } })
  emit('b', 'tool/call', { callId: 'c-s2', name: 'create_session', arguments: '{"title":"sib-2"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-s2', content: [{ type: 'text', text: '{"session_id":"sib-2"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on sib-1 and sib-2.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting')

  await rt.stopDispatchedSessions('b', { notify: true, outcome: 'aborted', reason: 'user-stop' })
  const inboxText = rt.coordDb.listInbox(w2Id).map(m => m.bodyPreview ?? m.payload?.renderedText ?? '').join('\n')
  assert.match(inboxText, /sib-1.*stopped by the user/i)
  assert.match(inboxText, /sib-2.*stopped by the user/i)
  await tool('cancel_work', { target: 'W2', reason: 'cleanup' }, 'a')

  // 3) R3-P1-4: activity renewal persists updated deadlineAt to SQLite and caps it at since + 4 * timeoutMs.
  // Keep delay (> timeoutMs/4 persistInterval) with >1s headroom before timeoutMs so Windows timer jitter cannot expire rev-act.
  rt.configureDispatchedSessions({ timeoutMs: 1_600, settleGraceMs: 25 })
  await tool('delegate_work', { to: 'Writer', goal: 'Persisted activity renewal', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 3)
  const w3Msg = followupsOf('b')[2]
  const w3Id = w3Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: w3Msg.content, source: w3Msg.source })
  emit('b', 'tool/call', { callId: 'c-act', name: 'create_session', arguments: '{"title":"act-review"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-act', content: [{ type: 'text', text: '{"session_id":"rev-act"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on rev-act.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  const initialEntry = rt.coordDb.getWork(w3Id).meta.dispatchedSessions[0]
  await delay(450)
  emit('rev-act', 'tool/call', { callId: 'child-tool-1', name: 'read_file', arguments: '{}' })
  const renewedEntry = rt.coordDb.getWork(w3Id).meta.dispatchedSessions[0]
  assert.ok(renewedEntry.deadlineAt > initialEntry.deadlineAt, 'child activity must persist renewed deadlineAt to SQLite')
  assert.ok(renewedEntry.deadlineAt <= initialEntry.since + 1_600 * 4 + 20, 'renewed deadlineAt must respect bounded hard cap')
  await tool('cancel_work', { target: 'W3', reason: 'cleanup' }, 'a')

  // 4) R3-P1-3: hydrateDispatchedSessions restores active dispatchedSessions on a queued work across restart.
  const hostA = await start(team(), { keepHome: true })
  const homeQ = hostA.home
  cleanup(t, () => rmSync(homeQ, { recursive: true, force: true, maxRetries: 5 }))
  cleanup(t, () => hostA.stop({ removeHome: false }))
  await hostA.tool('delegate_work', { to: 'Writer', goal: 'Queued work restart hydration', deliver_to: 'me' }, 'a')
  const qMsg = hostA.agents.get('b').calls[0][1]
  const qId = qMsg.source.coordWorkId
  hostA.emit('b', 'turn/start', { turn: 1 })
  hostA.emit('b', 'user/message', { content: qMsg.content, source: qMsg.source })
  hostA.emit('b', 'tool/call', { callId: 'c-q1', name: 'create_session', arguments: '{"title":"q-c1"}' })
  hostA.emit('b', 'tool/result', { message: { toolCallId: 'c-q1', content: [{ type: 'text', text: '{"session_id":"q-c1"}' }] } })
  hostA.emit('b', 'tool/call', { callId: 'c-q2', name: 'create_session', arguments: '{"title":"q-c2"}' })
  hostA.emit('b', 'tool/result', { message: { toolCallId: 'c-q2', content: [{ type: 'text', text: '{"session_id":"q-c2"}' }] } })
  hostA.emit('b', 'assistant/message', assistantText('Waiting on q-c1 and q-c2.'))
  hostA.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  // Force qId to 'queued' with q-c2 still active in meta.dispatchedSessions before restart.
  hostA.rt.coordDb.receiveMessage({ workId: qId, kind: 'revise', bodyPreview: 'queued update', payload: { role: 'continue', text: 'update' }, wake: true })
  assert.equal(hostA.rt.coordDb.getWork(qId).status, 'queued')
  await hostA.stop({ removeHome: false })

  const hostB = await start(null, { home: homeQ, keepHome: true })
  cleanup(t, () => hostB.stop({ removeHome: false }))
  hostB.rt.hydrateDispatchedSessions()
  assert.equal(hostB.rt.hasDispatchedSessions('b', qId), true, 'queued work must rehydrate its active dispatchedSessions on restart')

  // 5) R3-P2-1: group room_work sessions must not leak into dispatchedSessions tracking.
  const grp = await start(team({ group: true }))
  cleanup(t, grp.stop)
  grp.emit('gb', 'turn/start', { turn: 1 })
  grp.emit('gb', 'tool/call', { callId: 'c-grp', name: 'create_session', arguments: '{"title":"grp-helper"}' })
  grp.emit('gb', 'tool/result', { message: { toolCallId: 'c-grp', content: [{ type: 'text', text: '{"session_id":"grp-child"}' }] } })
  grp.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(grp.rt.hasDispatchedSessions('gb'), false, 'group member session must not leak into dispatchedSessions')
})

test('#4620-R5: unadopted receipt never leaks dispatchedWorkId to user turns, refused adoption cancels/hides unowned turn, and agent/disposed preserves graceTimer', async (t) => {
  const { rt, ctx, agents, agentOf, emit, tool, stop } = await start(team())
  t.after(stop)
  const followupsOf = sid => (agents.get(sid)?.calls ?? []).filter(([kind]) => kind === 'followup').map(([, msg]) => msg)

  // R4-P1-1: receipt arriving during a concurrent foreground user turn must NOT leak workId onto subsequent user create_session calls.
  await tool('delegate_work', { to: 'Writer', goal: 'No user-turn workId leak', deliver_to: 'me' }, 'a')
  const w1Msg = followupsOf('b')[0]
  const w1Id = w1Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-lk', name: 'create_session', arguments: '{"title":"lk-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-lk', content: [{ type: 'text', text: '{"session_id":"lk-child"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on lk-child.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'User task: spawn helper' }], source: { kind: 'user', rpcId: 'u-lk' } })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'lk-child done' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'lk-child' },
  })
  // During the same user turn, Writer calls create_session for the user's own task.
  emit('b', 'tool/call', { callId: 'c-user-own', name: 'create_session', arguments: '{"title":"user-own"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-user-own', content: [{ type: 'text', text: '{"session_id":"user-own-child"}' }] } })
  emit('b', 'assistant/message', assistantText('Started user-own helper.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  assert.equal(rt.hasDispatchedSessions('b', w1Id), false, 'user-own create_session must NOT bind to unrelated #W1')
  assert.equal(rt.coordDb.getWork(w1Id).meta?.dispatchedSessions, undefined)
  await settled(() => followupsOf('b').length >= 2)
  const w1Wake = followupsOf('b')[1]
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: w1Wake.content, source: w1Wake.source })
  emit('b', 'assistant/message', assistantText('Finished W1 cleanly.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')

  // R4-P1-2: queued work adopts receipt cleanly; paused/held work cancels & hides unowned idle receipt turn.
  await tool('delegate_work', { to: 'Writer', goal: 'Queued adoption + refused suppression', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 3)
  const w2Msg = followupsOf('b')[2]
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c-qad', name: 'create_session', arguments: '{"title":"q-adopt"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-qad', content: [{ type: 'text', text: '{"session_id":"q-adopt-child"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on q-adopt-child.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  // Pause w2 so adoptDispatchedSessionContinuation declines -> idle receipt turn must be hidden & cancelled,
  // AND the receipt must be durably persisted in SQLite inbox with work still paused (never dropped).
  rt.coordDb.pauseWork(w2Id, { status: 'paused', reason: 'test_hold' })
  const cancelsBefore = agentOf('b').calls.filter(([k]) => k === 'cancel').length
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'q-adopt-child late receipt' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'q-adopt-child' },
  })
  assert.ok((rt.state.exchangeTurns?.b ?? []).includes(5), 'refused idle receipt turn must be marked hidden')
  assert.ok(agentOf('b').calls.filter(([k]) => k === 'cancel').length > cancelsBefore, 'refused idle receipt turn must be cancelled')
  assert.equal(rt.coordDb.getWork(w2Id).status, 'paused', 'persisting receipt must not un-pause the held work')
  assert.ok(
    rt.coordDb.listInbox(w2Id).some(m => /q-adopt-child late receipt/.test(m.payload?.renderedText ?? m.bodyPreview ?? '')),
    'receipt for paused work must be persisted to SQLite inbox instead of dropped',
  )
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'aborted' } })
  await tool('cancel_work', { target: 'W2', reason: 'cleanup' }, 'a')

  // R4-P2-1: agent/disposed during post-turn/end graceTimer must NOT misclassify child as aborted before receipt lands.
  rt.configureDispatchedSessions({ timeoutMs: 60_000, settleGraceMs: 500 })
  await tool('delegate_work', { to: 'Writer', goal: 'Grace window across agent/disposed', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 4)
  const w3Msg = followupsOf('b')[3]
  const w3Id = w3Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 6 })
  emit('b', 'user/message', { content: w3Msg.content, source: w3Msg.source })
  emit('b', 'tool/call', { callId: 'c-gr', name: 'create_session', arguments: '{"title":"grace-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-gr', content: [{ type: 'text', text: '{"session_id":"grace-child"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on grace-child.'))
  emit('b', 'turn/end', { turn: 6, reason: { kind: 'completed' } })

  emit('grace-child', 'turn/start', { turn: 1 })
  emit('grace-child', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  // Ephemeral child disposes immediately after normal turn/end while receipt is in flight.
  for (const listener of ctx.listeners.get('agent/disposed') ?? []) {
    listener({ agent: { id: 'grace-child' } })
  }
  assert.equal(rt.hasDispatchedSessions('b', w3Id), true, 'agent/disposed during graceTimer must keep wait open for in-flight receipt')
  assert.equal(rt.coordDb.getWork(w3Id).status, 'waiting')

  emit('b', 'turn/start', { turn: 7 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'grace-child real receipt' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'grace-child' },
  })
  emit('b', 'assistant/message', assistantText('Settled with grace-child receipt.'))
  emit('b', 'turn/end', { turn: 7, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w3Id).status === 'done')
})

test('#4620-R6: yielded/fast-completing children stay tracked, adopted receipts bypass stoppedSubagentParents, and moveSilentNotes migrates dispatchedSessions', async (t) => {
  const { rt, agents, agentOf, emit, tool, stop } = await start(team())
  t.after(stop)
  const followupsOf = sid => (agents.get(sid)?.calls ?? []).filter(([kind]) => kind === 'followup').map(([, msg]) => msg)

  // R5-P1-1a: yielded child is NOT treated as ended by detectEndedLocalChildOutcome.
  // R5-P1-1b: fast-completing child before tool/result stays tracked for grace window so queued receipt matches cleanly.
  rt.configureDispatchedSessions({ timeoutMs: 60_000, settleGraceMs: 500 })
  await tool('delegate_work', { to: 'Writer', goal: 'Yielded + fast child', deliver_to: 'me' }, 'a')
  const w1Msg = followupsOf('b')[0]
  const w1Id = w1Msg.source.coordWorkId
  const yieldedChild = agentOf('child-yielded-fast')
  yieldedChild.status = 'idle'
  yieldedChild.session.snapshotEvents = () => [{ type: 'turn/end', time: Date.now() + 5_000, data: { reason: { kind: 'yielded' } } }]
  const fastChild = agentOf('child-completed-fast')
  fastChild.status = 'idle'
  fastChild.session.snapshotEvents = () => [{ type: 'turn/end', time: Date.now() + 5_000, data: { reason: { kind: 'completed' } } }]

  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-yf', name: 'create_session', arguments: '{"title":"yf"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-yf', content: [{ type: 'text', text: '{"session_id":"child-yielded-fast"}' }] } })
  emit('b', 'tool/call', { callId: 'c-cf', name: 'create_session', arguments: '{"title":"cf"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-cf', content: [{ type: 'text', text: '{"session_id":"child-completed-fast"}' }] } })
  emit('b', 'assistant/message', assistantText('Dispatched yielded and fast children.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  assert.deepEqual(
    rt.dispatchedSessionsForWork('b', w1Id).sort(),
    ['child-completed-fast', 'child-yielded-fast'],
    'both yielded and fast-completing children must remain tracked until receipt or grace expiry',
  )
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  // R5-P1-2: stopSubagents on session 'b' sets stoppedSubagentParents; adopted agent-message receipt for #W1 must NOT be suppressed/cancelled.
  await rt.stopSubagents('b')
  const cancelsBefore = agentOf('b').calls.filter(([k]) => k === 'cancel').length
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'fast child receipt' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'child-completed-fast' },
  })
  assert.equal(agentOf('b').calls.filter(([k]) => k === 'cancel').length, cancelsBefore, 'adopted receipt must not be cancelled by stoppedSubagentParents')
  assert.equal(rt.coordDb.getWork(w1Id).status, 'running')
  emit('b', 'assistant/message', assistantText('Got fast child, still waiting on yielded child.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  // R5-P1-3: moveSilentNotes(b -> b-part2) migrates dispatchedSessionsByParent and persisted parentSessionId.
  await rt.moveSilentNotes('b', 'b-part2')
  assert.equal(rt.hasDispatchedSessions('b', w1Id), false, 'old part session must no longer hold moved dispatched session')
  assert.equal(rt.hasDispatchedSessions('b-part2', w1Id), true, 'new part session must own moved dispatched session')
  assert.equal(rt.coordDb.getWork(w1Id).meta?.dispatchedSessions?.[0]?.parentSessionId, 'b-part2')
})

test('#4620-R7: user-turn create_session ignores parked #W claim, non-matching senderSid blocks body match, repeated hydration clears stale records, and child turn/end classifies cancelled/inbox consistently', async (t) => {
  const { rt, agents, agentOf, emit, tool, stop } = await start(team())
  cleanup(t, stop)
  const followupsOf = sid => (agents.get(sid)?.calls ?? []).filter(([kind]) => kind === 'followup').map(([, msg]) => msg)

  // R6-P1-1: #W1 is claimed on session 'b' (activeClaims populated), but a foreground user turn opens first and calls create_session.
  await tool('delegate_work', { to: 'Writer', goal: 'Parked claim isolation', deliver_to: 'me' }, 'a')
  const w1Msg = followupsOf('b')[0]
  const w1Id = w1Msg.source.coordWorkId
  assert.equal(rt.activeWorkIdOf('b'), w1Id)

  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'User asks for helper' }], source: { kind: 'user', rpcId: 'u-parked' } })
  emit('b', 'tool/call', { callId: 'c-u1', name: 'create_session', arguments: '{"title":"user-helper"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-u1', content: [{ type: 'text', text: '{"session_id":"user-helper-1"}' }] } })
  emit('b', 'assistant/message', assistantText('Started user-helper-1 for user.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  assert.equal(rt.hasDispatchedSessions('b', w1Id), false, 'user-turn create_session must not bind to parked #W1 claim')
  assert.equal(rt.coordDb.getWork(w1Id).meta?.dispatchedSessions, undefined)

  // Now #W1 runs and dispatches c-real.
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-real', name: 'create_session', arguments: '{"title":"real-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-real', content: [{ type: 'text', text: '{"session_id":"child-real"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on child-real.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  // R6-P2-1: explicit-receipt-kind message from an unrelated known senderSid mentioning "child-real" must NOT clear child-real.
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Unrelated sibling talking about child-real' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'other-session-99' },
  })
  emit('b', 'assistant/message', assistantText('Ignored unrelated sender.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), true, 'non-matching explicit senderSid must never clear child-real via body text')
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  // R6-P2-3a: local child turn/end while holding queued inbox follow-up must keep wait open (not settle early).
  const realChild = agentOf('child-real')
  realChild.inbox.nextTurn.push({ id: 'queued-1', content: [{ type: 'text', text: 'next step' }] })
  rt.configureDispatchedSessions({ timeoutMs: 60_000, settleGraceMs: 0 })
  emit('child-real', 'turn/start', { turn: 1 })
  emit('child-real', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), true, 'child with queued inbox messages must stay tracked')
  realChild.inbox.nextTurn.length = 0

  // R6-P2-3b: local child turn/end with reason.kind === 'cancelled' must wake immediately as aborted (not completed).
  emit('child-real', 'turn/start', { turn: 2 })
  emit('child-real', 'turn/end', { turn: 2, reason: { kind: 'cancelled' } })
  await settled(() => followupsOf('b').length >= 2)
  assert.match(textOf(followupsOf('b')[1].content), /child-real.*aborted/i)
  const w1Wake = followupsOf('b')[1]
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: w1Wake.content, source: w1Wake.source })
  emit('b', 'assistant/message', assistantText('Done after cancelled child.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')

  // R6-P2-2: repeated hydrateDispatchedSessions removes stale in-memory record when child ends between calls so wake is NOT suppressed.
  await tool('delegate_work', { to: 'Writer', goal: 'Repeated hydration', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 3)
  const w2Msg = followupsOf('b')[2]
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c-rh', name: 'create_session', arguments: '{"title":"rh-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-rh', content: [{ type: 'text', text: '{"session_id":"rh-child"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on rh-child.'))
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })

  // First hydration keeps rh-child live in memory.
  rt.hydrateDispatchedSessions()
  assert.equal(rt.hasDispatchedSessions('b', w2Id), true)
  // Child ends locally before second hydration runs.
  const rhChild = agentOf('rh-child')
  rhChild.status = 'idle'
  rhChild.session.snapshotEvents = () => [{ type: 'turn/end', time: Date.now() + 5_000, data: { reason: { kind: 'error', error: { message: 'late fail' } } } }]

  // Second hydration must clear stale in-memory record and wake #W2 immediately (not suppress wake via siblingsActive).
  rt.hydrateDispatchedSessions()
  assert.equal(rt.hasDispatchedSessions('b', w2Id), false, 'second hydration must evict ended child from memory')
  await settled(() => followupsOf('b').length >= 4)
  assert.match(textOf(followupsOf('b')[3].content), /rh-child.*error/i)

  // R7-P1: restart hydration also restores and prunes dispatchedSessions on paused / needs_verification works without un-pausing them.
  const hostP1 = await start(team(), { keepHome: true })
  const homeP = hostP1.home
  cleanup(t, () => rmSync(homeP, { recursive: true, force: true, maxRetries: 5 }))
  cleanup(t, () => hostP1.stop({ removeHome: false }))
  await hostP1.tool('delegate_work', { to: 'Writer', goal: 'Paused restart hydration', deliver_to: 'me' }, 'a')
  const pMsg = hostP1.agents.get('b').calls[0][1]
  const pId = pMsg.source.coordWorkId
  hostP1.emit('b', 'turn/start', { turn: 1 })
  hostP1.emit('b', 'user/message', { content: pMsg.content, source: pMsg.source })
  hostP1.emit('b', 'tool/call', { callId: 'c-p1', name: 'create_session', arguments: '{"title":"p-live"}' })
  hostP1.emit('b', 'tool/result', { message: { toolCallId: 'c-p1', content: [{ type: 'text', text: '{"session_id":"p-live"}' }] } })
  hostP1.emit('b', 'assistant/message', assistantText('Waiting on p-live.'))
  hostP1.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  hostP1.rt.coordDb.pauseWork(pId, { status: 'needs_verification', reason: 'verify_before_resume' })
  await hostP1.stop({ removeHome: false })

  const hostP2 = await start(null, { home: homeP, keepHome: true })
  cleanup(t, () => hostP2.stop({ removeHome: false }))
  hostP2.rt.hydrateDispatchedSessions()
  assert.equal(hostP2.rt.hasDispatchedSessions('b', pId), true, 'needs_verification work must rehydrate live dispatchedSessions across restart')
  assert.equal(hostP2.rt.coordDb.getWork(pId).status, 'needs_verification')
})

test('#4620-R9: cancelled/timed-out dispatched receipts are suppressed from user-visible turns, and synthetic call:callId matches receipts with senderSessionId', async (t) => {
  const { rt, agents, agentOf, emit, tool, stop } = await start(team())
  t.after(stop)
  const followupsOf = sid => (agents.get(sid)?.calls ?? []).filter(([kind]) => kind === 'followup').map(([, msg]) => msg)

  // R8-P1-2: create_session result omits session_id -> tracked under synthetic `call:c-syn` -> receipt carrying senderSessionId must match & settle #W1.
  await tool('delegate_work', { to: 'Writer', goal: 'Synthetic callId fallback', deliver_to: 'me' }, 'a')
  const w1Msg = followupsOf('b')[0]
  const w1Id = w1Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-syn', name: 'create_session', arguments: '{"title":"opaque-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-syn', content: [{ type: 'text', text: 'Started work session.' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on opaque child.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(rt.dispatchedSessionsForWork('b', w1Id), ['call:c-syn'])
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Opaque child review passed.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'opaque-child-42' },
  })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), false, 'receipt with senderSessionId must match synthetic call:c-syn entry')
  assert.equal(rt.coordDb.getWork(w1Id).status, 'running')
  emit('b', 'assistant/message', assistantText('Settled synthetic child work.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')

  // R8-P1-1: cancel_work removes queued child receipt from inbox AND suppresses any late receipt from escaping into user-visible DM chat.
  await tool('delegate_work', { to: 'Writer', goal: 'Suppress late cancelled receipt', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 2)
  const w2Msg = followupsOf('b')[1]
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c-sup', name: 'create_session', arguments: '{"title":"sup-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-sup', content: [{ type: 'text', text: '{"session_id":"sup-child"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on sup-child.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })

  // Queue a receipt in Writer's live inbox right before cancel_work runs.
  agentOf('b').inbox.nextTurn.push({
    id: 'queued-rcpt-1',
    content: [{ type: 'text', text: 'queued receipt' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sup-child' },
  })
  await tool('cancel_work', { target: 'W2', reason: 'cancelled before receipt' }, 'a')
  assert.equal(rt.coordDb.getWork(w2Id).status, 'stopped')
  assert.equal(agentOf('b').inbox.nextTurn.length, 0, 'cancel_work must purge queued receipt from parent inbox')

  // Even if another late receipt arrives afterwards on an idle turn, it must be hidden and cancelled (not run visibly).
  const cancelsBefore = agentOf('b').calls.filter(([k]) => k === 'cancel').length
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'late receipt after cancel' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sup-child' },
  })
  assert.ok((rt.state.exchangeTurns?.b ?? []).includes(4), 'late receipt from cancelled child must be marked hidden')
  assert.ok(agentOf('b').calls.filter(([k]) => k === 'cancel').length > cancelsBefore, 'late receipt from cancelled child must be cancelled')
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'aborted' } })

  // R9-P1-1: if that late receipt instead arrives during an unrelated live foreground user turn, it must NOT cancel or hide the user's turn.
  const cancelsBeforeUser = agentOf('b').calls.filter(([k]) => k === 'cancel').length
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'User normal question' }],
    source: { kind: 'user', rpcId: 'u-live-turn' },
  })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'late receipt during user turn' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sup-child' },
  })
  assert.equal(agentOf('b').calls.filter(([k]) => k === 'cancel').length, cancelsBeforeUser, 'late stopped receipt must never cancel an unrelated live user turn')
  assert.equal((rt.state.exchangeTurns?.b ?? []).includes(5), false, 'late stopped receipt must never hide an unrelated live user turn')
  emit('b', 'assistant/message', assistantText('Normal user answer.'))
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })

  // R10-P1: #W-owned turn with userInput===true (user-steered #W turn or REPLY_KIND card continuation) must still bind create_session to #W.
  await tool('delegate_work', { to: 'Writer', goal: 'Steered #W create_session', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 3)
  const w3Msg = followupsOf('b')[2]
  const w3Id = w3Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 6 })
  emit('b', 'user/message', { content: w3Msg.content, source: w3Msg.source })
  // Mid-turn user steer sets entry.userInput = true while entry.info.coordWorkId remains w3Id.
  emit('b', 'user/message', { content: [{ type: 'text', text: 'Please also run a review session' }], source: { kind: 'user', rpcId: 'u-steer-w3' } })
  emit('b', 'tool/call', { callId: 'c-steer', name: 'create_session', arguments: '{"title":"steer-rev"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-steer', content: [{ type: 'text', text: '{"session_id":"steer-rev-1"}' }] } })
  emit('b', 'assistant/message', assistantText('Dispatched steer-rev-1 after user steer.'))
  emit('b', 'turn/end', { turn: 6, reason: { kind: 'completed' } })
  assert.equal(rt.hasDispatchedSessions('b', w3Id), true, 'steered #W turn must still track create_session')
  assert.equal(rt.coordDb.getWork(w3Id).status, 'waiting', 'steered #W turn must yield to waiting instead of settling done')

  // R11-P1: terminal turn/aborted settlement must immediately clear in-memory dispatchedSessions, cancel live child,
  // and prevent subsequent child activity from re-writing meta.dispatchedSessions onto the terminal SQLite row.
  await tool('delegate_work', { to: 'Writer', goal: 'Terminal abort cleans dispatched child', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 4)
  const w4Msg = followupsOf('b')[3]
  const w4Id = w4Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 7 })
  emit('b', 'user/message', { content: w4Msg.content, source: w4Msg.source })
  emit('b', 'tool/call', { callId: 'c-term-ab', name: 'create_session', arguments: '{"title":"abort-orphan"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-term-ab', content: [{ type: 'text', text: '{"session_id":"abort-orphan-1"}' }] } })
  agentOf('abort-orphan-1').status = 'running'
  emit('b', 'turn/end', { turn: 7, reason: { kind: 'aborted', reason: { kind: 'user' } } })

  await settled(() => rt.coordDb.getWork(w4Id).status === 'stopped')
  assert.equal(rt.hasDispatchedSessions('b', w4Id), false, 'terminal abort must clear in-memory dispatchedSessions')
  assert.ok(agentOf('abort-orphan-1').calls.some(([k]) => k === 'cancel'), 'terminal abort must cancel running child')
  // Late child activity must not re-dirty terminal SQLite work metadata.
  emit('abort-orphan-1', 'tool/call', { callId: 'late-child-tool', name: 'read_file', arguments: '{}' })
  assert.equal(rt.coordDb.getWork(w4Id).meta?.dispatchedSessions, undefined)

  // R12-P1: graceTimer must defer while parent session is mid-turn so queued receipt still matches #W instead of leaking visibly.
  rt.configureDispatchedSessions({ timeoutMs: 60_000, settleGraceMs: 20 })
  await tool('delegate_work', { to: 'Writer', goal: 'Grace deferred during parent turn', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 5)
  const w5Msg = followupsOf('b')[4]
  const w5Id = w5Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 8 })
  emit('b', 'user/message', { content: w5Msg.content, source: w5Msg.source })
  emit('b', 'tool/call', { callId: 'c-gr-def', name: 'create_session', arguments: '{"title":"gr-def"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-gr-def', content: [{ type: 'text', text: '{"session_id":"gr-def-1"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on gr-def-1.'))
  emit('b', 'turn/end', { turn: 8, reason: { kind: 'completed' } })

  // Parent is busy in a foreground user turn longer than settleGraceMs (20ms) when gr-def-1 finishes and queues its receipt.
  emit('b', 'turn/start', { turn: 9 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'Long user turn' }], source: { kind: 'user', rpcId: 'u-long' } })
  agentOf('b').inbox.nextTurn.push({
    id: 'queued-gr-def',
    content: [{ type: 'text', text: 'gr-def-1 finished review' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'gr-def-1' },
  })
  emit('gr-def-1', 'turn/start', { turn: 1 })
  emit('gr-def-1', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(60)
  assert.equal(rt.hasDispatchedSessions('b', w5Id), true, 'graceTimer must defer while parent turn is running and receipt is queued')
  assert.equal(rt.coordDb.getWork(w5Id).status, 'waiting')
  emit('b', 'assistant/message', assistantText('Finished user turn.'))
  emit('b', 'turn/end', { turn: 9, reason: { kind: 'completed' } })

  // Dequeue receipt on next turn -> adopts #W5 cleanly and settles done!
  agentOf('b').inbox.nextTurn.length = 0
  emit('b', 'turn/start', { turn: 10 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'gr-def-1 finished review' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'gr-def-1' },
  })
  assert.equal(rt.coordDb.getWork(w5Id).status, 'running')
  assert.ok((rt.state.exchangeTurns?.b ?? []).includes(10), 'deferred receipt turn must stay hidden')
  emit('b', 'assistant/message', assistantText('Settled W5 after deferred receipt.'))
  emit('b', 'turn/end', { turn: 10, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w5Id).status === 'done')

  // R13-P1-2: hydrateDispatchedSessions on a locally completed child whose receipt is ALREADY queued in parentAgent.inbox
  // must preserve the queued receipt (via armDispatchedGraceSettle) instead of purging/blacklisting it.
  await tool('delegate_work', { to: 'Writer', goal: 'Hydrate completed child with queued receipt', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 6)
  const w6Msg = followupsOf('b')[5]
  const w6Id = w6Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 11 })
  emit('b', 'user/message', { content: w6Msg.content, source: w6Msg.source })
  emit('b', 'assistant/message', assistantText('Waiting on hy-done-1.'))
  rt.coordDb.updateWorkMeta(w6Id, meta => ({
    ...meta,
    dispatchedSessions: [{
      childKey: 'hy-done-1',
      childSessionId: 'hy-done-1',
      parentSessionId: 'b',
      since: 1_000,
      deadlineAt: Date.now() + 60_000,
    }],
  }))
  rt.coordDb.parkWaiting(w6Id)
  emit('b', 'turn/end', { turn: 11, reason: { kind: 'completed' } })
  const hyChild = agentOf('hy-done-1')
  hyChild.status = 'idle'
  hyChild.session.snapshotEvents = () => [{ type: 'turn/end', time: 2_000, data: { reason: { kind: 'completed' } } }]
  agentOf('b').inbox.nextTurn.push({
    id: 'queued-hy-done',
    content: [{ type: 'text', text: 'hy-done-1 real receipt' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'hy-done-1' },
  })
  rt.hydrateDispatchedSessions()
  assert.equal(agentOf('b').inbox.nextTurn.length, 1, 'hydrateDispatchedSessions must NOT purge already-queued receipt for completed child')
  assert.equal(rt.hasDispatchedSessions('b', w6Id), true, 'completed child with queued receipt stays tracked until consumed')
  agentOf('b').inbox.nextTurn.length = 0
  emit('b', 'turn/start', { turn: 12 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'hy-done-1 real receipt' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'hy-done-1' },
  })
  assert.equal(rt.coordDb.getWork(w6Id).status, 'running')
  emit('b', 'assistant/message', assistantText('Settled W6 cleanly with hydrated receipt.'))
  emit('b', 'turn/end', { turn: 12, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w6Id).status === 'done')
})

test('#4620-R14: MCP content JSON error/terminal unwrapping, synthetic placeholder cleanup, and JSON-quoted text session IDs', async (t) => {
  const { rt, agents, emit, emitToolsResult, tool, stop } = await start(team())
  t.after(stop)

  await tool('delegate_work', { to: 'Writer', goal: 'MCP content JSON + quoted text check', deliver_to: 'me' }, 'a')
  const w1Msg = agents.get('b').calls[0][1]
  const w1Id = w1Msg.source.coordWorkId

  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })

  // P1-1a: MCP CallToolResult without `structuredContent` carrying `{"ok":false,"error":"quota"}` in `content[0].text`.
  emit('b', 'tool/call', { callId: 'mcp-err-1', name: 'mcp__orch__create_session', arguments: '{"title":"err"}' })
  emitToolsResult('b', { callId: 'mcp-err-1', name: 'mcp__orch__create_session', arguments: '{"title":"err"}' }, {
    value: { content: [{ type: 'text', text: '{"ok":false,"error":"quota"}' }], isError: false },
    content: [{ type: 'text', text: '{"ok":false,"error":"quota"}' }],
  })
  emit('b', 'tool/result', {
    message: {
      toolCallId: 'mcp-err-1',
      source: { toolName: 'mcp__orch__create_session' },
      content: [{ type: 'text', text: '{"ok":false,"error":"quota"}' }],
    },
  })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), false, 'MCP content error JSON must not leak phantom call wait')
  assert.equal(rt.coordDb.getWork(w1Id).meta?.dispatchedSessions, undefined)

  // P1-1b: MCP CallToolResult carrying terminal status JSON only inside `result.value.content` (`result.content` omitted).
  emit('b', 'tool/call', { callId: 'mcp-done-1', name: 'mcp__orch__create_session', arguments: '{"title":"done"}' })
  emitToolsResult('b', { callId: 'mcp-done-1', name: 'mcp__orch__create_session', arguments: '{"title":"done"}' }, {
    value: { content: [{ type: 'text', text: '{"session_id":"s-mcp-done","status":"completed"}' }], isError: false },
  })
  emit('b', 'tool/result', {
    message: {
      toolCallId: 'mcp-done-1',
      source: { toolName: 'mcp__orch__create_session' },
      content: [{ type: 'text', text: '{"session_id":"s-mcp-done","status":"completed"}' }],
    },
  })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), false, 'MCP content terminal JSON must not leak phantom call wait')

  // P1-1c: Hook 1 registers synthetic `call:<callId>`, then Hook 2 reveals error JSON -> synthetic placeholder must be purged.
  emit('b', 'tool/call', { callId: 'mcp-late-err', name: 'create_session', arguments: '{"title":"late-err"}' })
  emitToolsResult('b', { callId: 'mcp-late-err', name: 'create_session', arguments: '{"title":"late-err"}' }, {
    value: { content: [{ type: 'text', text: 'Accepted' }], isError: false },
    content: [{ type: 'text', text: 'Accepted' }],
  })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), true, 'hook 1 registers synthetic placeholder')
  emit('b', 'tool/result', {
    message: {
      toolCallId: 'mcp-late-err',
      source: { toolName: 'create_session' },
      content: [{ type: 'text', text: '{"ok":false,"error":"rejected"}' }],
    },
  })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), false, 'hook 2 error must purge synthetic placeholder from memory')
  assert.equal(rt.coordDb.getWork(w1Id).meta?.dispatchedSessions, undefined, 'hook 2 error must purge synthetic placeholder from SQLite')

  // P1-2: Prose containing JSON-quoted keys (and preceding `parent_session_id`) extracts the real child session ID,
  // while `{"session_id": null}` is ignored rather than capturing literal "null", and close_session with quoted prose clears it.
  emit('b', 'tool/call', { callId: 'quoted-null', name: 'create_session', arguments: '{"title":"null-id"}' })
  emit('b', 'tool/result', {
    message: {
      toolCallId: 'quoted-null',
      source: { toolName: 'create_session' },
      content: [{ type: 'text', text: 'Created: {"session_id": null}' }],
    },
  })
  assert.deepEqual(rt.dispatchedSessionsForWork('b', w1Id), ['call:quoted-null'], 'literal null must not be extracted as childSessionId')
  rt.stopDispatchedSessions('b', { workId: w1Id })

  emit('b', 'tool/call', { callId: 'quoted-real', name: 'create_session', arguments: '{"title":"quoted"}' })
  emitToolsResult('b', { callId: 'quoted-real', name: 'create_session', arguments: '{"title":"quoted"}' }, {
    value: { content: [{ type: 'text', text: 'Created session: {"parent_session_id": "b", "session_id": "sess-quoted-1"}' }], isError: false },
  })
  assert.deepEqual(rt.dispatchedSessionsForWork('b', w1Id), ['sess-quoted-1'], 'must extract JSON-quoted session_id without matching parent_session_id')

  // close_session returning error in MCP content JSON must NOT clear the active wait.
  emit('b', 'tool/call', { callId: 'close-err', name: 'close_session', arguments: '{}' })
  emitToolsResult('b', { callId: 'close-err', name: 'close_session', arguments: '{}' }, {
    value: { content: [{ type: 'text', text: '{"ok":false,"error":"busy","session_id":"sess-quoted-1"}' }], isError: false },
  })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), true, 'failed close_session MCP content JSON must not clear wait')

  // close_session returning Markdown/backtick-quoted session_id in prose clears the active wait cleanly.
  emit('b', 'tool/call', { callId: 'close-ok', name: 'close_session', arguments: '{}' })
  emitToolsResult('b', { callId: 'close-ok', name: 'close_session', arguments: '{}' }, {
    value: { content: [{ type: 'text', text: 'Closed (`session_id`: `sess-quoted-1`).' }], isError: false },
  })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), false, 'close_session with backtick-quoted prose must clear real child session wait')

  emit('b', 'assistant/message', assistantText('All clean after failed/closed dispatches.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')
})

test('#4620-R15: required wait/card guard, mixed human-after-adoption turn isolation, interim progress, and hard timeout ceiling', async (t) => {
  const { rt, agents, emit, tool, stop } = await start(team())
  t.after(stop)
  const followupsOf = id => (agents.get(id)?.calls ?? []).filter(([kind]) => kind === 'followup').map(([, msg]) => msg)

  // 1) Open required wait (`user_question`) / card must NOT be bypassed by `onDispatchedSessionEnded`.
  await tool('delegate_work', { to: 'Writer', goal: 'Wait on card and dispatched child', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 1)
  const w1Msg = followupsOf('b')[0]
  const w1Id = w1Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-req', name: 'create_session', arguments: '{"title":"req-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-req', content: [{ type: 'text', text: '{"session_id":"req-child-1"}' }] } })
  rt.coordDb.addWait({ waitId: 'wait-uq-1', workId: w1Id, kind: 'user_question', targetId: 'q-1', required: true })
  emit('b', 'assistant/message', assistantText('Asked user a question and spawned req-child-1.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  const callsBeforeChildErr = followupsOf('b').length
  emit('req-child-1', 'turn/start', { turn: 1 })
  emit('req-child-1', 'turn/end', { turn: 1, reason: { kind: 'error', message: 'boom' } })
  await delay(30)
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting', 'dispatched child ending must NOT bypass open required wait')
  assert.equal(followupsOf('b').length, callsBeforeChildErr, 'must NOT dispatch work while required wait is open')
  const w1Inbox = rt.coordDb.listInbox(w1Id).map(m => m.bodyPreview ?? '').join('\n')
  assert.match(w1Inbox, /req-child-1.*error/i, 'dispatched child error notice must still be persisted in inbox')
  await tool('cancel_work', { target: 'W1', reason: 'cleanup' }, 'a')

  // 2) Mixed turn: dispatched receipt adopts #W2, then a human `user` message arrives in the SAME turn ->
  //    human turn must detach adoptedInfo, NOT settle #W2 with human reply, and #W2 runs in its own hidden turn.
  await tool('delegate_work', { to: 'Writer', goal: 'Mixed human turn after adoption', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 2)
  const w2Msg = followupsOf('b')[1]
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c-mix', name: 'create_session', arguments: '{"title":"mix-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-mix', content: [{ type: 'text', text: '{"session_id":"mix-child-1"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on mix-child-1.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting')

  // Interim progress message on idle Bot must NOT settle the wait AND must suppress/hide the unowned idle wakeup turn.
  const cancelsBeforeProg = (agents.get('b')?.calls ?? []).filter(([k]) => k === 'cancel').length
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Progress 50%' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'mix-child-1', progress: true },
  })
  assert.equal(rt.hasDispatchedSessions('b', w2Id), true, 'progress-tagged agent-message must keep dispatched wait active')
  assert.ok((rt.state.exchangeTurns?.b ?? []).includes(3), 'idle interim progress turn must be marked hidden')
  assert.ok((agents.get('b')?.calls ?? []).filter(([k]) => k === 'cancel').length > cancelsBeforeProg, 'idle interim progress turn must be cancelled')
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } } })
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting')

  // Now final receipt arrives and adopts #W2 in Turn 4, followed by a human `user` message in the SAME turn.
  const callsBeforeMix = followupsOf('b').length
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Real mix-child-1 audit result.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'mix-child-1' },
  })
  assert.equal(rt.coordDb.getWork(w2Id).status, 'running')
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'What is for dinner?' }],
    source: { kind: 'user', rpcId: 'human-mix-1' },
  })
  assert.equal(rt.coordDb.getWork(w2Id).status, 'queued', 'human message must release adopted #W2 back to queued')
  emit('b', 'assistant/message', assistantText('How about noodles tonight?'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })

  // Turn 4 MUST NOT settle #W2 with "How about noodles tonight?" — instead scheduler dispatches #W2 in Turn 5.
  assert.notEqual(rt.coordDb.getWork(w2Id).status, 'done', 'human reply must NEVER settle #W2')
  await settled(() => followupsOf('b').length > callsBeforeMix)
  const w2ResumeMsg = followupsOf('b').at(-1)
  assert.equal(w2ResumeMsg.source.coordWorkId, w2Id)
  assert.match(textOf(w2ResumeMsg.content), /Real mix-child-1 audit result/)
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'user/message', { content: w2ResumeMsg.content, source: w2ResumeMsg.source })
  emit('b', 'assistant/message', assistantText('Verified final audit report for W2.'))
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w2Id).status === 'done')
  assert.equal(rt.coordDb.getWork(w2Id).resultSummary, 'Verified final audit report for W2.')

  // 3) R15 P2: hard wall-clock ceiling (4x timeoutMs) must fire even under rapid <10ms child event bursts.
  rt.configureDispatchedSessions({ timeoutMs: 20, settleGraceMs: 10 })
  await tool('delegate_work', { to: 'Writer', goal: 'Hard ceiling burst test', deliver_to: 'me' }, 'a')
  const w3CallsBefore = followupsOf('b').length
  await settled(() => followupsOf('b').length >= w3CallsBefore && followupsOf('b').some(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id && m.source.coordWorkId !== w2Id))
  const w3Msg = followupsOf('b').findLast(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id && m.source.coordWorkId !== w2Id)
  const w3Id = w3Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 6 })
  emit('b', 'user/message', { content: w3Msg.content, source: w3Msg.source })
  emit('b', 'tool/call', { callId: 'c-burst', name: 'create_session', arguments: '{"title":"burst-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-burst', content: [{ type: 'text', text: '{"session_id":"burst-child-1"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on burst-child-1.'))
  emit('b', 'turn/end', { turn: 6, reason: { kind: 'completed' } })
  assert.equal(rt.hasDispatchedSessions('b', w3Id), true)

  const burstInterval = setInterval(() => {
    emit('burst-child-1', 'tool/call', { callId: `t-${Date.now()}`, name: 'read_file', arguments: '{}' })
  }, 4)
  try {
    await settled(() => !rt.hasDispatchedSessions('b', w3Id), 600)
  } finally {
    clearInterval(burstInterval)
  }
  assert.equal(rt.hasDispatchedSessions('b', w3Id), false, 'hard wall-clock ceiling must fire despite sub-10ms event bursts')
})

test('#4620-R16: unread sibling inbox declines raw adoption & suppressed turn wakes unified dispatch; schedule turn never hijacks parked #W claim', async (t) => {
  const { rt, agents, emit, tool, stop } = await start(team())
  t.after(stop)
  const followupsOf = id => (agents.get(id)?.calls ?? []).filter(([kind]) => kind === 'followup').map(([, msg]) => msg)

  // 1) Sibling `sib-err` fails while `sib-ok` is still running -> error persisted to SQLite inbox (`wake: false`).
  //    When `sib-ok` later sends a direct DSH receipt on an idle turn, `adoptDispatchedSessionContinuation`
  //    must decline raw adoption, suppress/abort that turn, notify `turn/aborted` to reset `latestObservedTurn`,
  //    and immediately wake ONE unified turn carrying BOTH `sib-err`'s error AND `sib-ok`'s receipt.
  await tool('delegate_work', { to: 'Writer', goal: 'Unified sibling error + receipt dispatch', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 1)
  const w1Msg = followupsOf('b')[0]
  const w1Id = w1Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-u1', name: 'create_session', arguments: '{"title":"sib-err"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-u1', content: [{ type: 'text', text: '{"session_id":"sib-err-1"}' }] } })
  emit('b', 'tool/call', { callId: 'c-u2', name: 'create_session', arguments: '{"title":"sib-ok"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-u2', content: [{ type: 'text', text: '{"session_id":"sib-ok-1"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on sib-err-1 and sib-ok-1.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  // Sibling 1 crashes while sibling 2 is still active -> persisted unread in SQLite inbox, work stays waiting.
  emit('sib-err-1', 'turn/start', { turn: 1 })
  emit('sib-err-1', 'turn/end', { turn: 1, reason: { kind: 'error', message: 'crash' } })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')
  assert.equal(rt.hasDispatchedSessions('b', w1Id), true)

  // Sibling 2 returns a direct DSH receipt on Turn 2 -> must NOT blindly adopt Turn 2; must suppress Turn 2,
  // persist sib-ok-1's receipt alongside sib-err-1's error, and dispatch unified Turn 3 immediately after Turn 2 aborts.
  const callsBeforeReceipt = followupsOf('b').length
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'sib-ok-1 final findings.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sib-ok-1' },
  })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'queued', 'raw adoption declined; work queued for unified dispatch')
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } } })

  await settled(() => followupsOf('b').length > callsBeforeReceipt)
  const unifiedMsg = followupsOf('b').at(-1)
  assert.equal(unifiedMsg.source.coordWorkId, w1Id)
  const unifiedText = textOf(unifiedMsg.content)
  assert.match(unifiedText, /sib-err-1.*error/i, 'unified turn must include earlier sibling error')
  assert.match(unifiedText, /sib-ok-1 final findings/, 'unified turn must include second sibling receipt')
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: unifiedMsg.content, source: unifiedMsg.source })
  emit('b', 'assistant/message', assistantText('Reported both sib-err-1 failure and sib-ok-1 findings.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')

  // 2) R15-P2: An unowned `schedule` turn calling `create_session` while a `#W2` claim is parked in `activeClaims`
  //    must NOT attach its dispatched child to `#W2`.
  await tool('delegate_work', { to: 'Writer', goal: 'Parked claim isolation', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').some(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id))
  const w2Msg = followupsOf('b').findLast(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id)
  const w2Id = w2Msg.source.coordWorkId
  assert.equal(rt.activeWorkIdOf('b'), w2Id, 'W2 claim is parked on session b')

  // Unrelated schedule turn runs BEFORE W2's queued message and calls `create_session`.
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'Scheduled check' }], source: { kind: 'schedule' } })
  emit('b', 'tool/call', { callId: 'c-sched', name: 'create_session', arguments: '{"title":"sched-helper"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-sched', content: [{ type: 'text', text: '{"session_id":"sched-child-1"}' }] } })
  assert.equal(rt.hasDispatchedSessions('b', w2Id), false, 'schedule turn create_session must NOT attach to parked #W2')
  emit('b', 'assistant/message', assistantText('Scheduled check done.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await tool('cancel_work', { target: 'W2', reason: 'cleanup' }, 'a')
})

test('#4620-R17: early child error uses non-interrupting result kind during yieldWork, and user steer preserves all absorbed receipts', async (t) => {
  const { rt, agents, emit, tool, stop } = await start(team())
  t.after(stop)
  const followupsOf = id => (agents.get(id)?.calls ?? []).filter(([kind]) => kind === 'followup').map(([, msg]) => msg)

  // 1) P1: During Turn 1, Bot B spawns BOTH `early-c1` and `early-c2`; `early-c1` crashes BEFORE Turn 1 ends.
  //    When Turn 1 finishes, `yieldWork({ nextStatus: 'waiting' })` must hold `#W1` in `waiting` (because `early-c2`
  //    is still open and `early-c1`'s error was written as non-interrupting `kind: 'result'`, NOT `'revise'`).
  await tool('delegate_work', { to: 'Writer', goal: 'Early sibling error must not bypass yieldWork', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 1)
  const w1Msg = followupsOf('b')[0]
  const w1Id = w1Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-e1', name: 'create_session', arguments: '{"title":"early-c1"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-e1', content: [{ type: 'text', text: '{"session_id":"early-c1"}' }] } })
  emit('b', 'tool/call', { callId: 'c-e2', name: 'create_session', arguments: '{"title":"early-c2"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-e2', content: [{ type: 'text', text: '{"session_id":"early-c2"}' }] } })
  // early-c1 fails mid-Turn-1 while early-c2 is still open.
  emit('early-c1', 'turn/start', { turn: 1 })
  emit('early-c1', 'turn/end', { turn: 1, reason: { kind: 'error', message: 'early crash' } })
  emit('b', 'assistant/message', assistantText('Waiting on remaining sibling early-c2.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await delay(30)
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting', 'early sibling error must NOT bypass yieldWork while early-c2 is still open')
  assert.equal(followupsOf('b').length, 1, 'must NOT prematurely dispatch Turn 2 while early-c2 is open')
  assert.ok(rt.coordDb.listInbox(w1Id, { unreadOnly: true }).some(m => m.kind === 'result' && /early-c1.*error/i.test(m.bodyPreview ?? '')))
  await tool('cancel_work', { target: 'W1', reason: 'cleanup' }, 'a')

  // 2) P2: Two receipts (`abs-c1` and `abs-c2`) drain sequentially in one adopted Turn 2, then a human `user` message
  //    steers Turn 2 -> BOTH receipts must be persisted into `#W2`'s SQLite inbox and delivered in Turn 3.
  await tool('delegate_work', { to: 'Writer', goal: 'Multi-receipt steer preservation', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 2)
  const w2Msg = followupsOf('b')[1]
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c-a1', name: 'create_session', arguments: '{"title":"abs-c1"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-a1', content: [{ type: 'text', text: '{"session_id":"abs-c1"}' }] } })
  emit('b', 'tool/call', { callId: 'c-a2', name: 'create_session', arguments: '{"title":"abs-c2"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-a2', content: [{ type: 'text', text: '{"session_id":"abs-c2"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on abs-c1 and abs-c2.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting')

  const callsBeforeAdopt = followupsOf('b').length
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Receipt from abs-c1 alpha.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'abs-c1' },
  })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Receipt from abs-c2 beta.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'abs-c2' },
  })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Quick human question' }],
    source: { kind: 'user', rpcId: 'human-multi-1' },
  })
  emit('b', 'assistant/message', assistantText('Answering human question.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })

  await settled(() => followupsOf('b').length > callsBeforeAdopt)
  const w2Unified = followupsOf('b').at(-1)
  assert.equal(w2Unified.source.coordWorkId, w2Id)
  const w2UnifiedText = textOf(w2Unified.content)
  assert.match(w2UnifiedText, /Receipt from abs-c1 alpha/, 'first absorbed receipt must be persisted')
  assert.match(w2UnifiedText, /Receipt from abs-c2 beta/, 'second absorbed receipt must also be persisted')
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: w2Unified.content, source: w2Unified.source })
  emit('b', 'assistant/message', assistantText('Settled W2 with both receipts.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w2Id).status === 'done')
})

test('#4620-R18: pendingSuppressedDispatchedReceipt never aborts legitimate turns, pre-turn preemption purges DSH inbox receipt, and synthetic upgrade survives turn switch', async (t) => {
  const { rt, agents, agentOf, emit, emitToolsResult, tool, stop } = await start(team())
  t.after(stop)
  const followupsOf = id => (agents.get(id)?.calls ?? []).filter(([kind]) => kind === 'followup').map(([, msg]) => msg)

  // 1) Reviewer A P1: pre-turn `pendingSuppressedDispatchedReceipt` must NOT suppress or abort
  //    a legitimate human user turn OR a scheduler-dispatched `#W` continuation that arrives before `turn/start`.
  await tool('delegate_work', { to: 'Writer', goal: 'Suppressed flag must not kill next turn', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 1)
  const w1Msg = followupsOf('b')[0]
  const w1Id = w1Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-sup1', name: 'create_session', arguments: '{"title":"sup-1"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-sup1', content: [{ type: 'text', text: '{"session_id":"sup-child-1"}' }] } })
  emit('b', 'tool/call', { callId: 'c-sup2', name: 'create_session', arguments: '{"title":"sup-2"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-sup2', content: [{ type: 'text', text: '{"session_id":"sup-child-2"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on sup-child-1 and sup-child-2.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // sup-child-1 crashes -> unread result in SQLite inbox.
  emit('sup-child-1', 'turn/start', { turn: 1 })
  emit('sup-child-1', 'turn/end', { turn: 1, reason: { kind: 'error', message: 'fail' } })

  // Pre-turn (no turn/start yet): sup-child-2 receipt arrives -> adoption declined, sets pendingSuppressedDispatchedReceipt,
  // and scheduler immediately queues unified `#W1` continuation.
  const callsBeforeDecline = followupsOf('b').length
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'sup-child-2 final receipt' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sup-child-2' },
  })
  await settled(() => followupsOf('b').length > callsBeforeDecline)
  const w1Unified = followupsOf('b').at(-1)
  const cancelsBeforeTurn2 = agentOf('b').calls.filter(([k]) => k === 'cancel').length

  // Unified `#W1` continuation arrives before `turn/start` -> clears pendingSuppressedDispatchedReceipt and runs cleanly!
  emit('b', 'user/message', { content: w1Unified.content, source: w1Unified.source })
  emit('b', 'turn/start', { turn: 2 })
  assert.equal(agentOf('b').calls.filter(([k]) => k === 'cancel').length, cancelsBeforeTurn2, 'legitimate #W continuation must NOT be cancelled by stale pendingSuppressedDispatchedReceipt')
  emit('b', 'assistant/message', assistantText('Completed W1 cleanly without false abort.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')

  // 2) Reviewer B P1: pre-turn user preemption of an adopted receipt purges the raw DSH inbox receipt,
  //    defers `#W` wakeup until after the user turn (`kick: false`), and never leaks/duplicates the receipt.
  await tool('delegate_work', { to: 'Writer', goal: 'Pre-turn preemption inbox purge', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').some(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id))
  const w2Msg = followupsOf('b').findLast(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id)
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c-pre', name: 'create_session', arguments: '{"title":"pre-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-pre', content: [{ type: 'text', text: '{"session_id":"pre-child-1"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on pre-child-1.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting')

  // Receipt sits in DSH inbox.nextTurn and adopts `#W2` pre-turn (`entry.turn === undefined`).
  agentOf('b').inbox.nextTurn.push({
    id: 'raw-pre-receipt-1',
    content: [{ type: 'text', text: 'Secret pre-child-1 receipt.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'pre-child-1' },
  })
  const callsBeforePreempt = followupsOf('b').length
  emit('b', 'user/message', {
    id: 'raw-pre-receipt-1',
    content: [{ type: 'text', text: 'Secret pre-child-1 receipt.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'pre-child-1' },
  })
  assert.equal(rt.coordDb.getWork(w2Id).status, 'running')

  // Before `turn/start`, human writes a DM message -> must purge `raw-pre-receipt-1` from DSH inbox,
  // release `#W2` to `queued` with `kick: false` (no immediate dispatch racing the user turn).
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Hello before turn start!' }],
    source: { kind: 'user', rpcId: 'human-pre-1' },
  })
  assert.equal(agentOf('b').inbox.nextTurn.length, 0, 'pre-turn user preemption must purge raw DSH inbox receipt')
  assert.equal(rt.coordDb.getWork(w2Id).status, 'queued')
  assert.equal(followupsOf('b').length, callsBeforePreempt, 'pre-turn preemption must NOT race ahead of pending user turn')

  // User turn runs and completes cleanly without settling `#W2`, then scheduler dispatches `#W2` with the SQLite receipt!
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'assistant/message', assistantText('Hi human!'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  assert.notEqual(rt.coordDb.getWork(w2Id).status, 'done')
  await settled(() => followupsOf('b').length > callsBeforePreempt)
  const w2Resumed = followupsOf('b').at(-1)
  assert.equal(w2Resumed.source.coordWorkId, w2Id)
  assert.match(textOf(w2Resumed.content), /Secret pre-child-1 receipt/)
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'user/message', { content: w2Resumed.content, source: w2Resumed.source })
  emit('b', 'assistant/message', assistantText('Settled W2 cleanly after user turn.'))
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w2Id).status === 'done')

  // 3) Reviewer A P2: `tools/result` registers synthetic `call:<callId>` under `#W3` (deleting `pendingCreateSessionCalls`),
  //    parent switches to a user turn (`entry.userInput = true`), and subsequent `tool/result` delivers real `childSessionId` ->
  //    must inherit `existingSynthetic.workId` and upgrade to the concrete child session ID.
  await tool('delegate_work', { to: 'Writer', goal: 'Synthetic upgrade across turn switch', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').some(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id && m.source.coordWorkId !== w2Id))
  const w3Msg = followupsOf('b').findLast(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id && m.source.coordWorkId !== w2Id)
  const w3Id = w3Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 6 })
  emit('b', 'user/message', { content: w3Msg.content, source: w3Msg.source })
  emit('b', 'tool/call', { callId: 'c-syn-upg', name: 'create_session', arguments: '{"title":"syn-upg"}' })
  emitToolsResult('b', { callId: 'c-syn-upg', name: 'create_session', arguments: '{"title":"syn-upg"}' }, {
    value: { content: [{ type: 'text', text: 'Accepted' }], isError: false },
    content: [{ type: 'text', text: 'Accepted' }],
  })
  assert.deepEqual(rt.dispatchedSessionsForWork('b', w3Id), ['call:c-syn-upg'])
  emit('b', 'assistant/message', assistantText('Waiting on syn-upg.'))
  emit('b', 'turn/end', { turn: 6, reason: { kind: 'completed' } })

  // Switch to a human user turn before the second `tool/result` delivers the concrete childSessionId.
  emit('b', 'turn/start', { turn: 7 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'Side chat' }], source: { kind: 'user', rpcId: 'side-1' } })
  emit('b', 'tool/result', {
    message: {
      toolCallId: 'c-syn-upg',
      source: { toolName: 'create_session' },
      content: [{ type: 'text', text: '{"session_id":"real-syn-upg-1"}' }],
    },
  })
  assert.deepEqual(rt.dispatchedSessionsForWork('b', w3Id), ['real-syn-upg-1'], 'synthetic wait must upgrade to real childSessionId even after switching to a user turn')
  emit('b', 'assistant/message', assistantText('Side chat done.'))
  emit('b', 'turn/end', { turn: 7, reason: { kind: 'completed' } })
  await tool('cancel_work', { target: 'W3', reason: 'cleanup' }, 'a')

  // 4) R18-P2: pre-turn SOURCE_KIND overwriting an adopted `entry.pending` releases the adopted claim and purges DSH inbox receipt.
  await tool('delegate_work', { to: 'Writer', goal: 'Pre-turn SOURCE_KIND preemption', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').some(m => m.source?.coordWorkId && ![w1Id, w2Id, w3Id].includes(m.source.coordWorkId)))
  const w4Msg = followupsOf('b').findLast(m => m.source?.coordWorkId && ![w1Id, w2Id, w3Id].includes(m.source.coordWorkId))
  const w4Id = w4Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 8 })
  emit('b', 'user/message', { content: w4Msg.content, source: w4Msg.source })
  emit('b', 'tool/call', { callId: 'c-src-pre', name: 'create_session', arguments: '{"title":"src-pre"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-src-pre', content: [{ type: 'text', text: '{"session_id":"src-pre-1"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on src-pre-1.'))
  emit('b', 'turn/end', { turn: 8, reason: { kind: 'completed' } })

  agentOf('b').inbox.nextTurn.push({
    id: 'raw-src-pre-1',
    content: [{ type: 'text', text: 'src-pre-1 receipt' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'src-pre-1' },
  })
  emit('b', 'user/message', {
    id: 'raw-src-pre-1',
    content: [{ type: 'text', text: 'src-pre-1 receipt' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'src-pre-1' },
  })
  assert.equal(rt.coordDb.getWork(w4Id).status, 'running')
  // Another SOURCE_KIND message arrives before turn/start -> must release w4Id's claim and purge raw-src-pre-1.
  emit('b', 'user/message', {
    content: [{ type: 'text', text: '[Another bot message]' }],
    source: { kind: 'bot', role: 'request', exchangeId: 'other-ex-1', senderSessionId: 'a', senderName: 'Chief' },
  })
  assert.equal(agentOf('b').inbox.nextTurn.length, 0, 'SOURCE_KIND overwriting adopted pending must purge DSH inbox receipt')
  assert.equal(rt.coordDb.getWork(w4Id).status, 'queued', 'SOURCE_KIND overwriting adopted pending must release #W4 claim cleanly')
  await tool('cancel_work', { target: 'W4', reason: 'cleanup' }, 'a')
})

test('#4620-R19: STEER_CUT on adopted dispatched turn releases claim without wedging, and sibling call wait settling holds parent while create_session is active', async (t) => {
  const { rt, agents, emit, tool, stop } = await start(team({ thirdBot: true }))
  t.after(stop)
  const followupsOf = id => (agents.get(id)?.calls ?? []).filter(([kind]) => kind === 'followup').map(([, msg]) => msg)

  // 1) STEER_CUT interrupting an adopted dispatched-session turn must release `#W1` immediately,
  //    omit `adoptedInfo` from `entry.carry`, let the steered human Turn N+1 finish cleanly,
  //    and wake `#W1` in Turn N+2 with the persisted receipt (never wedged in `running`).
  await tool('delegate_work', { to: 'Writer', goal: 'Steer cut during adopted turn', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 1)
  const w1Msg = followupsOf('b')[0]
  const w1Id = w1Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-scut', name: 'create_session', arguments: '{"title":"scut-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-scut', content: [{ type: 'text', text: '{"session_id":"scut-child-1"}' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on scut-child-1.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  const callsBeforeSteer = followupsOf('b').length
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'scut-child-1 final payload.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'scut-child-1' },
  })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'running')
  // Human sends DM triggering STEER_CUT (markSteerCut + aborted turn with reason 'ds-bot/steer').
  rt.markSteerCut('b')
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/steer' } } })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'queued', 'STEER_CUT must immediately release adopted #W1 to queued')
  assert.equal(rt.activeWorkIdOf('b'), undefined, 'STEER_CUT must release activeClaims on session b')

  // Steered human Turn 3 runs and completes cleanly without touching #W1.
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'Quick steer DM' }], source: { kind: 'user', rpcId: 'steer-dm-1' } })
  emit('b', 'assistant/message', assistantText('Answered steered DM.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  assert.notEqual(rt.coordDb.getWork(w1Id).status, 'done')

  // Scheduler immediately wakes #W1 in Turn 4 with scut-child-1's persisted receipt.
  await settled(() => followupsOf('b').length > callsBeforeSteer)
  const w1Resumed = followupsOf('b').at(-1)
  assert.equal(w1Resumed.source.coordWorkId, w1Id)
  assert.match(textOf(w1Resumed.content), /scut-child-1 final payload/)
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: w1Resumed.content, source: w1Resumed.source })
  emit('b', 'assistant/message', assistantText('Delivered W1 cleanly after steer cut.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')
  // Finish Chief's foreground turn receiving W1's reply so session 'a' is idle for sub-task dispatch below.
  await settled(() => followupsOf('a').length >= 1)
  const aW1Reply = followupsOf('a').at(-1)
  emit('a', 'turn/start', { turn: 1 })
  emit('a', 'user/message', { content: aW1Reply.content, source: aW1Reply.source })
  emit('a', 'assistant/message', assistantText('Noted W1 result.'))
  emit('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // 2) Sibling `delegate_work` child settling FIRST while a `create_session` child is still active
  //    must NOT wake parent `#W2` prematurely; both results arrive together once `create_session` finishes.
  await tool('delegate_work', { to: 'Writer', goal: 'Mixed delegate_work + create_session parent', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').some(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id))
  const w2Msg = followupsOf('b').findLast(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id)
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 5 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/call', { callId: 'c-both', name: 'create_session', arguments: '{"title":"both-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-both', content: [{ type: 'text', text: '{"session_id":"both-child-1"}' }] } })
  // Writer also delegates a tracked child work to Helper (`deliver_to: 'me'`), opening a required `call` wait on #W2.
  const callsOnCBefore = followupsOf('c').length
  await tool('delegate_work', { to: 'Helper', goal: 'Sub-task from Writer', deliver_to: 'me' }, 'b')
  emit('b', 'assistant/message', assistantText('Waiting on both Helper sub-task and both-child-1.'))
  emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting')

  // Helper finishes the sub-task FIRST while `both-child-1` is still running.
  await settled(() => followupsOf('c').length > callsOnCBefore)
  const subMsg = followupsOf('c').at(-1)
  const subId = subMsg.source.coordWorkId
  const bCallsBeforeSubDone = followupsOf('b').length
  emit('c', 'turn/start', { turn: 1 })
  emit('c', 'user/message', { content: subMsg.content, source: subMsg.source })
  emit('c', 'assistant/message', assistantText('Helper sub-task result ready.'))
  emit('c', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(subId).status === 'done')
  await delay(40)
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting', 'settling sibling delegate_work must NOT wake parent while create_session is still active')
  assert.equal(followupsOf('b').length, bCallsBeforeSubDone, 'parent must NOT be dispatched before create_session finishes')

  // Now `both-child-1` finishes -> unified wake delivers BOTH Helper's sub-task result AND `both-child-1`'s receipt!
  emit('b', 'turn/start', { turn: 6 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'both-child-1 completed check.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'both-child-1' },
  })
  emit('b', 'turn/end', { turn: 6, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } } })
  await settled(() => followupsOf('b').length > bCallsBeforeSubDone)
  const w2Both = followupsOf('b').at(-1)
  assert.equal(w2Both.source.coordWorkId, w2Id)
  const w2BothText = textOf(w2Both.content)
  assert.match(w2BothText, /Helper sub-task result ready/, 'unified turn must carry earlier delegate_work child result')
  assert.match(w2BothText, /both-child-1 completed check/, 'unified turn must carry create_session receipt')
  emit('b', 'turn/start', { turn: 7 })
  emit('b', 'user/message', { content: w2Both.content, source: w2Both.source })
  emit('b', 'assistant/message', assistantText('Synthesized both Helper and both-child-1.'))
  emit('b', 'turn/end', { turn: 7, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w2Id).status === 'done')
})

test('#4620-R20: unmatched agent-message never hijacks parked #W, stopped suppression survives restart, and foreground helpers never capture synthetic waits', async (t) => {
  // 1) Devin P1 #1 + Devin P2:
  //    a) Foreground user turn creates untracked helper `fg-helper-1`.
  //    b) Tracked `#W1` creates synthetic ID-less `call:c-syn-fg` and yields to waiting.
  //    c) `fg-helper-1` sends an `agent-message` receipt -> MUST NOT capture `call:c-syn-fg`.
  //    d) While `#W2` claim is parked on session b, an unmatched `agent-message` turn calls `create_session` ->
  //       MUST NOT attach its child to parked `#W2`.
  const { rt, agents, emit, tool, stop } = await start(team())
  cleanup(t, stop)
  const followupsOf = id => (agents.get(id)?.calls ?? []).filter(([kind]) => kind === 'followup').map(([, msg]) => msg)

  // Foreground user turn spawns `fg-helper-1`.
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'Run foreground helper' }], source: { kind: 'user', rpcId: 'fg-u1' } })
  emit('b', 'tool/call', { callId: 'c-fg-help', name: 'create_session', arguments: '{"title":"fg-helper"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-fg-help', content: [{ type: 'text', text: '{"session_id":"fg-helper-1"}' }] } })
  emit('b', 'assistant/message', assistantText('Started foreground helper.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Tracked #W1 creates synthetic ID-less wait `call:c-syn-fg`.
  await tool('delegate_work', { to: 'Writer', goal: 'Synthetic wait vs foreground helper', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 1)
  const w1Msg = followupsOf('b')[0]
  const w1Id = w1Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-syn-fg', name: 'create_session', arguments: '{"title":"opaque-w1"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-syn-fg', content: [{ type: 'text', text: 'Started work session.' }] } })
  emit('b', 'assistant/message', assistantText('Waiting on opaque-w1.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.deepEqual(rt.dispatchedSessionsForWork('b', w1Id), ['call:c-syn-fg'])

  // `fg-helper-1` sends an `agent-message` -> MUST NOT settle `call:c-syn-fg` or adopt `#W1`.
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Foreground helper finished.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'fg-helper-1' },
  })
  assert.deepEqual(rt.dispatchedSessionsForWork('b', w1Id), ['call:c-syn-fg'], 'foreground helper receipt must NOT capture tracked synthetic wait')
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')
  emit('b', 'assistant/message', assistantText('Thanks foreground helper.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await tool('cancel_work', { target: 'W1', reason: 'cleanup' }, 'a')

  // Unmatched `agent-message` turn calling `create_session` while `#W2` claim is parked on session b.
  await tool('delegate_work', { to: 'Writer', goal: 'Parked claim vs unmatched agent-message', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').some(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id))
  const w2Msg = followupsOf('b').findLast(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id)
  const w2Id = w2Msg.source.coordWorkId
  assert.equal(rt.activeWorkIdOf('b'), w2Id)

  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Unrelated external helper message.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'fg-helper-1' },
  })
  emit('b', 'tool/call', { callId: 'c-unmatched', name: 'create_session', arguments: '{"title":"unmatched-child"}' })
  emit('b', 'tool/result', { message: { toolCallId: 'c-unmatched', content: [{ type: 'text', text: '{"session_id":"unmatched-child-1"}' }] } })
  assert.equal(rt.hasDispatchedSessions('b', w2Id), false, 'unmatched agent-message turn must NOT attach create_session to parked #W2')
  emit('b', 'assistant/message', assistantText('Handled external helper message.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await tool('cancel_work', { target: 'W2', reason: 'cleanup' }, 'a')

  // 2) Devin P1 #2: stopped/cancelled dispatched child suppression persists in state.json across host restart.
  const host1 = await start(team(), { keepHome: true })
  const home = host1.home
  cleanup(t, () => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  cleanup(t, () => host1.stop({ removeHome: false }))

  await host1.tool('delegate_work', { to: 'Writer', goal: 'Cancel then restart suppression', deliver_to: 'me' }, 'a')
  const rMsg = host1.agents.get('b').calls[0][1]
  host1.emit('b', 'turn/start', { turn: 1 })
  host1.emit('b', 'user/message', { content: rMsg.content, source: rMsg.source })
  host1.emit('b', 'tool/call', { callId: 'c-rst-sup', name: 'create_session', arguments: '{"title":"rst-sup"}' })
  host1.emit('b', 'tool/result', { message: { toolCallId: 'c-rst-sup', content: [{ type: 'text', text: '{"session_id":"ext-late-restart-1"}' }] } })
  host1.emit('b', 'assistant/message', assistantText('Waiting on ext-late-restart-1.'))
  host1.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await host1.tool('cancel_work', { target: 'W1', reason: 'no longer needed' }, 'a')
  await host1.rt.save()
  await host1.stop({ removeHome: false })

  // Host #2 restarts and hydrates suppression tombstones; late receipt from `ext-late-restart-1` must be hidden & cancelled.
  const host2 = await start(null, { home, keepHome: true })
  cleanup(t, () => host2.stop({ removeHome: false }))
  host2.rt.hydrateDispatchedSessions()
  const cancelsBeforeLate = host2.agentOf('b').calls.filter(([k]) => k === 'cancel').length
  host2.emit('b', 'turn/start', { turn: 2 })
  host2.emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Late receipt arriving after host restart.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'ext-late-restart-1' },
  })
  assert.ok((host2.rt.state.exchangeTurns?.b ?? []).includes(2), 'late receipt after restart must stay hidden')
  assert.ok(host2.agentOf('b').calls.filter(([k]) => k === 'cancel').length > cancelsBeforeLate, 'late receipt after restart must be cancelled')

  // 3) Re-dispatching the same reusable childSessionId (`ext-late-restart-1`) on a new `#W2` must clear
  //    `state.stoppedDispatchedSessions` so `agent/inbox/spliced` does NOT delete the live receipt!
  await host2.tool('delegate_work', { to: 'Writer', goal: 'Reuse previously stopped worker ID', deliver_to: 'me' }, 'a')
  const h2Followups = () => (host2.agents.get('b')?.calls ?? []).filter(([k]) => k === 'followup').map(([, msg]) => msg)
  await settled(() => h2Followups().length >= 1)
  const wReuseMsg = h2Followups().at(-1)
  const wReuseId = wReuseMsg.source.coordWorkId
  host2.emit('b', 'turn/start', { turn: 3 })
  host2.emit('b', 'user/message', { content: wReuseMsg.content, source: wReuseMsg.source })
  host2.emit('b', 'tool/call', { callId: 'c-reuse', name: 'create_session', arguments: '{"title":"reuse"}' })
  host2.emit('b', 'tool/result', { message: { toolCallId: 'c-reuse', content: [{ type: 'text', text: '{"session_id":"ext-late-restart-1"}' }] } })
  host2.emit('b', 'assistant/message', assistantText('Waiting on reused ext-late-restart-1.'))
  host2.emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  assert.equal(host2.rt.state.stoppedDispatchedSessions?.['ext-late-restart-1'], undefined, 're-dispatching must clear persisted tombstone')

  // Simulate `agent/inbox/spliced` for the reused child's live receipt -> must NOT remove it from inbox.
  host2.agentOf('b').inbox.nextTurn.push({
    id: 'live-reused-receipt',
    content: [{ type: 'text', text: 'Reused worker-1 real receipt.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'ext-late-restart-1' },
  })
  host2.emit('b', 'agent/inbox/spliced', {
    inserted: [{
      id: 'live-reused-receipt',
      content: [{ type: 'text', text: 'Reused worker-1 real receipt.' }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'ext-late-restart-1' },
    }],
  })
  assert.equal(host2.agentOf('b').inbox.nextTurn.length, 1, 'live receipt for reused childSessionId must NOT be dropped on inbox splice')
  host2.agentOf('b').inbox.nextTurn.length = 0
  host2.emit('b', 'turn/start', { turn: 4 })
  host2.emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Reused worker-1 real receipt.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'ext-late-restart-1' },
  })
  assert.equal(host2.rt.coordDb.getWork(wReuseId).status, 'running')
  host2.emit('b', 'assistant/message', assistantText('Completed reused worker work cleanly.'))
  host2.emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await settled(() => host2.rt.coordDb.getWork(wReuseId).status === 'done')

  // 4) R21-P1: Adopting `#W1`'s receipt clears `stoppedSubagentParents` / tool-job suppression, AND
  //    a concurrent `#W2` dispatched receipt arriving mid-turn breaks after persisting to SQLite
  //    without falling through to `stoppedSubagentParents` suppression and aborting `#W1`.
  await host2.tool('delegate_work', { to: 'Writer', goal: 'Concurrent work A after subagent stop', deliver_to: 'me' }, 'a')
  await settled(() => h2Followups().some(m => m.source?.coordWorkId && m.source.coordWorkId !== wReuseId))
  const wAMsg = h2Followups().findLast(m => m.source?.coordWorkId && m.source.coordWorkId !== wReuseId)
  const wAId = wAMsg.source.coordWorkId
  host2.emit('b', 'turn/start', { turn: 5 })
  host2.emit('b', 'user/message', { content: wAMsg.content, source: wAMsg.source })
  host2.emit('b', 'tool/call', { callId: 'c-wA', name: 'create_session', arguments: '{"title":"wA-child"}' })
  host2.emit('b', 'tool/result', { message: { toolCallId: 'c-wA', content: [{ type: 'text', text: '{"session_id":"wA-child-1"}' }] } })
  host2.emit('b', 'assistant/message', assistantText('Waiting on wA-child-1.'))
  host2.emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })

  await host2.tool('delegate_work', { to: 'Writer', goal: 'Concurrent work B after subagent stop', deliver_to: 'me' }, 'a')
  await settled(() => h2Followups().some(m => m.source?.coordWorkId && ![wReuseId, wAId].includes(m.source.coordWorkId)))
  const wBMsg = h2Followups().findLast(m => m.source?.coordWorkId && ![wReuseId, wAId].includes(m.source.coordWorkId))
  const wBId = wBMsg.source.coordWorkId
  host2.emit('b', 'turn/start', { turn: 6 })
  host2.emit('b', 'user/message', { content: wBMsg.content, source: wBMsg.source })
  host2.emit('b', 'tool/call', { callId: 'c-wB', name: 'create_session', arguments: '{"title":"wB-child"}' })
  host2.emit('b', 'tool/result', { message: { toolCallId: 'c-wB', content: [{ type: 'text', text: '{"session_id":"wB-child-1"}' }] } })
  host2.emit('b', 'assistant/message', assistantText('Waiting on wB-child-1.'))
  host2.emit('b', 'turn/end', { turn: 6, reason: { kind: 'completed' } })

  // Seed `stoppedSubagentParents` on session 'b' via `stopSubagents('b')`.
  host2.emit('b', 'subagent/catalog', { childId: 'prior-sub-1', label: 'old subagent' })
  await host2.rt.stopSubagents('b')

  const cancelsBeforeConcurrent = host2.agentOf('b').calls.filter(([k]) => k === 'cancel').length
  host2.emit('b', 'turn/start', { turn: 7 })
  // wA-child-1 adopts `#W_A` (clearing stoppedSubagentParents).
  host2.emit('b', 'user/message', {
    content: [{ type: 'text', text: 'wA-child-1 receipt' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'wA-child-1' },
  })
  assert.equal(host2.rt.coordDb.getWork(wAId).status, 'running')
  // While `#W_A` is running, wB-child-1 arrives for `#W_B` -> must persist to `#W_B` inbox and NOT cancel `#W_A`.
  host2.emit('b', 'user/message', {
    content: [{ type: 'text', text: 'wB-child-1 receipt' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'wB-child-1' },
  })
  assert.equal(host2.agentOf('b').calls.filter(([k]) => k === 'cancel').length, cancelsBeforeConcurrent, 'concurrent #W_B receipt must NOT abort active #W_A turn')
  host2.emit('b', 'assistant/message', assistantText('Finished W_A cleanly.'))
  host2.emit('b', 'turn/end', { turn: 7, reason: { kind: 'completed' } })
  await settled(() => host2.rt.coordDb.getWork(wAId).status === 'done')
  assert.equal(host2.rt.coordDb.getWork(wAId).status, 'done')
  assert.ok(host2.rt.coordDb.listInbox(wBId).some(m => /wB-child-1 receipt/.test(m.payload?.renderedText ?? m.bodyPreview ?? '')))
  await host2.tool('cancel_work', { target: host2.rt.coordDb.getWork(wBId).workRef, reason: 'cleanup' }, 'a')

  // 5) R22-P1 + P2: resolveWait (wake: true / wake: false) and dropUnreadInboxSeq respect active
  //    meta.dispatchedSessions (staying `waiting`), and hydrateDispatchedSessions prefers live logicalAddress over stale sessionId.
  await host2.tool('delegate_work', { to: 'Writer', goal: 'resolveWait + dropUnreadInboxSeq + stale sessionId hydration', deliver_to: 'me' }, 'a')
  await settled(() => h2Followups().some(m => m.source?.coordWorkId && ![wReuseId, wAId, wBId].includes(m.source.coordWorkId)))
  const wCMsg = h2Followups().findLast(m => m.source?.coordWorkId && ![wReuseId, wAId, wBId].includes(m.source.coordWorkId))
  const wCId = wCMsg.source.coordWorkId
  host2.emit('b', 'turn/start', { turn: 8 })
  host2.emit('b', 'user/message', { content: wCMsg.content, source: wCMsg.source })
  host2.emit('b', 'tool/call', { callId: 'c-wC', name: 'create_session', arguments: '{"title":"wC-child"}' })
  host2.emit('b', 'tool/result', { message: { toolCallId: 'c-wC', content: [{ type: 'text', text: '{"session_id":"wC-child-1"}' }] } })
  host2.rt.coordDb.addWait({ waitId: 'wait-c-1', workId: wCId, kind: 'user_question', targetId: 'qc-1', required: true })
  host2.rt.coordDb.addWait({ waitId: 'wait-c-2', workId: wCId, kind: 'user_question', targetId: 'qc-2', required: true })
  host2.emit('b', 'assistant/message', assistantText('Waiting on questions and wC-child-1.'))
  host2.emit('b', 'turn/end', { turn: 8, reason: { kind: 'completed' } })
  assert.equal(host2.rt.coordDb.getWork(wCId).status, 'waiting')

  // Closing first required wait (wake: true) and last required wait (wake: false) while wC-child-1 is active must keep `waiting`.
  host2.rt.coordDb.resolveWait({ waitId: 'wait-c-1', wake: true })
  assert.equal(host2.rt.coordDb.getWork(wCId).status, 'waiting', 'resolveWait(wake:true) must NOT wake while dispatchedSessions active')
  host2.rt.coordDb.resolveWait({ waitId: 'wait-c-2', wake: false })
  assert.equal(host2.rt.coordDb.getWork(wCId).status, 'waiting', 'resolveWait(wake:false) must NOT drop to idle while dispatchedSessions active')

  // Queue a temporary revise then drop it via dropUnreadInboxSeq -> must park back in `waiting` (not `idle`).
  const tmpRev = host2.rt.coordDb.receiveMessage({ workId: wCId, kind: 'revise', bodyPreview: 'temp', payload: { text: 'temp' }, wake: true })
  assert.equal(host2.rt.coordDb.getWork(wCId).status, 'queued')
  assert.equal(host2.rt.coordDb.dropUnreadInboxSeq(wCId, tmpRev.message.seq), true)
  assert.equal(host2.rt.coordDb.getWork(wCId).status, 'waiting', 'dropUnreadInboxSeq must park in waiting while dispatchedSessions active')

  // Stale work.sessionId pointing to an archived part while logicalAddress resolves to live 'b' -> hydration binds to 'b'.
  host2.rt.state.bots.b.segments = [{ sessionId: 'archived-old-part-b' }]
  host2.rt.coordDb.rebindSession(wCId, 'archived-old-part-b')
  await host2.rt.stopDispatchedSessions('b', { workId: wCId })
  host2.rt.coordDb.updateWorkMeta(wCId, meta => ({
    ...meta,
    dispatchedSessions: [{
      childKey: 'wC-child-2',
      childSessionId: 'wC-child-2',
      parentSessionId: 'archived-old-part-b',
      since: Date.now(),
      deadlineAt: Date.now() + 60_000,
    }],
  }))
  host2.rt.hydrateDispatchedSessions()
  assert.equal(host2.rt.hasDispatchedSessions('b', wCId), true, 'hydrateDispatchedSessions must prefer live logicalAddress over stale archived work.sessionId')
  await host2.tool('cancel_work', { target: host2.rt.coordDb.getWork(wCId).workRef, reason: 'cleanup' }, 'a')

  // 6) R23-P1: A late explicit receipt (`session-receipt`) from a previously stopped/cancelled
  //    dispatched child (`wC-child-2`) must NOT bypass stoppedDispatchedSessions suppression and
  //    falsely settle an unrelated live `#W_D` synthetic `call:*` wait on the same Bot session.
  await host2.tool('delegate_work', { to: 'Writer', goal: 'Synthetic wait immune to stopped child receipt', deliver_to: 'me' }, 'a')
  await settled(() => h2Followups().some(m => m.source?.coordWorkId && ![wReuseId, wAId, wBId, wCId].includes(m.source.coordWorkId)))
  const wDMsg = h2Followups().findLast(m => m.source?.coordWorkId && ![wReuseId, wAId, wBId, wCId].includes(m.source.coordWorkId))
  const wDId = wDMsg.source.coordWorkId
  host2.emit('b', 'turn/start', { turn: 9 })
  host2.emit('b', 'user/message', { content: wDMsg.content, source: wDMsg.source })
  host2.emit('b', 'tool/call', { callId: 'c-wD-synth', name: 'create_session', arguments: '{"title":"opaque-child"}' })
  host2.emit('b', 'tool/result', { message: { toolCallId: 'c-wD-synth', content: [{ type: 'text', text: '{"ok":true}' }] } })
  host2.emit('b', 'assistant/message', assistantText('Waiting on opaque child.'))
  host2.emit('b', 'turn/end', { turn: 9, reason: { kind: 'completed' } })
  assert.equal(host2.rt.coordDb.getWork(wDId).status, 'waiting')
  assert.equal(host2.rt.hasDispatchedSessions('b', wDId), true)

  // Late explicit receipt from stopped `wC-child-2` arrives on Turn 10 -> must be suppressed, NOT settle `#W_D`.
  const cancelsBeforeStoppedReceipt = host2.agentOf('b').calls.filter(([k]) => k === 'cancel').length
  host2.emit('b', 'turn/start', { turn: 10 })
  host2.emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Late stale result from cancelled wC-child-2' }],
    source: { kind: 'session-receipt', senderSessionId: 'wC-child-2' },
  })
  assert.equal(host2.rt.hasDispatchedSessions('b', wDId), true, 'stopped child receipt must NOT settle unrelated synthetic wait')
  assert.equal(host2.rt.coordDb.getWork(wDId).status, 'waiting', '#W_D must remain waiting after stopped child receipt')
  assert.ok(host2.agentOf('b').calls.filter(([k]) => k === 'cancel').length > cancelsBeforeStoppedReceipt, 'stopped child receipt turn must be suppressed/cancelled')
  host2.emit('b', 'turn/end', { turn: 10, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } } })

  // Real explicit receipt for `#W_D`'s own synthetic wait arrives on Turn 11 -> adopts and completes `#W_D`.
  host2.emit('b', 'turn/start', { turn: 11 })
  host2.emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Real opaque child result for c-wD-synth' }],
    source: { kind: 'session-receipt', senderSessionId: 'fresh-opaque-worker-99' },
  })
  assert.equal(host2.rt.coordDb.getWork(wDId).status, 'running')
  host2.emit('b', 'assistant/message', assistantText('Finished W_D with real opaque receipt.'))
  host2.emit('b', 'turn/end', { turn: 11, reason: { kind: 'completed' } })
  await settled(() => host2.rt.coordDb.getWork(wDId).status === 'done')
  assert.equal(host2.rt.coordDb.getWork(wDId).status, 'done')

  // Also verify emitWorkSettled stops dispatched sessions migrated across part rollover even if work.sessionId is stale.
  await host2.tool('delegate_work', { to: 'Writer', goal: 'Cross-rollover settlement cleanup', deliver_to: 'me' }, 'a')
  await settled(() => h2Followups().some(m => m.source?.coordWorkId && ![wReuseId, wAId, wBId, wCId, wDId].includes(m.source.coordWorkId)))
  const wEMsg = h2Followups().findLast(m => m.source?.coordWorkId && ![wReuseId, wAId, wBId, wCId, wDId].includes(m.source.coordWorkId))
  const wEId = wEMsg.source.coordWorkId
  host2.emit('b', 'turn/start', { turn: 12 })
  host2.emit('b', 'user/message', { content: wEMsg.content, source: wEMsg.source })
  host2.emit('b', 'tool/call', { callId: 'c-wE', name: 'create_session', arguments: '{"title":"wE-child"}' })
  host2.emit('b', 'tool/result', { message: { toolCallId: 'c-wE', content: [{ type: 'text', text: '{"session_id":"wE-child-1"}' }] } })
  host2.emit('b', 'assistant/message', assistantText('Waiting on wE-child-1.'))
  host2.emit('b', 'turn/end', { turn: 12, reason: { kind: 'completed' } })
  assert.equal(host2.rt.hasDispatchedSessions('b', wEId), true)
  // Migrate dispatched records to a rolled-over part ID while leaving work.sessionId pointing to old 'b'.
  host2.rt.moveDispatchedSessions('b', 'b-part-2')
  assert.equal(host2.rt.hasDispatchedSessions('b-part-2', wEId), true)
  await host2.tool('cancel_work', { target: host2.rt.coordDb.getWork(wEId).workRef, reason: 'rollover cleanup' }, 'a')
  await settled(() => !host2.rt.hasDispatchedSessions('b-part-2', wEId))
  assert.equal(host2.rt.hasDispatchedSessions('b-part-2', wEId), false, 'settling work must clean up dispatched records migrated to a new part session')

  // 7) R24-P1 #1: Pausing a waiting work with an active dispatched session and then resuming it
  //    must keep the work `waiting` (NOT queue/re-execute) until the dispatched session completes.
  await host2.tool('delegate_work', { to: 'Writer', goal: 'Pause and resume while dispatched session active', deliver_to: 'me' }, 'a')
  await settled(() => h2Followups().some(m => m.source?.coordWorkId && ![wReuseId, wAId, wBId, wCId, wDId, wEId].includes(m.source.coordWorkId)))
  const wFMsg = h2Followups().findLast(m => m.source?.coordWorkId && ![wReuseId, wAId, wBId, wCId, wDId, wEId].includes(m.source.coordWorkId))
  const wFId = wFMsg.source.coordWorkId
  host2.emit('b', 'turn/start', { turn: 13 })
  host2.emit('b', 'user/message', { content: wFMsg.content, source: wFMsg.source })
  host2.emit('b', 'tool/call', { callId: 'c-wF', name: 'create_session', arguments: '{"title":"wF-child"}' })
  host2.emit('b', 'tool/result', { message: { toolCallId: 'c-wF', content: [{ type: 'text', text: '{"session_id":"wF-child-1"}' }] } })
  host2.emit('b', 'assistant/message', assistantText('Waiting on wF-child-1.'))
  host2.emit('b', 'turn/end', { turn: 13, reason: { kind: 'completed' } })
  assert.equal(host2.rt.coordDb.getWork(wFId).status, 'waiting')

  host2.rt.coordDb.pauseWork(wFId, { reason: 'user_pause' })
  assert.equal(host2.rt.coordDb.getWork(wFId).status, 'paused')
  const resumeWhileActive = host2.rt.coordDb.resumeWork(wFId, { reason: 'user_resume' })
  assert.equal(resumeWhileActive.resumed, true)
  assert.deepEqual(resumeWhileActive.queuedWorkIds, [], 'resumeWork must NOT queue while dispatchedSessions is non-empty')
  assert.equal(host2.rt.coordDb.getWork(wFId).status, 'waiting', 'resumed work with active dispatched session must stay waiting')

  // Pause again, let the dispatched child finish while paused (persisting receipt & clearing dispatchedSessions),
  // then resume -> NOW resumeWork must queue the work so it consumes the persisted receipt.
  host2.rt.coordDb.pauseWork(wFId, { reason: 'user_pause' })
  host2.emit('wF-child-1', 'turn/start', { turn: 1 })
  host2.emit('wF-child-1', 'turn/end', { turn: 1, reason: { kind: 'error', message: 'failed while paused' } })
  assert.equal(host2.rt.hasDispatchedSessions('b', wFId), false)
  assert.equal(host2.rt.coordDb.getWork(wFId).status, 'paused')
  const resumeAfterDone = host2.rt.coordDb.resumeWork(wFId, { reason: 'user_resume' })
  assert.ok(resumeAfterDone.queuedWorkIds.includes(wFId), 'resumeWork must queue once dispatchedSessions has cleared')
  assert.equal(host2.rt.coordDb.getWork(wFId).status, 'queued')
  await host2.tool('cancel_work', { target: host2.rt.coordDb.getWork(wFId).workRef, reason: 'cleanup' }, 'a')

  // 8) R24-P1 #2: `requeueInterruptedWork` (e.g. user question card resolved with unread sibling
  //    receipt already in SQLite inbox) must refuse to requeue while another dispatched session is active.
  await host2.tool('delegate_work', { to: 'Writer', goal: 'User card resolve must respect remaining dispatched session', deliver_to: 'me' }, 'a')
  await settled(() => h2Followups().some(m => m.source?.coordWorkId && ![wReuseId, wAId, wBId, wCId, wDId, wEId, wFId].includes(m.source.coordWorkId)))
  const wGMsg = h2Followups().findLast(m => m.source?.coordWorkId && ![wReuseId, wAId, wBId, wCId, wDId, wEId, wFId].includes(m.source.coordWorkId))
  const wGId = wGMsg.source.coordWorkId
  host2.emit('b', 'turn/start', { turn: 14 })
  host2.emit('b', 'user/message', { content: wGMsg.content, source: wGMsg.source })
  host2.emit('b', 'tool/call', { callId: 'c-wG1', name: 'create_session', arguments: '{"title":"wG-child-1"}' })
  host2.emit('b', 'tool/result', { message: { toolCallId: 'c-wG1', content: [{ type: 'text', text: '{"session_id":"wG-child-1"}' }] } })
  host2.emit('b', 'tool/call', { callId: 'c-wG2', name: 'create_session', arguments: '{"title":"wG-child-2"}' })
  host2.emit('b', 'tool/result', { message: { toolCallId: 'c-wG2', content: [{ type: 'text', text: '{"session_id":"wG-child-2"}' }] } })
  host2.rt.coordDb.addWait({ waitId: 'wait-g-q1', workId: wGId, kind: 'user_question', targetId: 'question:qg1', required: true })
  host2.emit('b', 'assistant/message', assistantText('Waiting on question + two children.'))
  host2.emit('b', 'turn/end', { turn: 14, reason: { kind: 'completed' } })
  assert.equal(host2.rt.coordDb.getWork(wGId).status, 'waiting')

  // Sibling 1 fails -> unread result sits in SQLite inbox while wG-child-2 is still active.
  host2.emit('wG-child-1', 'turn/start', { turn: 1 })
  host2.emit('wG-child-1', 'turn/end', { turn: 1, reason: { kind: 'error', message: 'sib1 fail' } })
  assert.equal(host2.rt.coordDb.getWork(wGId).status, 'waiting')
  assert.ok(host2.rt.coordDb.listInbox(wGId, { unreadOnly: true, includeNotes: false, limit: 1 }).length > 0)

  // Resolve the user_question wait and attempt `requeueInterruptedWork` -> MUST be refused (`still_blocked`).
  host2.rt.coordDb.resolveWait({ waitId: 'wait-g-q1', wake: false })
  const blockedReq = host2.rt.coordDb.requeueInterruptedWork(wGId, { reason: 'pending_inbox_after_user_question' })
  assert.equal(blockedReq.requeued, false, 'requeueInterruptedWork must refuse while dispatchedSessions still active')
  assert.equal(blockedReq.reason, 'still_blocked')
  assert.equal(host2.rt.coordDb.getWork(wGId).status, 'waiting')

  // 9) R24-P2: `hydrateDispatchedSessions` with settleGraceMs=0 and mixed expired + completed-local
  //    items must NOT re-persist the synchronously settled local child into SQLite `meta.dispatchedSessions`.
  host2.rt.configureDispatchedSessions({ settleGraceMs: 0 })
  await host2.rt.stopDispatchedSessions('b', { workId: wGId })
  const doneChild = host2.agentOf('local-sync-done-1')
  doneChild.status = 'idle'
  const syncSince = Date.now() - 500
  doneChild.session.snapshotEvents = () => [{ type: 'turn/end', time: syncSince + 50, data: { turn: 1, reason: { kind: 'completed' } } }]
  host2.rt.coordDb.updateWorkMeta(wGId, meta => ({
    ...meta,
    dispatchedSessions: [
      { childKey: 'expired-item-1', childSessionId: 'expired-item-1', parentSessionId: 'b', since: syncSince - 5000, deadlineAt: syncSince - 1000 },
      { childKey: 'local-sync-done-1', childSessionId: 'local-sync-done-1', parentSessionId: 'b', since: syncSince, deadlineAt: Date.now() + 60_000 },
    ],
  }))
  host2.rt.hydrateDispatchedSessions()
  assert.equal(host2.rt.hasDispatchedSessions('b', wGId), false, 'synchronously grace-settled child must not stay in memory')
  assert.equal(host2.rt.coordDb.getWork(wGId).meta?.dispatchedSessions, undefined, 'hydrateDispatchedSessions must NOT re-persist synchronously settled child into SQLite')
  await host2.tool('cancel_work', { target: host2.rt.coordDb.getWork(wGId).workRef, reason: 'cleanup' }, 'a')
})

test('#4620-R25: persisted foreground helpers stay excluded after restart, and cancel/timeout tears down idle child jobs/inbox/subagents/sessions', async (t) => {
  // 1) Foreground helper ID + opaque foreground window survive host restart so neither can
  //    hijack a hydrated synthetic `call:*` wait on the same Bot session.
  const host1 = await start(team(), { keepHome: true })
  const sharedHome = host1.home
  cleanup(t, () => rmSync(sharedHome, { recursive: true, force: true }))
  cleanup(t, () => host1.stop({ removeHome: false }))
  const h1Followups = () => (host1.agents.get('b')?.calls ?? []).filter(([k]) => k === 'followup').map(([, msg]) => msg)

  // Foreground user turn calls `create_session` -> gets `fg-persist-helper-1`.
  host1.emit('b', 'turn/start', { turn: 1 })
  host1.emit('b', 'user/message', { content: [{ type: 'text', text: 'Run quick helper' }], source: { kind: 'user' } })
  host1.emit('b', 'tool/call', { callId: 'fg-p1', name: 'create_session', arguments: '{"title":"fg-helper"}' })
  host1.emit('b', 'tool/result', { message: { toolCallId: 'fg-p1', content: [{ type: 'text', text: '{"session_id":"fg-persist-helper-1"}' }] } })
  host1.emit('b', 'assistant/message', assistantText('Started foreground helper.'))
  host1.emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.ok(host1.rt.state.foregroundDispatchedSessions?.['fg-persist-helper-1'] > Date.now(), 'foreground helper ID must be persisted in state')

  // Tracked `#W1` creates an opaque synthetic `call:c-restart-syn` wait.
  await host1.tool('delegate_work', { to: 'Writer', goal: 'Synthetic wait across restart vs foreground helper', deliver_to: 'me' }, 'a')
  await settled(() => h1Followups().length >= 1)
  const w1Msg = h1Followups()[0]
  const w1Id = w1Msg.source.coordWorkId
  host1.emit('b', 'turn/start', { turn: 2 })
  host1.emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  host1.emit('b', 'tool/call', { callId: 'c-restart-syn', name: 'create_session', arguments: '{"title":"tracked-opaque"}' })
  host1.emit('b', 'tool/result', { message: { toolCallId: 'c-restart-syn', content: [{ type: 'text', text: '{"ok":true}' }] } })
  host1.emit('b', 'assistant/message', assistantText('Waiting on tracked opaque child.'))
  host1.emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(host1.rt.coordDb.getWork(w1Id).status, 'waiting')
  await host1.rt.save()
  await host1.stop({ removeHome: false })

  // Restart host on same home and hydrate both dispatched waits and persisted foreground helpers.
  const host2 = await start(null, { home: sharedHome, keepHome: true })
  cleanup(t, () => host2.stop({ removeHome: false }))
  host2.rt.hydrateDispatchedSessions()
  assert.equal(host2.rt.hasDispatchedSessions('b', w1Id), true)

  // Receipt from `fg-persist-helper-1` after restart must NOT hijack `#W1`'s synthetic wait.
  host2.emit('b', 'turn/start', { turn: 3 })
  host2.emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Foreground helper finished after restart.' }],
    source: { kind: 'session-receipt', senderSessionId: 'fg-persist-helper-1' },
  })
  assert.equal(host2.rt.hasDispatchedSessions('b', w1Id), true, 'persisted foreground helper must NOT hijack hydrated synthetic wait after restart')
  assert.equal(host2.rt.coordDb.getWork(w1Id).status, 'waiting')
  host2.emit('b', 'assistant/message', assistantText('Noted foreground helper.'))
  host2.emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })

  // 2) Full teardown of an IDLE dispatched child holding queued inbox, background job,
  //    descendant subagent, approval, and closeable session on both cancel_work and timeout.
  await host2.tool('cancel_work', { target: host2.rt.coordDb.getWork(w1Id).workRef, reason: 'cleanup' }, 'a')
  const h2Followups = () => (host2.agents.get('b')?.calls ?? []).filter(([k]) => k === 'followup').map(([, msg]) => msg)
  const killedJobs = []
  const closedSessions = []
  const cancelledApprovals = []
  const origGet = host2.ctx.get
  host2.ctx.get = (name) => {
    if (name === 'jobs') {
      return {
        list: sid => (sid === 'idle-child-cancel' ? [{ id: 'job-c1', status: 'running' }] : (sid === 'idle-child-timeout' ? [{ id: 'job-t1', status: 'running' }] : [])),
        async kill(jobId, sid, reason) { killedJobs.push({ jobId, sid, reason }); return 'killed' },
      }
    }
    if (name === 'sessions') {
      return {
        async close(sid) { closedSessions.push(sid) },
      }
    }
    return origGet(name)
  }
  const origRunningJobs = host2.rt.runningJobs
  host2.rt.runningJobs = sid => (sid === 'idle-child-cancel' ? [{ id: 'job-c1', status: 'running' }] : (sid === 'idle-child-timeout' ? [{ id: 'job-t1', status: 'running' }] : (origRunningJobs?.(sid) ?? [])))
  const origCancelApprovals = host2.rt.cancelApprovals
  host2.rt.cancelApprovals = (sid, opts) => { cancelledApprovals.push(sid); return origCancelApprovals?.(sid, opts) }

  // 2a) cancel_work tears down an IDLE child with queued inbox, background job, approval, subagent, and session.close().
  await host2.tool('delegate_work', { to: 'Writer', goal: 'Teardown idle child on cancel_work', deliver_to: 'me' }, 'a')
  await settled(() => h2Followups().length >= 1)
  const w2Msg = h2Followups().at(-1)
  const w2Id = w2Msg.source.coordWorkId
  host2.emit('b', 'turn/start', { turn: 4 })
  host2.emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  host2.emit('b', 'tool/call', { callId: 'c-idle-cancel', name: 'create_session', arguments: '{"title":"idle-child-cancel"}' })
  host2.emit('b', 'tool/result', { message: { toolCallId: 'c-idle-cancel', content: [{ type: 'text', text: '{"session_id":"idle-child-cancel"}' }] } })
  host2.emit('b', 'assistant/message', assistantText('Waiting on idle-child-cancel.'))
  host2.emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })

  const idleChild = host2.agentOf('idle-child-cancel')
  idleChild.status = 'idle'
  idleChild.inbox.nextTurn.push({ id: 'child-queued-1', content: [{ type: 'text', text: 'Next queued step' }], source: { kind: 'user' } })
  host2.emit('idle-child-cancel', 'subagent/catalog', { childId: 'grandchild-sub-1', label: 'gc' })
  const grandchild = host2.agentOf('grandchild-sub-1')
  grandchild.status = 'running'

  await host2.tool('cancel_work', { target: host2.rt.coordDb.getWork(w2Id).workRef, reason: 'user cancel' }, 'a')
  await settled(() => closedSessions.includes('idle-child-cancel'))
  assert.ok(idleChild.calls.some(([k]) => k === 'cancel'), 'idle child agent.cancel() must be invoked on cancel_work')
  assert.equal(idleChild.inbox.nextTurn.length, 0, 'idle child queued inbox must be drained on cancel_work')
  assert.ok(killedJobs.some(j => j.sid === 'idle-child-cancel' && j.jobId === 'job-c1'), 'idle child background job must be killed on cancel_work')
  assert.ok(cancelledApprovals.includes('idle-child-cancel'), 'idle child pending approvals must be cancelled on cancel_work')
  assert.ok(grandchild.calls.some(([k]) => k === 'cancel'), 'idle child descendant subagent must be cancelled on cancel_work')
  assert.ok(closedSessions.includes('idle-child-cancel'), 'disposable child session must be closed on cancel_work')

  // 2b) Inactivity timeout also tears down an IDLE child with queued inbox and background job.
  host2.rt.configureDispatchedSessions({ timeoutMs: 40, settleGraceMs: 10 })
  await host2.tool('delegate_work', { to: 'Writer', goal: 'Teardown idle child on timeout', deliver_to: 'me' }, 'a')
  await settled(() => h2Followups().some(m => m.source?.coordWorkId && m.source.coordWorkId !== w2Id))
  const w3Msg = h2Followups().findLast(m => m.source?.coordWorkId && m.source.coordWorkId !== w2Id)
  const w3Id = w3Msg.source.coordWorkId
  host2.emit('b', 'turn/start', { turn: 5 })
  host2.emit('b', 'user/message', { content: w3Msg.content, source: w3Msg.source })
  host2.emit('b', 'tool/call', { callId: 'c-idle-to', name: 'create_session', arguments: '{"title":"idle-child-timeout"}' })
  host2.emit('b', 'tool/result', { message: { toolCallId: 'c-idle-to', content: [{ type: 'text', text: '{"session_id":"idle-child-timeout"}' }] } })
  const timeoutChild = host2.agentOf('idle-child-timeout')
  timeoutChild.status = 'idle'
  timeoutChild.inbox.nextTurn.push({ id: 'child-timeout-queued-1', content: [{ type: 'text', text: 'Queued timeout step' }], source: { kind: 'user' } })
  host2.emit('b', 'assistant/message', assistantText('Waiting on idle-child-timeout.'))
  host2.emit('b', 'turn/end', { turn: 5, reason: { kind: 'completed' } })

  await settled(() => closedSessions.includes('idle-child-timeout') && killedJobs.some(j => j.sid === 'idle-child-timeout' && j.jobId === 'job-t1'))
  assert.ok(timeoutChild.calls.some(([k]) => k === 'cancel'), 'idle child agent.cancel() must be invoked on timeout')
  assert.equal(timeoutChild.inbox.nextTurn.length, 0, 'idle child queued inbox must be drained on timeout')
  assert.ok(killedJobs.some(j => j.sid === 'idle-child-timeout' && j.jobId === 'job-t1'), 'idle child background job must be killed on timeout')
  assert.ok(cancelledApprovals.includes('idle-child-timeout'), 'idle child pending approvals must be cancelled on timeout')
  await host2.tool('cancel_work', { target: host2.rt.coordDb.getWork(w3Id).workRef, reason: 'cleanup' }, 'a')
})

test('#4620-R26: background PTC run_code retains #W ownership after parent turn ends, while foreground PTC stays isolated and cancelled #W tears down late PTC child', async (t) => {
  const { rt, agents, agentOf, emit, tool, stop } = await start(team())
  t.after(stop)
  const followupsOf = id => (agents.get(id)?.calls ?? []).filter(([k]) => k === 'followup').map(([, msg]) => msg)

  // Mock a background job keeping `#W1` waiting after Turn 1 ends.
  let bgJobRunning = true
  const origRunningJobs = rt.runningJobs
  rt.runningJobs = sid => (sid === 'b' && bgJobRunning ? [{ id: 'ptc-job-1', status: 'running' }] : (origRunningJobs?.(sid) ?? []))

  // 1) Bot A delegates `#W1` to Bot B; Bot B starts `run_code` (`ptc-bg-1`) in Turn 1,
  //    then Turn 1 ends while `ptc-job-1` keeps `#W1` in `waiting` (clearing `entry.info` & activeClaims).
  await tool('delegate_work', { to: 'Writer', goal: 'Background PTC create_session ownership', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 1)
  const w1Msg = followupsOf('b')[0]
  const w1Id = w1Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'ptc-bg-1', name: 'run_code', arguments: '{"code":"spawnReview()"}' })
  emit('b', 'assistant/message', assistantText('Running background script.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting', 'W1 waits on background run_code job')
  assert.equal(rt.activeWorkIdOf('b'), undefined, 'active claim cleared after Turn 1 end')

  // Background `ptc-bg-1` NOW dispatches `create_session` AFTER Turn 1 ended!
  emit('b', 'tool/ptc-dispatch-start', {
    subCallId: 'sub-bg-1',
    parentCallId: 'ptc-bg-1',
    rootCallId: 'ptc-bg-1',
    name: 'create_session',
    arguments: { title: 'bg-ptc-reviewer' },
  })
  emit('b', 'tool/ptc-dispatch', {
    subCallId: 'sub-bg-1',
    parentCallId: 'ptc-bg-1',
    rootCallId: 'ptc-bg-1',
    name: 'create_session',
    content: [{ type: 'text', text: '{"session_id":"ptc-bg-child-1"}' }],
  })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), true, 'background PTC create_session must retain #W1 ownership after parent turn end')
  assert.equal(rt.coordDb.getWork(w1Id).meta?.dispatchedSessions?.[0]?.childSessionId, 'ptc-bg-child-1', 'must persist into #W1 meta.dispatchedSessions')
  assert.equal(rt.state.foregroundDispatchedSessions?.['ptc-bg-child-1'], undefined, 'must NOT be misclassified as foreground helper')

  // Even after the background `run_code` job finishes, `#W1` must stay `waiting` until `ptc-bg-child-1` sends its receipt.
  bgJobRunning = false
  assert.equal(rt.coordDb.getWork(w1Id).status, 'waiting')

  // Receipt from `ptc-bg-child-1` adopts Turn 2 and completes `#W1` cleanly.
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: 'Background PTC review passed.' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'ptc-bg-child-1' },
  })
  assert.equal(rt.coordDb.getWork(w1Id).status, 'running')
  emit('b', 'assistant/message', assistantText('Background PTC review completed and verified.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w1Id).status === 'done')

  // 2) Opposite isolation: foreground user turn starts `run_code` (`ptc-fg-1`), which later
  //    dispatches `create_session` DURING an unrelated `#W2` turn -> must stay foreground, NOT attach to `#W2`.
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'Run my foreground script' }], source: { kind: 'user' } })
  emit('b', 'tool/call', { callId: 'ptc-fg-1', name: 'run_code', arguments: '{"code":"fgHelper()"}' })
  emit('b', 'assistant/message', assistantText('Started foreground script.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })

  await tool('delegate_work', { to: 'Writer', goal: 'Unrelated #W2 during foreground PTC', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').some(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id))
  const w2Msg = followupsOf('b').findLast(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id)
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 4 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  emit('b', 'tool/ptc-dispatch-start', {
    subCallId: 'sub-fg-1',
    parentCallId: 'ptc-fg-1',
    rootCallId: 'ptc-fg-1',
    name: 'create_session',
    arguments: { title: 'fg-ptc-helper' },
  })
  emit('b', 'tool/ptc-dispatch', {
    subCallId: 'sub-fg-1',
    parentCallId: 'ptc-fg-1',
    rootCallId: 'ptc-fg-1',
    name: 'create_session',
    content: [{ type: 'text', text: '{"session_id":"ptc-fg-child-1"}' }],
  })
  assert.equal(rt.hasDispatchedSessions('b', w2Id), false, 'foreground PTC create_session must NOT hijack unrelated #W2')
  assert.ok(rt.state.foregroundDispatchedSessions?.['ptc-fg-child-1'] > Date.now(), 'must be recorded as foreground helper')

  // 3) Dying background `#W2` PTC script calling `create_session` AFTER `#W2` was cancelled
  //    must tear down the late child instead of tracking it or leaking it as foreground.
  emit('b', 'tool/call', { callId: 'ptc-w2-dying', name: 'run_code', arguments: '{"code":"lateSpawn()"}' })
  emit('b', 'assistant/message', assistantText('Working on W2.'))
  emit('b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await settled(() => rt.coordDb.getWork(w2Id).status === 'done')

  const dyingChild = agentOf('ptc-dying-child-1')
  dyingChild.status = 'running'
  emit('b', 'tool/ptc-dispatch-start', {
    subCallId: 'sub-dying-1',
    parentCallId: 'ptc-w2-dying',
    rootCallId: 'ptc-w2-dying',
    name: 'create_session',
    arguments: { title: 'dying-ptc-child' },
  })
  emit('b', 'tool/ptc-dispatch', {
    subCallId: 'sub-dying-1',
    parentCallId: 'ptc-w2-dying',
    rootCallId: 'ptc-w2-dying',
    name: 'create_session',
    content: [{ type: 'text', text: '{"session_id":"ptc-dying-child-1"}' }],
  })
  assert.equal(rt.hasDispatchedSessions('b', w2Id), false, 'terminal #W2 must NOT track late PTC child')
  assert.ok(dyingChild.calls.some(([k]) => k === 'cancel'), 'late PTC child from terminal #W2 must be cancelled/suppressed')
  assert.ok(rt.state.stoppedDispatchedSessions?.['ptc-dying-child-1'] > Date.now(), 'late PTC child must be tombstoned')
})

test('#4620-R27: dual hook deduplicates early-ended child, durable meta blocks premature done without hydration, and long receipts are not truncated', async (t) => {
  const { rt, agents, agentOf, emit, emitToolsResult, tool, stop } = await start(team())
  t.after(stop)
  const followupsOf = id => (agents.get(id)?.calls ?? []).filter(([k]) => k === 'followup').map(([, msg]) => msg)

  // 1) R27-P1 (Reviewer A): Local child errors BEFORE Hook 1 (`tools/result`) fires.
  //    Hook 1 detects early error and notifies `onDispatchedSessionEnded`; Hook 2 (`session/event tool/result`)
  //    fires afterwards at T2 > T1 and MUST be deduplicated so the already-ended child is NOT re-registered.
  await tool('delegate_work', { to: 'Writer', goal: 'Dual hook dedup on early-ended child', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').length >= 1)
  const w1Msg = followupsOf('b')[0]
  const w1Id = w1Msg.source.coordWorkId
  const t0 = Date.now() - 500
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: w1Msg.content, source: w1Msg.source })
  emit('b', 'tool/call', { callId: 'c-early-err', name: 'create_session', arguments: '{"title":"early-err"}' }, { time: t0 })
  const earlyChild = agentOf('early-err-child-1')
  earlyChild.status = 'idle'
  earlyChild.session.snapshotEvents = () => [{ type: 'turn/end', time: t0 + 10, data: { turn: 1, reason: { kind: 'error', message: 'boom' } } }]

  // Hook 1: tools/result sees early error -> notifies inbox and returns without registering.
  emitToolsResult('b', { callId: 'c-early-err', name: 'create_session', arguments: '{"title":"early-err"}' }, {
    value: { session_id: 'early-err-child-1' },
    content: [{ type: 'text', text: '{"session_id":"early-err-child-1"}' }],
  })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), false, 'Hook 1 must not register early-ended child')

  // Hook 2: session/event tool/result arrives later at Date.now() > t0 + 10 -> must NOT re-register.
  emit('b', 'tool/result', {
    message: { toolCallId: 'c-early-err', content: [{ type: 'text', text: '{"session_id":"early-err-child-1"}' }] },
  })
  assert.equal(rt.hasDispatchedSessions('b', w1Id), false, 'Hook 2 must NOT re-register already-ended child')
  assert.equal(rt.coordDb.getWork(w1Id).meta?.dispatchedSessions, undefined, 'SQLite meta must remain empty after Hook 2')
  emit('b', 'assistant/message', assistantText('Finishing turn 1 after early child failure.'))
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  // Because early error is unread in inbox and dispatchedSessions is empty, work queues immediately instead of hanging 15m.
  await settled(() => rt.coordDb.getWork(w1Id).status === 'queued' || followupsOf('b').length >= 2)
  await tool('cancel_work', { target: rt.coordDb.getWork(w1Id).workRef, reason: 'cleanup' }, 'a')

  // 2) R27-P1 (Reviewer B): Even if in-memory dispatched map is empty (e.g. missed hydration / hot-reload),
  //    durable `work.meta.dispatchedSessions` blocks premature `done` at turn/end and rehydrates on demand.
  await tool('delegate_work', { to: 'Writer', goal: 'Durable meta fallback on turn/end', deliver_to: 'me' }, 'a')
  await settled(() => followupsOf('b').some(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id))
  const w2Msg = followupsOf('b').findLast(m => m.source?.coordWorkId && m.source.coordWorkId !== w1Id)
  const w2Id = w2Msg.source.coordWorkId
  emit('b', 'turn/start', { turn: 2 })
  emit('b', 'user/message', { content: w2Msg.content, source: w2Msg.source })
  // Write durable `meta.dispatchedSessions` directly without populating the in-memory Map.
  rt.coordDb.updateWorkMeta(w2Id, meta => ({
    ...meta,
    dispatchedSessions: [{
      childKey: 'unhydrated-child-1',
      childSessionId: 'unhydrated-child-1',
      parentSessionId: 'b',
      since: Date.now(),
      deadlineAt: Date.now() + 60_000,
    }],
  }))
  assert.deepEqual(rt.dispatchedSessionsForWork('b', w2Id), [], 'in-memory map is intentionally empty before turn/end')
  assert.equal(rt.hasDispatchedSessions('b', w2Id), true, 'hasDispatchedSessions(b, workId) must check durable SQLite meta')
  emit('b', 'assistant/message', assistantText('Waiting on unhydrated-child-1.'))
  emit('b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.equal(rt.coordDb.getWork(w2Id).status, 'waiting', 'durable meta must prevent premature done even when in-memory map was empty')
  assert.deepEqual(rt.dispatchedSessionsForWork('b', w2Id), ['unhydrated-child-1'], 'turn/end guard must rehydrate in-memory tracking on demand')

  // 3) R27-P2 (Reviewer B): Long receipt (> 2500 chars) arriving while parent is busy must NOT be truncated to 1200 chars in SQLite payload.
  const longMarker = 'END_OF_FULL_2600_CHAR_REVIEW_REPORT_MARKER'
  const longReceipt = `${'A'.repeat(2_500)}\n${longMarker}`
  emit('b', 'turn/start', { turn: 3 })
  emit('b', 'user/message', { content: [{ type: 'text', text: 'Busy user chat' }], source: { kind: 'user' } })
  emit('b', 'user/message', {
    content: [{ type: 'text', text: longReceipt }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'unhydrated-child-1' },
  })
  const inboxEntry = rt.coordDb.listInbox(w2Id).find(m => m.kind === 'result')
  assert.ok(inboxEntry, 'busy receipt must be persisted to SQLite inbox')
  assert.ok((inboxEntry.bodyPreview ?? '').length <= 405, 'bodyPreview remains bounded')
  assert.ok((inboxEntry.payload?.renderedText ?? '').includes(longMarker), 'full receipt tail must NOT be truncated at 1200 chars in payload.renderedText')
  emit('b', 'assistant/message', assistantText('Replied to user.'))
  emit('b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await tool('cancel_work', { target: rt.coordDb.getWork(w2Id).workRef, reason: 'cleanup' }, 'a')
})
