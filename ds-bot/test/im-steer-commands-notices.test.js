import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { adapters } from '../src/host/im/platforms/index.js'
import {
  extractTurnUsage,
  formatCompactTokens,
  formatElapsed,
  formatHelperErrorNotice,
  formatTokenDetail,
  formatTruncationNotice,
  formatTurnErrorNotice,
  matchImSlashCommand,
  sanitizeImReason,
} from '../src/host/im/turn-notice.js'
import { fakeContext } from './fake-ctx.js'

const makeFakeAdapter = ({ id = 'telegram', accountName = '@fakebot' } = {}) => {
  const sent = []
  const fails = []
  const sends = new EventEmitter()
  let nextMessage = 0
  const adapter = {
    id,
    buttons: true,
    sent,
    fails,
    handlers: null,
    env: null,
    async check() {
      return { account: { id: 'bot1', name: accountName } }
    },
    connect(fields, env, handlers) {
      adapter.handlers = handlers
      adapter.env = env
      handlers.onStatus({ state: 'ready', account: { id: 'bot1', name: accountName } })
      return {
        send: async (chat, body) => {
          const messageId = String(++nextMessage)
          const record = { chat, messageId, ...body }
          sent.push(record)
          sends.emit('send', record)
          const next = fails.shift()
          if (next !== undefined) throw next
          return { messageId }
        },
        edit: async () => {},
        typing: async () => {},
        stop: () => {},
      }
    },
  }
  return adapter
}

async function startHarness({ platform = 'telegram', language = 'English', accountName = '@fakebot', sessionConfig, adapterExtra, fileUploads } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-im-ux5-'))
  const dataHome = join(root, 'home')
  const workDir = join(root, 'workspace')
  mkdirSync(dataHome, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  const initial = {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', model: 'openai/gpt-5', sessionId: 'a', workDir, createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', model: 'deepseek/deepseek-chat', sessionId: 'b', workDir, createdAt: 2 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        members: ['a', 'b'],
        mode: 'everyone',
        admin: 'a',
        named: true,
        log: [],
        seq: 0,
        sessions: { a: 'grp-r1-a', b: 'grp-r1-b' },
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: { workspace: workDir, language },
    revision: 0,
  }
  writeFileSync(join(dataHome, 'state.json'), JSON.stringify(initial))

  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  let promptHandler
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        status: 'idle',
        session: {
          id,
          workspace: { path: workDir },
          requestHeader: () => (sessionConfig ? { config: sessionConfig } : undefined),
          snapshotEvents: () => [],
        },
        followup(message) {
          this.lastFollowup = message
          const session = this.session
          if (!Array.isArray(session.promptEvents)) {
            session.promptEvents = []
            session.snapshotEvents = () => [...session.promptEvents]
          }
          session.promptEvents.push({ type: 'user/message', data: { content: message.content, source: message.source ?? {} } })
        },
        steer(message) { this.followup(message) },
        cancel() { this.cancelled = true },
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        if (typeof promptHandler === 'function') await promptHandler(request)
        const session = agentOf(request.sessionId).session
        if (!Array.isArray(session.promptEvents)) {
          session.promptEvents = []
          session.snapshotEvents = () => [...session.promptEvents]
        }
        session.promptEvents.push({ type: 'user/message', data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } } })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const realGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : (name === 'fileUploads' && fileUploads !== undefined ? fileUploads : realGet(name)))

  const fake = Object.assign(makeFakeAdapter({ id: platform, accountName }), adapterExtra)
  const originalAdapter = adapters[platform]
  adapters[platform] = fake
  const rt = createRuntime(ctx, { home: dataHome })
  rt.uiLanguage = () => language
  await rt.load()
  await rt.imWhenIdle()
  rt.groupOwners.set('grp-r1-a', { roomId: 'r1', botId: 'a' })
  rt.groupOwners.set('grp-r1-b', { roomId: 'r1', botId: 'b' })

  const emitEvent = (sessionId, type, data = {}) => {
    const session = agentOf(sessionId).session
    for (const listener of ctx.listeners.get('session/event') ?? []) listener(session, { type, data })
  }
  const addPairedConn = async () => {
    const conn = await rt.imEndpoint('im-add', { platform, botId: 'a', fields: { token: 'tok-1234' } })
    const live = rt.state.im.connections[conn.id]
    live.paired.push({ id: 'u1', name: 'U1', at: 1 })
    await rt.save()
    await rt.imWhenIdle()
    fake.sent.length = 0
    return live
  }
  const dm = async (senderId, text, extra = {}) => {
    const chat = extra.chat ?? { key: `dm-${senderId}`, kind: 'direct', title: senderId }
    return fake.handlers.onMessage({ chat, sender: { id: senderId, name: senderId }, text, mentioned: true, ...extra })
  }
  const gm = async (senderId, text, extra = {}) => {
    const chat = extra.chat ?? { key: 'g1', kind: 'group', title: 'Ops Chat' }
    return fake.handlers.onMessage({ chat, sender: { id: senderId, name: senderId }, text, mentioned: true, ...extra })
  }
  const imTurn = (sessionId, turn = 1) => {
    const last = prompts.at(-1)
    emitEvent(sessionId, 'turn/start', { turn })
    emitEvent(sessionId, 'user/message', { turn, source: { kind: 'user', rpcId: last?.requestId }, content: last?.content ?? [] })
  }
  const setPromptHandler = (fn) => { promptHandler = fn }
  const stop = async () => {
    try { await ctx.dispose() } finally {
      adapters[platform] = originalAdapter
      rmSync(root, { recursive: true, force: true })
    }
  }
  return { rt, ctx, fake, prompts, agentOf, emitEvent, addPairedConn, dm, gm, imTurn, setPromptHandler, home: dataHome, stop }
}

test('turn-notice pure helpers: slash command parsing, usage extraction, redaction, and classification', () => {
  // Slash matching: case-insensitive, bare control commands reject trailing prose, group @otherbot is ignored.
  assert.deepEqual(matchImSlashCommand('/Help', { kind: 'direct', accountName: '@fakebot' }), { name: 'help', arg: '' })
  assert.deepEqual(matchImSlashCommand('/STATUS@fakebot', { kind: 'group', accountName: '@fakebot' }), { name: 'status', arg: '' })
  assert.equal(matchImSlashCommand('/status@otherbot', { kind: 'group', accountName: '@fakebot' }), null)
  assert.equal(matchImSlashCommand('/help me debug this', { kind: 'direct', accountName: '@fakebot' }), null)
  assert.deepEqual(matchImSlashCommand('/new-part', { kind: 'direct', accountName: '@fakebot' }), { name: 'new', arg: '' })
  assert.deepEqual(matchImSlashCommand('/queue do this next', { kind: 'direct', accountName: '@fakebot' }), { name: 'queue', arg: 'do this next' })
  assert.deepEqual(matchImSlashCommand('/steer   change plan', { kind: 'direct', accountName: '@fakebot' }), { name: 'steer', arg: 'change plan' })
  assert.deepEqual(matchImSlashCommand('/bg', { kind: 'direct', accountName: '@fakebot' }), { name: 'background', arg: '' })
  // Display name with spaces (WeCom/DingTalk) does not reject valid @handle commands.
  assert.deepEqual(matchImSlashCommand('/status@mybot', { kind: 'group', accountName: 'DS Assistant' }), { name: 'status', arg: '' })

  // Usage extraction across direct usage, message.usage, and DSH stream chunk format.
  assert.deepEqual(extractTurnUsage({ usage: { outputTokens: 6012, reasoningTokens: 2100 } }), { outputTokens: 6012, reasoningTokens: 2100 })
  assert.deepEqual(extractTurnUsage({ message: { usage: { output_tokens: 4096 } } }), { outputTokens: 4096 })
  assert.deepEqual(extractTurnUsage({ stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { outputTokens: 1234 } } }] }), { outputTokens: 1234 })

  // Sanitization strips HTML pages (with or without <title>, ignoring <style>/<script>), stack frames, and secret-like tokens.
  const htmlErr = '<html><head><title>502 Bad Gateway</title></head><body><h1>502</h1></body></html>'
  assert.equal(sanitizeImReason(htmlErr), '502 Bad Gateway')
  const titlelessHtmlErr = '<!DOCTYPE html>\n<html>\n<style>body{color:red}</style>\n<body><h1>503 Service Unavailable</h1></body>\n</html>'
  assert.equal(sanitizeImReason(titlelessHtmlErr), '503 Service Unavailable')
  assert.equal(sanitizeImReason('Authorization failed with Bearer secret_token_123456\n    at foo.js:12'), 'Authorization failed with [redacted]')
  assert.equal(sanitizeImReason('key sk-proj-fake1234567890ab invalid'), 'key [redacted] invalid')

  assert.equal(formatCompactTokens(850), '850')
  assert.equal(formatCompactTokens(12400), '12.4k')
  assert.equal(formatCompactTokens(128000), '128k')
  assert.equal(formatElapsed(12_000), '12s')
  assert.equal(formatElapsed(135_000), '2m 15s')

  const fakeText = (key, v = {}) => `${key}:${JSON.stringify(v)}`
  assert.equal(formatTokenDetail({ usage: { outputTokens: 0 }, maxTokens: 6553, text: fakeText }), 'cap 6,553 tokens')
  assert.equal(formatTokenDetail({ usage: { outputTokens: 0 }, maxTokens: undefined, text: fakeText }), '')
  assert.equal(formatTokenDetail({ usage: { outputTokens: 0, reasoningTokens: 500 }, maxTokens: 6553, text: fakeText }), 'cap 6,553 tokens, cutOffReasoning:{"count":"500"}')
  assert.match(formatTruncationNotice({ usage: { outputTokens: 6012, reasoningTokens: 1000 }, maxTokens: 6553, wroteText: true, text: fakeText }), /6,012 \/ 6,553 tokens/)
  assert.match(formatTruncationNotice({ usage: { outputTokens: 6553 }, maxTokens: 6553, wroteText: false, text: fakeText }), /cutOffEmpty/)
  assert.match(formatTruncationNotice({ usage: { outputTokens: 0 }, maxTokens: 6553, wroteText: true, text: fakeText }), /cap 6,553 tokens/)
  assert.doesNotMatch(formatTruncationNotice({ usage: { outputTokens: 0 }, maxTokens: 6553, wroteText: true, text: fakeText }), /0 \/ 6,553/)
  assert.match(formatTurnErrorNotice({ code: 'AUTH', status: 401, message: 'sk-fake-value' }, { text: fakeText }), /^turnErrorAuth:/)
  assert.match(formatTurnErrorNotice({ code: 'MISSING_CREDENTIAL', message: 'missing key' }, { text: fakeText }), /^turnErrorAuth:/)
  assert.match(formatTurnErrorNotice({ code: 'ACCOUNT_SIGN_IN_REQUIRED', message: 're-sign in' }, { text: fakeText }), /^turnErrorAuth:/)
  assert.match(formatTurnErrorNotice({ code: 'LOCAL_AGENT_SIGNIN', message: 'codex login' }, { text: fakeText }), /^turnErrorAuth:/)
  assert.match(formatTurnErrorNotice({ code: 'RATE_LIMIT', status: 429 }, { text: fakeText }), /^turnErrorRateLimit:/)
  assert.match(formatTurnErrorNotice({ code: 'CONTEXT_WINDOW_EXCEEDED' }, { text: fakeText }), /^turnErrorOverflow:/)
  // HTTP 413 byte payload (non-token) must NOT be misclassified as token overflow — even when pi-ai maps it to CONTEXT_WINDOW_EXCEEDED.
  assert.match(formatTurnErrorNotice({ code: 'REQUEST_TOO_LARGE', status: 413, message: 'Payload too large (25 MB)' }, { text: fakeText }), /HTTP 413/)
  assert.match(formatTurnErrorNotice({ code: 'CONTEXT_WINDOW_EXCEEDED', status: 413, message: 'Payload too large (25 MB)' }, { text: fakeText }), /HTTP 413/)
  assert.match(formatTurnErrorNotice({ code: 'PROMPT_TOO_LONG', status: 413, message: 'Request body too large' }, { text: fakeText }), /HTTP 413/)
  assert.match(formatHelperErrorNotice({ stopReason: 'max-tokens' }, { text: fakeText }), /^cutOffPartial:/)
  assert.match(formatHelperErrorNotice({ stopReason: 'refusal' }, { text: fakeText }), /^helperErrorRefusal:/)
})

test('IM busy-turn default steers same-user live IM turns (#4090) while queuing idle, cross-user, Desktop, API, and group turns', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addPairedConn()
  conn.paired.push({ id: 'u2', name: 'U2', at: 2 })
  await s.rt.save()

  // 1. Idle Bot DM defaults to 'queue' (no wasted steer-unavailable fallback).
  await s.dm('u1', 'start task 1', { messageId: 'm1' })
  assert.equal(s.prompts.at(-1).mode, 'queue')
  assert.equal(s.prompts.at(-1).content[0].text, 'start task 1')

  // 2. While u1's own clean IM turn is running, u1's ordinary follow-up defaults to 'steer' (#4090).
  s.imTurn('a', 1)
  await s.dm('u1', 'change direction now', { messageId: 'm2' })
  assert.equal(s.prompts.at(-1).mode, 'steer', 'same-user follow-up during own live IM turn defaults to steer')
  assert.equal(s.prompts.at(-1).content[0].text, 'change direction now')

  // 3. Explicit /queue <message> queues even while u1's own turn is running; bare /queue shows usage.
  const countBefore = s.prompts.length
  await s.dm('u1', '/queue', { messageId: 'm3' })
  assert.equal(s.prompts.length, countBefore)
  assert.match(s.fake.sent.at(-1).text, /\/queue/)

  await s.dm('u1', '/queue run after current task', { messageId: 'm4' })
  assert.equal(s.prompts.at(-1).mode, 'queue')
  assert.equal(s.prompts.at(-1).content[0].text, 'run after current task')

  // 3b. Quote-only /queue and /steer forward the quoted payload instead of replying with empty usage.
  await s.dm('u1', '/queue', { messageId: 'm4-q', quote: { text: 'earlier plan' } })
  assert.equal(s.prompts.at(-1).mode, 'queue')
  assert.match(s.prompts.at(-1).content[0].text, /earlier plan/)
  await s.dm('u1', '/steer', { messageId: 'm4-s', quote: { text: 'urgent quote' } })
  assert.equal(s.prompts.at(-1).mode, 'steer')
  assert.match(s.prompts.at(-1).content[0].text, /urgent quote/)

  // 4. Another paired IM user (u2) sending an ordinary message during u1's running turn MUST queue
  //    (never hijack u1's turn and trigger a mixed-origin reply drop).
  await s.dm('u2', 'separate question from u2', { messageId: 'm-u2-1' })
  assert.equal(s.prompts.at(-1).mode, 'queue', 'different IM user must queue instead of steering another user turn')

  // End u1's turn.
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // 5. While a Desktop/Web turn is running, an ordinary IM message MUST queue (never hijack/leak Desktop output).
  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', { turn: 2, source: { kind: 'user', rpcId: 'web:desktop-1' }, content: [{ type: 'text', text: 'desktop work' }] })
  await s.dm('u1', 'im msg during desktop turn', { messageId: 'm-desk' })
  assert.equal(s.prompts.at(-1).mode, 'queue', 'IM message during active Desktop/Web turn must queue')
  s.emitEvent('a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })

  // 6. While an API turn is running, an ordinary IM message MUST queue (never interrupt/black-hole).
  s.emitEvent('a', 'turn/start', { turn: 3 })
  s.emitEvent('a', 'user/message', { turn: 3, source: { kind: 'user', rpcId: 'api:req-1' }, content: [{ type: 'text', text: 'api work' }] })
  await s.dm('u1', 'im msg during api turn', { messageId: 'm-api' })
  assert.equal(s.prompts.at(-1).mode, 'queue', 'IM message during active API turn must queue')
  s.emitEvent('a', 'turn/end', { turn: 3, reason: { kind: 'completed' } })

  // 7. Explicit /steer <message> still works for Bot targets (with idle fallback via channel.js).
  const modesTried = []
  s.setPromptHandler(async (req) => {
    modesTried.push(req.mode)
    if (req.mode === 'steer') throw Object.assign(new Error('not running'), { code: 'session/steer-unavailable' })
  })
  await s.dm('u1', '/steer urgent fix', { messageId: 'm5' })
  assert.deepEqual(modesTried, ['steer', 'queue'], 'explicit /steer falls back cleanly to queue when idle')
  s.setPromptHandler(undefined)

  // 8. Group room target always uses 'queue' (rooms do not steer).
  await s.gm('u1', 'init group', { messageId: 'g-init' })
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'g1', target: { roomId: 'r1' } })
  await s.gm('u1', 'group update', { messageId: 'g-msg-1' })
  assert.equal(s.prompts.at(-1).sessionId, 'r1')
  assert.equal(s.prompts.at(-1).mode, 'queue')
})

test('IM slash commands /help, /status, /new (and /new-part) across Bot DM, Group, unbound, busy, and redelivery', async (t) => {
  const s = await startHarness({ sessionConfig: { provider: 'openai', model: 'gpt-5', maxTokens: 6553 } })
  t.after(s.stop)
  const conn = await s.addPairedConn()

  // 1. /help works without prompting the LLM and lists built-in commands.
  await s.dm('u1', '/help', { messageId: 'cmd-help-1' })
  assert.equal(s.prompts.length, 0)
  const helpMsg = s.fake.sent.at(-1).text
  assert.match(helpMsg, /\/status/)
  assert.match(helpMsg, /\/new/)
  assert.match(helpMsg, /\/queue/)
  assert.match(helpMsg, /\/stop/)
  // Natural prose starting with /help is NOT intercepted.
  await s.dm('u1', '/help me understand this error', { messageId: 'cmd-help-prose' })
  assert.equal(s.prompts.length, 1)
  assert.equal(s.prompts[0].content[0].text, '/help me understand this error')

  // 2. /status shows Bot state, model, context tokens, queued count, and last error (redacted).
  const agentA = s.agentOf('a')
  agentA.status = 'running'
  agentA.inbox.nextTurn = [{ id: 'q1' }]
  s.rt.sessionTokens = () => 12_400
  s.rt.contextRuntime = { resolveWindow: async () => ({ window: 128_000 }) }
  s.rt.state.bots.a.failures = { a: { code: 'RATE_LIMIT', status: 429, message: 'slow down' } }
  await s.dm('u1', '/status', { messageId: 'cmd-status-1' })
  await s.rt.imWhenIdle()
  const statusMsg = s.fake.sent.at(-1).text
  assert.match(statusMsg, /\*\*Chief\*\* — Running/)
  assert.match(statusMsg, /openai\/gpt-5/)
  assert.match(statusMsg, /12\.4k \/ 128k tokens \(10%\)/)
  assert.match(statusMsg, /Queued messages: 1/)
  assert.match(statusMsg, /RATE_LIMIT 429/)
  assert.match(statusMsg, /\/queue/)

  // 2b. /status while a Bot turn is running AND paused on a pending foreground approval card
  //     must surface `statusWaitingCard` instead of letting `running` shadow it.
  const origApprovalsView = s.rt.approvalsView
  s.rt.live.set('a', { turn: 1, since: Date.now() - 15_000 })
  s.rt.approvalsView = () => [{ id: 'ap-fg-1', botId: 'a', sessionId: 'a', answerable: true }]
  await s.dm('u1', '/status', { messageId: 'cmd-status-card' })
  await s.rt.imWhenIdle()
  const waitingCardMsg = s.fake.sent.at(-1).text
  assert.match(waitingCardMsg, /\*\*Chief\*\* — Waiting for your reply on a card/)
  assert.doesNotMatch(waitingCardMsg, /Running/)
  // Background-task approvals (`taskId !== undefined`) do NOT shadow the foreground running state.
  s.rt.approvalsView = () => [{ id: 'ap-bg-1', botId: 'a', sessionId: 'task-1', taskId: 'task-1', answerable: true }]
  await s.dm('u1', '/status', { messageId: 'cmd-status-bg-card' })
  await s.rt.imWhenIdle()
  assert.match(s.fake.sent.at(-1).text, /\*\*Chief\*\* — Running/)
  s.rt.approvalsView = origApprovalsView
  s.rt.live.delete('a')

  // 3. /new calls rt.recoverNewPart with { manual: true, clean: true } and persists seenInbound BEFORE replying.
  let newPartCalls = 0
  let lastNewPartArgs
  s.rt.recoverNewPart = async (botId, sessionId, opts) => {
    newPartCalls += 1
    lastNewPartArgs = { botId, sessionId, opts }
    return { sessionId: 'a-part-2' }
  }
  await s.dm('u1', '/new', { messageId: 'cmd-new-1' })
  assert.equal(newPartCalls, 1)
  assert.deepEqual(lastNewPartArgs, { botId: 'a', sessionId: 'a', opts: { manual: true, clean: true } })
  assert.match(s.fake.sent.at(-1).text, /Started a fresh conversation part with Chief/)
  // Redelivery of the exact same messageId must NOT call recoverNewPart a second time.
  await s.dm('u1', '/new', { messageId: 'cmd-new-1' })
  assert.equal(newPartCalls, 1, 'redelivered /new must be deduplicated')

  // 4. /new while a turn is running maps the refusal cleanly without crashing.
  s.rt.recoverNewPart = async () => { throw new Error('Wait for the current turn to finish before starting a new part') }
  await s.dm('u1', '/new-part', { messageId: 'cmd-new-busy' })
  assert.match(s.fake.sent.at(-1).text, /Send \/stop first, then \/new/)

  // 5. Group /status, /new, and multi-bot @otherbot safety.
  await s.gm('u1', 'bind me', { messageId: 'g-bind' })
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'g1', target: { roomId: 'r1' } })
  // /status@otherbot must NOT be intercepted as our command in a multi-bot group.
  const promptsBeforeOther = s.prompts.length
  await s.gm('u1', '/status@otherbot', { messageId: 'g-otherbot' })
  assert.equal(s.prompts.length, promptsBeforeOther + 1, '/status@otherbot falls through instead of hijacking another bot command')

  await s.gm('u1', '/status@fakebot', { messageId: 'g-status-1' })
  const groupStatus = s.fake.sent.at(-1).text
  assert.match(groupStatus, /\*\*Ops\*\*/)
  assert.match(groupStatus, /Chief, Writer/)

  s.rt.recoverGroupNewPart = async (roomId) => {
    assert.equal(roomId, 'r1')
    return { switched: [{ botId: 'a', name: 'Chief' }], alreadyClean: [], skipped: [{ botId: 'b', name: 'Writer', reason: 'busy' }] }
  }
  await s.gm('u1', '/new', { messageId: 'g-new-1' })
  assert.match(s.fake.sent.at(-1).text, /1 member\(s\).*Writer/)

  // Group /new differentiates switching and failed reasons instead of falsely telling the user to run /stop.
  s.rt.recoverGroupNewPart = async () => ({ switched: [], alreadyClean: [], skipped: [{ botId: 'a', name: 'Chief', reason: 'switching' }] })
  await s.gm('u1', '/new', { messageId: 'g-new-switching' })
  assert.match(s.fake.sent.at(-1).text, /already being started/i)
  assert.doesNotMatch(s.fake.sent.at(-1).text, /\/stop/)

  s.rt.recoverGroupNewPart = async () => ({ switched: [], alreadyClean: [], skipped: [{ botId: 'b', name: 'Writer', reason: 'failed' }] })
  await s.gm('u1', '/new', { messageId: 'g-new-failed' })
  assert.match(s.fake.sent.at(-1).text, /Could not start.*Writer/i)
  assert.doesNotMatch(s.fake.sent.at(-1).text, /\/stop/)

  // 6. Unbound slash commands persist `conn.seenInbound` so redelivery after later binding never executes retroactively.
  const unboundChat = { key: 'g-unbound', kind: 'group', title: 'New Group' }
  await s.gm('u1', '/queue deploy tomorrow', { chat: unboundChat, messageId: 'g-unbound-queue-1' })
  assert.match(s.fake.sent.at(-1).text, /not bound/i)
  await s.gm('u1', '/new', { chat: unboundChat, messageId: 'g-unbound-new-1' })
  assert.match(s.fake.sent.at(-1).text, /not bound/i)
  assert.ok(conn.seenInbound?.some(key => key.endsWith(':g-unbound:g-unbound-queue-1')), 'unbound /queue persists seenInbound receipt')
  assert.ok(conn.seenInbound?.some(key => key.endsWith(':g-unbound:g-unbound-new-1')), 'unbound /new persists seenInbound receipt')
  // Now bind that group and replay the exact same messageIds — neither may execute!
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'g-unbound', target: { roomId: 'r1' } })
  const promptsBeforeReplay = s.prompts.length
  let replayNewCalled = 0
  s.rt.recoverGroupNewPart = async () => { replayNewCalled += 1; return { switched: [], alreadyClean: [], skipped: [] } }
  await s.gm('u1', '/queue deploy tomorrow', { chat: unboundChat, messageId: 'g-unbound-queue-1' })
  await s.gm('u1', '/new', { chat: unboundChat, messageId: 'g-unbound-new-1' })
  assert.equal(s.prompts.length, promptsBeforeReplay, 'redelivered unbound /queue must not enqueue after chat is bound')
  assert.equal(replayNewCalled, 0, 'redelivered unbound /new must not rotate parts after chat is bound')

  // 7. Admitted-but-unflushed /queue or /steer redelivered AFTER chat is unbound must check prior admission
  //    (rejecting retryably with durable: false rather than sending unbound & acking the cursor).
  const flushRaceChat = { key: 'g-unflushed', kind: 'group', title: 'Flush Race' }
  await s.gm('u1', 'init flush race', { chat: flushRaceChat, messageId: 'g-fr-init' })
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'g-unflushed', target: { botId: 'a' } })
  const origFlush = s.ctx.sessions.flush
  s.ctx.sessions.flush = async () => false
  await assert.rejects(
    s.gm('u1', '/queue deploy tonight', { chat: flushRaceChat, messageId: 'g-fr-q1' }),
    err => err?.durable === false,
    'admitted-but-unflushed /queue rejects retryably',
  )
  // Now unbind the chat (preserving pastTargets) before the adapter redelivers g-fr-q1.
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'g-unflushed', target: null })
  s.fake.sent.length = 0
  await assert.rejects(
    s.gm('u1', '/queue deploy tonight', { chat: flushRaceChat, messageId: 'g-fr-q1' }),
    err => err?.durable === false,
    'redelivered /queue after unbinding still checks prior admission and refuses to ack unconfirmed prompt',
  )
  assert.equal(s.fake.sent.length, 0, 'must not send spurious unbound reply for an already-admitted prompt')
  assert.equal(conn.seenInbound?.some(key => key.endsWith(':g-unflushed:g-fr-q1')), false, 'must not mark unconfirmed prompt seen')
  // Once flush succeeds, redelivery confirms cleanly via checkPriorImAdmission() without sending unbound.
  s.ctx.sessions.flush = origFlush
  await s.gm('u1', '/queue deploy tonight', { chat: flushRaceChat, messageId: 'g-fr-q1' })
  assert.equal(s.fake.sent.length, 0, 'confirmed prior admission suppresses spurious unbound reply')
  assert.ok(conn.seenInbound?.some(key => key.endsWith(':g-unflushed:g-fr-q1')), 'confirmed prior admission persists seenInbound')
})

test('IM turn error and output-token truncation notices: Bot DM, Group, redaction, and non-IM/abort/auto-switch suppression', async (t) => {
  const s = await startHarness({ sessionConfig: { provider: 'vllm', model: 'glm', maxTokens: 6553 } })
  t.after(s.stop)
  const conn = await s.addPairedConn()

  // 1. Output-token truncation (`max-tokens`) sends quantified notice with output + reasoning + cap.
  await s.dm('u1', 'write a long runbook', { messageId: 't-trunc-1' })
  s.imTurn('a', 1)
  s.emitEvent('a', 'assistant/message', {
    turn: 1,
    usage: { outputTokens: 6012, reasoningTokens: 1800 },
    message: { content: [{ type: 'text', text: 'Step 1: install' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, 2)
  assert.equal(s.fake.sent[0].text, 'Step 1: install')
  assert.match(s.fake.sent[1].text, /output token limit \(6,012 \/ 6,553 tokens, incl\. 1,800 reasoning\)/)

  // 2. Empty `max-tokens` cutoff (reasoning ate entire budget) uses empty-cutoff notice.
  s.fake.sent.length = 0
  await s.dm('u1', 'think too hard', { messageId: 't-trunc-empty' })
  s.imTurn('a', 2)
  s.emitEvent('a', 'assistant/message', { turn: 2, usage: { outputTokens: 6553 }, message: { content: [] } })
  s.emitEvent('a', 'turn/end', { turn: 2, reason: { kind: 'max-tokens' } })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, 1)
  assert.match(s.fake.sent[0].text, /before writing a reply \(6,553 \/ 6,553 tokens\)/)

  // 2b. Unreported final usage (`outputTokens: 0`) omits `0 /` and displays cap only.
  s.fake.sent.length = 0
  await s.dm('u1', 'stream without usage', { messageId: 't-trunc-zero-usage' })
  s.imTurn('a', 21)
  s.emitEvent('a', 'assistant/message', {
    turn: 21,
    usage: { outputTokens: 0 },
    message: { content: [{ type: 'text', text: 'Partial output' }] },
  })
  s.emitEvent('a', 'turn/end', { turn: 21, reason: { kind: 'max-tokens' } })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, 2)
  assert.match(s.fake.sent[1].text, /output token limit \(cap 6,553 tokens\)/)
  assert.doesNotMatch(s.fake.sent[1].text, /0 \/ 6,553/)

  // 3. Upstream auth error NEVER leaks raw API key / secret token.
  s.fake.sent.length = 0
  await s.dm('u1', 'check auth', { messageId: 't-err-auth' })
  s.imTurn('a', 3)
  s.emitEvent('a', 'turn/end', {
    turn: 3,
    reason: { kind: 'error', error: { status: 401, code: 'AUTH', message: 'Invalid key sk-fake-super-sensitive-key-999' } },
  })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, 1)
  assert.match(s.fake.sent[0].text, /authentication failed/i)
  assert.doesNotMatch(s.fake.sent[0].text, /sk-fake-super-sensitive/)

  // 4. Upstream error containing markdown file link does NOT trigger local file extraction (sent via sendNotice).
  s.fake.sent.length = 0
  let mobileCalled = 0
  s.rt.mobileEndpoint = async () => { mobileCalled += 1; return { mime: 'image/png', bytes: '' } }
  await s.dm('u1', 'check injection', { messageId: 't-err-inject' })
  s.imTurn('a', 4)
  s.emitEvent('a', 'turn/end', {
    turn: 4,
    reason: { kind: 'error', error: { status: 500, message: 'Backend error ![leak](/etc/passwd)' } },
  })
  await s.rt.imWhenIdle()
  assert.equal(mobileCalled, 0, 'turn error notice must never trigger local markdown image/file resolution')
  assert.match(s.fake.sent[0].text, /HTTP 500/)

  // 5. Suppressed cases: user/steer abort, non-IM turn, and auto-switching part NEVER send IM error notices.
  s.fake.sent.length = 0
  await s.dm('u1', 'will abort', { messageId: 't-abort' })
  s.imTurn('a', 5)
  s.emitEvent('a', 'turn/end', { turn: 5, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot-steer' } } })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, 0, 'aborted/steer-cut turn must not emit error notice')

  // Non-IM Web/Desktop turn failing must NOT leak to IM.
  s.emitEvent('a', 'turn/start', { turn: 6 })
  s.emitEvent('a', 'user/message', { turn: 6, source: { kind: 'user', rpcId: 'web:1' }, content: [{ type: 'text', text: 'private web msg' }] })
  s.emitEvent('a', 'turn/end', { turn: 6, reason: { kind: 'error', error: { status: 500, message: 'private web failure' } } })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, 0, 'non-IM turn failure must never leak to IM')

  // Auto-recovering part switch suppresses scary error notice.
  await s.dm('u1', 'will auto switch', { messageId: 't-autoswitch' })
  s.imTurn('a', 7)
  const origIsSwitching = s.rt.isSwitchingPart
  s.rt.isSwitchingPart = (sid) => sid === 'a'
  s.emitEvent('a', 'turn/end', { turn: 7, reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context exceeded' } } })
  s.rt.isSwitchingPart = origIsSwitching
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, 0, 'actively auto-switching turn must not emit error notice')

  // 6. Group chat: IM-originated room failure & helper failure notices forward to IM group,
  //    aborted helper stays silent, and Web-round failure never leaks to IM.
  await s.gm('u1', 'init group notices', { messageId: 'g-not-init' })
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'g1', target: { roomId: 'r1' } })
  s.fake.sent.length = 0
  await s.gm('u1', 'run team check', { messageId: 'g-not-1' })
  s.imTurn('r1', 1)
  // Real groups.js -> say() -> onRoomLine() -> im/index.js pipeline for model failure & helper max-tokens.
  s.rt.noteGroupFailure('r1', 'b', { code: 'RATE_LIMIT', status: 429, message: 'too many requests' })
  await s.rt.subagentFailureNotice('grp-r1-b', { stopReason: 'max-tokens', helper: 'research' })
  await s.rt.subagentFailureNotice('grp-r1-b', { stopReason: 'aborted', helper: 'research' })
  // Group member max-tokens turn/end stashes token usage without duplicate sending, and the
  // subsequent room line carrying turns.js's raw CUT_OFF_NOTE upgrades into one quantified notice.
  s.emitEvent('grp-r1-b', 'turn/start', { turn: 1 })
  s.emitEvent('grp-r1-b', 'user/message', { turn: 1, source: { kind: 'bot', role: 'room' }, content: [{ type: 'text', text: 'reply' }] })
  s.emitEvent('grp-r1-b', 'assistant/message', { turn: 1, usage: { outputTokens: 4096 }, message: { content: [{ type: 'text', text: 'partial' }] } })
  s.emitEvent('grp-r1-b', 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.filter(m => m.chat.key === 'g1' && /output token limit/i.test(m.text)).length, 1, 'member turn/end alone does not double-post ahead of room line')
  s.rt.roomProgress.set('r1', { roomId: 'r1' })
  try {
    await s.rt.postRoomStep('grp-r1-b', {}, 'partial\n\n[cut off at the model\'s output limit; the answer is not complete]')
  } finally {
    s.rt.roomProgress.delete('r1')
  }
  await s.rt.imWhenIdle()
  assert.ok(s.fake.sent.some(m => m.chat.key === 'g1' && m.text === '**Writer**: partial'), 'partial group reply stays clean without raw English bracket marker')
  assert.ok(s.fake.sent.some(m => m.chat.key === 'g1' && m.text.includes('**Writer**:') && /output token limit \(4,096 \/ 6,553 tokens\)/i.test(m.text)), 'upgraded group cutoff notice carries exact quantified token counts')
  assert.ok(s.fake.sent.every(m => !m.text.includes('[cut off at the model\'s output limit')), 'raw internal bracket note is replaced cleanly')
  assert.ok(s.fake.sent.some(m => m.chat.key === 'g1' && m.text.includes('**Writer**:') && /rate-limited|busy/i.test(m.text)), 'IM-originated group member failure notice forwards to IM group')

  // Quantified turns.js bracket cutoff markers (`X of Y output tokens`) also upgrade cleanly without leaking raw brackets.
  s.fake.sent.length = 0
  s.rt.roomProgress.set('r1', { roomId: 'r1' })
  try {
    await s.rt.postRoomStep('grp-r1-b', {}, 'partial 2\n\n[cut off at the model\'s output limit: 4096 of 6553 output tokens; the answer is not complete]')
    await s.rt.postRoomStep('grp-r1-b', {}, '[cut off at the model\'s output limit: 6553 of 6553 output tokens before it wrote anything]')
  } finally {
    s.rt.roomProgress.delete('r1')
  }
  await s.rt.imWhenIdle()
  assert.ok(s.fake.sent.some(m => m.chat.key === 'g1' && m.text === '**Writer**: partial 2'), 'quantified partial group reply strips raw marker cleanly')
  assert.ok(s.fake.sent.some(m => m.chat.key === 'g1' && m.text.includes('**Writer**:') && /output token limit \(4,096 \/ 6,553 tokens\)/i.test(m.text)), 'quantified partial marker upgrades using embedded token counts')
  assert.ok(s.fake.sent.some(m => m.chat.key === 'g1' && m.text.includes('**Writer**:') && /before writing a reply \(6,553 \/ 6,553 tokens\)/i.test(m.text)), 'quantified empty marker upgrades using embedded token counts')
  assert.ok(s.fake.sent.every(m => !m.text.includes('[cut off at the model\'s output limit')), 'quantified raw bracket notes never leak to IM')

  // Web/Desktop input into the group cuts off IM origin so subsequent room failures NEVER leak to IM.
  s.fake.sent.length = 0
  s.emitEvent('r1', 'turn/start', { turn: 2 })
  s.emitEvent('r1', 'user/message', { turn: 2, source: { kind: 'user', rpcId: 'web:room-1' }, content: [{ type: 'text', text: 'private group web msg' }] })
  s.rt.noteGroupFailure('r1', 'b', { code: 'ERROR', status: 500, message: 'private web group error' })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, 0, 'Web/Desktop group round failure must never leak to IM')
})

test('IM slash commands and turn notices render localized Chinese copy when uiLanguage is Chinese', async (t) => {
  const s = await startHarness({ language: 'Chinese', sessionConfig: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8192 } })
  t.after(s.stop)
  await s.addPairedConn()

  await s.dm('u1', '/help', { messageId: 'zh-help' })
  assert.match(s.fake.sent.at(-1).text, /可用 IM 指令/)
  assert.match(s.fake.sent.at(-1).text, /默认插话/)

  await s.dm('u1', '/status', { messageId: 'zh-status' })
  assert.match(s.fake.sent.at(-1).text, /空闲/)
  assert.match(s.fake.sent.at(-1).text, /忙时策略：默认插话/)

  await s.dm('u1', '测试截断', { messageId: 'zh-trunc' })
  s.imTurn('a', 1)
  s.emitEvent('a', 'assistant/message', { turn: 1, usage: { outputTokens: 8192 }, message: { content: [{ type: 'text', text: '一段内容' }] } })
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  await s.rt.imWhenIdle()
  assert.match(s.fake.sent.at(-1).text, /已达到输出 token 上限/)
  assert.match(s.fake.sent.at(-1).text, /8,192 \/ 8,192 tokens/)
})

test('IM default steer recomputes after async awaits to prevent TOCTOU hijacks while honoring explicit /steer', async (t) => {
  let uploadHook
  const fileUploads = {
    uploadStream: async (req) => {
      if (typeof uploadHook === 'function') await uploadHook(req)
      return { receiptId: 'rcpt-1' }
    },
  }
  const s = await startHarness({ fileUploads })
  t.after(s.stop)
  const conn = await s.addPairedConn()
  conn.paired.push({ id: 'u2', name: 'U2', at: 2 })
  await s.rt.save()

  const sendUserCalls = []
  const origSendUser = s.rt.sendUser
  s.rt.sendUser = async (args) => {
    sendUserCalls.push({ sessionId: args.sessionId, mode: args.mode, requestId: args.requestId })
    return origSendUser(args)
  }

  // Helper to seed an active clean IM turn for u1 on Bot A's current foreground session.
  const startU1Turn = async (messageId, turn) => {
    await s.dm('u1', `seed ${messageId}`, { messageId })
    const sid = s.rt.chatOf('a')
    s.imTurn(sid, turn)
    return sid
  }

  // 1. Race across `await env.uploadFile`: u1's turn ends and a Desktop/Web turn starts while uploading.
  await startU1Turn('race-seed-1', 1)
  let releaseUpload
  const uploadEntered = new Promise((resolve) => {
    uploadHook = () => {
      resolve()
      return new Promise((done) => { releaseUpload = done })
    }
  })
  const pendingDesktopRace = s.dm('u1', 'follow-up with file', {
    messageId: 'race-upload-desktop',
    files: [{ name: 'note.txt', data: Buffer.from('hello') }],
  })
  await uploadEntered
  s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  s.emitEvent('a', 'turn/start', { turn: 2 })
  s.emitEvent('a', 'user/message', { turn: 2, source: { kind: 'user', rpcId: 'web:desktop-race' }, content: [{ type: 'text', text: 'desktop work' }] })
  releaseUpload()
  await pendingDesktopRace
  assert.equal(sendUserCalls.at(-1).mode, 'queue', 'ordinary IM message must fall back to queue when Desktop turn starts during uploadFile')
  assert.equal(s.prompts.at(-1).mode, 'queue')
  s.emitEvent('a', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  uploadHook = undefined

  // 2. Race across `await env.uploadFile`: Desktop injects nonImInput into u1's live turn mid-upload.
  await startU1Turn('race-seed-2', 3)
  uploadHook = async () => {
    s.emitEvent('a', 'user/message', { turn: 3, source: { kind: 'user', rpcId: 'web:desktop-inject' }, content: [{ type: 'text', text: 'desktop inject' }] })
  }
  await s.dm('u1', 'follow-up after desktop inject', {
    messageId: 'race-upload-nonim-input',
    files: [{ name: 'note2.txt', data: Buffer.from('world') }],
  })
  assert.equal(sendUserCalls.at(-1).mode, 'queue', 'ordinary IM message must fall back to queue when nonImInput taints live turn during uploadFile')
  assert.equal(s.prompts.at(-1).mode, 'queue')
  s.emitEvent('a', 'turn/end', { turn: 3, reason: { kind: 'completed' } })
  uploadHook = undefined

  // 3. Race across `await env.uploadFile`: Bot A rotates to a new part (`a-part-2`) mid-upload.
  await startU1Turn('race-seed-3', 4)
  uploadHook = async () => {
    s.rt.state.bots.a.sessionId = 'a-part-2'
    s.rt.chatOwners.set('a-part-2', 'a')
  }
  await s.dm('u1', 'follow-up during part switch', {
    messageId: 'race-upload-part-switch',
    files: [{ name: 'note3.txt', data: Buffer.from('part') }],
  })
  assert.equal(sendUserCalls.at(-1).mode, 'queue', 'ordinary IM message must fall back to queue when foreground part rotates during uploadFile')
  assert.equal(s.prompts.at(-1).sessionId, 'a-part-2')
  assert.equal(s.prompts.at(-1).mode, 'queue')
  s.emitEvent('a', 'turn/end', { turn: 4, reason: { kind: 'completed' } })
  uploadHook = undefined

  // 4. Race across `await checkPriorImAdmission()`: u1's turn ends and u2's turn starts during admission scan.
  const activeSid = await startU1Turn('race-seed-4', 5)
  const origFindAdmitted = s.rt.findAdmittedForSend
  let injectedU2 = false
  s.rt.findAdmittedForSend = async (args) => {
    if (!injectedU2 && typeof args?.requestId === 'string' && args.requestId.endsWith(':race-prior-u2')) {
      injectedU2 = true
      s.emitEvent(activeSid, 'turn/end', { turn: 5, reason: { kind: 'completed' } })
      await s.dm('u2', 'u2 starts own turn', { messageId: 'u2-turn-seed' })
      s.imTurn(activeSid, 6)
    }
    return origFindAdmitted(args)
  }
  await s.dm('u1', 'u1 message racing u2 turn', { messageId: 'race-prior-u2' })
  s.rt.findAdmittedForSend = origFindAdmitted
  assert.equal(injectedU2, true)
  assert.equal(sendUserCalls.at(-1).mode, 'queue', 'ordinary IM message must fall back to queue when u2 starts a turn during checkPriorImAdmission')
  assert.equal(s.prompts.at(-1).mode, 'queue')
  s.emitEvent(activeSid, 'turn/end', { turn: 6, reason: { kind: 'completed' } })

  // 5. Race inside `rt.sendUser` (after processInboundInner passed `mode: 'steer'`): Desktop turn starts
  //    while `sendUser` awaits `findAdmittedForSend`, and `canSteer` still degrades prompt to `queue`.
  await startU1Turn('race-seed-5', 7)
  let sendUserScanHit = false
  s.rt.findAdmittedForSend = async (args) => {
    if (!sendUserScanHit && args?.targetOnly !== true && typeof args?.requestId === 'string' && args.requestId.endsWith(':race-inside-senduser')) {
      sendUserScanHit = true
      s.emitEvent(activeSid, 'turn/end', { turn: 7, reason: { kind: 'completed' } })
      s.emitEvent(activeSid, 'turn/start', { turn: 8 })
      s.emitEvent(activeSid, 'user/message', { turn: 8, source: { kind: 'user', rpcId: 'web:inside-senduser' }, content: [{ type: 'text', text: 'desktop late' }] })
    }
    return origFindAdmitted(args)
  }
  await s.dm('u1', 'message racing sendUser internal await', { messageId: 'race-inside-senduser' })
  s.rt.findAdmittedForSend = origFindAdmitted
  assert.equal(sendUserScanHit, true)
  assert.equal(sendUserCalls.at(-1).mode, 'steer', 'processInboundInner saw clean IM turn when invoking sendUser')
  assert.equal(s.prompts.at(-1).mode, 'queue', 'sendUser canSteer guard must degrade steer to queue when foreign turn starts during sendUser awaits')
  s.emitEvent(activeSid, 'turn/end', { turn: 8, reason: { kind: 'completed' } })

  // 6. Explicit `/steer` STILL honors explicit override even if turn state changes during async `uploadFile`.
  await startU1Turn('race-seed-6', 9)
  uploadHook = async () => {
    s.emitEvent(activeSid, 'turn/end', { turn: 9, reason: { kind: 'completed' } })
    s.emitEvent(activeSid, 'turn/start', { turn: 10 })
    s.emitEvent(activeSid, 'user/message', { turn: 10, source: { kind: 'user', rpcId: 'web:desktop-override' }, content: [{ type: 'text', text: 'desktop override' }] })
  }
  await s.dm('u1', '/steer urgent override', {
    messageId: 'race-explicit-steer',
    files: [{ name: 'urgent.txt', data: Buffer.from('now') }],
  })
  assert.equal(sendUserCalls.at(-1).mode, 'steer', 'explicit /steer must still pass mode: steer across async awaits')
  assert.equal(s.prompts.at(-1).mode, 'steer')
  s.emitEvent(activeSid, 'turn/end', { turn: 10, reason: { kind: 'completed' } })
  uploadHook = undefined
})

test('Weixin IM default steer recomputes after async rememberWeixinRequest save', async (t) => {
  const s = await startHarness({
    platform: 'weixin',
    adapterExtra: {
      buttons: false,
      async loginStart() { return { loginId: 'wx-l1', qr: 'weixin://qr/test', expiresAt: Date.now() + 60_000 } },
      async loginWait() {
        return {
          status: 'done',
          connection: { settings: { baseUrl: 'http://ilink/' }, secrets: { token: 'wx-tok' }, account: { id: 'wx-bot', name: 'wxbot' } },
          owner: { id: 'u1', name: 'U1' },
        }
      },
    },
  })
  t.after(s.stop)
  await s.rt.imEndpoint('im-login-start', { platform: 'weixin', botId: 'a' })
  await s.rt.imEndpoint('im-login-wait', { platform: 'weixin', botId: 'a', loginId: 'wx-l1' })
  await s.rt.imWhenIdle()

  const sendUserCalls = []
  const origSendUser = s.rt.sendUser
  s.rt.sendUser = async (args) => {
    sendUserCalls.push({ sessionId: args.sessionId, mode: args.mode, requestId: args.requestId })
    return origSendUser(args)
  }

  await s.dm('u1', 'wx seed', { messageId: 'wx-seed-1', chat: { key: 'u1', kind: 'direct', title: 'U1' } })
  s.imTurn('a', 1)

  const origSave = s.rt.save
  let racedSave = false
  s.rt.save = async (opts) => {
    if (!racedSave && opts?.required === true) {
      racedSave = true
      s.emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
      s.emitEvent('a', 'turn/start', { turn: 2 })
      s.emitEvent('a', 'user/message', { turn: 2, source: { kind: 'user', rpcId: 'api:wx-race' }, content: [{ type: 'text', text: 'api work' }] })
    }
    return origSave(opts)
  }
  await s.dm('u1', 'wx follow-up during save race', { messageId: 'wx-race-1', chat: { key: 'u1', kind: 'direct', title: 'U1' } })
  s.rt.save = origSave

  assert.equal(racedSave, true)
  assert.equal(sendUserCalls.at(-1).mode, 'queue', 'Weixin ordinary message must fall back to queue when API turn starts during rememberWeixinRequest save')
  assert.equal(s.prompts.at(-1).mode, 'queue')
})

const stealDiskLock = (home, tag = 'host-b') => {
  writeFileSync(join(home, 'state.lock'), JSON.stringify({
    pid: process.pid + 100000,
    host: tag,
    token: `${tag}-token`,
    at: Date.now(),
  }))
}

test('IM slash commands (/status, /new, unbound /queue & /steer), sendUser steer, and turn notices honor write-lease gating after disk lock loss', async (t) => {
  const s = await startHarness({ sessionConfig: { provider: 'openai', model: 'gpt-5', maxTokens: 6553 } })
  t.after(s.stop)
  const conn = await s.addPairedConn()
  const liveConn = () => s.rt.state.im.connections[conn.id]

  const releaseAndReclaim = async () => {
    await s.rt.refresh()
    await s.rt.imWhenIdle()
    rmSync(join(s.home, 'state.lock'), { force: true })
    await s.rt.refresh()
    await s.rt.imWhenIdle()
    s.fake.sent.length = 0
  }

  // 1. /status suspended across contextRuntime.resolveWindow rejects with ELOCKLOST after silent lock loss.
  s.agentOf('a')
  s.rt.sessionTokens = () => 10_000
  let statusWindowHit = false
  s.rt.contextRuntime = {
    resolveWindow: async () => {
      statusWindowHit = true
      stealDiskLock(s.home, 'host-b-status')
      return { window: 128_000 }
    },
  }
  await assert.rejects(
    s.dm('u1', '/status', { messageId: 'lease-status-1' }),
    err => err?.code === 'ELOCKLOST' && err?.staleRunner === true,
    '/status must reject with ELOCKLOST when write lease is lost during resolveWindow',
  )
  assert.equal(statusWindowHit, true, 'resolveWindow hook must execute during /status')
  assert.equal(s.fake.sent.length, 0, '/status must not send a reply after write-lease loss')
  assert.equal(liveConn().seenInbound?.some(key => key.endsWith(':dm-u1:lease-status-1')) ?? false, false, '/status must not persist seenInbound after write-lease loss')
  s.rt.contextRuntime = { resolveWindow: async () => ({ window: 128_000 }) }
  await releaseAndReclaim()

  // 2a. /new (Bot DM) rejects with ELOCKLOST if write lease is lost during recoverNewPart (success path).
  let newOkHit = false
  s.rt.recoverNewPart = async () => {
    newOkHit = true
    stealDiskLock(s.home, 'host-b-new-ok')
    return { sessionId: 'a-part-2' }
  }
  await assert.rejects(
    s.dm('u1', '/new', { messageId: 'lease-new-ok' }),
    err => err?.code === 'ELOCKLOST' && err?.staleRunner === true,
    '/new must reject with ELOCKLOST when write lease is lost during recoverNewPart',
  )
  assert.equal(newOkHit, true)
  assert.equal(s.fake.sent.length, 0, '/new must not send newPartStarted after write-lease loss')
  assert.equal(liveConn().seenInbound?.some(key => key.endsWith(':dm-u1:lease-new-ok')) ?? false, false, '/new must not persist seenInbound after write-lease loss')
  await releaseAndReclaim()

  // 2b. /new (Bot DM) rejects with ELOCKLOST instead of swallowing lock-loss read-only errors into a reply.
  let newErrHit = false
  s.rt.recoverNewPart = async () => {
    newErrHit = true
    stealDiskLock(s.home, 'host-b-new-err')
    throw new Error('Cannot save: read-only or lock lost')
  }
  await assert.rejects(
    s.dm('u1', '/new', { messageId: 'lease-new-err' }),
    err => err?.code === 'ELOCKLOST' && err?.staleRunner === true,
    '/new catch block must reject with ELOCKLOST instead of sending newPartReadOnly on lock loss',
  )
  assert.equal(newErrHit, true)
  assert.equal(s.fake.sent.length, 0, '/new must not send error reply after write-lease loss')
  assert.equal(liveConn().seenInbound?.some(key => key.endsWith(':dm-u1:lease-new-err')) ?? false, false)
  await releaseAndReclaim()

  // 2c. /new (Group) rejects with ELOCKLOST if write lease is lost during recoverGroupNewPart.
  await s.gm('u1', 'seed group for lease', { messageId: 'lease-g-seed' })
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'g1', target: { roomId: 'r1' } })
  s.fake.sent.length = 0
  let groupNewHit = false
  s.rt.recoverGroupNewPart = async () => {
    groupNewHit = true
    stealDiskLock(s.home, 'host-b-group-new')
    throw new Error('Cannot save: read-only or lock lost')
  }
  await assert.rejects(
    s.gm('u1', '/new', { messageId: 'lease-group-new' }),
    err => err?.code === 'ELOCKLOST' && err?.staleRunner === true,
    'group /new must reject with ELOCKLOST when write lease is lost during recoverGroupNewPart',
  )
  assert.equal(groupNewHit, true)
  assert.equal(s.fake.sent.length, 0)
  assert.equal(liveConn().seenInbound?.some(key => key.endsWith(':g1:lease-group-new')) ?? false, false)
  await releaseAndReclaim()

  // 3. Unbound /queue and /steer suspended across checkPriorImAdmission reject with ELOCKLOST on lock loss.
  const unboundChat = { key: 'g-lease-unbound', kind: 'group', title: 'Unbound Lease' }
  await s.gm('u1', 'register chat', { chat: unboundChat, messageId: 'lease-unb-seed' })
  s.fake.sent.length = 0
  const origFindAdmitted = s.rt.findAdmittedForSend
  let unbQueueHit = false
  s.rt.findAdmittedForSend = async (args) => {
    if (typeof args?.requestId === 'string' && args.requestId.endsWith(':lease-unb-q')) {
      unbQueueHit = true
      stealDiskLock(s.home, 'host-b-unb-q')
    }
    return origFindAdmitted(args)
  }
  await assert.rejects(
    s.gm('u1', '/queue check later', { chat: unboundChat, messageId: 'lease-unb-q' }),
    err => err?.code === 'ELOCKLOST' && err?.staleRunner === true,
    'unbound /queue must reject with ELOCKLOST when write lease is lost during checkPriorImAdmission',
  )
  assert.equal(unbQueueHit, true)
  assert.equal(s.fake.sent.length, 0)
  assert.equal(liveConn().seenInbound?.some(key => key.endsWith(':g-lease-unbound:lease-unb-q')) ?? false, false)
  s.rt.findAdmittedForSend = origFindAdmitted
  await releaseAndReclaim()

  let unbSteerHit = false
  s.rt.findAdmittedForSend = async (args) => {
    if (typeof args?.requestId === 'string' && args.requestId.endsWith(':lease-unb-s')) {
      unbSteerHit = true
      stealDiskLock(s.home, 'host-b-unb-s')
    }
    return origFindAdmitted(args)
  }
  await assert.rejects(
    s.gm('u1', '/steer check now', { chat: unboundChat, messageId: 'lease-unb-s' }),
    err => err?.code === 'ELOCKLOST' && err?.staleRunner === true,
    'unbound /steer must reject with ELOCKLOST when write lease is lost during checkPriorImAdmission',
  )
  assert.equal(unbSteerHit, true)
  assert.equal(s.fake.sent.length, 0)
  assert.equal(liveConn().seenInbound?.some(key => key.endsWith(':g-lease-unbound:lease-unb-s')) ?? false, false)
  s.rt.findAdmittedForSend = origFindAdmitted
  await releaseAndReclaim()

  // 4. Busy-turn default steer aborts via beforePrompt BEFORE sessionController.prompt if write lease is lost
  //    during rt.sendUser's internal awaits.
  await s.dm('u1', 'seed active turn', { messageId: 'lease-steer-seed' })
  s.imTurn('a', 101)
  const promptsBeforeLoss = s.prompts.length
  const origDrainNotes = s.rt.drainPendingNotes
  let drainNotesHit = false
  s.rt.drainPendingNotes = async (...args) => {
    drainNotesHit = true
    stealDiskLock(s.home, 'host-b-senduser')
    return origDrainNotes?.(...args)
  }
  await assert.rejects(
    s.dm('u1', 'steer while lease drops', { messageId: 'lease-steer-drop' }),
    err => err?.code === 'ELOCKLOST' && err?.staleRunner === true,
    'ordinary busy-turn steer must abort before prompt() when write lease is lost inside sendUser',
  )
  s.rt.drainPendingNotes = origDrainNotes
  assert.equal(drainNotesHit, true)
  assert.equal(s.prompts.length, promptsBeforeLoss, 'sessionController.prompt must NOT be called after write-lease loss inside sendUser')
  assert.equal(liveConn().seenInbound?.some(key => key.endsWith(':dm-u1:lease-steer-drop')) ?? false, false)

  // 5. Turn error, truncation, and group failure notices drop silently via originStillValid (isRunnerEpochLive) after silent disk lock loss.
  s.fake.sent.length = 0
  s.emitEvent('a', 'turn/end', {
    turn: 101,
    reason: { kind: 'error', error: { status: 500, message: 'boom after lock loss' } },
  })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, 0, 'turn error notice must not send after silent disk lock loss')

  await releaseAndReclaim()
  await s.dm('u1', 'seed trunc turn', { messageId: 'lease-trunc-seed' })
  s.imTurn('a', 102)
  s.fake.sent.length = 0
  stealDiskLock(s.home, 'host-b-trunc')
  s.emitEvent('a', 'assistant/message', {
    turn: 102,
    usage: { outputTokens: 6553 },
    message: { content: [] },
  })
  s.emitEvent('a', 'turn/end', { turn: 102, reason: { kind: 'max-tokens' } })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, 0, 'truncation notice must not send after silent disk lock loss')

  await releaseAndReclaim()
  await s.gm('u1', 'seed group notice lease', { messageId: 'lease-grp-notice-seed' })
  s.imTurn('r1', 103)
  s.fake.sent.length = 0
  stealDiskLock(s.home, 'host-b-grp-notice')
  s.rt.noteGroupFailure('r1', 'b', { code: 'RATE_LIMIT', status: 429, message: 'rate limited after lock loss' })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, 0, 'group failure notice must not send after silent disk lock loss')
})
