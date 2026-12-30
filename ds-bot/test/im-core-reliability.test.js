import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { fakeContext } from './fake-ctx.js'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])

const waitFor = async (fn, { tries = 80, step = 15, label = 'condition' } = {}) => {
  for (let i = 0; i < tries; i += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await delay(step)
  }
  throw new Error(`timed out waiting for ${label}`)
}

// Keep a ref'd timer alive while awaiting a bare Promise resolved by an unref'd
// production debounce timer (e.g. IM runtime persistence) so Node 22 does not drain
// the event loop prematurely before the debounce fires.
const awaitWithKeepAlive = (promise, label, ms = 10_000) => {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms)
    }),
  ]).finally(() => { clearTimeout(timer) })
}

const makeFakeAdapter = ({
  id = 'telegram',
  buttons = true,
  withSendImage = true,
  withSendFile = true,
  withStopTyping = true,
  onEdit,
  onTyping,
  onConnect,
} = {}) => {
  const sent = []
  const images = []
  const files = []
  const edited = []
  const typed = []
  const stoppedTyping = []
  const fails = []
  const sends = new EventEmitter()
  let nextMessage = 0
  const adapter = {
    id,
    buttons,
    sent,
    images,
    files,
    edited,
    typed,
    stoppedTyping,
    fails,
    handlers: null,
    allHandlers: [],
    env: null,
    connects: 0,
    stopped: 0,
    async check() {
      return { account: { id: 'bot1', name: '@fakebot' } }
    },
    connect(fields, env, handlers) {
      adapter.handlers = handlers
      adapter.allHandlers.push(handlers)
      adapter.env = env
      adapter.connects += 1
      onConnect?.(fields, env, handlers)
      handlers.onStatus({ state: 'ready', account: { id: 'bot1', name: '@fakebot' } })
      const handle = {
        send: async (chat, body) => {
          const messageId = String(++nextMessage)
          const record = { chat, messageId, ...body }
          sent.push(record)
          sends.emit('send', record)
          const next = fails.shift()
          if (next !== undefined) throw next
          return { messageId }
        },
        edit: async (chat, messageId, body) => {
          edited.push({ chat, messageId, ...body })
          if (onEdit) return onEdit(chat, messageId, body)
        },
        typing: async (chat) => {
          typed.push(chat)
          if (onTyping) return onTyping(chat)
        },
        ...(withStopTyping ? {
          stopTyping: async (chat) => {
            stoppedTyping.push(chat)
          },
        } : {}),
        ...(withSendImage ? {
          sendImage: async (chat, image) => {
            const messageId = `img-${++nextMessage}`
            images.push({ chat, image, messageId })
            return { messageId }
          },
        } : {}),
        ...(withSendFile ? {
          sendFile: async (chat, file) => {
            const messageId = `file-${++nextMessage}`
            files.push({ chat, file, messageId })
            return { messageId }
          },
        } : {}),
        stop: () => {
          adapter.stopped += 1
        },
      }
      adapter.handle = handle
      return handle
    },
  }
  return adapter
}

async function startHarness({ platform = 'telegram', adapter, workspace, seed, home } = {}) {
  const root = home === undefined ? mkdtempSync(join(tmpdir(), 'dsb-im-core-')) : undefined
  const dataHome = home ?? join(root, 'home')
  const workDir = workspace ?? (root !== undefined ? join(root, 'workspace') : mkdtempSync(join(tmpdir(), 'dsb-im-work-')))
  mkdirSync(dataHome, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  const initial = seed ?? {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', workDir, createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', workDir, createdAt: 2 },
    },
    rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'everyone', admin: 'a', named: true, log: [], seq: 0 } },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: { workspace: workDir },
    revision: 0,
  }
  writeFileSync(join(dataHome, 'state.json'), JSON.stringify(initial))

  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, workspace: { path: workDir }, requestHeader: () => undefined },
        followup(message) {
          this.lastFollowup = message
          this.followed = (this.followed ?? 0) + 1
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
  ctx.get = name => (name === 'agents' ? agents : realGet(name))

  const fake = adapter ?? makeFakeAdapter({ id: platform })
  const originalAdapter = adapters[platform]
  adapters[platform] = fake
  const rt = createRuntime(ctx, { home: dataHome })
  await rt.load()
  await rt.imWhenIdle()

  const emitEvent = (sessionId, type, data = {}) => {
    const session = agentOf(sessionId).session
    for (const listener of ctx.listeners.get('session/event') ?? []) listener(session, { type, data })
  }
  const addConn = async () => rt.imEndpoint('im-add', { platform, botId: 'a', fields: { token: 'tok-1234' } })
  const dm = async (senderId, text, extra = {}) => {
    const chat = extra.chat ?? { key: `dm-${senderId}`, kind: 'direct', title: senderId }
    return fake.handlers.onMessage({ chat, sender: { id: senderId, name: senderId }, text, mentioned: true, ...extra })
  }
  const imTurn = (sessionId) => {
    const last = prompts.at(-1)
    emitEvent(sessionId, 'turn/start', { turn: 1 })
    emitEvent(sessionId, 'user/message', { source: { kind: 'user', rpcId: last?.requestId }, content: last?.content ?? [] })
  }
  const stop = async () => {
    try { await ctx.dispose() } finally {
      adapters[platform] = originalAdapter
      if (root !== undefined) rmSync(root, { recursive: true, force: true })
    }
  }
  return { root, home: dataHome, workDir, ctx, rt, fake, prompts, agentOf, emitEvent, addConn, dm, imTurn, stop }
}

test('lock-loss stops runners, blocks in-flight persistRuntime writes, and takeover reloads fresh im/<id>.json', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)

  // Persist initial offset 10 from host A.
  s.fake.env.runtime.set({ offset: 10 })
  await waitFor(() => existsSync(runtimeFile) && JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset === 10, { label: 'initial offset written' })

  // Park an in-flight write of offset 11 at the rename barrier while simulating lock loss.
  let barrierHit
  const atBarrier = new Promise(resolve => { barrierHit = resolve })
  let releaseBarrier
  const gate = new Promise(resolve => { releaseBarrier = resolve })
  s.rt.imRuntimeWriteBarrier = async () => {
    barrierHit()
    await gate
  }
  s.fake.env.runtime.set({ offset: 11 })
  await awaitWithKeepAlive(atBarrier, 'imRuntimeWriteBarrier (lock-loss)')

  // Simulate another host taking over state.lock and updating im/<id>.json to offset 99 & viewCodeSeq 42.
  const otherLockPath = join(s.home, 'state.lock')
  writeFileSync(otherLockPath, JSON.stringify({ pid: process.pid + 100000, host: 'other-host', at: Date.now() }))
  writeFileSync(runtimeFile, JSON.stringify({
    runtime: { offset: 99 },
    cards: {},
    viewCodeSeq: 42,
    legacyViewCodeCutoff: 42,
    privacyCardsScrubbed: true,
  }))
  const realReadOnly = s.rt.readOnly
  s.rt.readOnly = () => 'held by other host'

  // Release the parked write; persistRuntime must see lock loss before replaceFile and NOT clobber offset 99.
  releaseBarrier()
  s.rt.imRuntimeWriteBarrier = undefined
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  assert.equal(s.fake.stopped, 1, 'lock loss stopped active runner')
  assert.equal(JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime.offset, 99, 'parked write did not clobber disk after lock loss')

  // Simulate lock release and takeover by this host.
  rmSync(otherLockPath, { force: true })
  s.rt.readOnly = realReadOnly
  await s.rt.refresh()
  await s.rt.imWhenIdle()

  assert.equal(s.fake.connects, 2, 'takeover restarted runner')
  assert.equal(s.fake.env.runtime.get().offset, 99, 're-acquiring lock reloaded fresh offset from disk instead of stale cache')
})

test('15s reconcile loop refreshes a read-only standby host even with 0 initial connections', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const s = await startHarness()
  t.after(s.stop)
  let refreshes = 0
  const realRefresh = s.rt.refresh
  s.rt.refresh = async () => {
    refreshes += 1
    return realRefresh()
  }

  // Writable host with 0 connections stays idle on 15s tick.
  t.mock.timers.tick(15_000)
  await delay(10)
  assert.equal(refreshes, 0, 'writable host with 0 connections skips unnecessary refresh')

  // Read-only standby host with 0 connections still refreshes on 15s tick.
  const realReadOnly = s.rt.readOnly
  s.rt.readOnly = () => 'held elsewhere'
  t.mock.timers.tick(15_000)
  await waitFor(() => refreshes >= 1, { label: 'standby refresh' })
  assert.equal(refreshes, 1)
  s.rt.readOnly = realReadOnly
})

test('stale runner onStatus after stop never overwrites live runner status or removed connection status', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const firstHandlers = s.fake.allHandlers[0]
  assert.equal(s.rt.imStatusView()[conn.id].state, 'ready')

  // Restart via im-update to get a second live runner.
  await s.rt.imEndpoint('im-update', { id: conn.id, botId: 'b' })
  assert.equal(s.fake.allHandlers.length, 2)
  assert.equal(s.rt.imStatusView()[conn.id].state, 'ready')

  // Late error status from superseded runner #1 must be ignored.
  firstHandlers.onStatus({ state: 'error', error: 'stale runner disconnect' })
  assert.equal(s.rt.imStatusView()[conn.id].state, 'ready')

  // Removing the connection also ignores late onStatus from runner #2.
  const secondHandlers = s.fake.allHandlers[1]
  await s.rt.imEndpoint('im-remove', { id: conn.id })
  secondHandlers.onStatus({ state: 'ready' })
  assert.equal(s.rt.imStatusView()[conn.id], undefined)
})

test('im-chat remove clears failedSends, sendStatuses, pendingSends, queues and caps removedChatTargets globally at 256', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'hi')
  s.imTurn('a')
  // Trigger a permanent send error on dm-u1 so failedSends + sendStatuses are populated.
  s.fake.fails.push(Object.assign(new Error('403 forbidden'), { status: 403, permanent: true }))
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'will fail' }] } })
  await waitFor(() => s.rt.imStatusView()[conn.id]?.state === 'error', { label: 'send error recorded' })

  // Also queue a retrying send with long retryAfter on the same chat.
  s.fake.fails.push(Object.assign(new Error('429'), { status: 429, retryAfter: 30 }))
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'will retry' }] } })
  await waitFor(() => s.fake.sent.some(m => m.text === 'will retry'), { label: 'retrying send attempted' })

  // Removing the chat must clear sendStatuses, failedSends, and retrying queue cleanly.
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'dm-u1', remove: true })
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'ready', 'send status for removed chat was cleared')

  // Calling im-retry must NOT re-send the removed chat's dropped jobs.
  const sentBefore = s.fake.sent.length
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, sentBefore, 'dropped jobs from removed chat are not retried')

  // Global cap of 256 entries across many removed chats while preserving current: true entries.
  one.removedChatTargets = []
  for (let i = 0; i < 270; i += 1) {
    one.chats[`grp-${i}`] = {
      kind: 'group',
      title: `G${i}`,
      target: { botId: 'a' },
      pastTargets: ['b'],
      at: i + 1,
    }
    await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: `grp-${i}`, remove: true })
  }
  assert.ok(one.removedChatTargets.length <= 256, `removedChatTargets exceeded 256: ${one.removedChatTargets.length}`)
  assert.ok(one.removedChatTargets.some(item => item.chatKey === 'grp-269' && item.current === true), 'latest chat current entry is preserved')
})

test('drainQueue honors retryAfter === 0 immediately without falling back to 5s backoff', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0
  s.fake.fails.push(Object.assign(new Error('rate limited'), { status: 429, retryAfter: 0 }))
  const startedAt = Date.now()
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'fast-retry' }] } })
  await waitFor(() => s.fake.sent.filter(m => m.text === 'fast-retry').length === 2, { tries: 40, step: 20, label: 'retryAfter 0 redelivered quickly' })
  assert.ok(Date.now() - startedAt < 2000, 'retryAfter: 0 must not fall back to 5s backoff')
})

test('beforeSend liveness guards drop stale q:/v:/s: cards on im-retry and inFlightCards never leaks on failed sends', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await s.dm('u1', 'ask me')
  s.imTurn('a')
  s.fake.sent.length = 0

  // 1. Open question, view, and secret cards whose first sends all fail permanently into failedSends.
  s.fake.fails.push(
    Object.assign(new Error('fail-q'), { permanent: true }),
    Object.assign(new Error('fail-s'), { permanent: true }),
    Object.assign(new Error('fail-v'), { permanent: true }),
  )
  s.rt.state.questions.a = { id: 'q-stale', question: 'Stale Q?', options: [{ label: 'Yes' }], askedAt: 1 }
  s.rt.state.secretRequests = { a: [{ id: 's-stale', name: 'STALE_KEY', purpose: 'p', status: 'pending', askedAt: 1 }] }
  s.rt.state.views.a = { id: 'v-stale', title: 'Stale V', view: { type: 'confirm', id: 'ok' }, imOrigin: { connId: conn.id, chatKey: 'dm-u1', senderId: 'u1', binding: 'bot:a' }, askedAt: 1 }
  await s.rt.save()
  await waitFor(() => s.fake.sent.length === 3, { label: 'all 3 cards attempted' })
  await s.rt.imWhenIdle()

  // Settle all three on desktop before im-retry.
  delete s.rt.state.questions.a
  s.rt.state.secretRequests.a[0].status = 'filled'
  delete s.rt.state.views.a
  await s.rt.save()
  await s.rt.imWhenIdle()

  // Calling im-retry must drop all 3 stale cards instead of re-sending them.
  const sentBefore = s.fake.sent.length
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, sentBefore, 'stale q:/v:/s: cards must not be sent on im-retry')

  // Verify settleGone pruned the failed settled cards (no inFlightCards leak).
  await delay(500)
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)
  const disk = JSON.parse(readFileSync(runtimeFile, 'utf8'))
  assert.equal(disk.cards['q:q-stale'], undefined, 'failed settled q: card was pruned without inFlightCards leak')
  assert.equal(disk.cards['s:s-stale'], undefined, 'failed settled s: card was pruned without inFlightCards leak')
})

test('settledEdits retries transient 429 errors up to 3 attempts and marks permanent errors edited', async (t) => {
  let editCalls = 0
  const editErrors = [
    Object.assign(new Error('429 Too Many Requests'), { status: 429 }),
    Object.assign(new Error('429 Too Many Requests'), { status: 429 }),
    undefined,
  ]
  const fake = makeFakeAdapter({
    onEdit: async () => {
      editCalls += 1
      const err = editErrors.shift()
      if (err !== undefined) throw err
    },
  })
  const s = await startHarness({ adapter: fake })
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await s.dm('u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0

  s.rt.state.questions.a = { id: 'q-edit', question: 'Pick?', options: [{ label: 'One' }], askedAt: 1 }
  await s.rt.save()
  await waitFor(() => s.fake.sent.some(m => /Pick\?/.test(m.text)), { label: 'question card delivered' })
  await s.rt.imWhenIdle()

  // Settle on desktop -> attempt 1 fails with 429; entry.edited must remain unset.
  delete s.rt.state.questions.a
  await s.rt.save()
  await s.rt.imWhenIdle()
  assert.equal(editCalls, 1)

  // Next onSaved -> attempt 2 fails with 429.
  await s.rt.save()
  await s.rt.imWhenIdle()
  assert.equal(editCalls, 2)

  // Next onSaved -> attempt 3 succeeds and marks entry.edited = true!
  await s.rt.save()
  await s.rt.imWhenIdle()
  assert.equal(editCalls, 3)

  // Further saves must NOT re-edit.
  await s.rt.save()
  await s.rt.imWhenIdle()
  assert.equal(editCalls, 3)

  // Permanent error ("message is not modified") marks edited immediately on attempt 1.
  editCalls = 0
  editErrors.push(new Error('Bad Request: message is not modified'))
  await s.dm('u1', 'hi again')
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-perm', question: 'Perm?', options: [{ label: 'Ok' }], askedAt: 2 }
  await s.rt.save()
  await waitFor(() => s.fake.sent.some(m => /Perm\?/.test(m.text)), { label: 'second question delivered' })
  await s.rt.imWhenIdle()
  delete s.rt.state.questions.a
  await s.rt.save()
  await s.rt.imWhenIdle()
  assert.equal(editCalls, 1)
  await s.rt.save()
  await s.rt.imWhenIdle()
  assert.equal(editCalls, 1, 'permanent edit error must not retry')
})

test('answerApprovalCard settles and edits card on bot/stale', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await s.dm('u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0

  // Dispatch a fake approval card via rt.approvalsView and force answerApproval to throw bot/stale.
  const realApprovalsView = s.rt.approvalsView
  const realAnswerApproval = s.rt.answerApproval
  s.rt.approvalsView = () => [{ id: 'ap-stale', botId: 'a', tool: 'bash', reason: 'run cmd' }]
  s.rt.answerApproval = () => { throw Object.assign(new Error('already answered'), { code: 'bot/stale' }) }
  await s.rt.save()
  await waitFor(() => s.fake.sent.some(m => /run cmd/.test(m.text)), { label: 'approval card delivered' })
  await s.rt.imWhenIdle()

  const editedBefore = s.fake.edited.length
  await s.fake.handlers.onAction({
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'U1' },
    data: 'a:ap-stale:allow',
  })
  await s.rt.imWhenIdle()
  assert.ok(s.fake.sent.some(m => /already answered/i.test(m.text)), 'stale reply sent')
  assert.equal(s.fake.edited.length, editedBefore + 1, 'stale approval card was settled and edited')
  s.rt.approvalsView = realApprovalsView
  s.rt.answerApproval = realAnswerApproval
})

test('state.views pastOwners fallback, viewCard neutral header vs viewShow, and NUMBERS media/quote guard', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await s.dm('u1', 'hi')
  s.imTurn('a')
  s.fake.sent.length = 0

  // View on a pastOwner session still resolves bot via pastOwners fallback AND uses neutral viewCard header.
  s.rt.state.bots.a.segments = [{ sessionId: 'a-old-part', at: 1 }]
  s.rt.state.views['a-old-part'] = {
    id: 'v-past',
    title: 'Approve plan',
    view: { type: 'confirm', id: 'ok' },
    imOrigin: { connId: conn.id, chatKey: 'dm-u1', senderId: 'u1', binding: 'bot:a' },
    askedAt: 1,
  }
  await s.rt.save()
  await waitFor(() => s.fake.sent.some(m => /Approve plan/.test(m.text)), { label: 'pastOwners view card sent' })
  const interactiveCard = s.fake.sent.find(m => /Approve plan/.test(m.text))
  assert.ok(!/answer it on the computer/i.test(interactiveCard.text), `interactive IM card must not have contradictory copy: ${interactiveCard.text}`)
  assert.match(interactiveCard.text, /Chief shared a card:/)

  // Non-answerable view (issueDraft) keeps viewShow copy.
  s.rt.state.views.a = {
    id: 'v-issue',
    title: 'Bug draft',
    view: { type: 'confirm', id: 'send' },
    issueDraft: { title: 'Bug' },
    imOrigin: { connId: conn.id, chatKey: 'dm-u1', senderId: 'u1', binding: 'bot:a' },
    askedAt: 2,
  }
  await s.rt.save()
  await waitFor(() => s.fake.sent.some(m => /Bug draft/.test(m.text)), { label: 'issueDraft view card sent' })
  const draftCard = s.fake.sent.find(m => /Bug draft/.test(m.text))
  assert.match(draftCard.text, /answer it on the computer/i)

  // Open a numbered question card; sending "1" with an image or quote must NOT swallow it as a card answer!
  delete s.rt.state.views['a-old-part']
  delete s.rt.state.views.a
  s.rt.state.questions.a = { id: 'q-guard', question: 'Pick?', options: [{ label: 'Alpha' }], askedAt: 3 }
  await s.rt.save()
  await waitFor(() => s.fake.sent.some(m => /Pick\?/.test(m.text)), { label: 'question card sent' })
  await s.rt.imWhenIdle()

  const promptsBefore = s.prompts.length
  await s.dm('u1', '1', { images: [{ mediaType: 'image/png', data: PNG.toString('base64') }] })
  assert.equal(s.rt.state.questions.a.id, 'q-guard', 'image captioned "1" must not answer open card')
  assert.equal(s.prompts.length, promptsBefore + 1, 'image captioned "1" reaches Bot as normal prompt')

  await s.dm('u1', '1', { quote: { text: 'earlier message' } })
  assert.equal(s.rt.state.questions.a.id, 'q-guard', 'quoted reply "1" must not answer open card')
  assert.equal(s.prompts.length, promptsBefore + 2, 'quoted reply "1" reaches Bot as normal prompt')
})

test('deliverables/presented delivers workspace images and files for direct and group chats and respects workspace fence', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const pdfPath = join(s.workDir, 'report.pdf')
  const imgPath = join(s.workDir, 'chart.png')
  const outsidePath = join(s.root, 'secret.pdf')
  writeFileSync(pdfPath, Buffer.from('%PDF-1.4 demo'))
  writeFileSync(imgPath, PNG)
  writeFileSync(outsidePath, Buffer.from('%PDF-1.4 outside'))

  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  one.chats.g1 = { kind: 'group', title: 'G1', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()

  // Direct chat: deliverables/presented emits image + file, blocks outsidePath.
  await s.dm('u1', 'generate report')
  s.imTurn('a')
  s.emitEvent('a', 'deliverables/presented', {
    turn: 1,
    files: [
      { path: imgPath, description: 'Chart' },
      { path: pdfPath, description: 'Report' },
      { path: outsidePath, description: 'Leaked' },
    ],
  })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.images.length, 1)
  assert.equal(s.fake.images[0].image.name, 'chart.png')
  assert.equal(s.fake.files.length, 1)
  assert.equal(s.fake.files[0].file.name, 'report.pdf')

  // Group chat: files-only room line (empty text + presented) still delivers files with speaker prefix!
  await s.dm('u1', 'group report', { chat: { key: 'g1', kind: 'group', title: 'G1' } })
  s.imTurn('r1')
  s.fake.sent.length = 0
  s.fake.files.length = 0
  s.rt.logRoom(s.rt.roomOf('r1'), { who: 'Chief', botId: 'a', text: '', presented: [{ path: pdfPath, description: 'Group PDF' }] })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.files.length, 1)
  assert.equal(s.fake.files[0].chat.key, 'g1')
  assert.equal(s.fake.files[0].file.name, 'report.pdf')
  assert.ok(s.fake.sent.some(m => m.chat.key === 'g1' && m.text === '**Chief**:'))
  await s.rt.ledger?.flush?.()
})

test('sendReply waits for runner.ready when runner is mid-connect instead of silently dropping images', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const imgPath = join(s.workDir, 'mid-connect.png')
  writeFileSync(imgPath, PNG)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  await s.dm('u1', 'hi')
  s.imTurn('a')

  // Stop runner, remove cached runtime by triggering read-only -> writable, and delay connect() via runtime read.
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  let enterConnect
  const connectStarted = new Promise(resolve => { enterConnect = resolve })
  let releaseConnect
  const connectGate = new Promise(resolve => { releaseConnect = resolve })
  const realReadOnly = s.rt.readOnly
  const realConnect = s.fake.connect.bind(s.fake)
  // Force a brief async pause inside envFor by delaying a fresh connect on enable.
  let intercepted = false
  s.fake.connect = (fields, env, handlers) => {
    return realConnect(fields, env, handlers)
  }
  const realRefresh = s.rt.refresh
  s.rt.readOnly = () => 'paused'
  await realRefresh()
  s.rt.readOnly = realReadOnly

  // Park runtime loading during start() by adding a slow one-shot hook via imRuntimeWriteBarrier on migration.
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)
  writeFileSync(runtimeFile, JSON.stringify({ runtime: {}, cards: {} })) // missing legacyViewCodeCutoff triggers migration write
  s.rt.imRuntimeWriteBarrier = async () => {
    if (!intercepted) {
      intercepted = true
      enterConnect()
      await connectGate
    }
  }
  // Trigger start() via onSaved (without im-update's trailing stop()) so the runner stays reserved in `runners` while paused at migration write.
  one.enabled = true
  const saving = s.rt.save()
  await connectStarted

  // While runner is reserved in `runners` with `runner.handle === undefined`, emit an assistant reply with an image!
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'Here is ![Plot](./mid-connect.png)' }] } })
  releaseConnect()
  s.rt.imRuntimeWriteBarrier = undefined
  await saving
  await s.rt.imWhenIdle()
  assert.equal(s.fake.images.length, 1, 'image emitted while runner was connecting must be delivered, not dropped')
  assert.equal(s.fake.images[0].image.name, 'mid-connect.png')
})

test('typing lifecycle pulses immediately, guards overlap, suppresses during open cards, calls stopTyping, and tracks preparing/subagents/switchJobs/roomActive', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let releaseTyping
  let holdTyping = false
  const fake = makeFakeAdapter({
    onTyping: async () => {
      if (holdTyping) await new Promise(resolve => { releaseTyping = resolve })
    },
  })
  const s = await startHarness({ adapter: fake })
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  // 1. Immediate typing pulse on inbound admission (before 4s interval!).
  holdTyping = true
  await s.dm('u1', 'start work')
  assert.equal(s.fake.typed.length, 1, 'immediate typing pulse fired on inbound admission')

  // 2. While first typing() call is still in flight, interval ticks do NOT pile up overlapping calls!
  s.imTurn('a')
  t.mock.timers.tick(4000)
  t.mock.timers.tick(4000)
  assert.equal(s.fake.typed.length, 1, 'in-flight typing guard prevented pile-up')
  holdTyping = false
  releaseTyping()
  await delay(10)

  // 3. Preparing state keeps typing alive even when live.turn is not set.
  s.emitEvent('a', 'turn/end', { turn: 1 })
  assert.equal(s.fake.stoppedTyping.length, 1, 'turn/end invoked stopTyping')
  await s.dm('u1', 'prep check')
  s.imTurn('a')
  await delay(5)
  s.fake.typed.length = 0
  s.rt.live.delete('a')
  const endPrep = s.rt.beginPreparing('a')
  t.mock.timers.tick(4000)
  assert.equal(s.fake.typed.length, 1, 'busyOf includes preparing')
  endPrep()
  await delay(5)

  // 3b. hasSubagents, switchJobs, and roomActive keep typing alive too.
  s.fake.typed.length = 0
  const realHasSubagents = s.rt.hasSubagents
  s.rt.hasSubagents = id => id === 'a'
  t.mock.timers.tick(4000)
  assert.equal(s.fake.typed.length, 1, 'busyOf includes hasSubagents')
  s.rt.hasSubagents = realHasSubagents
  await delay(5)

  s.fake.typed.length = 0
  const realSwitchJobs = s.rt.switchJobs
  s.rt.switchJobs = () => [{ botId: 'a' }]
  t.mock.timers.tick(4000)
  assert.equal(s.fake.typed.length, 1, 'busyOf includes switchJobs')
  s.rt.switchJobs = realSwitchJobs
  await delay(5)

  one.chats.g1 = { kind: 'group', title: 'G1', target: { roomId: 'r1' }, at: 1 }
  await s.rt.save()
  await s.dm('u1', 'group work', { chat: { key: 'g1', kind: 'group', title: 'G1' } })
  s.imTurn('r1')
  await delay(5)
  s.fake.typed.length = 0
  const realRoomActive = s.rt.roomActive
  s.rt.roomActive = roomId => roomId === 'r1'
  t.mock.timers.tick(4000)
  assert.ok(s.fake.typed.some(c => c.key === 'g1'), 'busyOf includes roomActive')
  s.rt.roomActive = realRoomActive
  await delay(5)

  // 4. Open question card calls stopTyping and suppresses interval typing pulses.
  s.fake.typed.length = 0
  s.fake.stoppedTyping.length = 0
  s.rt.live.set('a', { turn: 2 })
  s.rt.state.questions.a = { id: 'q-type', question: 'Wait?', options: [{ label: 'Ok' }], askedAt: 1 }
  await s.rt.save()
  await waitFor(() => s.fake.sent.some(m => /Wait\?/.test(m.text)), { label: 'question sent' })
  assert.ok(s.fake.stoppedTyping.length >= 1, 'opening interactive card invoked stopTyping')
  t.mock.timers.tick(4000)
  assert.equal(s.fake.typed.length, 0, 'typing suppressed while waiting on open question')
  delete s.rt.state.questions.a
  await s.rt.save()

  // 5. /stop calls stopTyping.
  s.fake.stoppedTyping.length = 0
  s.rt.stopChat = async () => true
  await s.dm('u1', '/stop')
  assert.ok(s.fake.stoppedTyping.length >= 1, '/stop invoked stopTyping')
})

test('dispose unsubscribes listeners and guards post-dispose events; unbound /stop, /background, /steer persist seenInbound', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  // Unbound group commands must persist conn.seenInbound so they don't replay after binding!
  const unboundGroup = { key: 'grp-unbound', kind: 'group', title: 'Unbound' }
  await s.dm('u1', '/stop', { chat: unboundGroup, messageId: 'm-stop' })
  await s.dm('u1', '/background', { chat: unboundGroup, messageId: 'm-bg' })
  await s.dm('u1', '/steer hi', { chat: unboundGroup, messageId: 'm-steer' })
  const seen = one.seenInbound ?? []
  assert.ok(seen.some(k => k.endsWith(':grp-unbound:m-stop')), 'unbound /stop persisted seenInbound')
  assert.ok(seen.some(k => k.endsWith(':grp-unbound:m-bg')), 'unbound /background persisted seenInbound')
  assert.ok(seen.some(k => k.endsWith(':grp-unbound:m-steer')), 'unbound /steer persisted seenInbound')

  // After dispose, emitting events must trigger zero new outbound sends.
  await s.ctx.dispose()
  const sentBefore = s.fake.sent.length
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'after-dispose' }] } })
  await delay(20)
  assert.equal(s.fake.sent.length, sentBefore, 'post-dispose events produce zero outbound sends')
})

test('PR #4494 review regressions: lockless dispose, unique per-write temp/chain, beforeSend status clear, view pre-registration lease barrier, stop() inFlightCards', async (t) => {
  // 1. Lockless host dispose must NOT overwrite im/<id>.json on disk.
  {
    const s = await startHarness()
    t.after(s.stop)
    const conn = await s.addConn()
    const file = join(s.home, 'im', `${conn.id}.json`)
    await waitFor(() => existsSync(file), { label: 'initial runtime file' })
    const external = { runtime: { offset: 999 }, cards: {}, sent: {}, legacyViewCodeCutoff: 0, privacyCardsScrubbed: true }
    writeFileSync(file, JSON.stringify(external))
    // Simulate lock loss (teamWriteAccess() === undefined) before dispose.
    s.rt.teamWriteAccess = () => undefined
    await s.ctx.dispose()
    const afterDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(afterDisk.runtime.offset, 999, 'lockless host dispose must never clobber disk runtime')
  }

  // 2. drainQueue dropping a settled card via beforeSend clears retrying sendStatuses.
  {
    const s = await startHarness()
    t.after(s.stop)
    const conn = await s.addConn()
    const one = s.rt.state.im.connections[conn.id]
    one.paired.push({ id: 'u1', name: 'U1', at: 1 })
    await s.rt.save()
    await s.dm('u1', 'ask me')
    s.imTurn('a')
    // Force first card send to fail transiently -> sendStatuses enters retrying.
    s.fake.fails.push(new Error('transient send glitch'))
    s.rt.state.questions.a = { id: 'q-clear-status', question: 'Pick one?', options: [{ label: 'Yes' }], askedAt: 1 }
    await s.rt.save()
    await waitFor(() => s.rt.imStatusView()[conn.id]?.state === 'retrying', { label: 'retrying status' })
    // Settle the question before retry runs, then trigger im-retry -> beforeSend drops card & clears status back to ready.
    delete s.rt.state.questions.a
    await s.rt.save()
    await s.rt.imEndpoint('im-retry', { id: conn.id })
    await waitFor(() => s.rt.imStatusView()[conn.id]?.state === 'ready', { label: 'status cleared to ready after beforeSend drop' })
  }

  // 3. Token view pre-registration barrier refuses to enqueue/send when write lease is lost.
  {
    const s = await startHarness()
    t.after(s.stop)
    const conn = await s.addConn()
    const one = s.rt.state.im.connections[conn.id]
    one.paired.push({ id: 'u1', name: 'U1', at: 1 })
    await s.rt.save()
    await s.dm('u1', 'open view')
    s.imTurn('a')
    const sentBefore = s.fake.sent.length
    const realTeamWriteAccess = s.rt.teamWriteAccess
    s.rt.teamWriteAccess = () => undefined
    s.rt.state.views.a = {
      id: 'v-locklost',
      title: 'Confirm',
      view: { type: 'form', fields: [{ id: 'note', type: 'text', label: 'Note' }] },
      at: 1,
    }
    await s.rt.save()
    await delay(80)
    assert.equal(s.fake.sent.length, sentBefore, 'unpersisted token view card must not be sent when write lease is lost')
    // Non-vacuous proof: restoring the write lease lets the exact same token view dispatch cleanly.
    s.rt.teamWriteAccess = realTeamWriteAccess
    await s.rt.save()
    await waitFor(() => s.fake.sent.some(m => /Confirm/.test(m.text ?? '')), { label: 'token view sends once lease returns' })
  }
})

test('PR #4494 Round 2 review regressions: live dispose lease revalidation, post-clear write-chain remove drain, and start() cleanup on diffCards error', async (t) => {
  // 1. Lock lost DURING ctx.dispose() drain must abort the final flush before rename,
  //    while a host that still holds the lock flushes cleanly before releasing state.lock.
  {
    const s = await startHarness()
    t.after(s.stop)
    const conn = await s.addConn()
    const file = join(s.home, 'im', `${conn.id}.json`)
    await waitFor(() => existsSync(file), { label: 'initial runtime file' })
    s.fake.env.runtime.set({ offset: 42 })
    let releaseBarrier
    let parked = false
    const barrierEntered = new Promise((resolve) => {
      s.rt.imRuntimeWriteBarrier = async () => {
        if (parked) return
        parked = true
        resolve()
        await new Promise((done) => { releaseBarrier = done })
      }
    })
    const disposePromise = s.ctx.dispose()
    await awaitWithKeepAlive(barrierEntered, 'imRuntimeWriteBarrier (dispose drain)')
    // Simulate Host B taking over state.lock and updating im/<id>.json while Host A
    // is mid-dispose flush (right before replaceFile).
    const hostBState = { runtime: { offset: 777 }, cards: {}, sent: {}, legacyViewCodeCutoff: 0, privacyCardsScrubbed: true }
    writeFileSync(file, JSON.stringify(hostBState))
    writeFileSync(join(s.home, 'state.lock'), JSON.stringify({ pid: process.pid + 9999, host: 'other-host', token: 'foreign-token', at: Date.now() }))
    releaseBarrier()
    await disposePromise
    const afterDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(afterDisk.runtime.offset, 777, 'lock loss during dispose drain must never clobber Host B runtime')
  }
  {
    const s = await startHarness()
    t.after(s.stop)
    const conn = await s.addConn()
    const file = join(s.home, 'im', `${conn.id}.json`)
    await waitFor(() => existsSync(file), { label: 'initial runtime file for clean dispose' })
    s.fake.env.runtime.set({ offset: 88 })
    await s.ctx.dispose()
    const afterDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(afterDisk.runtime.offset, 88, 'healthy dispose flushes dirty runtime before releasing state.lock')
  }

  // 2. removeConnection drains runtimeWriteChains even after an external adoption cleared runtimes.
  {
    const s = await startHarness()
    t.after(s.stop)
    const conn = await s.addConn()
    const file = join(s.home, 'im', `${conn.id}.json`)
    await waitFor(() => existsSync(file), { label: 'initial runtime file before remove race' })
    let releaseBarrier
    let parked = false
    const barrierEntered = new Promise((resolve) => {
      s.rt.imRuntimeWriteBarrier = async () => {
        if (parked) return
        parked = true
        resolve()
        await new Promise((done) => { releaseBarrier = done })
      }
    })
    // Trigger an in-flight write via adapter runtime update + debounce wait.
    s.fake.env.runtime.set({ offset: 55 })
    await awaitWithKeepAlive(barrierEntered, 'imRuntimeWriteBarrier (remove race)')
    // Force external state adoption to clear `runtimes` while the write stays in `runtimeWriteChains`.
    const statePath = join(s.home, 'state.json')
    const diskState = JSON.parse(readFileSync(statePath, 'utf8'))
    diskState.updatedAt = (diskState.updatedAt ?? 0) + 1
    writeFileSync(statePath, JSON.stringify(diskState))
    await s.rt.refresh()
    let drainReached = false
    s.rt.imRemoveDrainProbe = () => { drainReached = true }
    const removePromise = s.rt.imEndpoint('im-remove', { id: conn.id })
    await waitFor(() => drainReached, { label: 'removeConnection entered write-chain drain after cache clear' })
    releaseBarrier()
    await removePromise
    assert.equal(existsSync(file), false, 'removed connection runtime file must not resurrect after cache clear')
  }

  // 3. start() stops handle and clears typing interval if diffCards() rejects.
  {
    const s = await startHarness()
    t.after(s.stop)
    const first = await s.addConn()
    const one = s.rt.state.im.connections[first.id]
    one.paired.push({ id: 'u1', name: 'U1', at: 1 })
    await s.rt.save()
    await s.dm('u1', 'open view before restart')
    s.imTurn('a')
    await s.rt.imEndpoint('im-update', { id: first.id, enabled: false })
    // Queue a token-gated view form whose pre-registration writeRuntime({ required: true })
    // rejects inside diffCards() right after adapter.connect() succeeds.
    s.rt.state.views.a = {
      id: 'v-start-fail',
      title: 'Start Fail Form',
      view: { type: 'form', fields: [{ id: 'note', type: 'text', label: 'Note' }] },
      at: 1,
    }
    await s.rt.save()
    const stoppedBefore = s.fake.stopped
    const connectsBefore = s.fake.connects
    s.rt.imRuntimeWriteBarrier = async () => {
      throw Object.assign(new Error('disk full during diffCards'), { code: 'ENOSPC' })
    }
    await s.rt.imEndpoint('im-update', { id: first.id, enabled: true })
    assert.ok(s.fake.connects > connectsBefore, 'start() connected adapter before diffCards() rejected')
    assert.ok(s.fake.stopped > stoppedBefore, 'start() catch block stopped the live handle after diffCards() rejected')
    assert.equal(s.rt.imStatusView()[first.id]?.state, 'error', 'start() surfaces error state when diffCards() rejects')
  }

  // 4. Pre-registered tokenView card cannot be answered by guessing `!card V1` before platform delivery completes.
  {
    const s = await startHarness()
    t.after(s.stop)
    const conn = await s.addConn()
    const one = s.rt.state.im.connections[conn.id]
    one.paired.push({ id: 'u1', name: 'U1', at: 1 })
    await s.rt.save()
    await s.dm('u1', 'trigger form')
    s.imTurn('a')
    // Gate the platform send so the card stays pre-registered with delivered: false.
    let releaseCardSend
    let cardSendStarted
    const cardSendEntered = new Promise((resolve) => { cardSendStarted = resolve })
    const origSend = s.fake.handle.send
    s.fake.handle.send = async (chat, body) => {
      if (/Card V1\b/.test(String(body?.text ?? ''))) {
        cardSendStarted?.()
        await new Promise((done) => { releaseCardSend = done })
      }
      return origSend(chat, body)
    }
    await s.rt.teamTools.find(tool => tool.name === 'show_view').execute({
      title: 'Confirm Transfer',
      view: {
        type: 'stack',
        children: [
          { type: 'number', id: 'n', label: 'Amount', min: 1, max: 10, value: 2 },
          { type: 'submit', id: 'send' },
        ],
      },
    }, { agent: { id: 'a' }, concludeTurn() {} })
    await cardSendEntered
    assert.ok(s.rt.state.views.a !== undefined, 'view is pending while card send is blocked')

    // While the card send is still blocked (delivered: false), guessing `!card V1` must be rejected.
    await s.dm('u1', '!card V1\n1: 4')
    assert.ok(s.rt.state.views.a !== undefined, 'guessed !card V1 must not answer an undelivered card')

    // Once delivery completes (delivered: true), `!card V1` answers cleanly.
    releaseCardSend()
    await s.rt.imWhenIdle()
    assert.ok(s.fake.sent.some(m => m.text === 'This card is no longer answerable in this chat.'), 'undelivered card guess gets generic unanswerable reply without leaking existence')
    await s.dm('u1', '!card V1\n1: 4')
    await s.rt.imWhenIdle()
    assert.equal(s.rt.state.views.a, undefined, 'delivered card accepts !card V1 answer')
    const answer = JSON.parse(s.agentOf('a').lastFollowup.content[0].text)
    assert.deepEqual(answer.answers?.[0]?.values, { inputs: { n: 4 } })
  }

  // 5. Continuous write lease rejects a parked IM runtime write after lock loss -> third-party write -> lock reclaim.
  {
    const s = await startHarness()
    t.after(s.stop)
    const conn = await s.addConn()
    const file = join(s.home, 'im', `${conn.id}.json`)
    await waitFor(() => existsSync(file), { label: 'initial runtime file before lease reclaim race' })
    let releaseBarrier
    let parked = false
    const barrierEntered = new Promise((resolve) => {
      s.rt.imRuntimeWriteBarrier = async () => {
        if (parked) return
        parked = true
        resolve()
        await new Promise((done) => { releaseBarrier = done })
      }
    })
    s.fake.env.runtime.set({ offset: 11 })
    await awaitWithKeepAlive(barrierEntered, 'imRuntimeWriteBarrier (lease reclaim)')

    // Simulate lock loss -> Host B updates im/<id>.json -> Host B exits -> Host A reclaims lock
    // via a normal save() (lockLeaseSerial bumps without touching state.json or firing onRefresh!).
    const lockPath = join(s.home, 'state.lock')
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid + 9999, host: 'host-b', token: 'host-b-tok', at: Date.now() }))
    const hostBState = { runtime: { offset: 999 }, cards: {}, sent: {}, legacyViewCodeCutoff: 0, privacyCardsScrubbed: true }
    writeFileSync(file, JSON.stringify(hostBState))
    rmSync(lockPath, { force: true })
    await s.rt.save()
    assert.equal(s.rt.teamWriteAccess(), 'locked', 'Host A reclaimed state.lock with a newer lease serial')

    // Release the parked write captured under the old lease serial: assertTeamWriteLease must reject it.
    releaseBarrier()
    await new Promise(resolve => setTimeout(resolve, 60))
    const afterDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(afterDisk.runtime.offset, 999, 'parked write under superseded lease serial must never overwrite Host B runtime')

    // A follow-up write on the stale in-memory runtime (loaded under the superseded lease serial)
    // must also be rejected rather than overwriting Host B's im/<id>.json.
    s.fake.env.runtime.set({ offset: 77 })
    await new Promise(resolve => setTimeout(resolve, 350))
    const afterFollowUp = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(afterFollowUp.runtime.offset, 999, 'stale in-memory runtime loaded under superseded lease serial must not overwrite Host B runtime')
  }
})
