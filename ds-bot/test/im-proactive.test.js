import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { fakeContext } from './fake-ctx.js'

function fakeAdapter() {
  const sent = []
  const sends = new EventEmitter()
  const fails = []
  let nextMessage = 0
  const adapter = {
    id: 'fake-proactive',
    sent,
    fails,
    handlers: null,
    async check() {
      return { account: { id: 'bot1', name: '@fakebot' } }
    },
    connect(_fields, _env, handlers) {
      adapter.handlers = handlers
      handlers.onStatus({ state: 'ready', account: { id: 'bot1', name: '@fakebot' } })
      return {
        send: async (chat, body) => {
          const nextFail = fails.shift()
          if (nextFail !== undefined) throw nextFail
          const messageId = String(++nextMessage)
          const item = { chat, messageId, ...body }
          sent.push(item)
          sends.emit('send', item)
          return { messageId }
        },
        stop: () => { adapter.stopped = (adapter.stopped ?? 0) + 1 },
      }
    },
  }
  return adapter
}

const TEAM = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: {
    r1: {
      id: 'r1',
      name: 'Ops',
      members: ['a', 'b'],
      mode: 'everyone',
      admin: 'a',
      named: true,
      sessions: { a: 'g_a', b: 'g_b' },
      log: [],
      seq: 0,
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function start(t, { platform = 'telegram', seed = TEAM() } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-im-proactive-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext()
  const agents = new Map()
  const prompts = []
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, requestHeader: () => undefined, snapshotEvents: () => [] },
        followup(msg) { this.lastFollowup = msg },
        steer(msg) { this.lastFollowup = msg },
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (opts) => {
    if (opts.path === '/api/bot') route = opts
    return register(opts)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (req) => {
        prompts.push(req)
        return { ok: true }
      },
      resolveAgent: async sid => ({ agent: agentOf(sid) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const ctxGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : ctxGet(name))

  const fake = fakeAdapter()
  const real = adapters[platform]
  adapters[platform] = fake

  const rt = createRuntime(ctx, { home, memoryReview: false, events: { disableTimers: true } })
  t.after(async () => {
    adapters[platform] = real
    await rt.ledger?.flush?.()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const call = async (endpoint, payload = {}) => {
    const res = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }

  let seq = 1
  const emitEvent = (sessionId, type, data, explicitSeq) => {
    const ev = { type, data, seq: explicitSeq ?? ++seq, time: Date.now() }
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, ev)
    }
    return ev
  }

  // Pair a direct chat `dm-u1` -> Bot `a` and group chat `g1` -> room `r1`
  const conn = await rt.imEndpoint('im-add', { platform, botId: 'a', fields: { token: 'tok-test-123' } })
  await fake.handlers.onMessage({
    chat: { key: 'dm-u1', kind: 'direct', title: 'Alice' },
    sender: { id: 'u1', name: 'Alice' },
    text: 'pair me',
  })
  await rt.imEndpoint('im-pair', { id: conn.id, senderId: 'u1', allow: true })
  await fake.handlers.onMessage({
    chat: { key: 'g1', kind: 'group', title: 'Ops IM Group' },
    sender: { id: 'u1', name: 'Alice' },
    text: 'hello group',
    mentioned: true,
  })
  await rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'g1', target: { roomId: 'r1' } })
  await delay(25)
  fake.sent.length = 0

  return { ctx, rt, home, fake, conn, prompts, call, emitEvent }
}

const waitFor = async (check, { timeoutMs = 3_000, stepMs = 10, label = 'condition not met' } = {}) => {
  const turns = Math.max(1, Math.ceil(timeoutMs / stepMs))
  let val = await check()
  for (let i = 0; !val && i < turns; i += 1) {
    await delay(stepMs)
    val = await check()
  }
  assert.ok(val, label)
  return val
}

test('default opt-out is preserved: scheduled and event turns do not push to IM without explicit opt-in', async (t) => {
  const s = await start(t)

  // Scheduled turn on Bot a
  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', {
    source: { kind: 'schedule', id: 'sch-1' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nDaily briefing' }],
  })
  s.emitEvent('a', 'assistant/message', {
    turn: 1,
    message: { content: [{ type: 'text', text: 'Morning briefing ready.' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Event turn on Bot a
  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'event', eventId: 'ev_1' },
    content: [{ type: 'text', text: '[External Event] CI failed' }],
  })
  s.emitEvent('a', 'assistant/message', {
    turn: 2,
    message: { content: [{ type: 'text', text: 'PR #42 CI failed.' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'no proactive IM message should be sent when opt-in is off')
})

test('opt-in Bot DM proactive push delivers scheduled reminders and events while filtering SCHEDULE CHANGE, [PASS], and disabled triggers', async (t) => {
  const s = await start(t)

  const setRes = await s.call('im-proactive-set', {
    connId: s.conn.id,
    chatKey: 'dm-u1',
    schedules: true,
    events: true,
  })
  assert.equal(setRes.ok, true)
  assert.equal(setRes.value.proactive.schedules, true)
  assert.equal(setRes.value.proactive.events, true)
  assert.equal(setRes.value.proactive.binding, 'bot:a')

  const listRes = await s.call('im-proactive-list', { botId: 'a' })
  assert.equal(listRes.ok, true)
  assert.equal(listRes.value.length, 1)
  assert.equal(listRes.value[0].active, true)

  // 1. Scheduled reminder pushes to IM
  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', {
    source: { kind: 'schedule', id: 'sch-morning' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nRun morning digest' }],
  })
  s.emitEvent('a', 'assistant/message', {
    turn: 1,
    message: { content: [{ type: 'text', text: 'Daily digest: 3 PRs merged.' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await waitFor(() => s.fake.sent.find(m => m.text.includes('Daily digest: 3 PRs merged.')), { label: 'scheduled reply pushed' })
  assert.equal(s.fake.sent[0].chat.key, 'dm-u1')

  // 2. [SCHEDULE CHANGE] notice (DSH real format: header on its own first line) does NOT push
  s.fake.sent.length = 0
  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', {
    source: { kind: 'schedule' },
    content: [{ type: 'text', text: '[SCHEDULE CHANGE]\nschedule_id_json: "sch-morning"\naction: "updated"' }],
  })
  s.emitEvent('a', 'assistant/message', {
    turn: 2,
    message: { content: [{ type: 'text', text: 'Noted schedule change.' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await delay(30)
  assert.equal(s.fake.sent.length, 0)

  // 3. Event-driven turn pushes to IM
  s.emitEvent('a', 'turn/start', { turn: 3 })
  s.emitEvent('a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'event', eventId: 'ev_ci_fail' },
    content: [{ type: 'text', text: '[External Event] PR #42 CI failed' }],
  })
  s.emitEvent('a', 'assistant/message', {
    turn: 3,
    message: { content: [{ type: 'text', text: 'Alert: PR #42 CI failed on Test result.' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await waitFor(() => s.fake.sent.find(m => m.text.includes('Alert: PR #42 CI failed')), { label: 'event reply pushed' })

  // 4. Silent [PASS] reply is suppressed
  s.fake.sent.length = 0
  s.emitEvent('a', 'turn/start', { turn: 4 })
  s.emitEvent('a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'event', eventId: 'ev_noop' },
    content: [{ type: 'text', text: '[External Event] Minor ping' }],
  })
  s.emitEvent('a', 'assistant/message', {
    turn: 4,
    message: { content: [{ type: 'text', text: '[PASS]' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await delay(30)
  assert.equal(s.fake.sent.length, 0)

  // 5. Trigger granularity: schedules=true, events=false suppresses event push
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'dm-u1', schedules: true, events: false })
  s.emitEvent('a', 'turn/start', { turn: 5 })
  s.emitEvent('a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'event', eventId: 'ev_suppressed' },
    content: [{ type: 'text', text: '[External Event] Suppressed' }],
  })
  s.emitEvent('a', 'assistant/message', {
    turn: 5,
    message: { content: [{ type: 'text', text: 'Should stay off IM.' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  await delay(30)
  assert.equal(s.fake.sent.length, 0)
})

test('opt-in Group chat proactive push delivers scheduled and event group replies via onRoomLine', async (t) => {
  const s = await start(t)

  const setRes = await s.call('im-proactive-set', {
    connId: s.conn.id,
    chatKey: 'g1',
    schedules: true,
    events: true,
  })
  assert.equal(setRes.ok, true)
  assert.equal(setRes.value.proactive.binding, 'room:r1')

  // Simulate scheduled task hitting room r1's session
  const room = s.rt.roomOf('r1')
  const roomSid = s.rt.sessionOfRoom(room)
  s.emitEvent(roomSid, 'turn/start', { turn: 1 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-grp' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nStandup check-in' }],
  })
  s.rt.roomInbox.delete('r1')
  s.emitEvent(roomSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Group member posts reply AFTER room orchestrator turn ended
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Standup summary: all green.' })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('Standup summary: all green.')), { label: 'group scheduled reply pushed' })
  assert.match(s.fake.sent[0].text, /\*\*Chief\*\*: Standup summary: all green\./)

  // Event hitting room r1's session
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 2 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: SOURCE_KIND, role: 'event', eventId: 'ev_grp_1' },
    content: [{ type: 'text', text: '[External Event] Issue #99 opened' }],
  })
  s.rt.roomInbox.delete('r1')
  s.emitEvent(roomSid, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Triaged Issue #99 as P1.' })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('Triaged Issue #99 as P1.')), { label: 'group event reply pushed' })
  assert.match(s.fake.sent[0].text, /\*\*Writer\*\*: Triaged Issue #99 as P1\./)

  // Ordinary Web user message into group cancels proactive push (anti-leak)
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 3 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'user', rpcId: 'web:group-private' },
    content: [{ type: 'text', text: 'Private Web discussion' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Private group reply must stay off IM.' })
  await delay(30)
  assert.equal(s.fake.sent.length, 0)
})

test('end-to-end Track 4: GitHub ETag probe change wakes Bot and proactively delivers reply to opted-in IM chat', async (t) => {
  let checksEtag = '"e1"'
  let checkConclusion = null
  let checkStatus = 'in_progress'
  const server = createServer((req, res) => {
    if (req.url.startsWith('/repos/acme/app/pulls/7')) {
      if (req.headers['if-none-match'] === '"pr7"') { res.writeHead(304); res.end(); return }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"pr7"' })
      res.end(JSON.stringify({ number: 7, title: 'Fix auth', state: 'open', head: { sha: 'abc123def456' }, html_url: 'https://github.com/acme/app/pull/7', user: { login: 'dev' } }))
      return
    }
    if (req.url.startsWith('/repos/acme/app/commits/abc123def456/check-runs')) {
      if (req.headers['if-none-match'] === checksEtag) { res.writeHead(304); res.end(); return }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: checksEtag })
      res.end(JSON.stringify({ check_runs: [{ name: 'CI', status: checkStatus, conclusion: checkConclusion }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', resolve)
    server.on('error', reject)
  })
  t.after(() => new Promise(done => server.close(() => done())))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  const s = await start(t)
  s.rt.config.events = { ...s.rt.config.events, allowLoopbackHttp: true, disableTimers: true }

  // Wire Bot a's followup to simulate the DSH turn receiving the event and replying
  const botAgent = (await s.ctx.sessionController.resolveAgent('a')).agent
  let turnNum = 0
  botAgent.followup = (msg) => {
    turnNum += 1
    s.emitEvent('a', 'turn/start', { turn: turnNum })
    s.emitEvent('a', 'user/message', { source: msg.source, content: msg.content })
    s.emitEvent('a', 'assistant/message', {
      turn: turnNum,
      message: { content: [{ type: 'text', text: 'PR #7 CI failed — please check logs.' }] },
    })
    s.emitEvent('a', 'turn/end', { turn: turnNum, reason: { kind: 'completed' } })
  }

  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'dm-u1', schedules: false, events: true })
  const probe = (await s.call('events-probe-save', {
    name: 'PR 7 CI',
    kind: 'github',
    target: { kind: 'bot', botId: 'a' },
    config: { repo: 'acme/app', apiBase: baseUrl, watch: ['pr_ci'], prNumbers: [7], tokenSecret: '', ignoreSelf: false },
  })).value

  // Baseline + 304 -> 0 wakes, 0 IM pushes
  assert.equal((await s.call('events-probe-poll', { id: probe.id })).value.eventsEmitted, 0)
  assert.equal((await s.call('events-probe-poll', { id: probe.id })).value.eventsEmitted, 0)
  assert.equal(s.fake.sent.length, 0)

  // CI fails -> probe emits -> Bot a runs -> proactive IM pushes to dm-u1!
  checksEtag = '"e2"'
  checkStatus = 'completed'
  checkConclusion = 'failure'
  assert.equal((await s.call('events-probe-poll', { id: probe.id })).value.eventsEmitted, 1)
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'dm-u1' && m.text.includes('PR #7 CI failed')), { label: 'end-to-end probe->bot->IM push' })
})

test('proactive IM safety: anti-mix Web taint, dedupe, secret redaction, locked vault, rebind/unpair fail-closed, remote denial, and send error degradation', async (t) => {
  const s = await start(t)

  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'dm-u1', schedules: true, events: true })

  // 1. Secret redaction before IM send
  await s.rt.secretEndpoint('secret-set', { name: 'DEPLOY_KEY', value: 'sk-test-placeholder-8888', purpose: 'deploy', scope: 'all' })
  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', {
    source: { kind: 'schedule', id: 'sch-sec' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nStatus' }],
  })
  s.emitEvent('a', 'assistant/message', {
    turn: 1,
    message: { content: [{ type: 'text', text: 'Key was sk-test-placeholder-8888 in log' }] },
  }, 101)
  // Duplicate replay of exact same event seq=101 must be deduplicated
  s.emitEvent('a', 'assistant/message', {
    turn: 1,
    message: { content: [{ type: 'text', text: 'Key was sk-test-placeholder-8888 in log' }] },
  }, 101)
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await waitFor(() => s.fake.sent.length >= 1, { label: 'redacted reply pushed' })
  await delay(30)
  assert.equal(s.fake.sent.length, 1, 'duplicate replay must be deduplicated')
  assert.equal(s.fake.sent[0].text.includes('sk-test-placeholder-8888'), false, 'secret must be redacted')

  // 2. Anti-mix: ordinary Web user message joining proactive turn cancels IM push
  s.fake.sent.length = 0
  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', {
    source: { kind: 'schedule', id: 'sch-mix' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nCheck' }],
  })
  s.emitEvent('a', 'user/message', {
    source: { kind: 'user', rpcId: 'web:private-1' },
    content: [{ type: 'text', text: 'Actually keep this private in Web' }],
  })
  s.emitEvent('a', 'assistant/message', {
    turn: 2,
    message: { content: [{ type: 'text', text: 'Private Web reply must never leak to IM.' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await delay(30)
  assert.equal(s.fake.sent.length, 0, 'mixed Web turn must fail closed')

  // 3. Locked vault fails closed
  const origStatus = s.rt.secretStoreStatus
  s.rt.secretStoreStatus = () => ({ mode: 'encrypted', locked: true, source: null })
  s.emitEvent('a', 'turn/start', { turn: 3 })
  s.emitEvent('a', 'user/message', {
    source: { kind: 'schedule', id: 'sch-lock' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nCheck locked' }],
  })
  s.emitEvent('a', 'assistant/message', {
    turn: 3,
    message: { content: [{ type: 'text', text: 'Must not push while vault is locked.' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await delay(30)
  assert.equal(s.fake.sent.length, 0, 'locked vault must withhold proactive IM push')
  s.rt.secretStoreStatus = origStatus

  // 4. Adapter send failure degrades cleanly without throwing or breaking subsequent turns
  s.fake.fails.push(Object.assign(new Error('platform 502'), { permanent: true }))
  s.emitEvent('a', 'turn/start', { turn: 4 })
  s.emitEvent('a', 'user/message', {
    source: { kind: 'schedule', id: 'sch-fail' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nFailing send' }],
  })
  s.emitEvent('a', 'assistant/message', {
    turn: 4,
    message: { content: [{ type: 'text', text: 'First attempt hits adapter error.' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0)
  // Next turn still delivers cleanly
  s.emitEvent('a', 'turn/start', { turn: 5 })
  s.emitEvent('a', 'user/message', {
    source: { kind: 'schedule', id: 'sch-recover' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nRecovered' }],
  })
  s.emitEvent('a', 'assistant/message', {
    turn: 5,
    message: { content: [{ type: 'text', text: 'Second turn succeeds cleanly.' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  await waitFor(() => s.fake.sent.find(m => m.text.includes('Second turn succeeds cleanly.')), { label: 'recovered push' })

  // 5. Rebinding chat clears proactive opt-in so old target never leaks
  s.fake.sent.length = 0
  await s.rt.imEndpoint('im-chat', { id: s.conn.id, chatKey: 'dm-u1', target: { botId: 'b' } })
  assert.equal((await s.call('im-proactive-list', { botId: 'a' })).value.length, 0)
  s.emitEvent('a', 'turn/start', { turn: 6 })
  s.emitEvent('a', 'user/message', {
    source: { kind: 'schedule', id: 'sch-after-rebind' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nAfter rebind' }],
  })
  s.emitEvent('a', 'assistant/message', {
    turn: 6,
    message: { content: [{ type: 'text', text: 'Old bot must not push to rebound chat.' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 6, reason: { kind: 'completed' } })
  await delay(30)
  assert.equal(s.fake.sent.length, 0)

  // 6. Unpairing last owner clears proactive opt-in
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'dm-u1', schedules: true, events: false })
  assert.equal((await s.call('im-proactive-list', { botId: 'b' })).value.length, 1)
  await s.rt.imEndpoint('im-unpair', { id: s.conn.id, senderId: 'u1' })
  assert.equal((await s.call('im-proactive-list', { botId: 'b' })).value.length, 0)

  // 7. Remote callers refused on im-proactive-* endpoints
  const remoteList = await s.rt.channelCall('im-proactive-list', {}, undefined, true)
  assert.equal(remoteList.ok, false)
  assert.equal(remoteList.error.code, 'bot/refused')
  const remoteSet = await s.rt.channelCall('im-proactive-set', { connId: s.conn.id, chatKey: 'dm-u1', schedules: true }, undefined, true)
  assert.equal(remoteSet.ok, false)
  assert.equal(remoteSet.error.code, 'bot/refused')
})

test('mode: notify Watch pushes alert to opted-in IM chat with zero LLM wake and honors redaction', async (t) => {
  const s = await start(t)
  const botAgent = (await s.ctx.sessionController.resolveAgent('a')).agent
  let followups = 0
  botAgent.followup = () => { followups += 1 }

  await s.rt.secretEndpoint('secret-set', { name: 'ALERT_TOKEN', value: 'tok-notify-secret-9999', purpose: 'alert', scope: 'all' })
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'dm-u1', schedules: false, events: true })

  const saved = (await s.call('events-watch-save', {
    watch: {
      name: 'Release alert (notify only)',
      kind: 'push',
      mode: 'notify',
      target: { kind: 'bot', botId: 'a' },
      config: { match: { sourceId: 'deploy-hook' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  assert.equal(saved.mode, 'notify')

  const res = await s.rt.events.acceptEvent({
    source: { kind: 'push', id: 'deploy-hook', name: 'Deploy' },
    eventType: 'deploy.done',
    title: 'Deploy finished',
    summary: 'Prod deploy ok (leak tok-notify-secret-9999)',
  })
  assert.equal(res.status, 'accepted')

  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'dm-u1' && m.text.includes('Deploy finished')), {
    label: 'zero-token notify push reaches opted-in IM',
  })
  assert.equal(followups, 0, 'mode: notify must not wake the Bot LLM')
  assert.equal(s.fake.sent.some(m => m.text.includes('tok-notify-secret-9999')), false, 'notify IM push must redact secrets')
})

test('R7-P1-3: room mode:notify proactive IM push uses redactGroupVaultScope even with sessionId undefined', async (t) => {
  const s = await start(t)
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'g1', schedules: false, events: true })

  const scopeCalls = []
  const origScope = s.rt.redactGroupVaultScope
  s.rt.redactGroupVaultScope = (scope, value) => {
    scopeCalls.push(scope)
    return typeof value === 'string' ? value.replace(/GROUP_VAULT_TOMBSTONE_42/g, '[redacted]') : value
  }
  t.after(() => { s.rt.redactGroupVaultScope = origScope })

  const delivered = s.rt.imDeliverProactiveNotify('room:r1', 'Room alert: GROUP_VAULT_TOMBSTONE_42 leaked', { deliveryKey: 'r7-im-room-1' })
  assert.equal(delivered, 1)
  assert.ok(scopeCalls.some(sc => sc?.roomId === 'r1'), 'room notify must pass roomId to redactGroupVaultScope')
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('Room alert:')), {
    label: 'redacted room notify reaches opted-in IM group',
  })
  assert.equal(s.fake.sent.some(m => m.text.includes('GROUP_VAULT_TOMBSTONE_42')), false, 'group vault tombstone must be redacted before sending to IM')
})

test('R16-P2: proactive IM room push fails closed when host secretStoreStatus().locked is true even if groupVaultUnavailable is false', async (t) => {
  const s = await start(t)
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'g1', schedules: false, events: true })

  let locked = true
  const origStatus = s.rt.secretStoreStatus
  const origGroupUnavail = s.rt.groupVaultUnavailable
  s.rt.groupVaultUnavailable = () => false
  s.rt.secretStoreStatus = () => ({ locked })
  t.after(() => {
    s.rt.secretStoreStatus = origStatus
    s.rt.groupVaultUnavailable = origGroupUnavail
  })

  const blocked = s.rt.imDeliverProactiveNotify('room:r1', 'Locked room watch alert', { deliveryKey: 'r16-im-room-locked' })
  assert.equal(blocked, 0, 'room proactive IM push must fail closed when host secret store is locked')

  locked = false
  const delivered = s.rt.imDeliverProactiveNotify('room:r1', 'Unlocked room watch alert', { deliveryKey: 'r16-im-room-unlocked' })
  assert.equal(delivered, 1, 'room proactive IM push should succeed once host secret store is unlocked')
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('Unlocked room watch alert')), {
    label: 'unlocked room alert reaches IM group',
  })
})

test('R21-P1-1: room-originated mode:notify targeting bot:a enforces groupVaultUnavailable and redactGroupVaultScope', async (t) => {
  const s = await start(t)
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'dm-u1', schedules: false, events: true })

  // Save a room Watch on r1 whose notify target is member Bot a (binding: 'bot:a')
  const saved = (await s.call('events-watch-save', {
    watch: {
      name: 'Room r1 notify to Chief',
      kind: 'room',
      mode: 'notify',
      target: { kind: 'bot', botId: 'a' },
      config: { roomId: 'r1', events: ['message'], fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  assert.equal(saved.kind, 'room')
  assert.equal(saved.mode, 'notify')

  let groupLocked = true
  const scopeCalls = []
  const origGroupUnavail = s.rt.groupVaultUnavailable
  const origScope = s.rt.redactGroupVaultScope
  s.rt.groupVaultUnavailable = () => groupLocked
  s.rt.redactGroupVaultScope = (scope, value) => {
    scopeCalls.push(scope)
    return typeof value === 'string' ? value.replace(/GROUP_SECRET_BOT_NOTIFY_777/g, '[redacted]') : value
  }
  t.after(() => {
    s.rt.groupVaultUnavailable = origGroupUnavail
    s.rt.redactGroupVaultScope = origScope
  })

  // 1) While group vault is locked, room-originated notify targeting bot:a MUST fail closed
  const room = s.rt.roomOf('r1')
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Locked leak GROUP_SECRET_BOT_NOTIFY_777' })
  await delay(50)
  assert.equal(s.fake.sent.length, 0, 'locked group vault must block room-originated notify pushed to bot:a IM')

  // 2) Once group vault unlocks, notify MUST call redactGroupVaultScope with roomId: 'r1' and redact the secret
  groupLocked = false
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Unlocked alert with GROUP_SECRET_BOT_NOTIFY_777 inside' })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'dm-u1' && m.text.includes('Unlocked alert with')), {
    label: 'redacted room-originated notify reaches bot:a IM',
  })
  assert.ok(
    scopeCalls.some(sc => sc?.roomId === 'r1' && sc?.botId === 'a'),
    'room-originated bot:a notify must pass roomId and botId to redactGroupVaultScope',
  )
  assert.equal(
    s.fake.sent.some(m => m.text.includes('GROUP_SECRET_BOT_NOTIFY_777')),
    false,
    'group vault secret must be redacted before pushing room-originated notify to bot:a IM',
  )

  // 3) Also verify meta.roomId fallback when sourceScope.roomId is absent
  scopeCalls.length = 0
  s.fake.sent.length = 0
  await s.call('events-watch-save', {
    watch: {
      name: 'Push meta roomId notify to Chief',
      kind: 'push',
      mode: 'notify',
      target: { kind: 'bot', botId: 'a' },
      config: { match: { sourceId: 'r21-meta-room' }, fastPath: { coalesceMs: 0 } },
    },
  })
  await s.rt.events.acceptEvent({
    source: { kind: 'push', id: 'r21-meta-room', name: 'MetaRoom' },
    eventType: 'room.custom',
    title: 'Meta room alert',
    summary: 'Meta leak GROUP_SECRET_BOT_NOTIFY_777',
    meta: { roomId: 'r1' },
  })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'dm-u1' && m.text.includes('Meta room alert')), {
    label: 'meta.roomId notify reaches bot:a IM redacted',
  })
  assert.ok(scopeCalls.some(sc => sc?.roomId === 'r1'), 'meta.roomId fallback must pass roomId to redactGroupVaultScope')
  assert.equal(s.fake.sent.some(m => m.text.includes('GROUP_SECRET_BOT_NOTIFY_777')), false)
})

test('P1-05: group proactive delivery blocks cross-channel leaks across zero-wake post_to_group (Path A), active round post_to_group (Path B), non-IM task-report (Path C), and true idle settlement', async (t) => {
  const s = await start(t)
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'g1', schedules: true, events: true })

  const tool = (name, args, sessionId) => s.rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const room = s.rt.roomOf('r1')
  const roomSid = s.rt.sessionOfRoom(room)
  s.rt.ledger.append(`group-${room.id}`, { event: 'anchor', id: 'anchor-proactive-p105', from: 1, time: Date.now() })
  await s.rt.ledger.written?.(`group-${room.id}`)

  // Path B: External post_to_group entering an active proactive round must cancel proactiveTurns + taint proactiveTainted.
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 1 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-path-b' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nNightly check' }],
  })
  s.rt.roomInbox.delete('r1')
  s.emitEvent(roomSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  const runningRound = { roomId: 'r1', slots: [], nudge: () => {}, closed: false, abort: new AbortController(), passed: [], failed: [], started: [] }
  s.rt.roomProgress.set('live-proactive-r1', runningRound)
  await tool('post_to_group', { group: 'Ops', message: '@Writer Secret desktop payroll review', report_back: false }, 'a')
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Payroll reply must not push to IM.' })
  s.rt.roomProgress.delete('live-proactive-r1')
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'Path B: Desktop post_to_group during active proactive round must never leak to IM')

  // Path B (cross-chat IM DM): IM DM post_to_group into active proactive round must also cancel proactive push!
  s.emitEvent(roomSid, 'turn/start', { turn: 2 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: SOURCE_KIND, role: 'event', eventId: 'ev-path-b-dm' },
    content: [{ type: 'text', text: '[External Event] Deploy started' }],
  })
  s.rt.roomInbox.delete('r1')
  s.emitEvent(roomSid, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await s.fake.handlers.onMessage({
    chat: { key: 'dm-u1', kind: 'direct', title: 'Alice' },
    sender: { id: 'u1', name: 'Alice' },
    text: 'private dm question for ops',
  })
  const dmReq = s.prompts.at(-1).requestId
  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: dmReq }, content: [{ type: 'text', text: 'private dm question for ops' }] })
  s.rt.roomProgress.set('live-proactive-r1-dm', { ...runningRound, abort: new AbortController() })
  await tool('post_to_group', { group: 'Ops', message: '@Writer DM secret entering proactive round', report_back: false }, 'a')
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'DM secret reply must stay off g1.' })
  s.rt.roomProgress.delete('live-proactive-r1-dm')
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'Path B: cross-chat IM DM post_to_group during active proactive round must not leak to g1')

  // Path A: Zero-wake visible post_to_group on an anchored room after/during proactive turn must cancel proactiveTurns before drawLine.
  s.emitEvent(roomSid, 'turn/start', { turn: 3 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-path-a' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nHealth check' }],
  })
  s.rt.roomInbox.delete('r1')
  s.emitEvent(roomSid, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await tool('post_to_group', { group: 'Ops', message: 'Desktop zero-wake notice during proactive', intent: 'notice', report_back: false }, 'a')
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'Path A: zero-wake Desktop post_to_group must not inherit stale/active proactiveTurns')

  // Legitimate in-round member `progress: true` zero-wake post during a proactive round STILL pushes to g1!
  s.emitEvent(roomSid, 'turn/start', { turn: 4 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-progress-ok' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nProgress check' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await s.rt.postToRoom(room, s.rt.botOf('b'), 'Proactive member step progress', {
    progress: true,
    quiet: true,
    route: { kind: 'visible' },
  })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('Proactive member step progress')), {
    label: 'in-round member progress must still push during a clean proactive round',
  })
  s.rt.roomInbox.delete('r1')

  // Path C: Non-IM background task-report arriving on member after/during a proactive round must drop proactiveTurns!
  s.fake.sent.length = 0
  s.rt.botOf('a').tasks = [{
    id: 'desktop-bg-task',
    title: 'Desktop private build',
    roomId: 'r1',
    from: 'g_a',
    sessionId: 'bg-desktop-1',
    segments: [],
    status: 'completed',
    startedAt: Date.now(),
    updatedAt: Date.now(),
  }]
  s.emitEvent(roomSid, 'turn/start', { turn: 5 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-path-c' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nMorning standup' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  s.emitEvent('g_a', 'turn/start', { turn: 1 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'task-report', taskId: 'desktop-bg-task', roomId: 'r1' },
    content: [{ type: 'text', text: '[Background task report] Desktop secret task finished' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  s.emitEvent(roomSid, 'turn/start', { turn: 6 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'post', roomId: 'r1' },
    content: [{ type: 'text', text: 'Desktop secret task summary' }],
  })
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Desktop secret task output must stay off IM.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 6, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'Path C: non-IM background task-report must clear stale proactiveTurns and never leak to IM')

  // Path C (reverse order): non-IM task-report BEFORE a schedule joins an active round must taint proactiveTainted.
  const origRoomActive = s.rt.roomActive
  s.rt.roomActive = id => id === 'r1'
  s.emitEvent('g_a', 'turn/start', { turn: 2 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'task-report', taskId: 'desktop-bg-task', roomId: 'r1' },
    content: [{ type: 'text', text: '[Background task report] Desktop secret task 2' }],
  })
  s.emitEvent(roomSid, 'turn/start', { turn: 7 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-join-desktop-task' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nJoining active desktop task round' }],
  })
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Mixed desktop task + schedule reply must stay off IM.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 7, reason: { kind: 'completed' } })
  s.emitEvent('g_a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  s.rt.roomActive = origRoomActive
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'schedule joining an active desktop task-report round must not arm proactive push')

  // Path C (cross-IM task-report during pre-round proactive window, NO roomActive monkey-patch):
  // A DM-bound task-report OR a room-bound g2 task-report arriving during an active proactive turn
  // before group_relay opens a round must NOT hijack roomSid via claimOrigin and must cancel proactive push.
  s.rt.state.im.connections[s.conn.id].chats.g2 = { kind: 'group', title: 'Other Ops IM', target: { roomId: 'r1' }, at: 2 }
  await s.rt.save()
  s.rt.botOf('a').tasks.push(
    {
      id: 'dm-bg-task',
      title: 'DM private task',
      roomId: 'r1',
      from: 'g_a',
      sessionId: 'bg-dm-1',
      segments: [],
      status: 'completed',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      imOrigin: { connId: s.conn.id, chatKey: 'dm-u1', senderId: 'u1', binding: 'bot:a' },
    },
    {
      id: 'g2-bg-task',
      title: 'g2 group task',
      roomId: 'r1',
      from: 'g_a',
      sessionId: 'bg-g2-1',
      segments: [],
      status: 'completed',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      imOrigin: { connId: s.conn.id, chatKey: 'g2', senderId: 'u1', binding: 'room:r1' },
    },
  )

  // 1) DM-bound task-report during pre-round proactive window (roomActive === false, roomInbox empty):
  //    must NEVER claim roomSid for dm-u1 and must cancel proactive push to g1.
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 8 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-preround-dm' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nPre-round proactive vs DM task' }],
  })
  // Empty roomInbox to reproduce the exact pre-round window where hasActiveWebWork sees working === false.
  s.rt.roomInbox.delete('r1')
  s.emitEvent('g_a', 'turn/start', { turn: 3 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'task-report', taskId: 'dm-bg-task', roomId: 'r1' },
    content: [{ type: 'text', text: '[Background task report] DM task finished during pre-round proactive turn' }],
  })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'DM-bound task-report must never claim group roomSid origin')
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Proactive group line must not leak to dm-u1 or g1.' })
  s.emitEvent('g_a', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  s.emitEvent(roomSid, 'turn/end', { turn: 8, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'DM-bound task-report during pre-round proactive turn must not hijack or leak to dm-u1 or g1')

  // 2) Room-bound g2 task-report during pre-round proactive window (roomActive === false, roomInbox empty):
  //    proactiveTurns.has(roomSid) must run BEFORE claimOrigin and dropOrigin(roomSid).
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 11 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-preround-g2' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nPre-round proactive vs g2 task' }],
  })
  s.rt.roomInbox.delete('r1')
  s.emitEvent('g_a', 'turn/start', { turn: 5 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'task-report', taskId: 'g2-bg-task', roomId: 'r1' },
    content: [{ type: 'text', text: '[Background task report] g2 task finished during pre-round proactive turn' }],
  })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'room-bound g2 task-report must not hijack active proactive turn via claimOrigin')
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Proactive schedule reply must not leak to non-proactive g2 or g1.' })
  s.emitEvent('g_a', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  s.emitEvent(roomSid, 'turn/end', { turn: 11, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'room-bound g2 task-report during pre-round proactive turn must not leak to g2 or g1')

  // 3) Room-bound g2 IM card answer queued before a pre-round proactive turn starts, admitted during
  //    the pre-round proactive window (restoreCardRoomOrigin, NO roomActive monkey-patch):
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.rt.state.questions.g_a = {
    id: 'q-g2-preround-proactive',
    question: 'Approve g2 action?',
    options: [{ label: 'Yes' }, { label: 'No' }],
    imOrigin: { connId: s.conn.id, chatKey: 'g2', senderId: 'u1', binding: 'room:r1' },
  }
  await s.rt.save()
  await delay(25)
  await s.fake.handlers.onAction({ chat: { key: 'g2', kind: 'group', title: 'Other Ops IM' }, sender: { id: 'u1', name: 'Alice' }, data: 'q:q-g2-preround-proactive:0', messageId: 1 })
  const g2CardMsg = (await s.ctx.sessionController.resolveAgent('g_a')).agent.lastFollowup
  assert.match(String(g2CardMsg?.source?.rpcId ?? ''), /^im:/)
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 12 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-preround-card' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nPre-round proactive vs g2 card' }],
  })
  s.rt.roomInbox.delete('r1')
  s.emitEvent('g_a', 'turn/start', { turn: 6 })
  s.emitEvent('g_a', 'user/message', { source: g2CardMsg.source, content: g2CardMsg.content })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'g2 card answer during pre-round proactive turn must not hijack roomSid')
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Proactive schedule line after g2 card answer must stay off IM.' })
  s.emitEvent('g_a', 'turn/end', { turn: 6, reason: { kind: 'completed' } })
  s.emitEvent(roomSid, 'turn/end', { turn: 12, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'g2 card answer during pre-round proactive turn must not leak to g2 or g1')

  // 4) Even on a completely idle room, a DM-bound task-report (`binding: 'bot:a'`) must NEVER claim roomSid!
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent('g_a', 'turn/start', { turn: 7 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'task-report', taskId: 'dm-bg-task', roomId: 'r1' },
    content: [{ type: 'text', text: '[Background task report] DM task on idle room' }],
  })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'DM-bound task-report must never claim roomSid on idle room')
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Group line must not route to DM chat.' })
  s.emitEvent('g_a', 'turn/end', { turn: 7, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'DM-bound task-report on idle room must never forward group lines to dm-u1')

  // 5) Non-round proactive roomSid turn ending with error/abort clears stale proactiveTurns without leaving it armed.
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 13 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-aborted-no-round' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nAborted before group_relay' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 13, reason: { kind: 'error', error: { message: 'provider down' } } })
  await delay(30)
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Unrelated line after aborted proactive turn must not push.' })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'errored non-round proactive roomSid turn must clear stale proactiveTurns')
  s.rt.roomInbox.delete('r1')

  // Real group_relay proactive round: delivers during round, clears stale proactiveTurns on true idle, and next clean round still works!
  const roomAgent = (await s.ctx.sessionController.resolveAgent(roomSid)).agent
  const chiefAgent = (await s.ctx.sessionController.resolveAgent('g_a')).agent
  const writerAgent = (await s.ctx.sessionController.resolveAgent('g_b')).agent
  const relayTool = s.rt.teamTools.find(d => d.name === 'group_relay')
  chiefAgent.lastFollowup = undefined
  writerAgent.lastFollowup = undefined

  s.emitEvent(roomSid, 'turn/start', { turn: 9 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-real-round' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nReal round standup' }],
  })
  await relayTool.execute({}, { agent: { id: roomSid, inbox: roomAgent.inbox }, callId: 'relay-proactive-idle', signal: new AbortController().signal })
  s.emitEvent(roomSid, 'turn/end', { turn: 9, reason: { kind: 'yielded' } })

  await waitFor(() => chiefAgent.lastFollowup?.source?.role === 'room', { label: 'chief called in proactive round' })
  const cMsg = chiefAgent.lastFollowup
  s.emitEvent('g_a', 'turn/start', { turn: 4 })
  s.emitEvent('g_a', 'user/message', { source: cMsg.source, content: cMsg.content })
  s.emitEvent('g_a', 'assistant/message', { message: { content: [{ type: 'text', text: 'Standup green from Chief.' }] } })
  s.emitEvent('g_a', 'turn/end', { turn: 4, reason: { kind: 'completed' } })

  await waitFor(() => writerAgent.lastFollowup?.source?.role === 'room', { label: 'writer called in proactive round' })
  const wMsg = writerAgent.lastFollowup
  s.emitEvent('g_b', 'turn/start', { turn: 1 })
  s.emitEvent('g_b', 'user/message', { source: wMsg.source, content: wMsg.content })
  s.emitEvent('g_b', 'assistant/message', { message: { content: [{ type: 'text', text: 'Standup green from Writer.' }] } })
  s.emitEvent('g_b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await waitFor(() => s.fake.sent.some(m => m.chat.key === 'g1' && m.text.includes('Standup green from Writer.')), {
    label: 'clean proactive group_relay round pushes to g1',
  })
  await waitFor(() => !s.rt.roomActive('r1'), { label: 'proactive round finishes' })
  await delay(40)

  // After settling to true idle, stale proactiveTurns is cleared so an unattached logRoom never leaks.
  s.fake.sent.length = 0
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Post-idle internal note must not push proactively.' })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'true room idle must clear stale proactiveTurns')

  // A subsequent clean proactive event turn still delivers normally!
  s.emitEvent(roomSid, 'turn/start', { turn: 10 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: SOURCE_KIND, role: 'event', eventId: 'ev-clean-after-idle' },
    content: [{ type: 'text', text: '[External Event] Release tagged' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 10, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Release tagged cleanly.' })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('Release tagged cleanly.')), {
    label: 'subsequent clean proactive turn delivers normally',
  })
})

test('P1-05 R2: pre-round Web turn and pre-round tainted proactive turn block room-bound IM task-report and card hijack without wiping roomWebRounds', async (t) => {
  const s = await start(t)
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'g1', schedules: true, events: true })
  s.rt.state.im.connections[s.conn.id].chats.g2 = { kind: 'group', title: 'Other Ops IM', target: { roomId: 'r1' }, at: 2 }
  await s.rt.save()

  const room = s.rt.roomOf('r1')
  const roomSid = s.rt.sessionOfRoom(room)
  s.rt.botOf('a').tasks = [{
    id: 'g2-r2-task',
    title: 'g2 group background task',
    roomId: 'r1',
    from: 'g_a',
    sessionId: 'bg-g2-r2',
    segments: [],
    status: 'completed',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    imOrigin: { connId: s.conn.id, chatKey: 'g2', senderId: 'u1', binding: 'room:r1' },
  }]

  // 1) Pre-round Web turn (`nonImTurn.has(roomSid)`, empty `roomInbox`, `roomActive === false`):
  //    room-bound g2 `task-report` must NOT hijack roomSid and must NOT delete `roomWebRounds`.
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 1 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Private desktop pre-round prompt' }],
  })
  s.rt.roomInbox.delete('r1')
  s.emitEvent('g_a', 'turn/start', { turn: 1 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'task-report', taskId: 'g2-r2-task', roomId: 'r1' },
    content: [{ type: 'text', text: '[Background task report] g2 task during pre-round Web turn' }],
  })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'g2 task-report must not hijack pre-round Web turn')
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Desktop pre-round line must not leak to g2.' })
  s.emitEvent('g_a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  // Keep member g_b working as roomSid finishes its relay turn; verify roomWebRounds was NOT wiped.
  s.emitEvent('g_b', 'turn/start', { turn: 1 })
  s.emitEvent(roomSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(25)
  s.emitEvent('g_a', 'turn/start', { turn: 2 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'task-report', taskId: 'g2-r2-task', roomId: 'r1' },
    content: [{ type: 'text', text: '[Background task report] second g2 report while g_b still runs Web work' }],
  })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'roomWebRounds must remain intact so g2 still cannot claim while Web member g_b runs')
  s.emitEvent('g_a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  s.emitEvent('g_b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'pre-round Web turn must never leak to g2 or g1')

  // 2a) Pre-round Web turn (`nonImTurn.has(roomSid)`, `roomWebRounds` set, empty `roomInbox`):
  //     clicking g2's card AFTER the Web pre-round starts is rejected at the `canAnswerCard` front door.
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.rt.state.questions.g_a = {
    id: 'q-g2-r2-web-gate',
    question: 'Approve g2 during Web pre-round gate?',
    options: [{ label: 'Yes' }, { label: 'No' }],
    imOrigin: { connId: s.conn.id, chatKey: 'g2', senderId: 'u1', binding: 'room:r1' },
  }
  await s.rt.save()
  await delay(25)
  const webGateAgent = (await s.ctx.sessionController.resolveAgent('g_a')).agent
  webGateAgent.lastFollowup = undefined
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 2 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Private desktop pre-round before card click' }],
  })
  s.rt.roomInbox.delete('r1')
  await s.fake.handlers.onAction({ chat: { key: 'g2', kind: 'group', title: 'Other Ops IM' }, sender: { id: 'u1', name: 'Alice' }, data: 'q:q-g2-r2-web-gate:0', messageId: 1 })
  assert.equal(webGateAgent.lastFollowup, undefined, 'g2 card click during active pre-round Web turn must be rejected at canAnswerCard gate')
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'rejected g2 card click must not hijack pre-round Web turn')
  s.emitEvent(roomSid, 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  // 2b) Pre-round Web turn where g2's card answer was queued BEFORE the Web pre-round started,
  //     then admitted into `g_a` during the Web pre-round (`restoreCardRoomOrigin`, empty `roomInbox`):
  //     must NOT hijack roomSid and must NOT wipe `roomWebRounds`.
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.rt.state.questions.g_a = {
    id: 'q-g2-r2-web',
    question: 'Approve g2 during Web pre-round?',
    options: [{ label: 'Yes' }, { label: 'No' }],
    imOrigin: { connId: s.conn.id, chatKey: 'g2', senderId: 'u1', binding: 'room:r1' },
  }
  await s.rt.save()
  await delay(25)
  webGateAgent.lastFollowup = undefined
  await s.fake.handlers.onAction({ chat: { key: 'g2', kind: 'group', title: 'Other Ops IM' }, sender: { id: 'u1', name: 'Alice' }, data: 'q:q-g2-r2-web:0', messageId: 1 })
  const webCardMsg = webGateAgent.lastFollowup
  assert.match(String(webCardMsg?.source?.rpcId ?? ''), /^im:/)
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 20 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Private desktop pre-round before card admission' }],
  })
  s.rt.roomInbox.delete('r1')
  s.emitEvent('g_a', 'turn/start', { turn: 3 })
  s.emitEvent('g_a', 'user/message', { source: webCardMsg.source, content: webCardMsg.content })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'g2 card answer must not hijack pre-round Web turn')
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Desktop line after g2 card answer must stay off IM.' })
  s.emitEvent('g_a', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  s.emitEvent('g_b', 'turn/start', { turn: 2 })
  s.emitEvent(roomSid, 'turn/end', { turn: 20, reason: { kind: 'completed' } })
  await delay(25)
  s.emitEvent('g_a', 'turn/start', { turn: 4 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'task-report', taskId: 'g2-r2-task', roomId: 'r1' },
    content: [{ type: 'text', text: '[Background task report] follow-up g2 report after card during Web work' }],
  })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'card answer during pre-round Web turn must not wipe roomWebRounds')
  s.emitEvent('g_a', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  s.emitEvent('g_b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'g2 card answer during pre-round Web turn must never leak to g2 or g1')

  // 3) Pre-round tainted proactive turn (`taintRoomImOrigin` clears `proactiveTurns`, sets `proactiveTainted` + `mixed` + `roomWebRounds`, empty `roomInbox`):
  //    room-bound g2 `task-report` must NOT hijack roomSid (either mid-turn or after roomSid ends while g_b runs).
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 3 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r2-tainted-task' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nPre-round proactive tainted before task-report' }],
  })
  s.rt.roomInbox.delete('r1')
  s.rt.taintRoomImOrigin('r1', undefined)
  s.emitEvent('g_a', 'turn/start', { turn: 5 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'task-report', taskId: 'g2-r2-task', roomId: 'r1' },
    content: [{ type: 'text', text: '[Background task report] g2 task during tainted pre-round proactive turn' }],
  })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'g2 task-report must not hijack tainted pre-round proactive turn')
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Tainted proactive pre-round line must not leak to g2 or g1.' })
  s.emitEvent('g_a', 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  s.emitEvent('g_b', 'turn/start', { turn: 3 })
  s.emitEvent(roomSid, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await delay(25)
  s.emitEvent('g_a', 'turn/start', { turn: 6 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'task-report', taskId: 'g2-r2-task', roomId: 'r1' },
    content: [{ type: 'text', text: '[Background task report] g2 task after roomSid turn/end while tainted proactive member runs' }],
  })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'tainted proactive turn must remain blocked while g_b runs')
  s.emitEvent('g_a', 'turn/end', { turn: 6, reason: { kind: 'completed' } })
  s.emitEvent('g_b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'tainted pre-round proactive turn must never leak to g2 or g1')

  // 4a) Pre-round tainted proactive turn (`taintRoomImOrigin` already ran):
  //     clicking g2's card AFTER taint is rejected at the `canAnswerCard` gate (no followup queued, no hijack).
  const gaAgent = (await s.ctx.sessionController.resolveAgent('g_a')).agent
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.rt.state.questions.g_a = {
    id: 'q-g2-r2-tainted-gate',
    question: 'Approve g2 after proactive taint?',
    options: [{ label: 'Yes' }, { label: 'No' }],
    imOrigin: { connId: s.conn.id, chatKey: 'g2', senderId: 'u1', binding: 'room:r1' },
  }
  await s.rt.save()
  await delay(25)
  gaAgent.lastFollowup = undefined
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 4 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r2-tainted-gate' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nPre-round proactive tainted before card click' }],
  })
  s.rt.roomInbox.delete('r1')
  s.rt.taintRoomImOrigin('r1', undefined)
  await s.fake.handlers.onAction({ chat: { key: 'g2', kind: 'group', title: 'Other Ops IM' }, sender: { id: 'u1', name: 'Alice' }, data: 'q:q-g2-r2-tainted-gate:0', messageId: 2 })
  assert.equal(gaAgent.lastFollowup, undefined, 'card click after proactive taint must be rejected at canAnswerCard gate')
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'rejected card click must not claim roomSid')
  s.fake.sent.length = 0
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Tainted proactive line after rejected g2 card must stay off IM.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'rejected g2 card click during tainted proactive turn must never leak room lines')

  // 4b) Pre-round proactive turn where g2's card answer is queued BEFORE `taintRoomImOrigin`, then
  //     tainted before `g_a` admits the card answer (`restoreCardRoomOrigin`, empty `roomInbox`):
  //     must NOT hijack roomSid and must NOT wipe `roomWebRounds`.
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.rt.state.questions.g_a = {
    id: 'q-g2-r2-tainted-proactive',
    question: 'Approve g2 during tainted proactive pre-round?',
    options: [{ label: 'Yes' }, { label: 'No' }],
    imOrigin: { connId: s.conn.id, chatKey: 'g2', senderId: 'u1', binding: 'room:r1' },
  }
  await s.rt.save()
  await delay(25)
  gaAgent.lastFollowup = undefined
  await s.fake.handlers.onAction({ chat: { key: 'g2', kind: 'group', title: 'Other Ops IM' }, sender: { id: 'u1', name: 'Alice' }, data: 'q:q-g2-r2-tainted-proactive:0', messageId: 3 })
  const taintedCardMsg = gaAgent.lastFollowup
  assert.match(String(taintedCardMsg?.source?.rpcId ?? ''), /^im:/)
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 5 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r2-tainted-card' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nPre-round proactive tainted before card admission' }],
  })
  s.rt.roomInbox.delete('r1')
  // Taint the proactive turn AFTER the card was queued and BEFORE `g_a` admits it via `restoreCardRoomOrigin`.
  s.rt.taintRoomImOrigin('r1', undefined)
  s.emitEvent('g_a', 'turn/start', { turn: 7 })
  s.emitEvent('g_a', 'user/message', { source: taintedCardMsg.source, content: taintedCardMsg.content })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'g2 card answer must not hijack tainted pre-round proactive turn')
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Tainted proactive line after g2 card must stay off IM.' })
  s.emitEvent('g_a', 'turn/end', { turn: 7, reason: { kind: 'completed' } })
  s.emitEvent('g_b', 'turn/start', { turn: 4 })
  s.emitEvent(roomSid, 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  await delay(25)
  s.emitEvent('g_a', 'turn/start', { turn: 8 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'task-report', taskId: 'g2-r2-task', roomId: 'r1' },
    content: [{ type: 'text', text: '[Background task report] follow-up g2 report while g_b runs' }],
  })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'card answer during tainted proactive turn must not wipe roomWebRounds')
  s.emitEvent('g_a', 'turn/end', { turn: 8, reason: { kind: 'completed' } })
  s.emitEvent('g_b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'g2 card answer during tainted pre-round proactive turn must never leak to g2 or g1')

  // After room settles to true idle, a subsequent clean proactive event turn still delivers to g1!
  s.rt.clearImOrigin(roomSid)
  s.emitEvent(roomSid, 'turn/start', { turn: 6 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: SOURCE_KIND, role: 'event', eventId: 'ev-r2-clean-recovery' },
    content: [{ type: 'text', text: '[External Event] All clear' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 6, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'All clear proactive update.' })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('All clear proactive update.')), {
    label: 'clean proactive turn after idle recovery delivers to g1',
  })
})

test('P1-05 R3: IM message joining active proactive or Desktop/Web group round drops origin instead of hijacking via claimOrigin, then recovers on idle', async (t) => {
  const s = await start(t)
  // Keep proactive opt-in DISABLED on g1 so a proactive round must never leak to g1 even if g1 messages mid-round!
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'g1', schedules: false, events: false })
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'dm-u1', schedules: false, events: false })

  const room = s.rt.roomOf('r1')
  const roomSid = s.rt.sessionOfRoom(room)
  const gmG1 = async (text) => {
    await s.fake.handlers.onMessage({
      chat: { key: 'g1', kind: 'group', title: 'Ops IM' },
      sender: { id: 'u1', name: 'Alice' },
      text,
      mentioned: true,
    })
    return s.prompts.at(-1).requestId
  }

  // 1a) Active proactive schedule round + IM message from opt-out g1 via `classifyRoomUserSource` (`drainRoomInbox` path):
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 1 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r3-classify' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nPrivate scheduled audit' }],
  })
  s.emitEvent('g_b', 'turn/start', { turn: 1 })
  s.emitEvent(roomSid, 'turn/end', { turn: 1, reason: { kind: 'yielded' } })
  const req1a = await gmG1('ping during proactive round via drain')
  const classified1a = s.rt.classifyRoomUserSource(roomSid, { kind: 'user', rpcId: req1a })
  assert.equal(classified1a.ignored, false)
  assert.equal(classified1a.origin, undefined, 'IM message joining active proactive round via classifyRoomUserSource must not claim origin')
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'roomSid IM origin must stay undefined after collision with proactive round')
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Proactive audit secret must not leak to opt-out g1.' })
  s.emitEvent('g_b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'in-flight proactive replies must not leak to g1 after mid-round IM join (classifyRoomUserSource)')

  // 1b) Active proactive schedule round + IM message from opt-out g1 via `turn/start` + `user/message`:
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 2 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r3-event' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nPrivate scheduled audit 2' }],
  })
  s.emitEvent('g_b', 'turn/start', { turn: 2 })
  s.emitEvent(roomSid, 'turn/end', { turn: 2, reason: { kind: 'yielded' } })
  const req1b = await gmG1('ping during proactive round via turn/start')
  s.emitEvent(roomSid, 'turn/start', { turn: 3 })
  s.emitEvent(roomSid, 'user/message', { source: { kind: 'user', rpcId: req1b }, content: [{ type: 'text', text: 'ping during proactive round via turn/start' }] })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'IM message joining active proactive round via turn/start must drop origin instead of claiming g1')
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Proactive audit 2 secret must stay off g1.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  s.emitEvent('g_b', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'in-flight proactive replies must not leak to g1 after mid-round IM join (turn/start)')

  // 2) Active Desktop/Web group round (`roomWebRounds` set, `mixed` unset) + IM message from g1:
  //    both `classifyRoomUserSource` and `turn/start` + `user/message` must drop origin and block leaks.
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 4 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Private Desktop payroll discussion' }],
  })
  s.emitEvent('g_b', 'turn/start', { turn: 3 })
  s.emitEvent(roomSid, 'turn/end', { turn: 4, reason: { kind: 'yielded' } })
  const req2a = await gmG1('g1 joins active Desktop round via drain')
  const classified2a = s.rt.classifyRoomUserSource(roomSid, { kind: 'user', rpcId: req2a })
  assert.equal(classified2a.origin, undefined, 'IM message joining active Desktop round via drain must not hijack origins')
  assert.equal(s.rt.captureImOrigin(roomSid), undefined)
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Desktop payroll answer must stay off g1.' })
  const req2b = await gmG1('g1 joins active Desktop round via turn/start')
  s.emitEvent(roomSid, 'turn/start', { turn: 5 })
  s.emitEvent(roomSid, 'user/message', { source: { kind: 'user', rpcId: req2b }, content: [{ type: 'text', text: 'g1 joins active Desktop round via turn/start' }] })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'IM message joining active Desktop round via turn/start must not hijack origins')
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Second Desktop payroll line must stay off g1.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  s.emitEvent('g_b', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'in-flight Desktop replies must never leak to g1')

  // 3) Active external Desktop `post_to_group` round (`openingPost: true`) + IM message from g1:
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 6 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'post', roomId: 'r1', openingPost: true },
    content: [{ type: 'text', text: 'Desktop bot opening post' }],
  })
  s.emitEvent('g_b', 'turn/start', { turn: 4 })
  s.emitEvent(roomSid, 'turn/end', { turn: 6, reason: { kind: 'yielded' } })
  const req3 = await gmG1('g1 joins active external post_to_group round')
  s.emitEvent(roomSid, 'turn/start', { turn: 7 })
  s.emitEvent(roomSid, 'user/message', { source: { kind: 'user', rpcId: req3 }, content: [{ type: 'text', text: 'g1 joins active external post_to_group round' }] })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'IM message joining external Desktop post_to_group round must not hijack origins')
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'External Desktop post reply must stay off g1.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 7, reason: { kind: 'completed' } })
  s.emitEvent('g_b', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'external Desktop post_to_group replies must never leak to g1')

  // 4) Once the room is truly idle (even right after a finished Desktop round before clearImOrigin),
  //    a fresh IM message from g1 cleanly resets roomWebRounds/mixed and delivers normally!
  s.rt.roomInbox.delete('r1')
  s.emitEvent(roomSid, 'turn/start', { turn: 8 })
  s.emitEvent(roomSid, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Finished Desktop round' }] })
  s.rt.roomInbox.delete('r1')
  s.emitEvent(roomSid, 'turn/end', { turn: 8, reason: { kind: 'completed' } })
  const req4 = await gmG1('fresh g1 question after idle')
  s.emitEvent(roomSid, 'turn/start', { turn: 9 })
  s.emitEvent(roomSid, 'user/message', { source: { kind: 'user', rpcId: req4 }, content: [{ type: 'text', text: 'fresh g1 question after idle' }] })
  assert.equal(s.rt.captureImOrigin(roomSid)?.chatKey, 'g1', 'fresh g1 message on truly idle room must cleanly claim origin')
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Clean g1 reply after idle.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 9, reason: { kind: 'completed' } })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('Clean g1 reply after idle.')), {
    label: 'subsequent clean g1 message on idle room delivers normally',
  })
})

test('P1-05 R5 (P1-1): proactive trigger joining active/recovered Web or non-IM room work drops origin instead of arming proactiveTurns', async (t) => {
  const s = await start(t)
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'g1', schedules: true, events: true })

  const room = s.rt.roomOf('r1')
  const roomSid = s.rt.sessionOfRoom(room)

  // 1) In-memory `roomWebRounds` + live Web member: schedule firing while Web member g_b runs must NOT arm proactiveTurns!
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 1 })
  s.emitEvent(roomSid, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Private Web round' }] })
  s.emitEvent('g_b', 'turn/start', { turn: 1 })
  s.emitEvent(roomSid, 'turn/end', { turn: 1, reason: { kind: 'yielded' } })
  // Schedule trigger arrives while Web member g_b is still active (`roomWebRounds` is set).
  s.emitEvent(roomSid, 'turn/start', { turn: 2 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r5-web-active' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nMid-web schedule check' }],
  })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Private Web member line must not push proactively to g1.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  s.emitEvent('g_b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'schedule arriving over active roomWebRounds must taint instead of arming proactiveTurns')

  // 2) Post-restart recovered non-IM `coordDb` room_work (`roomWebRounds` empty!):
  //    event/schedule trigger firing over recovered Web work must NOT arm proactiveTurns!
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.rt.coordDb.createWork({
    workId: 'r5-recovered-web-work',
    botId: 'b',
    roomId: 'r1',
    kind: 'room_work',
    logicalAddress: 'room-work:r1:r5-recovered-web-work',
    status: 'running',
    title: 'Recovered Desktop group task',
    originKind: 'group',
    sessionId: 'g_b',
    meta: { kind: 'room_work', roomId: 'r1' },
  })
  s.emitEvent(roomSid, 'turn/start', { turn: 3 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: SOURCE_KIND, role: 'event', eventId: 'ev-r5-recovered-web' },
    content: [{ type: 'text', text: '[External Event] CI alert during recovered Web work' }],
  })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Recovered Desktop work output must never push proactively.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'proactive trigger over recovered non-IM coordDb work must drop instead of arming proactiveTurns')
  s.rt.coordDb.stopWork('r5-recovered-web-work')

  // 3) Queued Web `late` post in `roomInbox` (`roomHasLiveWork === true`):
  //    proactive schedule firing while a Web Bot post is queued must NOT arm proactiveTurns!
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.set('r1', [{ botId: 'b', name: 'Writer', text: 'Private Web late output', late: true }])
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 4 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r5-queued-late' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nSchedule while Web late post queued' }],
  })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Queued Web late reply must not leak to g1.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'proactive trigger over queued Bot post must drop instead of arming proactiveTurns')

  // 4) Once all prior work is gone and the room is truly idle, a clean proactive schedule delivers to g1!
  s.rt.roomInbox.delete('r1')
  s.emitEvent(roomSid, 'turn/start', { turn: 5 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r5-clean-idle' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nClean idle standup' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Clean idle standup delivered.' })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('Clean idle standup delivered.')), {
    label: 'clean proactive schedule on truly idle room still delivers to g1',
  })
})

test('P1-05 R7: back-to-back proactive triggers queued in roomAgent.inbox.nextTurn both deliver cleanly (ignoreIncomingTurn)', async (t) => {
  const s = await start(t)
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'g1', schedules: true, events: true })
  const room = s.rt.roomOf('r1')
  const roomSid = s.rt.sessionOfRoom(room)
  const roomAgent = (await s.ctx.sessionController.resolveAgent(roomSid)).agent

  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  roomAgent.inbox.nextTurn.length = 0
  s.fake.sent.length = 0

  // Second proactive trigger is ALREADY queued in `roomAgent.inbox.nextTurn` when the first
  // proactive trigger begins on an idle room. `rt.roomHasLiveWork` must NOT misclassify that
  // queued incoming trigger as prior live work!
  roomAgent.inbox.nextTurn.push({
    id: 'r7-proactive-2',
    role: 'user',
    source: { kind: 'schedule', id: 'sch-r7-2' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nSecond back-to-back standup' }],
  })
  assert.equal(s.rt.roomHasLiveWork('r1'), false, 'queued nextTurn message on idle room must not count as prior live work')

  s.emitEvent(roomSid, 'turn/start', { turn: 1 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r7-1' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nFirst back-to-back standup' }],
  })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'First back-to-back standup delivered.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('First back-to-back standup delivered.')), {
    label: 'first back-to-back proactive trigger delivers cleanly to g1',
  })

  // Now the second queued trigger pops from `nextTurn` and runs its turn!
  roomAgent.inbox.nextTurn.length = 0
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 2 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r7-2' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nSecond back-to-back standup' }],
  })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Second back-to-back standup delivered.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('Second back-to-back standup delivered.')), {
    label: 'second back-to-back proactive trigger delivers cleanly to g1',
  })
})

test('P1-05 R8: proactive trigger with pre-set proactiveTainted still taints active IM coordDb work & drops origin; pending IM ledger/inbox blocks proactive delivery while own eventSeq delivers cleanly', async (t) => {
  const s = await start(t)
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'g1', schedules: true, events: true })
  const room = s.rt.roomOf('r1')
  const roomSid = s.rt.sessionOfRoom(room)

  // 1) P1-1: `proactiveTainted` is ALREADY set on `roomSid`, `origins` is empty, and an active IM1 `coordDb`
  //    work + `room_report` exist for `r1`. A proactive schedule trigger arriving MUST still call
  //    `taintCoordForRoom(r1, undefined)` AND `dropOrigin(roomSid)` (marking the IM1 work/report `imOriginMixed: true`
  //    and setting `mixed` on `roomSid`)!
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  // Arm `proactiveTainted` first via a taint while no IM work is open yet:
  s.rt.taintRoomImOrigin('r1', undefined)
  s.rt.clearRoomWebRound('r1')
  s.rt.coordDb.createWork({
    workId: 'r8-im1-active-work',
    botId: 'a',
    roomId: 'r1',
    kind: 'room_work',
    logicalAddress: 'room-work:r1:r8-im1',
    status: 'running',
    title: 'Active IM1 room work',
    originKind: 'group',
    sessionId: 'g_a',
    imOrigin: { connId: s.conn.id, chatKey: 'g1', senderId: 'u1', binding: 'room:r1' },
    meta: { kind: 'room_work', roomId: 'r1', imOrigin: { connId: s.conn.id, chatKey: 'g1', senderId: 'u1', binding: 'room:r1' } },
  })
  s.rt.openRoomReportCall(room, {
    id: 'rep-r8-proactive-tainted',
    botId: 'a',
    name: 'Chief',
    status: 'tracking',
    fromSeq: room.seq + 1,
    imOrigin: { connId: s.conn.id, chatKey: 'g1', senderId: 'u1', binding: 'room:r1' },
  })
  // Keep member g_a live so turn/start(10) sees roomHasLiveWork === true (does NOT arm pendingReset)
  // and proactiveTainted stays set when the proactive schedule user/message runs!
  s.emitEvent('g_a', 'turn/start', { turn: 10 })
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 10 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r8-taint-im1' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nProactive schedule over pre-tainted room with active IM1 work' }],
  })
  assert.equal(s.rt.coordDb.getWork('r8-im1-active-work')?.apiMeta?.imOriginMixed, true, 'proactive trigger with pre-set proactiveTainted must still taint active IM1 coordDb work')
  assert.equal(s.rt.coordDb.getWork('room-report:rep-r8-proactive-tainted')?.apiMeta?.imOriginMixed, true, 'proactive trigger with pre-set proactiveTainted must still taint active IM1 room_report')
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Proactive line over IM1 work must never push to g1.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 10, reason: { kind: 'completed' } })
  s.emitEvent('g_a', 'turn/end', { turn: 10, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'proactive trigger colliding with IM1 work must not push to g1')
  s.rt.coordDb.stopWork('r8-im1-active-work')
  s.rt.dropRoomReport('rep-r8-proactive-tainted')
  s.rt.roomInbox.delete('r1')

  // 2) P1-2A: Queued IM user entry in `rt.roomInbox` (with different/no eventSeq) blocks proactive trigger!
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.set('r1', [{ text: 'Un-drained IM Chat A prompt', via: 'telegram', rpcId: 'im:telegram:r8-pending', eventSeq: 500, eventSession: roomSid }])
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 11 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r8-blocked-inbox' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nSchedule arriving over un-drained IM roomInbox entry' }],
  })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Blocked by un-drained roomInbox entry.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 11, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'un-drained IM roomInbox entry must block proactive delivery')
  s.rt.roomInbox.delete('r1')

  // 3) P1-2B: Pending IM ledger dispatch (`via: 'telegram'`, `rpcId: 'im:...'`) blocks proactive trigger!
  s.rt.clearImOrigin(roomSid)
  const pendingRec = s.rt.ledger.append(`group-${room.id}`, {
    seq: 902,
    who: 'User',
    via: 'telegram',
    rpcId: 'im:telegram:r8-ledger-pending',
    text: 'Pending IM ledger message',
    dispatch: 'pending',
    time: Date.now(),
  })
  await s.rt.ledger.written?.(`group-${room.id}`)
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 12 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: SOURCE_KIND, role: 'event', eventId: 'ev-r8-blocked-ledger' },
    content: [{ type: 'text', text: '[External Event] Event arriving over pending IM ledger dispatch' }],
  })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Blocked by pending IM ledger dispatch.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 12, reason: { kind: 'completed' } })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'pending IM ledger dispatch must block proactive delivery')
  s.rt.roomInbox.delete('r1')
  s.rt.ledger.append(`group-${room.id}`, { event: 'dispatched', seq: pendingRec?.seq ?? 902, all: true, time: Date.now() })
  await s.rt.ledger.written?.(`group-${room.id}`)

  // 4) Once room is clean and idle, a fresh proactive schedule/event (whose own `turns.js` inbox entry carries
  //    `eventSeq === event.seq`) is NOT self-blocked and delivers cleanly to g1!
  s.rt.clearImOrigin(roomSid)
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 13 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: SOURCE_KIND, role: 'event', eventId: 'ev-r8-clean-own-seq' },
    content: [{ type: 'text', text: '[External Event] Clean event with own eventSeq' }],
  })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'Clean own-eventSeq proactive event delivered.' })
  s.emitEvent(roomSid, 'turn/end', { turn: 13, reason: { kind: 'completed' } })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('Clean own-eventSeq proactive event delivered.')), {
    label: 'clean proactive event with own eventSeq in roomInbox delivers to g1',
  })
})

test('P1-05 R14: clean proactive and cold IM room-report rounds preserve member jobs, subagents, and delegations while failing closed on stale/Web returns and persisted member cards', async (t) => {
  const s = await start(t)
  await s.call('im-proactive-set', { connId: s.conn.id, chatKey: 'g1', schedules: true, events: true })
  const room = s.rt.roomOf('r1')
  const roomSid = s.rt.sessionOfRoom(room)

  // 1) Clean proactive group round: member launches job, one-shot subagent, and delegated ask_bot call.
  //    All three settle cleanly WITHOUT destroying proactive IM delivery; an unowned Web reply still taints!
  s.rt.clearImOrigin(roomSid)
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 40 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r14-member-work' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nRun proactive check with member tools' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 40, reason: { kind: 'completed' } })

  s.emitEvent('g_a', 'turn/start', { turn: 40 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1' },
    content: [{ type: 'text', text: 'Check repo via job, subagent, and ask_bot' }],
  })
  s.emitEvent('g_a', 'job/registered', { jobId: 'job-r14-proactive', owner: 'g_a' })
  s.emitEvent('g_a', 'subagent/catalog', { version: 3, childId: 'sub-r14-proactive', mode: 'one-shot', childCreatedAt: 1, label: 'Check' })
  s.rt.coordDb.createWork({
    workId: 'work-r14-proactive-ask',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:work-r14-proactive-ask',
    status: 'running',
    originKind: 'bot',
    meta: { proactiveOrigin: true },
  })
  s.rt.noteMemberDelegation('g_a', ['work-r14-proactive-ask', 'c_work-r14-proactive-ask'])
  // Same-turn job notice:
  s.emitEvent('g_a', 'user/message', {
    source: { kind: 'tool-jobs', progress: false },
    content: [{ type: 'text', text: 'background job job-r14-proactive completed' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 40, reason: { kind: 'completed' } })

  // Cross-turn one-shot subagent settlement + matching delegated reply:
  s.emitEvent('g_a', 'turn/start', { turn: 41 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: 'subagent-settled', senderSessionId: 'sub-r14-proactive' },
    content: [{ type: 'text', text: 'subagent completed cleanly' }],
  })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'reply', replyTo: 'work-r14-proactive-ask', coordCallId: 'c_work-r14-proactive-ask' },
    content: [{ type: 'text', text: 'delegated reply from teammate' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 41, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'R14 proactive summary after member job, subagent, and ask_bot.' })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('R14 proactive summary')), {
    label: 'clean proactive round survives member job, subagent, and delegated reply',
  })

  // Unowned stale Web reply during the proactive round MUST taint and drop subsequent proactive delivery:
  s.fake.sent.length = 0
  s.emitEvent('g_a', 'turn/start', { turn: 42 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'reply', replyTo: 'stale-web-work-r14' },
    content: [{ type: 'text', text: 'stale Web reply' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 42, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Must be suppressed after stale Web reply.' })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'unowned stale Web reply must taint proactive group delivery')

  // 2) Clean cold IM post_to_group(report_back: true) round: member job, subagent, and matching
  //    delegated reply preserve room-report:<id> (imOriginMixed !== true), while mixed/stale reply taints it!
  s.rt.clearImOrigin(roomSid)
  const dmOrigin = { connId: s.conn.id, chatKey: 'dm-u1', senderId: 'u1', binding: 'bot:a' }
  s.rt.openRoomReportCall(room, {
    id: 'rep-r14-clean',
    botId: 'a',
    name: 'Chief',
    status: 'tracking',
    fromSeq: room.seq + 1,
    imOrigin: dmOrigin,
  })
  s.emitEvent(roomSid, 'turn/start', { turn: 43 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'post', openingPost: true, reportId: 'rep-r14-clean', roomId: 'r1' },
    content: [{ type: 'text', text: '[Group post from Chief]\nInvestigate issue' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 43, reason: { kind: 'completed' } })

  s.emitEvent('g_a', 'turn/start', { turn: 43 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1' },
    content: [{ type: 'text', text: 'Run job and delegate for IM room-report' }],
  })
  assert.equal(s.rt.captureCleanRoomReportOrigin('g_a')?.binding, 'bot:a', 'member in clean IM room-report captures report origin')
  s.emitEvent('g_a', 'job/registered', { jobId: 'job-r14-report', owner: 'g_a' })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: 'tool-jobs', progress: false },
    content: [{ type: 'text', text: 'background job job-r14-report completed' }],
  })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'reply', replyTo: 'ask-r14-report', imOrigin: dmOrigin },
    content: [{ type: 'text', text: 'clean delegated reply with matching dmOrigin' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 43, reason: { kind: 'completed' } })
  assert.notEqual(s.rt.coordDb.getWork('room-report:rep-r14-clean')?.apiMeta?.imOriginMixed, true, 'clean member job and matching delegated reply must NOT taint IM room-report')

  // Stale Web reply (no origin / no provenance) MUST taint room-report:rep-r14-clean to imOriginMixed: true!
  s.emitEvent('g_a', 'turn/start', { turn: 44 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'reply', replyTo: 'stale-web-reply-on-report' },
    content: [{ type: 'text', text: 'stale Web reply during IM report' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 44, reason: { kind: 'completed' } })
  assert.equal(s.rt.coordDb.getWork('room-report:rep-r14-clean')?.apiMeta?.imOriginMixed, true, 'stale Web reply must taint active IM room-report')
  s.rt.dropRoomReport('rep-r14-clean')

  // 3) P2: When roomWebRounds is empty (e.g. post-restart), a persisted Web question card on a group
  //    member must block a fresh IM message from claiming roomSid!
  s.rt.clearImOrigin(roomSid)
  s.rt.clearRoomWebRound('r1')
  s.rt.state.questions.g_a = {
    id: 'q-r14-web-post-restart',
    question: 'Approve Web action?',
    options: [{ label: 'Yes' }, { label: 'No' }],
  }
  await s.fake.handlers.onMessage({
    chat: { key: 'g1', kind: 'group', title: 'Ops IM' },
    sender: { id: 'u1', name: 'Alice' },
    text: '@Chief ping while Web member card exists',
    mentioned: true,
  })
  const g1RpcId = s.prompts.at(-1)?.requestId
  assert.match(String(g1RpcId ?? ''), /^im:/)
  s.emitEvent(roomSid, 'turn/start', { turn: 45 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'user', rpcId: g1RpcId },
    content: [{ type: 'text', text: '@Chief ping while Web member card exists' }],
  })
  assert.equal(s.rt.captureImOrigin(roomSid), undefined, 'persisted Web member question card must block IM claimOrigin even when roomWebRounds is empty')
  delete s.rt.state.questions.g_a
  s.emitEvent(roomSid, 'turn/end', { turn: 45, reason: { kind: 'completed' } })
  s.rt.roomInbox.delete('r1')

  // 4) R16 P1 (Neon): Back-to-back same-kind proactive triggers preserve proactiveTurns.seq so
  //    in-flight member jobs/subagents/delegations from trigger #1 do NOT self-sabotage on settlement!
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 46 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r16-first' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nTrigger 1' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 46, reason: { kind: 'completed' } })
  s.emitEvent('g_a', 'turn/start', { turn: 46 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1' },
    content: [{ type: 'text', text: 'Work for trigger 1' }],
  })
  s.emitEvent('g_a', 'job/registered', { jobId: 'job-r16-t1', owner: 'g_a' })
  // Second same-kind schedule trigger arrives while g_a is still running:
  s.emitEvent(roomSid, 'turn/start', { turn: 47 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r16-second' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nTrigger 2' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 47, reason: { kind: 'completed' } })
  // Now trigger 1's member job settles: must preserve proactive delivery!
  s.emitEvent('g_a', 'user/message', {
    source: { kind: 'tool-jobs', progress: false },
    content: [{ type: 'text', text: 'background job job-r16-t1 completed' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 46, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'R16 back-to-back same-kind proactive summary.' })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('R16 back-to-back same-kind proactive summary.')), {
    label: 'back-to-back same-kind proactive triggers preserve proactiveTurns.seq for in-flight member jobs',
  })

  // 5) R16 P1 (Helium): cleanRoomReportOrigin returns undefined when a sibling non-IM room_work or
  //    roomWebRounds is active so groups.js:openRoomCall never stamps stale IM origin onto new works!
  s.rt.clearImOrigin(roomSid)
  s.rt.openRoomReportCall(room, {
    id: 'rep-r16-mixed-sibling',
    botId: 'a',
    name: 'Chief',
    status: 'tracking',
    fromSeq: room.seq + 1,
    imOrigin: dmOrigin,
  })
  assert.equal(s.rt.cleanRoomReportOrigin('r1')?.binding, 'bot:a')
  s.rt.coordDb.createWork({
    workId: 'r16-non-im-sibling',
    botId: 'b',
    roomId: 'r1',
    kind: 'room_work',
    logicalAddress: 'room-work:r1:r16-non-im',
    status: 'running',
    title: 'Sibling non-IM work',
    originKind: 'group',
    sessionId: 'g_b',
    meta: { kind: 'room_work', roomId: 'r1' },
  })
  assert.equal(s.rt.cleanRoomReportOrigin('r1'), undefined, 'cleanRoomReportOrigin must fail closed when a sibling non-IM room_work is active')
  s.rt.coordDb.stopWork('r16-non-im-sibling')
  s.rt.dropRoomReport('rep-r16-mixed-sibling')

  // 6) R17 P1 (Helium): Cross-room proactive `post_to_group(report_back: true)` taints the target
  //    report if Web/IM input enters the target room, failing closed on return to the proactive room!
  await delay(25)
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 48 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r17-cross-room' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nAsk another group via report_back' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 48, reason: { kind: 'completed' } })
  s.emitEvent('g_a', 'turn/start', { turn: 48 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1' },
    content: [{ type: 'text', text: 'Delegate to room r2' }],
  })
  const prov = s.rt.noteMemberDelegation('g_a', ['rep-r17-proactive-tainted', 'room-report:rep-r17-proactive-tainted', 'call:report:rep-r17-proactive-tainted'])
  assert.equal(prov?.kind, 'room-proactive')
  s.rt.openRoomReportCall(room, {
    id: 'rep-r17-proactive-tainted',
    botId: 'a',
    name: 'Chief',
    status: 'tracking',
    fromSeq: room.seq + 1,
    proactiveOrigin: true,
  })
  // Web input enters the report's room -> must taint the proactiveOrigin report even though imOrigin is undefined!
  s.rt.taintRoomImOrigin('r1', undefined)
  assert.equal(s.rt.coordDb.getWork('room-report:rep-r17-proactive-tainted')?.apiMeta?.imOriginMixed, true, 'Web input in target room must taint proactiveOrigin room_report')
  // Now re-arm clean proactive turn on r1 and deliver the tainted report return to g_a -> must suppress proactive push!
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.emitEvent(roomSid, 'turn/start', { turn: 49 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r17-cross-room-2' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nActive proactive turn' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 49, reason: { kind: 'completed' } })
  s.rt.noteMemberDelegation('g_a', ['rep-r17-proactive-tainted', 'room-report:rep-r17-proactive-tainted'])
  s.emitEvent('g_a', 'turn/start', { turn: 49 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'report', replyTo: 'rep-r17-proactive-tainted' },
    content: [{ type: 'text', text: 'Tainted cross-room report reply' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 49, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Must NOT push after tainted cross-room proactive report.' })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'tainted cross-room proactive report return must suppress proactive IM delivery')
  s.rt.dropRoomReport('rep-r17-proactive-tainted')

  // 7) R17 positive verification: clean cross-room proactive report opening + member turn must NOT self-taint!
  await delay(25)
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.rt.openRoomReportCall(room, {
    id: 'rep-r17-proactive-clean',
    botId: 'a',
    name: 'Chief',
    status: 'tracking',
    fromSeq: room.seq + 1,
    proactiveOrigin: true,
  })
  s.rt.taintRoomImOrigin('r1', undefined, { excludeReportId: 'rep-r17-proactive-clean', proactiveOrigin: true })
  s.emitEvent(roomSid, 'turn/start', { turn: 50 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: SOURCE_KIND, role: 'post', roomId: 'r1', openingPost: true, reportId: 'rep-r17-proactive-clean' },
    content: [{ type: 'text', text: 'Clean proactive opening post in target room' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 50, reason: { kind: 'completed' } })
  s.emitEvent('g_a', 'turn/start', { turn: 50 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1' },
    content: [{ type: 'text', text: 'Target room member answering clean proactive report' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 50, reason: { kind: 'completed' } })
  assert.equal(s.rt.coordDb.getWork('room-report:rep-r17-proactive-clean')?.apiMeta?.imOriginMixed, undefined, 'clean proactive room_report must NOT self-taint during target room member turn')
  assert.equal(s.rt.hasCleanProactiveRoomReport('r1'), true, 'hasCleanProactiveRoomReport must stay true for clean proactive room_report')

  // 8) R18 P1 (Neon): Target room member running a clean proactive room-report must keep
  //    'room-proactive-report' provenance across background jobs, nested delegations, part-switch
  //    handoff, and transient role:'retry' without self-tainting — while a stale job from another
  //    proactive report round fails closed!
  s.rt.coordDb.createWork({
    workId: 'call-r18-nested-ask',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:call-r18-nested-ask',
    status: 'running',
    originKind: 'bot',
    meta: { proactiveOrigin: true },
  })
  const nestedProv = s.rt.noteMemberDelegation('g_a', ['call-r18-nested-ask'])
  assert.equal(nestedProv?.kind, 'room-proactive-report')
  assert.equal(nestedProv?.reportKey, 'room-report:rep-r17-proactive-clean')
  s.emitEvent('g_a', 'turn/start', { turn: 500 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1' },
    content: [{ type: 'text', text: 'Target member launches a background job' }],
  })
  s.emitEvent('g_a', 'job/registered', { owner: 'g_a', jobId: 'job-r18-proactive-report' })
  s.emitEvent('g_a', 'turn/end', { turn: 500, reason: { kind: 'completed' } })
  s.emitEvent('g_a', 'turn/start', { turn: 501 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: 'tool-jobs' },
    content: [{ type: 'text', text: 'background job job-r18-proactive-report finished' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 501, reason: { kind: 'completed' } })
  // Transient auto-retry on the clean member turn must also preserve the proactive report!
  s.emitEvent('g_a', 'turn/start', { turn: 502 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'retry', retried: true },
    content: [{ type: 'text', text: 'Retry clean member turn' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 502, reason: { kind: 'completed' } })
  // Nested ask_bot reply returning to g_a must preserve the proactive report!
  s.emitEvent('g_a', 'turn/start', { turn: 503 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'reply', replyTo: 'call-r18-nested-ask' },
    content: [{ type: 'text', text: 'Nested peer reply' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 503, reason: { kind: 'completed' } })
  // Part-switch handoff during the clean proactive report must also preserve provenance!
  s.emitEvent('g_a', 'turn/start', { turn: 504 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'handoff', handoff: true, handoffFrom: 'g_a', roomId: 'r1' },
    content: [{ type: 'text', text: 'Part switch handoff during clean proactive report' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 504, reason: { kind: 'completed' } })
  const activeR18Work = s.rt.coordDb.getWork('room-report:rep-r17-proactive-clean')
  assert.notEqual(activeR18Work?.status, 'done', 'R18: report work must still be active during assertion')
  assert.equal(activeR18Work?.apiMeta?.imOriginMixed, undefined, 'R18: background job, retry, nested reply, and handoff during clean proactive room-report must NOT self-taint')
  assert.equal(s.rt.hasCleanProactiveRoomReport('r1'), true)

  // Settle the target room's clean report (just as deliverRoomReport does before returning to the caller room),
  // then deliver the settled clean report return to g_a during its active proactive turn -> must SUCCEED!
  s.rt.coordDb.settleWork({
    workId: 'room-report:rep-r17-proactive-clean',
    outcome: 'done',
    force: true,
    summary: 'Clean cross-room answer',
  })
  await delay(25)
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.emitEvent(roomSid, 'turn/start', { turn: 51 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r17-cross-room-clean' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nActive clean proactive turn' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 51, reason: { kind: 'completed' } })
  s.rt.noteMemberDelegation('g_a', ['rep-r17-proactive-clean', 'room-report:rep-r17-proactive-clean'])
  s.emitEvent('g_a', 'turn/start', { turn: 51 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'report', replyTo: 'rep-r17-proactive-clean' },
    content: [{ type: 'text', text: 'Clean cross-room report reply' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 51, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Must push after clean cross-room proactive report.' })
  await delay(40)
  assert.equal(s.fake.sent.length, 1, 'clean cross-room proactive report return must preserve proactive IM delivery')
  s.rt.dropRoomReport('rep-r17-proactive-clean')

  // 9) R18 cross-round guard: a stale delegation from rep-1 arriving during a DIFFERENT proactive
  //    report rep-2 must fail closed and taint rep-2 (reportKey mismatch)!
  await delay(25)
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.rt.openRoomReportCall(room, {
    id: 'rep-r18-round-1',
    botId: 'a',
    name: 'Chief',
    status: 'tracking',
    fromSeq: room.seq + 1,
    proactiveOrigin: true,
  })
  s.rt.taintRoomImOrigin('r1', undefined, { excludeReportId: 'rep-r18-round-1', proactiveOrigin: true })
  const staleProv = s.rt.noteMemberDelegation('g_a', ['call-r18-stale-from-round-1'])
  assert.equal(staleProv?.reportKey, 'room-report:rep-r18-round-1')
  s.rt.coordDb.settleWork({ workId: 'room-report:rep-r18-round-1', outcome: 'done', force: true, summary: 'R1 done' })
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.rt.openRoomReportCall(room, {
    id: 'rep-r18-round-2',
    botId: 'a',
    name: 'Chief',
    status: 'tracking',
    fromSeq: room.seq + 1,
    proactiveOrigin: true,
  })
  s.rt.taintRoomImOrigin('r1', undefined, { excludeReportId: 'rep-r18-round-2', proactiveOrigin: true })
  s.emitEvent('g_a', 'turn/start', { turn: 504 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'reply', replyTo: 'call-r18-stale-from-round-1' },
    content: [{ type: 'text', text: 'Stale reply from round 1 arriving during round 2' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 504, reason: { kind: 'completed' } })
  assert.equal(s.rt.coordDb.getWork('room-report:rep-r18-round-2')?.apiMeta?.imOriginMixed, true, 'R18: stale delegation from rep-1 arriving during rep-2 must fail closed and taint rep-2')
  s.rt.dropRoomReport('rep-r18-round-2')

  // 10) R21 P1 (Neon): proactive group `ask_bot` child work tainted by duplicate/merge
  //     (mergeWorkImOrigin) must fail closed on return and suppress proactive IM push!
  await delay(25)
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 505 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r21-ask-bot-taint' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nAsk helper bot' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 505, reason: { kind: 'completed' } })
  s.rt.coordDb.createWork({
    workId: 'work-r21-proactive-ask',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:work-r21-proactive-ask',
    status: 'running',
    originKind: 'bot',
    meta: { proactiveOrigin: true },
  })
  s.rt.noteMemberDelegation('g_a', ['work-r21-proactive-ask'])
  // Web/cross-channel caller deduplicates/merges into the proactive child work -> marks it mixed!
  s.rt.mergeWorkImOrigin('work-r21-proactive-ask', undefined)
  assert.equal(s.rt.coordDb.getWork('work-r21-proactive-ask')?.apiMeta?.imOriginMixed, true, 'R21: mergeWorkImOrigin on proactiveOrigin child work must persist imOriginMixed')
  s.emitEvent('g_a', 'turn/start', { turn: 505 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'reply', replyTo: 'work-r21-proactive-ask' },
    content: [{ type: 'text', text: 'Reply after Web merge into proactive ask_bot work' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 505, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'Must NOT push after tainted proactive ask_bot reply.' })
  await delay(40)
  assert.equal(s.fake.sent.length, 0, 'R21: tainted proactive ask_bot reply must suppress proactive IM delivery')
  s.rt.coordDb.stopWork('work-r21-proactive-ask')

  // 11) R22 P1 (Neon): Web user message arriving on callee Bot B's session while executing a
  //     proactiveOrigin child work must taint that child work in coordDb (even on shared fg session)!
  s.rt.coordDb.createWork({
    workId: 'work-r22-callee-web',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:work-r22-callee-web',
    status: 'running',
    originKind: 'bot',
    sessionId: 'b',
    meta: { proactiveOrigin: true },
  })
  s.emitEvent('b', 'turn/start', { turn: 506 })
  s.emitEvent('b', 'user/message', {
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Private Web input on Bot B while running proactive ask_bot work' }],
  })
  s.emitEvent('b', 'turn/end', { turn: 506, reason: { kind: 'completed' } })
  assert.equal(s.rt.coordDb.getWork('work-r22-callee-web')?.apiMeta?.imOriginMixed, true, 'R22: Web input on callee session must taint active proactiveOrigin child work in coordDb')
  s.rt.coordDb.stopWork('work-r22-callee-web')

  // 12) R27 P1 #3 (Neon): Group member part switch (`handoff: true, handoffFrom: 'g_a'`) during a
  //     resumed delegation `reply` turn in a clean proactive round falls back to `handoffSourceProvenance`
  //     and preserves proactive IM delivery to g1 without tainting the room!
  await delay(25)
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 507 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r27-part-switch' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nRun proactive check with part switch' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 507, reason: { kind: 'completed' } })
  const wProPartChild = s.rt.coordDb.createWork({
    workId: 'work-r27-pro-part-child',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:work-r27-pro-part-child',
    status: 'done',
    originKind: 'bot',
    meta: { proactiveOrigin: true },
  }).work
  const r27Prov = s.rt.noteMemberDelegation('g_a', [wProPartChild.workId])
  assert.equal(r27Prov?.kind, 'room-proactive', 'R27: noteMemberDelegation must capture room-proactive provenance')
  s.emitEvent('g_a', 'turn/start', { turn: 507 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'reply', replyTo: wProPartChild.workId },
    content: [{ type: 'text', text: 'Proactive child reply on part 1' }],
  })
  // Simulate mid-turn part switch: g_a moves to pastOwners, g_a_p2 resumes same reply with handoff: true!
  s.rt.groupOwners.delete('g_a')
  s.rt.pastOwners.set('g_a', { botId: 'a', roomId: 'r1' })
  s.rt.groupOwners.set('g_a_p2', { botId: 'a', roomId: 'r1' })
  s.emitEvent('g_a_p2', 'turn/start', { turn: 508 })
  s.emitEvent('g_a_p2', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'reply', replyTo: wProPartChild.workId, handoff: true, handoffFrom: 'g_a' },
    content: [{ type: 'text', text: 'Resumed proactive child reply on part 2' }],
  })
  assert.equal(s.rt.hasCleanProactiveRoomReport('r1'), true, 'R27: part switch during resumed proactive reply must preserve clean proactive room state')
  s.emitEvent('g_a_p2', 'turn/end', { turn: 508, reason: { kind: 'completed' } })
  s.emitEvent('g_a', 'turn/end', { turn: 507, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'R27 proactive summary after reply part switch.' })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('R27 proactive summary after reply part switch.')), {
    label: 'R27: proactive IM summary must still deliver after member part switch during delegation reply',
  })
  s.rt.groupOwners.delete('g_a_p2')
  s.rt.pastOwners.delete('g_a')
  s.rt.groupOwners.set('g_a', { botId: 'a', roomId: 'r1' })

  // 13) R34/R35 P2 (Neon):
  //     (a) `proactiveTriggerKind` isolates `event` delegation work from a `schedule` proactive handoff round.
  //     (b) Mid-turn part-switch handoff (`handoff: true, handoffFrom: 'g_a'`) on a batched proactive member
  //         return (`batchReturnRefGroups` length 2) recovers cleanly via `handoffSourceProvenance` + full
  //         `coordDb` verification and preserves proactive IM delivery to g1!
  await delay(25)
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  // (a) Open a clean `schedule` round (assert positive control BEFORE handoff!)
  s.emitEvent(roomSid, 'turn/start', { turn: 509 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r34-trigger-iso' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nSchedule round for triggerKind isolation' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 509, reason: { kind: 'completed' } })
  const schedProv = s.rt.noteMemberDelegation('g_a', [])
  assert.equal(schedProv?.kind, 'room-proactive', 'R34: schedule round must establish room-proactive provenance')
  assert.equal(schedProv?.triggerKind, 'schedule', 'R34: schedule round must record triggerKind=schedule')
  // Seed handoffSourceProvenance on `g_a` during the clean `schedule` round
  s.emitEvent('g_a', 'turn/start', { turn: 509 })
  s.emitEvent('g_a', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'room' },
    content: [{ type: 'text', text: 'Schedule round part 1' }],
  })
  s.emitEvent('g_a', 'turn/end', { turn: 509, reason: { kind: 'completed' } })
  assert.equal(s.rt.hasCleanProactiveRoomReport('r1'), true, 'R34: clean schedule round must remain untainted before handoff')
  // Roll over to `g_a_p2` and hand off an `event`-triggered child work -> MUST fail closed and suppress IM!
  const wEventChild = s.rt.coordDb.createWork({
    workId: 'work-r34-event-child',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:work-r34-event-child',
    status: 'done',
    originKind: 'bot',
    meta: { proactiveOrigin: true, proactiveTriggerKind: 'event' },
  }).work
  s.rt.groupOwners.delete('g_a')
  s.rt.pastOwners.set('g_a', { botId: 'a', roomId: 'r1' })
  s.rt.groupOwners.set('g_a_p2', { botId: 'a', roomId: 'r1' })
  s.emitEvent('g_a_p2', 'turn/start', { turn: 510 })
  s.emitEvent('g_a_p2', 'user/message', {
    source: { kind: SOURCE_KIND, role: 'reply', replyTo: wEventChild.workId, handoff: true, handoffFrom: 'g_a' },
    content: [{ type: 'text', text: 'Event child reply handed off during schedule round' }],
  })
  assert.equal(s.rt.hasCleanProactiveRoomReport('r1'), false, 'R34: event-triggered child handoff during schedule round must taint proactive room state')
  s.emitEvent('g_a_p2', 'turn/end', { turn: 510, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'R34 leaked event summary must be withheld.' })
  await delay(30)
  assert.equal(
    s.fake.sent.some(m => m.text.includes('R34 leaked event summary must be withheld.')),
    false,
    'R34: tainted schedule round must not deliver event-derived output to IM',
  )
  s.rt.groupOwners.delete('g_a_p2')
  s.rt.pastOwners.delete('g_a')
  s.rt.groupOwners.set('g_a', { botId: 'a', roomId: 'r1' })

  // (b) Mid-turn part-switch handoff on a batched (>=2) clean proactive member return recovers cleanly!
  await delay(25)
  s.rt.clearImOrigin(roomSid)
  s.rt.roomInbox.delete('r1')
  s.fake.sent.length = 0
  s.emitEvent(roomSid, 'turn/start', { turn: 511 })
  s.emitEvent(roomSid, 'user/message', {
    source: { kind: 'schedule', id: 'sch-r35-batch-handoff' },
    content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nRun proactive check with batched reply part switch' }],
  })
  s.emitEvent(roomSid, 'turn/end', { turn: 511, reason: { kind: 'completed' } })
  const wBatch1 = s.rt.coordDb.createWork({
    workId: 'work-r35-batch-1',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:work-r35-batch-1',
    status: 'done',
    originKind: 'bot',
    meta: { proactiveOrigin: true, proactiveTriggerKind: 'schedule' },
  }).work
  const wBatch2 = s.rt.coordDb.createWork({
    workId: 'work-r35-batch-2',
    botId: 'b',
    kind: 'task',
    logicalAddress: 'task:work-r35-batch-2',
    status: 'done',
    originKind: 'bot',
    meta: { proactiveOrigin: true, proactiveTriggerKind: 'schedule' },
  }).work
  const bProv1 = s.rt.noteMemberDelegation('g_a', [wBatch1.workId, 'c-r35-b1'])
  const bProv2 = s.rt.noteMemberDelegation('g_a', [wBatch2.workId, 'c-r35-b2'])
  assert.equal(bProv1?.triggerKind, 'schedule', 'R35: batch child 1 must capture schedule provenance')
  assert.equal(bProv2?.triggerKind, 'schedule', 'R35: batch child 2 must capture schedule provenance')
  s.emitEvent('g_a', 'turn/start', { turn: 511 })
  s.emitEvent('g_a', 'user/message', {
    source: {
      kind: SOURCE_KIND,
      role: 'reply',
      replyTo: wBatch2.workId,
      callId: 'c-r35-b2',
      batchReturnRefGroups: [['c-r35-b1', wBatch1.workId], ['c-r35-b2', wBatch2.workId]],
    },
    content: [{ type: 'text', text: 'Batched proactive replies on part 1' }],
  })
  assert.equal(s.rt.hasCleanProactiveRoomReport('r1'), true, 'R35: part 1 batched proactive replies must stay clean')
  // Mid-turn part switch: g_a moves to pastOwners, g_a_p2 resumes same batch with handoff: true
  s.rt.groupOwners.delete('g_a')
  s.rt.pastOwners.set('g_a', { botId: 'a', roomId: 'r1' })
  s.rt.groupOwners.set('g_a_p2', { botId: 'a', roomId: 'r1' })
  s.emitEvent('g_a_p2', 'turn/start', { turn: 512 })
  s.emitEvent('g_a_p2', 'user/message', {
    source: {
      kind: SOURCE_KIND,
      role: 'reply',
      replyTo: wBatch2.workId,
      callId: 'c-r35-b2',
      handoff: true,
      handoffFrom: 'g_a',
      batchReturnRefGroups: [['c-r35-b1', wBatch1.workId], ['c-r35-b2', wBatch2.workId]],
    },
    content: [{ type: 'text', text: 'Resumed batched proactive replies on part 2' }],
  })
  assert.equal(s.rt.hasCleanProactiveRoomReport('r1'), true, 'R35: part switch during resumed batched proactive reply must preserve clean proactive room state')
  s.emitEvent('g_a_p2', 'turn/end', { turn: 512, reason: { kind: 'completed' } })
  s.emitEvent('g_a', 'turn/end', { turn: 511, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'R35 batched proactive summary after part switch.' })
  await waitFor(() => s.fake.sent.find(m => m.chat.key === 'g1' && m.text.includes('R35 batched proactive summary after part switch.')), {
    label: 'R35: proactive IM summary must still deliver after member part switch during batched delegation reply',
  })
  s.rt.groupOwners.delete('g_a_p2')
  s.rt.pastOwners.delete('g_a')
  s.rt.groupOwners.set('g_a', { botId: 'a', roomId: 'r1' })
})
