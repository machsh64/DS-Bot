import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { createScope } from '@deepseek-ai/dsh-scope'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as toolJobs from '@deepseek-ai/dsh-tool-jobs'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { createRuntime } from '../index.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'
import { adapters } from '../src/host/im/platforms/index.js'

// #2033: a background job (`job/registered`) or subagent (`subagent/catalog`) started
// inside an IM turn can settle after that turn ended. Its completion notice then
// arrives in a later turn. The reply to that notice must still reach the exact IM
// chat the launch came from — and must fail closed (never leak) into non-IM turns,
// other chats' turns, mixed rounds, or re-paired/rebound chats. These tests copy the
// fake-adapter harness conventions of im.test.js, whose same-turn cases (#2071) must
// keep passing unchanged.

const fakeAdapter = ({ buttons = true, quote = false } = {}) => {
  const sent = []
  const sends = new EventEmitter()
  const edited = []
  const typed = []
  const fails = []
  const jobs = []
  let nextMessage = 0
  const adapter = {
    id: 'fake',
    quote,
    sent,
    edited,
    typed,
    handlers: null,
    waitForSend: match => new Promise(resolve => {
      const observe = job => {
        if (!match(job)) return
        sends.off('send', observe)
        resolve(job)
      }
      sends.on('send', observe)
    }),
    async check(fields) {
      if (fields.token === 'bad-token') throw new Error('platform refused the token')
      return { account: { id: 'bot1', name: '@fakebot' } }
    },
    connect(fields, env, handlers) {
      adapter.handlers = handlers
      adapter.env = env
      adapter.connects = (adapter.connects ?? 0) + 1
      handlers.onStatus({ state: 'ready', account: { id: 'bot1', name: '@fakebot' } })
      return {
        send: async (chat, body) => {
          const messageId = String(++nextMessage)
          sent.push({ chat, messageId, ...body })
          sends.emit('send', sent.at(-1))
          jobs.push(body)
          const next = fails.shift()
          if (next !== undefined) throw next
          return { messageId }
        },
        edit: async (chat, messageId, body) => { edited.push({ chat, messageId, ...body }) },
        typing: async (chat) => { typed.push(chat) },
        stop: () => { adapter.stopped = (adapter.stopped ?? 0) + 1 },
      }
    },
  }
  adapter.fails = fails
  adapter.jobs = jobs
  adapter.buttons = buttons
  return adapter
}

const TEAM = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'everyone', admin: 'a', named: true, log: [], seq: 0 } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function start({ platform = 'telegram', adapter, seed, home, services = {} } = {}) {
  if (home === undefined) {
    home = mkdtempSync(join(tmpdir(), 'dsb-im-late-'))
    seed ??= TEAM()
  }
  if (seed !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext({ services })
  const prompts = []
  const agents = new Map()
  const agentOf = id => {
    if (!agents.has(id)) agents.set(id, {
      id,
      session: { id, requestHeader: () => undefined },
      followup(message) { this.lastFollowup = message; this.followed = (this.followed ?? 0) + 1 },
      steer(message) { this.lastFollowup = message; this.followed = (this.followed ?? 0) + 1 },
      cancel() { this.cancelled = true },
      inbox: { nextStep: [], nextTurn: [], remove: () => false },
      async whenIdle() {},
    })
    return agents.get(id)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        // Record the admission on the receiving session the way a live DSH Session
        // exposes it, so the real confirmSessionFlushed can verify durability.
        const session = agentOf(request.sessionId).session
        if (session !== undefined && !Array.isArray(session.promptEvents)) {
          session.promptEvents = []
          session.snapshotEvents = () => [...session.promptEvents]
        }
        session?.promptEvents.push({ type: 'user/message', data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } } })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const imDurabilityGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : imDurabilityGet(name))
  const fake = adapter ?? fakeAdapter()
  const real = adapters[platform]
  adapters[platform] = fake
  const rt = createRuntime(ctx, { home })
  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }
  const close = async () => {
    adapters[platform] = real
    await ctx.dispose()
  }
  const stop = async () => {
    await close()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
  const flush = async () => { await delay(10) }
  // The host echoes an IM prompt as a user/message whose source carries the request it
  // came in on; the plugin takes the chat that request belongs to as the turn's origin.
  const imTurn = (sessionId = 'a') => {
    const requestId = prompts.at(-1)?.requestId
    emitEvent(sessionId, 'turn/start', { turn: prompts.length })
    emitEvent(sessionId, 'user/message', { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'from the chat' }] })
  }
  return { ctx, rt, home, fake, prompts, agents, agentOf, emitEvent, imTurn, close, stop, flush, platform }
}

const FIELDS = { telegram: { token: 'tok-1234' } }
const add = (s, fields = FIELDS[s.platform]) => s.rt.imEndpoint('im-add', { platform: s.platform, botId: 'a', fields })
const dm = (s, senderId, text, extra = {}) => s.fake.handlers.onMessage({
  chat: { key: `dm-${senderId}`, kind: 'direct', title: senderId }, sender: { id: senderId, name: `User ${senderId}` }, text, ...extra,
})
const gm = (s, senderId, text, { mentioned = true, chat = { key: 'g1', kind: 'group', title: 'Group One' }, ...extra } = {}) => s.fake.handlers.onMessage({
  chat, sender: { id: senderId, name: `User ${senderId}` }, text, mentioned, ...extra,
})

const pairedConn = async (s) => {
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  return { conn, one }
}

const reply = (s, text, sessionId = 'a') =>
  s.emitEvent(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text }] } })
const endTurn = (s, turn, sessionId = 'a') => s.emitEvent(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } })
const jobNotice = (jobId, text) => ({
  source: { kind: 'tool-jobs', form: 'notice', summary: `bash job ${jobId} finished` },
  content: [{ type: 'text', text: text ?? `background job ${jobId} (bash: sleep) finished [status: completed]. No new output.` }],
})
const childNotice = (childId, text = 'Background subagent review-1 finished.') => ({
  source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent review-1 finished.', senderSessionId: childId },
  content: [{ type: 'text', text }],
})
// A fresh turn that opens with a late settlement notice, answers it, and ends.
const noticeTurn = (s, notice, turn, { text = 'here is the result', sessionId = 'a' } = {}) => {
  s.emitEvent(sessionId, 'turn/start', { turn })
  s.emitEvent(sessionId, 'user/message', notice)
  reply(s, text, sessionId)
  endTurn(s, turn, sessionId)
}

// The core reproduction of #2033, with the real jobs pipeline: a background job
// started from an IM turn settles after that turn ended. The completion notice wakes
// a fresh turn, whose reply must still reach the chat that launched the job.
test('reply origin: #2033 a real background job settled after its IM turn ended still reaches the chat', async (t) => {
  const jobsCtx = new Context()
  const agents = new Map()
  jobsCtx.provide('agents', agents)
  t.after(() => jobsCtx.fiber.dispose())
  await jobsCtx.plugin(MemorySessionDataService)
  await jobsCtx.plugin(SessionProjectionRegistry)
  await jobsCtx.plugin(SystemPrompt)
  await jobsCtx.plugin(ToolRuntime)
  await jobsCtx.plugin(LocalJobRegistry)
  const s = await start({ services: { agents, jobs: jobsCtx.jobs } })
  t.after(s.stop)
  await pairedConn(s)
  const agent = s.agentOf('a')
  agents.set('a', agent)
  const scope = createScope(jobsCtx, agent)
  t.after(() => scope.dispose())
  agent.ctx = scope.ctx
  agent.session.readonlyView = () => agent.session
  agent.session.snapshotEvents = () => []
  await scope.ctx.plugin(toolJobs)
  agent.session.append = (type, data) => s.emitEvent('a', type, data)
  agent.inject = message => agent.inbox.nextStep.push(message)

  await dm(s, 'u1', 'Run a background calculation')
  s.imTurn('a')
  agent.status = 'running'
  const done = Promise.withResolvers()
  const jobId = jobsCtx.jobs.start({
    kind: 'bash', label: 'Calculate', owner: 'a',
    run: () => ({ done: done.promise, cancel: () => done.resolve({ status: 'killed' }) }),
  })
  assert.deepEqual(s.rt.runningJobs('a').map(job => job.id), [jobId])
  reply(s, 'Calculation started')
  endTurn(s, 1)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Calculation started']])

  // The job settles in a later, fresh turn the notice itself opens: the answer must
  // follow the carried IM launch origin back to the chat that asked.
  agent.status = 'idle'
  done.resolve({ status: 'completed', result: 'calculated total: 431' })
  await s.flush()
  const notice = agent.lastFollowup
  assert.equal(notice.source.kind, 'tool-jobs')
  const text = notice.content[0].text
  assert.match(text, /calculated total: 431/)
  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', notice)
  reply(s, 'The calculation finished: 431')
  endTurn(s, 2)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [
    ['dm-u1', 'Calculation started'],
    ['dm-u1', 'The calculation finished: 431'],
  ])

  // The one-shot launch record is consumed: a replayed duplicate notice for the same
  // job in another clean turn must fail closed instead of re-claiming the chat.
  s.emitEvent('a', 'turn/start', { turn: 3 })
  s.emitEvent('a', 'user/message', notice)
  reply(s, 'duplicate settlement')
  endTurn(s, 3)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [
    ['dm-u1', 'Calculation started'],
    ['dm-u1', 'The calculation finished: 431'],
  ])
})

// Synthetic late notices for single-use work: jobs (never reused, settle exactly
// once) and strictly one-shot subagents (cannot be resumed), under both the legacy
// catalog version 0 and the version 3 the harness actually emits.
for (const [kind, launch, notice] of [
  ['tool-jobs', ['job/registered', { jobId: 'bash-late1', owner: 'a' }], jobNotice('bash-late1')],
  ['subagent-settled', ['subagent/catalog', { version: 3, childId: 'sub-late1', mode: 'one-shot', childCreatedAt: 1, label: 'Review', name: 'review-1' }], childNotice('sub-late1')],
  ['subagent-settled', ['subagent/catalog', { version: 0, childId: 'sub-late2', mode: 'one-shot', childCreatedAt: 1, label: 'Review' }], childNotice('sub-late2')],
]) {
  test(`reply origin: #2033 a late ${kind} notice in a clean turn reaches the launching chat`, async (t) => {
    const s = await start()
    t.after(s.stop)
    await pairedConn(s)
    await dm(s, 'u1', 'Work in the background')
    s.imTurn('a')
    s.emitEvent('a', ...launch)
    reply(s, 'Started')
    endTurn(s, 1)
    await s.flush()
    assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Started']])

    noticeTurn(s, notice, 2)
    await s.flush()
    assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [
      ['dm-u1', 'Started'],
      ['dm-u1', 'here is the result'],
    ])
  })
}

// The catalog-version widening must keep PR #2071's same-turn ownership working for
// the version the harness actually emits (v3), not only the legacy v0 shape.
test('reply origin: a same-turn subagent notice under catalog version 3 keeps its chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'Delegate a review')
  s.imTurn('a')
  s.emitEvent('a', 'subagent/catalog', { version: 3, childId: 'sub-in-turn', mode: 'continuable', childCreatedAt: 1, label: 'Review', name: 'review-1' })
  s.emitEvent('a', 'user/message', childNotice('sub-in-turn'))
  reply(s, 'Review is in')
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Review is in']])
})

// A late notice joining the SAME chat's later live IM turn keeps that chat:
// the user asked again while the job was still running, and the notice settles mid-turn.
test('reply origin: #2033 a late notice joining the same chat\u2019s live IM turn is delivered', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'Run it in the background')
  s.imTurn('a')
  s.emitEvent('a', 'job/registered', { jobId: 'bash-live', owner: 'a' })
  reply(s, 'Started')
  endTurn(s, 1)
  await s.flush()

  await dm(s, 'u1', 'any news?')
  s.imTurn('a')
  s.emitEvent('a', 'user/message', jobNotice('bash-live'))
  reply(s, 'Yes — it finished')
  endTurn(s, 2)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [
    ['dm-u1', 'Started'],
    ['dm-u1', 'Yes — it finished'],
  ])
})

// A late notice arriving during a DIFFERENT chat's IM turn must fail closed:
// neither the notice answer nor the other chat's own reply may leave for either chat.
for (const order of ['notice first', 'claim first']) {
  test(`reply origin: #2033 a late notice in another chat\u2019s IM turn fails closed (${order})`, async (t) => {
    const s = await start()
    t.after(s.stop)
    const { one } = await pairedConn(s)
    one.paired.push({ id: 'u2', name: 'U2', at: 1 })
    await s.rt.save()

    await dm(s, 'u1', 'Start a private background job')
    s.imTurn('a')
    s.emitEvent('a', 'job/registered', { jobId: 'bash-private', owner: 'a' })
    reply(s, 'Started')
    endTurn(s, 1)
    await s.flush()

    await dm(s, 'u2', 'Hello')
    s.emitEvent('a', 'turn/start', { turn: 2 })
    const claim = () => s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId }, content: [{ type: 'text', text: 'Hello' }] })
    const notice = () => s.emitEvent('a', 'user/message', jobNotice('bash-private', 'background job bash-private finished [status: completed]. Output:\nU1 private total: 431'))
    if (order === 'notice first') {
      notice()
      claim()
    } else {
      claim()
      notice()
    }
    reply(s, 'U1 private total: 431')
    endTurn(s, 2)
    await s.flush()
    assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Started']],
      'no chat may receive a reply from the mixed turn')

    // Both turns are done; the next genuine IM turn still works normally.
    await dm(s, 'u2', 'Hello again')
    s.imTurn('a')
    reply(s, 'Hello, U2')
    await s.flush()
    assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [
      ['dm-u1', 'Started'],
      ['dm-u2', 'Hello, U2'],
    ])
  })
}

// Several jobs launched from the SAME chat can settle into one clean turn: every
// notice re-claims the same origin, so the combined answer is delivered.
test('reply origin: #2033 two late notices from the same chat in one turn are delivered', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)

  await dm(s, 'u1', 'two jobs please')
  s.imTurn('a')
  s.emitEvent('a', 'job/registered', { jobId: 'bash-alpha', owner: 'a' })
  s.emitEvent('a', 'job/registered', { jobId: 'bash-beta', owner: 'a' })
  reply(s, 'both started')
  endTurn(s, 1)
  await s.flush()

  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', jobNotice('bash-alpha'))
  s.emitEvent('a', 'user/message', jobNotice('bash-beta'))
  reply(s, 'both jobs finished')
  endTurn(s, 2)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [
    ['dm-u1', 'both started'],
    ['dm-u1', 'both jobs finished'],
  ])
})

// A job and a one-shot subagent launched in the same chat settling into one clean
// turn combine the same way.
test('reply origin: #2033 a late job notice and a late subagent notice from one chat share the turn', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)

  await dm(s, 'u1', 'job plus subagent')
  s.imTurn('a')
  s.emitEvent('a', 'job/registered', { jobId: 'bash-gamma', owner: 'a' })
  s.emitEvent('a', 'subagent/catalog', { version: 3, childId: 'sub-gamma', mode: 'one-shot', childCreatedAt: 1, label: 'Review', name: 'review-1' })
  reply(s, 'started')
  endTurn(s, 1)
  await s.flush()

  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', jobNotice('bash-gamma'))
  s.emitEvent('a', 'user/message', childNotice('sub-gamma'))
  reply(s, 'everything finished')
  endTurn(s, 2)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [
    ['dm-u1', 'started'],
    ['dm-u1', 'everything finished'],
  ])
})

// Two jobs launched from different IM chats settling into the same clean turn mix
// their audiences: the second notice contaminates the turn the first one claimed.
test('reply origin: #2033 two late notices from different IM chats in one turn fail closed', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.paired.push({ id: 'u2', name: 'U2', at: 1 })
  await s.rt.save()

  await dm(s, 'u1', 'job one')
  s.imTurn('a')
  s.emitEvent('a', 'job/registered', { jobId: 'bash-one', owner: 'a' })
  reply(s, 'one started')
  endTurn(s, 1)
  await dm(s, 'u2', 'job two')
  s.imTurn('a')
  s.emitEvent('a', 'job/registered', { jobId: 'bash-two', owner: 'a' })
  reply(s, 'two started')
  endTurn(s, 2)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [
    ['dm-u1', 'one started'],
    ['dm-u2', 'two started'],
  ])

  s.emitEvent('a', 'turn/start', { turn: 3 })
  s.emitEvent('a', 'user/message', jobNotice('bash-one'))
  s.emitEvent('a', 'user/message', jobNotice('bash-two'))
  reply(s, 'both jobs finished')
  endTurn(s, 3)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [
    ['dm-u1', 'one started'],
    ['dm-u2', 'two started'],
  ], 'neither chat may receive the mixed round\u2019s reply')
})

// A late notice arriving in a turn that began with non-IM input must not claim an IM
// chat retroactively, and output of non-IM-launched work must never reach IM.
test('reply origin: #2033 a late notice in a non-IM turn fails closed', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'Start a background job')
  s.imTurn('a')
  s.emitEvent('a', 'job/registered', { jobId: 'bash-web', owner: 'a' })
  reply(s, 'Started')
  endTurn(s, 1)
  await s.flush()

  // The user types on the desktop; the notice lands inside that non-IM turn.
  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'typed in the browser' }] })
  s.emitEvent('a', 'user/message', jobNotice('bash-web'))
  reply(s, 'answer to the browser')
  endTurn(s, 2)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Started']])
})

// A job launched in a non-IM turn records no IM origin at all: its late notice
// joining even a clean IM turn must fail closed rather than inherit that chat.
test('reply origin: #2033 a non-IM-launched job\u2019s late notice never inherits an IM turn', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)

  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'desktop: run a job' }] })
  s.emitEvent('a', 'job/registered', { jobId: 'bash-desktop', owner: 'a' })
  reply(s, 'Started on the desktop')
  endTurn(s, 1)
  await s.flush()
  assert.deepEqual(s.fake.sent, [])

  // Even inside a genuine IM turn of a paired chat, the desktop job's result stays in the app.
  await dm(s, 'u1', 'hi')
  s.imTurn('a')
  s.emitEvent('a', 'user/message', jobNotice('bash-desktop', 'background job bash-desktop finished [status: completed]. Output:\ndesktop-private output'))
  reply(s, 'desktop-private output')
  endTurn(s, 2)
  await s.flush()
  assert.deepEqual(s.fake.sent.filter(entry => entry.text.includes('desktop-private output')), [])
})

// A turn that went mixed (two different IM chats claimed it) must not carry launch
// origins forward: mixed work's late results fail closed.
test('reply origin: #2033 a mixed launch turn carries no launch origin forward', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.paired.push({ id: 'u2', name: 'U2', at: 1 })
  await s.rt.save()

  await dm(s, 'u1', 'start a job')
  s.imTurn('a')
  s.emitEvent('a', 'job/registered', { jobId: 'bash-mixed', owner: 'a' })
  // A conflicting IM claim mixes the turn before it ends.
  await dm(s, 'u2', 'conflicting request')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId }, content: [{ type: 'text', text: 'conflicting' }] })
  reply(s, 'mixed turn answer')
  endTurn(s, 1)
  await s.flush()
  assert.deepEqual(s.fake.sent, [])

  noticeTurn(s, jobNotice('bash-mixed'), 2)
  await s.flush()
  assert.deepEqual(s.fake.sent, [], 'mixed work must not deliver late results to either chat')
})

// A turn that began with non-IM input keeps its non-IM character even when an IM
// message joins it later: work launched there must not be carried as an IM launch.
test('reply origin: #2033 a non-IM-started turn later claimed by IM carries no launch origin', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)

  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'desktop input first' }] })
  await dm(s, 'u1', 'joining from IM')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId }, content: [{ type: 'text', text: 'joining from IM' }] })
  s.emitEvent('a', 'job/registered', { jobId: 'bash-joined', owner: 'a' })
  reply(s, 'answer')
  endTurn(s, 1)
  await s.flush()
  // The IM message that joined this turn still claims it (unchanged existing behavior).
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'answer']])

  noticeTurn(s, jobNotice('bash-joined'), 2)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'answer']],
    'work launched in a non-IM-started turn must fail closed')
})

// The chat the launch came from must still be paired and bound the same way when the
// late notice arrives; otherwise the result stays inside the app.
test('reply origin: #2033 unpairing after the launch stops the late delivery', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  await dm(s, 'u1', 'Start a background job')
  s.imTurn('a')
  s.emitEvent('a', 'job/registered', { jobId: 'bash-unpaired', owner: 'a' })
  reply(s, 'Started')
  endTurn(s, 1)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => entry.text), ['Started'])

  await s.rt.imEndpoint('im-unpair', { id: one.id, senderId: 'u1' })
  noticeTurn(s, jobNotice('bash-unpaired'), 2)
  await s.flush()
  assert.deepEqual(s.fake.sent.filter(entry => entry.text !== 'Started'), [], 'an unpaired chat gets no late result')
})

// Rebinding the chat to another target after the launch invalidates the recorded origin.
test('reply origin: #2033 rebinding the chat after the launch stops the late delivery', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  await dm(s, 'u1', 'Start a background job')
  s.imTurn('a')
  s.emitEvent('a', 'job/registered', { jobId: 'bash-rebound', owner: 'a' })
  reply(s, 'Started')
  endTurn(s, 1)
  await s.flush()
  s.fake.sent.length = 0

  await s.rt.imEndpoint('im-chat', { id: one.id, chatKey: 'dm-u1', target: { botId: 'b' } })
  noticeTurn(s, jobNotice('bash-rebound'), 2)
  await s.flush()
  assert.deepEqual(s.fake.sent, [], 'a chat now pointing elsewhere gets no late result')
})

// SECURITY REGRESSION (cross-context leak): a continuable subagent that settles
// inside its launching IM turn consumes its launch fact with that notice. If any
// later input — Web/Desktop or another IM chat — resumes it, its second settlement
// notice must fail closed instead of leaking the resumed work into the first chat.
for (const resume of ['web', 'chat-b']) {
  test(`reply origin: #2033 a subagent resumed by ${resume === 'web' ? 'non-IM input' : 'another IM chat'} after settling in-turn never leaks its second settlement`, async (t) => {
    const s = await start()
    t.after(s.stop)
    const { one } = await pairedConn(s)
    one.paired.push({ id: 'u2', name: 'U2', at: 1 })
    await s.rt.save()

    await dm(s, 'u1', 'Delegate a review')
    s.imTurn('a')
    s.emitEvent('a', 'subagent/catalog', { version: 3, childId: 'sub-resumed', mode: 'continuable', childCreatedAt: 1, label: 'Review', name: 'review-1' })
    s.emitEvent('a', 'user/message', childNotice('sub-resumed', 'Background subagent review-1 finished and will do no further work unless you send it more.'))
    reply(s, 'The review is done')
    endTurn(s, 1)
    await s.flush()
    assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'The review is done']],
      'the first settlement inside the IM turn is delivered to its chat')

    // The resume carries no catalog event, so nothing re-arms the launch: the second
    // settlement notice must fail closed wherever it lands.
    if (resume === 'web') {
      s.emitEvent('a', 'turn/start', { turn: 2 })
      s.emitEvent('a', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'private follow-up for the reviewer' }] })
      endTurn(s, 2)
      noticeTurn(s, childNotice('sub-resumed', 'resumed private findings'), 3, { text: 'resumed private findings' })
    } else {
      await dm(s, 'u2', 'follow up with the reviewer')
      s.imTurn('a')
      endTurn(s, 2)
      noticeTurn(s, childNotice('sub-resumed', 'resumed private findings'), 3, { text: 'resumed private findings' })
    }
    await s.flush()
    assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'The review is done']],
      'the second settlement must not reach the first launch chat (or any chat)')
  })
}

// The same consumption applies to jobs: a settlement notice delivered inside its
// launching turn spends the one-shot ownership, so nothing migrates at turn/end
// and even a replayed duplicate in a later clean turn fails closed.
test('reply origin: #2033 a job settled inside its IM turn leaves nothing to migrate or replay', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'Run a background job')
  s.imTurn('a')
  s.emitEvent('a', 'job/registered', { jobId: 'bash-in-turn', owner: 'a' })
  const notice = jobNotice('bash-in-turn')
  s.emitEvent('a', 'user/message', notice)
  reply(s, 'Job done')
  endTurn(s, 1)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Job done']])

  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', notice)
  reply(s, 'replayed settlement')
  endTurn(s, 2)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Job done']],
    'a replayed notice for an already-consumed job must fail closed')
})

// A job torn down before its launching turn ends never reports a notice at all,
// so its same-turn launch fact must die with the teardown instead of migrating.
test('reply origin: #2033 a same-turn teardown settlement leaves no launch record to migrate', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'Start a background job')
  s.imTurn('a')
  s.emitEvent('a', 'job/registered', { jobId: 'bash-torn-early', owner: 'a' })
  s.emitEvent('a', 'job/settled', { jobId: 'bash-torn-early', owner: 'a', kind: 'bash', label: 'Calculate', startedAt: 1, finishedAt: 2, status: 'failed', cause: 'teardown', producerReported: false })
  reply(s, 'Started')
  endTurn(s, 1)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => entry.text), ['Started'])

  noticeTurn(s, jobNotice('bash-torn-early'), 2)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => entry.text), ['Started'],
    'a job torn down inside its turn must not migrate a launch origin')
})

// SECURITY REGRESSION (silent caller-delivery leak vector): a continuable child
// spawned with `delivery: 'caller'` settles without any subagent-settled notice,
// so nothing ever consumes its launch fact. Continuable children must therefore
// never migrate across turn/end at all — otherwise a later Web/Desktop or IM
// Chat B resume (which emits no catalog event) would leak its second settlement
// into the first launch's chat.
test('reply origin: #2033 a caller-delivered continuable child settling silently arms nothing across turns', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.paired.push({ id: 'u2', name: 'U2', at: 1 })
  await s.rt.save()

  // The child is created inside the IM turn, but its first activation settles
  // silently (`delivery: 'caller'`): the turn ends with no notice at all.
  await dm(s, 'u1', 'Delegate a review')
  s.imTurn('a')
  s.emitEvent('a', 'subagent/catalog', { version: 3, childId: 'sub-caller', mode: 'continuable', childCreatedAt: 1, label: 'Review', name: 'review-1' })
  reply(s, 'Review delegated')
  endTurn(s, 1)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Review delegated']])

  // Another chat resumes the child; the resumed epoch settles `delivery: 'parent'`
  // and DOES emit a notice. It must fail closed instead of reaching the first chat.
  await dm(s, 'u2', 'follow up with the reviewer')
  s.imTurn('a')
  endTurn(s, 2)
  s.emitEvent('a', 'turn/start', { turn: 3 })
  s.emitEvent('a', 'user/message', childNotice('sub-caller', 'resumed private findings'))
  reply(s, 'resumed private findings')
  endTurn(s, 3)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Review delegated']],
    'the resumed epoch must not reach the first launch chat (or any chat)')
})

// A continuable child's late notice in a clean turn fails closed by design (no
// epoch metadata exists to tell its activations apart), while the same child
// settling inside its launching IM turn is still delivered — PR #2071 keeps
// working under the catalog version 3 the harness emits.
test('reply origin: #2033 a continuable child: same-turn delivery works, late notice fails closed', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'Delegate a review')
  s.imTurn('a')
  s.emitEvent('a', 'subagent/catalog', { version: 3, childId: 'sub-cont', mode: 'continuable', childCreatedAt: 1, label: 'Review', name: 'review-1' })
  s.emitEvent('a', 'user/message', childNotice('sub-cont'))
  reply(s, 'Review is in')
  endTurn(s, 1)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Review is in']],
    'the same-turn settlement is delivered to the launching chat')

  // A settlement notice arriving only after the turn ended cannot be attributed
  // to a clean single activation, so it must fail closed.
  noticeTurn(s, childNotice('sub-cont', 'a later epoch finished'), 2, { text: 'a later epoch finished' })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Review is in']],
    'a late continuable settlement never inherits the launch chat across turns')
})

// A room turn that begins with non-IM input keeps that character even when an IM
// message joins and claims it later: jobs launched in it must not migrate.
test('reply origin: #2033 a room round starting with Web input carries no launch origin when IM joins', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.chats.g1 = { kind: 'group', title: 'G', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  const room = s.rt.roomOf('r1')

  // The round starts on the desktop (no IM claim yet).
  s.emitEvent('r1', 'turn/start', { turn: 1 })
  s.emitEvent('r1', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'desktop input first' }] })
  // An IM group message joins the same Web-started turn: fails closed so Desktop replies do not leak.
  await gm(s, 'u1', 'joining from the group')
  s.emitEvent('r1', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId }, content: [{ type: 'text', text: 'joining from the group' }] })
  s.emitEvent('r1', 'job/registered', { jobId: 'bash-room-mixed', owner: 'r1' })
  s.emitEvent('r1', 'turn/end', {})
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'round answer' })
  await s.flush()
  assert.deepEqual(s.fake.sent, [],
    'an IM message joining a Web-started room turn must fail closed rather than leaking Desktop replies')

  // The job's late notice must fail closed: the launching turn began with non-IM input.
  s.emitEvent('r1', 'turn/start', { turn: 2 })
  s.emitEvent('r1', 'user/message', jobNotice('bash-room-mixed'))
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'the job finished: 431' })
  s.emitEvent('r1', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await s.flush()
  assert.deepEqual(s.fake.sent.filter(entry => entry.text.includes('431')), [],
    'work launched in a non-IM-started room round must fail closed')
})

// A settlement the jobs pipeline would never report (teardown) drops its carried
// record at once, so even a synthetic late notice cannot revive it.
test('reply origin: #2033 a teardown settlement consumes the carried launch record', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  await dm(s, 'u1', 'Start a background job')
  s.imTurn('a')
  s.emitEvent('a', 'job/registered', { jobId: 'bash-torn', owner: 'a' })
  reply(s, 'Started')
  endTurn(s, 1)
  await s.flush()

  s.emitEvent('a', 'job/settled', { jobId: 'bash-torn', owner: 'a', kind: 'bash', label: 'Calculate', startedAt: 1, finishedAt: 2, status: 'failed', cause: 'teardown', producerReported: false })
  noticeTurn(s, jobNotice('bash-torn'), 2)
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'Started']])
})

// The room Session relays into the group chat: a background job launched in a
// group-claimed room round can settle after that round's relay turn ended, and the
// notice must still reach the group chat that asked.
test('reply origin: #2033 a late job notice on the room Session reaches the group chat', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.chats.g1 = { kind: 'group', title: 'G', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  const room = s.rt.roomOf('r1')

  await gm(s, 'u1', 'run a background job for the group')
  s.imTurn('r1')
  s.emitEvent('r1', 'job/registered', { jobId: 'bash-room', owner: 'r1' })
  s.emitEvent('r1', 'turn/end', {})
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'job started' })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['g1', '**Chief**: job started']])

  // The group goes quiet; the job settles later and the notice opens a fresh round.
  s.emitEvent('r1', 'turn/start', { turn: 2 })
  s.emitEvent('r1', 'user/message', jobNotice('bash-room'))
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'the job finished: 431' })
  s.emitEvent('r1', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [
    ['g1', '**Chief**: job started'],
    ['g1', '**Chief**: the job finished: 431'],
  ])
})

// The same late notice on the room Session must still fail closed when a different
// IM group chat currently owns the room.
test('reply origin: #2033 a late room notice fails closed when another group chat owns the round', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.chats.g1 = { kind: 'group', title: 'G1', target: { roomId: 'r1' }, at: 1 }
  one.chats.g2 = { kind: 'group', title: 'G2', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  const room = s.rt.roomOf('r1')

  await gm(s, 'u1', 'run a background job for the group')
  s.imTurn('r1')
  s.emitEvent('r1', 'job/registered', { jobId: 'bash-room2', owner: 'r1' })
  s.emitEvent('r1', 'turn/end', {})
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'job started' })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['g1', '**Chief**: job started']])

  // The other bound group chat starts a round; the job's notice lands inside it.
  await gm(s, 'u1', 'hello from the second group', { chat: { key: 'g2', kind: 'group', title: 'G2' } })
  s.emitEvent('r1', 'turn/start', { turn: 2 })
  s.emitEvent('r1', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId }, content: [{ type: 'text', text: 'hello' }] })
  s.emitEvent('r1', 'user/message', jobNotice('bash-room2'))
  s.rt.logRoom(room, { who: 'Chief', botId: 'a', text: 'the job finished: 431' })
  s.emitEvent('r1', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  await s.flush()
  assert.deepEqual(s.fake.sent.filter(entry => entry.text.includes('431')), [], 'neither group chat may receive the mixed result')
})

// Member sessions never carry IM origins: a member's settlement notice still drops
// the room's origin exactly as before this fix.
test('reply origin: #2033 a member session late notice keeps failing closed for the room', async (t) => {
  const seed = TEAM()
  seed.rooms.r1.sessionId = 'room-part-2'
  seed.rooms.r1.sessions = { b: 'member-session' }
  const s = await start({ seed })
  t.after(s.stop)
  const { one } = await pairedConn(s)
  one.chats.g1 = { kind: 'group', title: 'G', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  const room = s.rt.roomOf('r1')
  const roomSid = s.rt.sessionOfRoom(room)
  assert.equal(s.rt.groupOwners.get('member-session')?.roomId, room.id)

  await gm(s, 'u1', 'hello group')
  s.imTurn(roomSid)
  s.emitEvent(roomSid, 'turn/end', {})
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'hello IM' })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['g1', '**Writer**: hello IM']])

  // A member's own settlement notice must never claim or keep any IM chat.
  s.emitEvent('member-session', 'turn/start', { turn: 2 })
  s.emitEvent('member-session', 'user/message', { ...jobNotice('bash-member'), content: [{ type: 'text', text: 'background job bash-member finished [status: completed]. Output:\nmember private output' }] })
  s.emitEvent('member-session', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  s.rt.logRoom(room, { who: 'Writer', botId: 'b', text: 'member private output' })
  await s.flush()
  assert.deepEqual(s.fake.sent.filter(entry => entry.text.includes('member private output')), [])
})

const progressJobNotice = (jobId, output = 'still compiling') => ({
  source: { kind: 'tool-jobs', form: 'notice', summary: `bash sleep …`, progress: true },
  content: [{ type: 'text', text: `background job ${jobId} (bash: sleep) is still running. Output since your last read:\n${output}` }],
})

// A non-terminal progress notice emitted by steer's detachAfter (source.progress: true)
// in a later turn must route back to the originating IM chat AND retain the job's launch
// record so the eventual terminal completion notice still reaches IM.
test('reply origin: #2033 non-terminal shell progress notices retain launch origin until terminal completion', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)

  await dm(s, 'u1', 'Start a long build')
  s.imTurn('a', 1)
  s.emitEvent('a', 'job/registered', { jobId: 'bash-steer-late', owner: 'a' })
  reply(s, 'Build started.')
  endTurn(s, 1)
  await s.flush()

  // Turn 2: non-terminal progress update arrives in its own turn.
  noticeTurn(s, progressJobNotice('bash-steer-late', '50% built'), 2, { text: 'Still building (50%).' })
  await s.flush()

  // Turn 3: actual terminal completion arrives in a subsequent turn.
  noticeTurn(s, jobNotice('bash-steer-late'), 3, { text: 'Build succeeded.' })
  await s.flush()

  // Turn 4: terminal completion consumed the record; any replay fails closed.
  noticeTurn(s, jobNotice('bash-steer-late'), 4, { text: 'Duplicate terminal reply.' })
  await s.flush()

  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [
    ['dm-u1', 'Build started.'],
    ['dm-u1', 'Still building (50%).'],
    ['dm-u1', 'Build succeeded.'],
  ])
})

// A same-turn non-terminal progress notice (during the launching IM turn before turn/end)
// must not consume turnWork.jobs, so the job still migrates at turn/end for late completion.
test('reply origin: #2033 same-turn shell progress notice still migrates job origin for late completion', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)

  await dm(s, 'u1', 'Run a long build')
  s.imTurn('a', 1)
  s.emitEvent('a', 'job/registered', { jobId: 'bash-steer-same', owner: 'a' })
  s.emitEvent('a', 'user/message', progressJobNotice('bash-steer-same', '20% built'))
  reply(s, 'Detached and still running.')
  endTurn(s, 1)
  await s.flush()

  // Turn 2: actual terminal completion arrives after turn 1 ended.
  noticeTurn(s, jobNotice('bash-steer-same'), 2, { text: 'Final build output ready.' })
  await s.flush()

  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [
    ['dm-u1', 'Detached and still running.'],
    ['dm-u1', 'Final build output ready.'],
  ])
})

// Security check: a non-IM-launched job emitting a progress notice during an IM turn
// still has no launch record and must fail closed.
test('reply origin: #2033 non-IM job progress notice in an IM turn still fails closed', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)

  // Launch job during a Desktop (non-IM) turn.
  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'private desktop build' }] })
  s.emitEvent('a', 'job/registered', { jobId: 'bash-desktop-prog', owner: 'a' })
  endTurn(s, 1)

  // IM turn receives the desktop job's progress notice -> must drop origin.
  await dm(s, 'u1', 'status?')
  s.imTurn('a', 2)
  s.emitEvent('a', 'user/message', progressJobNotice('bash-desktop-prog', 'secret desktop build log'))
  reply(s, 'leaked desktop progress')
  endTurn(s, 2)
  await s.flush()

  assert.deepEqual(s.fake.sent, [])
})

// #4808: a delegate Bot (no IM origin) auto-backgrounds a command during its
// delegated turn. The same-turn settlement notice must not taint the delegated
// work that carries the caller's IM origin, or the caller's relay is withheld.
const runDelegateFlow = async (s, { priorWebTurn = false, child = false, webJoins = false } = {}) => {
  await pairedConn(s)
  await dm(s, 'u1', 'ask Writer to find the file')
  const reqId = s.prompts.at(-1).requestId
  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: reqId }, content: [{ type: 'text', text: 'ask Writer to find the file' }] })
  const tool = (name, args, sessionId) => s.rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  await tool('delegate_work', { to: 'Writer', goal: 'find the file', deliver_to: 'me' }, 'a')
  const sentToB = s.agentOf('b').lastFollowup
  const workId = sentToB.source.coordWorkId
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'delegated' }] } })
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'delegated']])
  s.fake.sent.length = 0

  if (priorWebTurn) {
    // A Web turn on the delegate Bot launched a job in an earlier turn; its
    // late notice arrives mid-delegation and must still taint the work.
    s.emitEvent('b', 'turn/start', { turn: 1 })
    s.emitEvent('b', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'desktop: run a job' }] })
    s.emitEvent('b', 'job/registered', { jobId: 'bash-web-late', owner: 'b' })
    endTurn(s, 1, 'b')
    await s.flush()
  }

  s.emitEvent('b', 'turn/start', { turn: 2 })
  s.emitEvent('b', 'user/message', { source: sentToB.source, content: sentToB.content })
  if (webJoins) {
    s.emitEvent('b', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'desktop: private follow-up' }] })
  }
  if (child) {
    s.emitEvent('b', 'subagent/catalog', { version: 3, childId: 'sub-4808', mode: 'one-shot', childCreatedAt: 1, label: 'Review', name: 'review-1' })
    s.emitEvent('b', 'user/message', childNotice('sub-4808'))
  } else {
    s.emitEvent('b', 'job/registered', { jobId: 'bash-same-turn', owner: 'b' })
    if (priorWebTurn) {
      s.emitEvent('b', 'user/message', jobNotice('bash-web-late', 'background job bash-web-late finished [status: completed]. Output:\nweb private output'))
    }
    s.emitEvent('b', 'user/message', jobNotice('bash-same-turn', 'background job bash-same-turn finished [status: completed]. Output:\nfile found'))
  }
  s.emitEvent('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'Writer done.' }] } })
  endTurn(s, 2, 'b')
  await s.flush()
  const replyToA = s.agentOf('a').lastFollowup
  assert.equal(replyToA?.source?.role, 'reply')
  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', { source: replyToA.source, content: replyToA.content })
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'The file is at src/app.js.' }] } })
  endTurn(s, 2, 'a')
  await s.flush()
  return { workId }
}

test('reply origin: #4808 a same-turn background job in a delegate Bot does not taint the delegated work and the relay reaches IM', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { workId } = await runDelegateFlow(s)
  const work = s.rt.coordDb.getWork(workId)
  assert.notEqual(work?.apiMeta?.imOriginMixed, true, 'same-turn delegate job must not taint the work')
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'The file is at src/app.js.']])
})

test('reply origin: #4808 a prior-turn Web job notice arriving mid-delegation still taints the work and withholds the IM relay', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { workId } = await runDelegateFlow(s, { priorWebTurn: true })
  const work = s.rt.coordDb.getWork(workId)
  assert.equal(work?.apiMeta?.imOriginMixed, true, 'cross-turn Web notice must taint the delegated work')
  assert.deepEqual(s.fake.sent, [], 'withheld relay must not leak to IM')
})

test('reply origin: #4808 a same-turn subagent settlement in a delegate Bot does not taint the delegated work', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { workId } = await runDelegateFlow(s, { child: true })
  const work = s.rt.coordDb.getWork(workId)
  assert.notEqual(work?.apiMeta?.imOriginMixed, true, 'same-turn delegate child must not taint the work')
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'The file is at src/app.js.']])
})

// PR #4860 review P1: a Web-started non-IM turn is not a clean delegated turn. Its
// same-turn job/subagent settlement must still drop the origin and mix the turn,
// so a paired IM DM that joins the turn afterwards cannot claim it and receive
// the desktop-private output.
for (const [kind, launch, notice] of [
  ['job', ['job/registered', { jobId: 'bash-web-p1', owner: 'a' }],
    jobNotice('bash-web-p1', 'background job bash-web-p1 finished [status: completed]. Output:\ndesktop-private output')],
  ['subagent', ['subagent/catalog', { version: 3, childId: 'sub-web-p1', mode: 'one-shot', childCreatedAt: 1, label: 'Review', name: 'review-1' }],
    childNotice('sub-web-p1', 'Background subagent review-1 finished. Output: desktop-private output')],
]) {
  test(`reply origin: a same-turn ${kind} settlement in a Web-started turn still blocks a later IM DM`, async (t) => {
    const s = await start()
    t.after(s.stop)
    await pairedConn(s)
    s.emitEvent('a', 'turn/start', { turn: 1 })
    s.emitEvent('a', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'desktop: run a job' }] })
    s.emitEvent('a', ...launch)
    s.emitEvent('a', 'user/message', notice)
    // A paired IM DM joins the same turn after the settlement notice.
    await dm(s, 'u1', 'what is the result?')
    s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId }, content: [{ type: 'text', text: 'what is the result?' }] })
    reply(s, 'desktop-private output')
    endTurn(s, 1)
    await s.flush()
    assert.deepEqual(s.fake.sent, [], 'a Web-started turn claimed by a later IM DM must fail closed')
  })
}

// PR #4860 review P1: even a genuine delegated turn loses the exemption once any
// non-SOURCE_KIND input (here a Web message) joins it before the notice.
test('reply origin: #4808 a Web message joining a delegated turn before the same-turn notice fails closed', async (t) => {
  const s = await start()
  t.after(s.stop)
  const { workId } = await runDelegateFlow(s, { webJoins: true })
  const work = s.rt.coordDb.getWork(workId)
  assert.equal(work?.apiMeta?.imOriginMixed, true, 'a Web message joining the delegated turn must taint the work')
  assert.deepEqual(s.fake.sent, [], 'withheld relay must not leak to IM')
})

// PR #4860 review P1 (isolated): a turn that mixes a Bot relay with Web input has
// no IM origin and no running coord work for taintCoordForSession to catch, so
// only ownsNotice's own narrowing keeps a later IM DM from claiming the turn.
test('reply origin: a same-turn job in a Bot-relay turn mixing Web input blocks a later IM DM', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedConn(s)
  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', {
    source: { kind: SOURCE_KIND, form: 'relay', role: 'request', senderName: 'Writer' },
    content: [{ type: 'text', text: 'a delegated request' }],
  })
  s.emitEvent('a', 'user/message', { source: { kind: 'web' }, content: [{ type: 'text', text: 'desktop: private follow-up' }] })
  s.emitEvent('a', 'job/registered', { jobId: 'bash-mixed-input', owner: 'a' })
  s.emitEvent('a', 'user/message', jobNotice('bash-mixed-input', 'background job bash-mixed-input finished [status: completed]. Output:\ndesktop-private output'))
  await dm(s, 'u1', 'what is the result?')
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId }, content: [{ type: 'text', text: 'what is the result?' }] })
  reply(s, 'desktop-private output')
  endTurn(s, 1)
  await s.flush()
  assert.deepEqual(s.fake.sent, [], 'a mixed Bot-relay/Web turn claimed by a later IM DM must fail closed')
})

// PR #4860 review P2: a proactive (schedule/event) turn was previously fail-closed
// for same-turn job/subagent settlements. It must stay withheld instead of being
// pushed to opted-in IM chats.
for (const [kind, trigger, launch, notice] of [
  ['job', { kind: 'schedule', id: 'sch-4860' },
    ['job/registered', { jobId: 'bash-proactive-4860', owner: 'a' }],
    jobNotice('bash-proactive-4860', 'background job bash-proactive-4860 finished [status: completed]. Output:\nprivate digest')],
  ['subagent', { kind: SOURCE_KIND, role: 'event', eventId: 'ev-4860' },
    ['subagent/catalog', { version: 3, childId: 'sub-proactive-4860', mode: 'one-shot', childCreatedAt: 1, label: 'Review', name: 'review-1' }],
    childNotice('sub-proactive-4860', 'Background subagent review-1 finished. Output: private digest')],
]) {
  test(`reply origin: a proactive turn with a same-turn ${kind} settlement stays withheld`, async (t) => {
    const s = await start()
    t.after(s.stop)
    const { conn } = await pairedConn(s)
    await dm(s, 'u1', 'hello')
    await s.rt.imProactiveSet({ connId: conn.id, chatKey: 'dm-u1', schedules: true, events: true })
    s.fake.sent.length = 0

    s.emitEvent('a', 'turn/start', { turn: 1 })
    s.emitEvent('a', 'user/message', { source: trigger, content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nRun digest' }] })
    s.emitEvent('a', ...launch)
    s.emitEvent('a', 'user/message', notice)
    s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'Digest ready.' }] } })
    endTurn(s, 1)
    await s.flush()
    assert.deepEqual(s.fake.sent, [], 'proactive delivery must fail closed after a same-turn settlement')
  })
}

// PR #4860 review P1-A: a proactive trigger and a Bot-to-Bot delegation relay
// sharing a turn is a mixed proactive+delegation turn. In either arrival order
// the same-turn job/subagent settlement must fail closed (drop origin and mix),
// so a paired IM DM that joins afterwards cannot claim the turn and receive the
// schedule/event digest together with the settlement output.
for (const order of ['proactive-first', 'relay-first']) {
  for (const [kind, launch, notice] of [
    ['job', ['job/registered', { jobId: 'bash-p1a', owner: 'a' }],
      jobNotice('bash-p1a', 'background job bash-p1a finished [status: completed]. Output:\nproactive private digest')],
    ['subagent', ['subagent/catalog', { version: 3, childId: 'sub-p1a', mode: 'one-shot', childCreatedAt: 1, label: 'Review', name: 'review-1' }],
      childNotice('sub-p1a', 'Background subagent review-1 finished. Output: proactive private digest')],
  ]) {
    test(`reply origin: a ${order} proactive+delegation turn with a same-turn ${kind} notice blocks a later IM DM`, async (t) => {
      const s = await start()
      t.after(s.stop)
      const { conn } = await pairedConn(s)
      await dm(s, 'u1', 'hello')
      await s.rt.imProactiveSet({ connId: conn.id, chatKey: 'dm-u1', schedules: true, events: true })
      s.fake.sent.length = 0

      const proactive = { source: { kind: 'schedule', id: 'sch-p1a' }, content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nRun digest' }] }
      const relay = { source: { kind: SOURCE_KIND, form: 'relay', role: 'request', senderName: 'Writer', senderSessionId: 'b', exchangeId: 'x-p1a' }, content: [{ type: 'text', text: 'a delegated request' }] }
      s.emitEvent('a', 'turn/start', { turn: 1 })
      if (order === 'proactive-first') {
        s.emitEvent('a', 'user/message', proactive)
        s.emitEvent('a', 'user/message', relay)
      } else {
        s.emitEvent('a', 'user/message', relay)
        s.emitEvent('a', 'user/message', proactive)
      }
      s.emitEvent('a', ...launch)
      s.emitEvent('a', 'user/message', notice)
      await dm(s, 'u1', 'what is the result?')
      s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId }, content: [{ type: 'text', text: 'what is the result?' }] })
      reply(s, 'proactive private digest')
      endTurn(s, 1)
      await s.flush()
      assert.deepEqual(s.fake.sent, [], 'a mixed proactive+delegation turn claimed by a later IM DM must fail closed')
    })
  }
}

// PR #4860 review P1: delegationInputOnly must bind each delegation input to
// the IM origin of the running task work it delivers. A non-IM delegation
// request (Web-started work without an IM origin), a user-facing
// `deliver_to: 'user'` handoff (`audience: 'user'`), or a session with two
// running task works of different origins must not qualify a turn for the
// same-turn non-IM notice exemption: the notice taints the IM work and never
// reaches the paired IM chat.
const seedRunningTaskWork = (s, workId, origin) => s.rt.coordDb.createWork({
  workId,
  botId: 'a',
  kind: 'task',
  logicalAddress: `task:${workId}`,
  status: 'running',
  sessionId: 'a',
  ...(origin === undefined ? {} : { imOrigin: origin }),
})
const relayInput = (workId, { origin, audience, exchangeId } = {}) => ({
  source: {
    kind: SOURCE_KIND,
    form: 'relay',
    role: 'request',
    senderName: 'Writer',
    senderSessionId: 'b',
    exchangeId: exchangeId ?? `x-${workId}`,
    ...(workId === undefined ? {} : { coordWorkId: workId }),
    ...(origin === undefined ? {} : { imOrigin: origin }),
    ...(audience === undefined ? {} : { audience }),
  },
  content: [{ type: 'text', text: 'a delegated request' }],
})
// Each scenario seeds the runs that exist when the turn's inputs arrive, in the
// given relay order, then asserts the same-turn notice taints the IM work.
const p1BindingScenarios = [
  {
    // W2 is already running when its non-IM relay opens the turn; W1 becomes
    // the running delegate work only when its own relay arrives.
    label: 'a Web-started non-IM delegation request arrives first',
    works: [['w2-web', undefined]],
    relays: [['w2-web', {}], ['w1-im', { origin: 'u1', seed: true }]],
  },
  {
    label: 'a Web-started non-IM delegation request arrives after the IM delegate work',
    works: [['w1-im', 'u1']],
    relays: [['w1-im', { origin: 'u1' }], ['w2-web', { seed: true, who: undefined }]],
  },
  {
    label: 'a deliver_to user handoff arrives first',
    works: [['fg:a', undefined]],
    relays: [['fg:a', { audience: 'user' }], ['w1-im', { origin: 'u1', seed: true }]],
  },
  {
    label: 'a deliver_to user handoff arrives after the IM delegate work',
    works: [['w1-im', 'u1']],
    relays: [['w1-im', { origin: 'u1' }], ['fg:a', { seed: true, who: undefined, audience: 'user' }]],
  },
  {
    label: 'a running task work without an IM origin shares the session',
    works: [['w2-web', undefined], ['w1-im', 'u1']],
    relays: [['w1-im', { origin: 'u1' }]],
  },
  {
    label: 'a running task work of another IM origin shares the session',
    works: [['w2-other', 'u2'], ['w1-im', 'u1']],
    relays: [['w1-im', { origin: 'u1' }]],
  },
]
for (const { label, works, relays } of p1BindingScenarios) {
  for (const [kind, launch, notice] of [
    ['job', ['job/registered', { jobId: 'bash-p1-bind', owner: 'a' }],
      jobNotice('bash-p1-bind', 'background job bash-p1-bind finished [status: completed]. Output:\nprivate output')],
    ['subagent', ['subagent/catalog', { version: 3, childId: 'sub-p1-bind', mode: 'one-shot', childCreatedAt: 1, label: 'Review', name: 'review-1' }],
      childNotice('sub-p1-bind', 'Background subagent review-1 finished. Output: private output')],
  ]) {
    test(`reply origin: ${label}, with a same-turn ${kind} notice, fails closed`, async (t) => {
      const s = await start()
      t.after(s.stop)
      const one = (await pairedConn(s)).one
      const origins = {
        u1: { connId: one.id, chatKey: 'dm-u1', senderId: 'u1', binding: 'bot:a' },
        u2: { connId: one.id, chatKey: 'dm-u2', senderId: 'u2', binding: 'bot:a' },
      }
      for (const [workId, who] of works) seedRunningTaskWork(s, workId, who === undefined ? undefined : origins[who])
      s.emitEvent('a', 'turn/start', { turn: 1 })
      for (const [workId, opts] of relays) {
        if (opts.seed === true) {
          const who = opts.origin ?? opts.who
          seedRunningTaskWork(s, workId, who === undefined ? undefined : origins[who])
        }
        s.emitEvent('a', 'user/message', relayInput(workId, {
          ...(opts.origin === undefined ? {} : { origin: origins[opts.origin] }),
          ...(opts.audience === undefined ? {} : { audience: opts.audience }),
        }))
      }
      s.emitEvent('a', ...launch)
      s.emitEvent('a', 'user/message', notice)
      assert.equal(s.rt.coordWorkImOrigin('w1-im')?.mixed, true, 'the same-turn notice must taint the IM work')
      assert.deepEqual(s.fake.sent, [], 'the private notice output must not reach IM')
      await dm(s, 'u1', 'what is the result?')
      s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId }, content: [{ type: 'text', text: 'what is the result?' }] })
      reply(s, 'private output')
      endTurn(s, 1)
      await s.flush()
      assert.deepEqual(s.fake.sent, [], 'a later IM DM must not claim the mixed turn')
    })
  }
}

// PR #4860 review P1-B: a turn fed only by a Bot-to-Bot delegation relay that
// is not executing a running delegated task work (no coord work row, or only a
// finished/foreground one) must not be exempted from the same-turn notice taint.
// The settlement drops the origin and mixes the turn, so a later paired IM DM
// cannot claim it and route the relay's private output to the chat.
for (const [label, seedWork] of [
  ['without a coord work row', false],
  ['with only a non-running coord task work', true],
]) {
  test(`reply origin: a pure relay turn ${label} and a same-turn job notice blocks a later IM DM`, async (t) => {
    const s = await start()
    t.after(s.stop)
    const { one } = await pairedConn(s)
    if (seedWork) {
      s.rt.coordDb.createWork({
        workId: 'task-p1b-waiting',
        botId: 'a',
        kind: 'task',
        logicalAddress: 'task:task-p1b-waiting',
        status: 'waiting',
        sessionId: 'a',
        imOrigin: { connId: one.id, chatKey: 'dm-u1', senderId: 'u1', binding: 'bot:a' },
        meta: { imOrigin: { connId: one.id, chatKey: 'dm-u1', senderId: 'u1', binding: 'bot:a' } },
      })
    }
    s.emitEvent('a', 'turn/start', { turn: 1 })
    s.emitEvent('a', 'user/message', {
      source: { kind: SOURCE_KIND, form: 'relay', role: 'request', senderName: 'Writer', senderSessionId: 'b', exchangeId: 'x-p1b' },
      content: [{ type: 'text', text: 'a delegated request' }],
    })
    s.emitEvent('a', 'job/registered', { jobId: 'bash-p1b', owner: 'a' })
    s.emitEvent('a', 'user/message', jobNotice('bash-p1b', 'background job bash-p1b finished [status: completed]. Output:\nrelay private output'))
    await dm(s, 'u1', 'what is the result?')
    s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: s.prompts.at(-1).requestId }, content: [{ type: 'text', text: 'what is the result?' }] })
    reply(s, 'relay private output')
    endTurn(s, 1)
    await s.flush()
    assert.deepEqual(s.fake.sent, [], 'a relay turn without a running delegated task work must fail closed')
  })
}

// PR #4860 review P1: a clean 2-hop dispatch return arriving first in a delegate
// Bot's turn (another chat's origin u2, or a clean proactive round) still marks
// the turn non-IM. A later delegate relay for W1 (u1) must not arm the same-turn
// notice exemption: the settlement has to taint W1 and withhold its IM relay.
const runTwoHopThenDelegateFlow = async (s, { proactive = false, child = false } = {}) => {
  const { one } = await pairedConn(s)
  one.paired.push({ id: 'u2', name: 'U2', at: 1 })
  one.chats['dm-u2'] = { kind: 'direct', title: 'U2', target: { botId: 'a' }, at: 1 }
  await s.rt.save()
  const u2 = { connId: one.id, chatKey: 'dm-u2', senderId: 'u2', binding: 'bot:a' }

  await dm(s, 'u1', 'ask Writer to find the file')
  const reqId = s.prompts.at(-1).requestId
  s.emitEvent('a', 'turn/start', { turn: 1 })
  s.emitEvent('a', 'user/message', { source: { kind: 'user', rpcId: reqId }, content: [{ type: 'text', text: 'ask Writer to find the file' }] })
  const tool = (name, args, sessionId) => s.rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  await tool('delegate_work', { to: 'Writer', goal: 'find the file', deliver_to: 'me' }, 'a')
  const sentToB = s.agentOf('b').lastFollowup
  const workId = sentToB.source.coordWorkId
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'delegated' }] } })
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await s.flush()
  assert.deepEqual(s.fake.sent.map(entry => [entry.chat.key, entry.text]), [['dm-u1', 'delegated']])
  s.fake.sent.length = 0

  const twoHopId = proactive ? 'w2-2hop-proactive' : 'w2-2hop-foreign'
  s.rt.coordDb.createWork({
    workId: twoHopId,
    botId: 'b',
    kind: 'task',
    logicalAddress: `task:${twoHopId}`,
    status: 'running',
    sessionId: 'b',
    ...(proactive ? {} : { imOrigin: u2 }),
    meta: proactive ? { proactiveOrigin: true } : { imOrigin: u2 },
  })

  s.emitEvent('b', 'turn/start', { turn: 2 })
  s.emitEvent('b', 'user/message', {
    source: {
      kind: SOURCE_KIND,
      form: 'relay',
      role: 'reply',
      coordWorkId: twoHopId,
      replyTo: twoHopId,
      ...(proactive ? {} : { imOrigin: u2 }),
    },
    content: [{ type: 'text', text: '2-hop child reply' }],
  })
  // The 2-hop work is settled before the same-turn settlement arrives, as when
  // its reply was already handled inside the turn.
  s.rt.coordDb.settleWork({ workId: twoHopId, outcome: 'done', force: true, summary: 'done', notifyParents: false })
  s.emitEvent('b', 'user/message', { source: sentToB.source, content: sentToB.content })
  if (child) {
    s.emitEvent('b', 'subagent/catalog', { version: 3, childId: 'sub-2hop', mode: 'one-shot', childCreatedAt: 1, label: 'Review', name: 'review-1' })
    s.emitEvent('b', 'user/message', childNotice('sub-2hop', 'Background subagent review-1 finished. Output:\nprivate 2-hop output'))
  } else {
    s.emitEvent('b', 'job/registered', { jobId: 'bash-2hop', owner: 'b' })
    s.emitEvent('b', 'user/message', jobNotice('bash-2hop', 'background job bash-2hop finished [status: completed]. Output:\nprivate 2-hop output'))
  }
  s.emitEvent('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'Writer done.' }] } })
  endTurn(s, 2, 'b')
  await s.flush()
  return { workId }
}

for (const [label, opts] of [
  ['a clean 2-hop IM return of another chat first', {}],
  ['a clean 2-hop proactive return first', { proactive: true }],
]) {
  for (const [kind, child] of [['job', false], ['subagent', true]]) {
    test(`reply origin: ${label} and a same-turn ${kind} notice in a delegate turn fails closed`, async (t) => {
      const s = await start()
      t.after(s.stop)
      const { workId } = await runTwoHopThenDelegateFlow(s, { ...opts, child })
      const work = s.rt.coordDb.getWork(workId)
      assert.equal(work?.apiMeta?.imOriginMixed, true, 'the same-turn notice must taint the delegated work')
      assert.deepEqual(s.fake.sent, [], 'no chat may receive the delegated reply')
    })
  }
}
