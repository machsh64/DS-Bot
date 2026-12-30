import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAX_PARENT_SESSION_DEPTH,
  currentSession,
  openSessions,
  ownChatSessions,
  pushThreadPart,
  resolveToolCaller,
  threadCurrent,
  threadCurrentOfPart,
  threadOf,
  threadOfPart,
  toolCallerBotId,
} from '../src/host/threads.js'

// Each thread of a Bot's own chat (the single continuous foreground chat and each
// Bot-owned background task) has its own earlier parts, so a handoff never reads
// another thread's conversation.

const bot = () => ({
  id: 'w1',
  sessionId: 'w2',
  segments: [{ sessionId: 'w1', endedAt: 3 }],
  tasks: [
    { id: 't1', sessionId: 'w3', status: 'running', segments: [{ sessionId: 'w4', endedAt: 5 }], startedAt: 6 },
    { id: 't2', sessionId: 'w7', status: 'completed', segments: [{ sessionId: 'w8', endedAt: 7 }], startedAt: 8 },
  ],
})

test('each part belongs to its own thread, with that thread own earlier parts', () => {
  const b = bot()
  assert.deepEqual(threadOf(b, 'w2').segments.map(s => s.sessionId), ['w1'])
  assert.deepEqual(threadOf(b, 'w3').segments.map(s => s.sessionId), ['w4'])
  assert.equal(threadOf(b, 'w2').thread, 'current')
  assert.equal(threadOf(b, 'w3').thread, 'task')
  assert.equal(threadOf(b, 'nowhere'), undefined)
  assert.equal(threadCurrent(b, 'w2'), 'w2')
  assert.equal(threadCurrent(b, 'w3'), 'w3')
  assert.equal(threadOfPart(b, 'w4').taskId, 't1')
  assert.equal(threadCurrentOfPart(b, 'w4'), 'w3')
  // Settled tasks are no longer live delivery targets.
  assert.equal(threadCurrentOfPart(b, 'w7'), undefined)
  assert.equal(threadCurrentOfPart(b, 'w8'), undefined)
})

test('a fresh part replaces its own thread part and archives into that thread only', () => {
  const b = bot()
  assert.equal(pushThreadPart(b, 'w3', 'w5', { sessionId: 'w3', endedAt: 9 }), true)
  assert.equal(b.tasks[0].sessionId, 'w5')
  assert.deepEqual(b.tasks[0].segments.map(s => s.sessionId), ['w4', 'w3'])
  assert.deepEqual(b.segments.map(s => s.sessionId), ['w1'])
  assert.equal(b.sessionId, 'w2')
  assert.equal(pushThreadPart(b, 'w2', 'w6', { sessionId: 'w2', endedAt: 10 }), true)
  assert.equal(b.sessionId, 'w6')
  assert.deepEqual(b.segments.map(s => s.sessionId), ['w1', 'w2'])
  assert.deepEqual(b.tasks[0].segments.map(s => s.sessionId), ['w4', 'w3'])
})

test('every live thread is listed for a change that must reach them all', () => {
  const b = bot()
  assert.deepEqual(ownChatSessions(b), ['w2', 'w3'])
  assert.deepEqual(openSessions(b), ['w3', 'w4', 'w7', 'w8'])
  assert.deepEqual(ownChatSessions({ sessionId: 's1' }), ['s1'])
  assert.deepEqual(openSessions({ sessionId: 's1' }), [])
})

test('a Bot that never ran uses its own id as the current session', () => {
  const b = { id: 'w1', segments: [] }
  assert.equal(currentSession(b), 'w1')
  assert.equal(threadOf(b, 'w1').thread, 'current')
})

test('resolveToolCaller and toolCallerBotId distinguish Bots, genuine non-Bot callers, and fail-closed unresolved chains', async () => {
  const headers = new Map([
    ['user-root', { id: 'user-root', cwd: '/tmp/user' }],
    ['user-sub', { id: 'user-sub', origin: 'subagent', parentSession: 'user-root' }],
    ['cyc-a', { id: 'cyc-a', parentSession: 'cyc-b' }],
    ['cyc-b', { id: 'cyc-b', parentSession: 'cyc-a' }],
    ['cyc-to-child', { id: 'cyc-to-child', parentSession: 'child-back' }],
    ['sub-orphan-mid', { id: 'sub-orphan-mid', origin: 'subagent' }],
    ['mismatched-hdr', { id: 'different-id', cwd: '/tmp' }],
  ])
  // Build 32-hop and 33-hop chains to Bot 'b1', and a 32-hop chain to genuine non-Bot root 'user-root'.
  for (let i = 1; i <= MAX_PARENT_SESSION_DEPTH + 1; i += 1) {
    headers.set(`bot-hop-${i}`, {
      id: `bot-hop-${i}`,
      origin: 'subagent',
      parentSession: i === 1 ? 'b1' : `bot-hop-${i - 1}`,
    })
  }
  for (let i = 1; i <= MAX_PARENT_SESSION_DEPTH + 1; i += 1) {
    headers.set(`nonbot-hop-${i}`, {
      id: `nonbot-hop-${i}`,
      origin: 'subagent',
      parentSession: i === 1 ? 'user-root' : `nonbot-hop-${i - 1}`,
    })
  }
  const rt = {
    selfOf: id => (id === 'b1' || id === 'b1-sess' ? 'b1' : undefined),
    readSessionHeader: async id => headers.get(id),
  }
  const execFor = (id, header = headers.get(id), signal) => ({
    agent: { id, session: { id, header } },
    ...(signal === undefined ? {} : { signal }),
  })

  // Direct Bot (by agent.id and by session.id).
  assert.deepEqual(await resolveToolCaller(rt, { agent: { id: 'b1' } }), { status: 'bot', botId: 'b1' })
  assert.equal(await toolCallerBotId(rt, { agent: { id: 'other', session: { id: 'b1-sess' } } }), 'b1')

  // <=32-hop subagents resolve to the owning Bot (1 hop and exact 32nd hop).
  assert.equal(await toolCallerBotId(rt, execFor('bot-hop-1')), 'b1')
  assert.equal(await toolCallerBotId(rt, execFor(`bot-hop-${MAX_PARENT_SESSION_DEPTH}`)), 'b1')

  // Genuine non-Bot callers: sessionless, direct user session, subagent of user root, and exact 32-hop non-Bot root.
  assert.deepEqual(await resolveToolCaller(rt, {}), { status: 'none', botId: undefined })
  assert.equal(await toolCallerBotId(rt, {}), undefined)
  assert.equal(await toolCallerBotId(rt, execFor('user-root')), undefined)
  assert.equal(await toolCallerBotId(rt, execFor('user-sub')), undefined)
  assert.equal(await toolCallerBotId(rt, execFor(`nonbot-hop-${MAX_PARENT_SESSION_DEPTH}`)), undefined)

  // >32-hop chain (33 hops to Bot or to non-Bot root) fails closed with reason='depth'.
  const overCapExec = execFor(`bot-hop-${MAX_PARENT_SESSION_DEPTH + 1}`)
  assert.deepEqual(await resolveToolCaller(rt, overCapExec), { status: 'unresolved', reason: 'depth', botId: undefined })
  await assert.rejects(() => toolCallerBotId(rt, overCapExec), err => err.code === 'bot/refused' && err.reason === 'depth')
  const overCapNonBotExec = execFor(`nonbot-hop-${MAX_PARENT_SESSION_DEPTH + 1}`)
  assert.deepEqual(await resolveToolCaller(rt, overCapNonBotExec), { status: 'unresolved', reason: 'depth', botId: undefined })

  // Self-cycle, 2-node cycle, and cycle back to child fail closed with reason='cycle'.
  for (const cyclic of [
    execFor('self-cyc', { id: 'self-cyc', parentSession: 'self-cyc' }),
    execFor('cyc-a'),
    execFor('child-back', { id: 'child-back', parentSession: 'cyc-to-child' }),
  ]) {
    assert.deepEqual(await resolveToolCaller(rt, cyclic), { status: 'unresolved', reason: 'cycle', botId: undefined })
    await assert.rejects(() => toolCallerBotId(rt, cyclic), err => err.code === 'bot/refused' && err.reason === 'cycle')
  }

  // Pre-aborted and mid-walk aborted signal fail closed with reason='aborted'.
  const preAbort = new AbortController()
  preAbort.abort()
  let reads = 0
  const abortRt = {
    selfOf: () => undefined,
    readSessionHeader: async () => { reads += 1; return { parentSession: 'b1' } },
  }
  assert.deepEqual(await resolveToolCaller(abortRt, execFor('bot-hop-2', headers.get('bot-hop-2'), preAbort.signal)), {
    status: 'unresolved',
    reason: 'aborted',
    botId: undefined,
  })
  assert.equal(reads, 0)
  await assert.rejects(
    () => toolCallerBotId(abortRt, execFor('bot-hop-2', headers.get('bot-hop-2'), preAbort.signal)),
    err => err.code === 'bot/refused' && err.reason === 'aborted',
  )
  assert.equal(reads, 0)

  const midAbort = new AbortController()
  const midAbortRt = {
    selfOf: () => undefined,
    readSessionHeader: async () => {
      midAbort.abort()
      return {}
    },
  }
  assert.deepEqual(await resolveToolCaller(midAbortRt, execFor('bot-hop-2', headers.get('bot-hop-2'), midAbort.signal)), {
    status: 'unresolved',
    reason: 'aborted',
    botId: undefined,
  })

  // Missing/throwing/mismatched parent header fails closed with reason='parent_unavailable'.
  assert.deepEqual(await resolveToolCaller(rt, execFor('orphan', { id: 'orphan', parentSession: 'missing-parent' })), {
    status: 'unresolved',
    reason: 'parent_unavailable',
    botId: undefined,
  })
  assert.deepEqual(await resolveToolCaller(rt, execFor('bad-id', { id: 'bad-id', parentSession: 'mismatched-hdr' })), {
    status: 'unresolved',
    reason: 'parent_unavailable',
    botId: undefined,
  })
  const throwingRt = {
    selfOf: () => undefined,
    readSessionHeader: async () => { throw new Error('EIO') },
  }
  await assert.rejects(
    () => toolCallerBotId(throwingRt, execFor('bot-hop-2')),
    err => err.code === 'bot/refused' && err.reason === 'parent_unavailable',
  )

  // Malformed subagent missing parentSession or non-string parentSession fails closed with reason='invalid_parent'.
  assert.deepEqual(await resolveToolCaller(rt, execFor('lost-sub', { id: 'lost-sub', origin: 'subagent' })), {
    status: 'unresolved',
    reason: 'invalid_parent',
    botId: undefined,
  })
  assert.deepEqual(await resolveToolCaller(rt, execFor('bad-mid', { id: 'bad-mid', parentSession: 'sub-orphan-mid' })), {
    status: 'unresolved',
    reason: 'invalid_parent',
    botId: undefined,
  })
  assert.deepEqual(await resolveToolCaller(rt, execFor('non-str', { id: 'non-str', parentSession: 42 })), {
    status: 'unresolved',
    reason: 'invalid_parent',
    botId: undefined,
  })
})
