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

const waitFor = async (fn, { tries = 100, step = 15, label = 'condition' } = {}) => {
  for (let i = 0; i < tries; i += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await delay(step)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const makeFakeAdapter = ({
  id = 'telegram',
  quote = false,
  onCheck,
  accountOf,
  onConnect,
  onSend,
  onEdit,
  onStop,
} = {}) => {
  const sent = []
  const edits = []
  const fails = []
  const sends = new EventEmitter()
  let nextMessage = 0
  const resolveAccount = fields => accountOf?.(fields) ?? { id: 'bot1', name: '@fakebot' }
  const adapter = {
    id,
    buttons: true,
    quote,
    sent,
    edits,
    fails,
    handlers: null,
    allHandlers: [],
    env: null,
    allEnvs: [],
    connects: 0,
    stopped: 0,
    stopTypings: 0,
    async check(fields) {
      if (onCheck) return onCheck(fields)
      return { account: resolveAccount(fields) }
    },
    async loginStart() {
      return { loginId: 'login-probe', qr: 'qr://probe', expiresAt: Date.now() + 60_000 }
    },
    connect(fields, env, handlers) {
      const connIndex = adapter.connects + 1
      adapter.handlers = handlers
      adapter.allHandlers.push(handlers)
      adapter.env = env
      adapter.allEnvs.push(env)
      adapter.connects = connIndex
      onConnect?.(connIndex, fields, env, handlers)
      handlers.onStatus({ state: 'ready', account: resolveAccount(fields) })
      const handle = {
        send: async (chat, body) => {
          const messageId = String(++nextMessage)
          const record = { chat, messageId, ...body }
          sent.push(record)
          sends.emit('send', record)
          if (onSend) return onSend(record, connIndex)
          const next = fails.shift()
          if (next !== undefined) throw next
          return { messageId }
        },
        ...(onEdit ? {
          edit: async (chat, messageId, body) => {
            const record = { chat, messageId, connIndex, ...body }
            edits.push(record)
            return onEdit(record, connIndex)
          },
        } : {}),
        stop: async () => {
          adapter.stopped += 1
          if (onStop) await onStop(connIndex)
        },
        stopTyping: async () => {
          adapter.stopTypings += 1
        },
      }
      adapter.handle = handle
      return handle
    },
  }
  return adapter
}

async function startHarness({ platform = 'telegram', adapter, home, workDir: existingWorkDir } = {}) {
  const root = home === undefined ? mkdtempSync(join(tmpdir(), 'dsb-im-lease-race-')) : undefined
  const dataHome = home ?? join(root, 'home')
  const workDir = existingWorkDir ?? (root !== undefined ? join(root, 'workspace') : mkdtempSync(join(tmpdir(), 'dsb-im-work-')))
  mkdirSync(dataHome, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  if (!existsSync(join(dataHome, 'state.json'))) {
    writeFileSync(join(dataHome, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['a'],
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', workDir, createdAt: 1 },
      },
      rooms: {},
      exchanges: [],
      questions: {},
      views: {},
      secretRequests: {},
      delegations: [],
      schedules: [],
      nextExchange: 1,
      revision: 0,
    }))
  }

  const prompts = []
  const agentMap = new Map()
  const agentOf = (sessionId) => {
    let agent = agentMap.get(sessionId)
    if (agent !== undefined) return agent
    const session = {
      id: sessionId,
      workspace: { path: workDir },
      requestHeader: () => undefined,
      events: [],
      promptEvents: [],
      snapshotEvents: () => [...session.promptEvents],
    }
    agent = {
      id: sessionId,
      session,
      abort: () => {},
      cancel: () => {},
      inbox: { nextStep: [], nextTurn: [], remove: () => false },
      async whenIdle() {},
    }
    agentMap.set(sessionId, agent)
    return agent
  }

  const agents = new Map([['a', agentOf('a')]])
  const ctx = fakeContext()
  const fireApprovals = (request, next) => [...(ctx.listeners.get('approval/request') ?? [])]
    .reduceRight((fn, listener) => () => listener(request, fn), next)()
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessions: { flush: async () => true },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        const session = agentOf(request.sessionId).session
        session.promptEvents.push({
          type: 'user/message',
          data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } },
        })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
  })
  const realGet = ctx.get
  ctx.get = (name) => {
    if (name === 'agents') return agents
    if (name === 'approval') return { request: request => fireApprovals(request, async () => 'unavailable') }
    return realGet(name)
  }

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

const stealLock = (home, tag = 'host-b') => {
  writeFileSync(join(home, 'state.lock'), JSON.stringify({
    pid: process.pid + 100000,
    host: tag,
    token: `${tag}-token`,
    at: Date.now(),
  }))
}

test('P1-1a: silent disk lock loss before rt.refresh() stops runner on sync() without split-brain reconnect, then standalone rt.refresh() restarts after reclaim', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)

  s.fake.env.runtime.set({ offset: 10 })
  await waitFor(() => existsSync(runtimeFile) && JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset === 10, { label: 'initial offset 10 persisted' })
  assert.equal(s.fake.connects, 1)
  assert.equal(s.fake.stopped, 0)

  // Host B takes state.lock on disk before Host A runs rt.refresh():
  // Host A's cached rt.readOnly() is still undefined, while teamWriteAccess() is undefined.
  stealLock(s.home)
  assert.equal(s.rt.readOnly(), undefined, 'cached readOnly() is still undefined before refresh()')
  assert.equal(s.rt.teamWriteAccess(), undefined, 'live disk lock ownership is already lost')

  // Trigger sync() via dispatchEndpoint without saving state (im-login-start runs void sync()).
  await s.rt.imEndpoint('im-login-start', { platform: 'telegram', botId: 'a' })
  await s.rt.imWhenIdle()

  assert.equal(s.fake.stopped, 1, 'sync() must stop the active runner upon detecting lost write lease')
  assert.equal(s.fake.connects, 1, 'sync() must NOT reconnect a split-brain runner while lock is lost')
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'off')

  // Explicitly calling im-retry while lock is still lost must also refuse to start a runner.
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.connects, 1, 'im-retry must NOT start a runner without a write lease')

  // Host B advances im/<id>.json to offset 88 (without editing state.json) and releases state.lock.
  writeFileSync(runtimeFile, JSON.stringify({
    runtime: { offset: 88 },
    cards: {},
    legacyViewCodeCutoff: 0,
    privacyCardsScrubbed: true,
  }))
  rmSync(join(s.home, 'state.lock'), { force: true })

  // Standalone rt.refresh() reclaims the lock (wasWritable=true, writable=true, tookOver=false)
  // and must bring the stopped connection back online with the fresh disk cursor.
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  assert.equal(s.fake.connects, 2, 'standalone rt.refresh() restarts connection after reclaiming lock')
  assert.equal(s.fake.env.runtime.get().offset, 88, 'restarted runner loads Host B offset from disk')
})

test('P1-1b: runtime loaded without a write lease is rejected as stale after lock reclaim and never overwrites Host B im/<id>.json', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-im-lease-p11b-'))
  const dataHome = join(root, 'home')
  const workDir = join(root, 'workspace')
  let active
  t.after(async () => {
    if (active !== undefined) await active.stop()
    rmSync(root, { recursive: true, force: true })
  })
  const first = await startHarness({ home: dataHome, workDir })
  active = first
  const conn = await first.addConn()
  const runtimeFile = join(dataHome, 'im', `${conn.id}.json`)

  first.fake.env.runtime.set({ offset: 10 })
  await waitFor(() => existsSync(runtimeFile) && JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset === 10, { label: 'initial offset 10 persisted' })

  // Disable connection and restart Host A on the same home so runtimes starts empty while holder === undefined.
  await first.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  await first.stop()
  active = undefined

  const s = await startHarness({ home: dataHome, workDir })
  active = s
  assert.equal(s.fake.connects, 0, 'disabled connection does not load runtime on boot')

  // Open a strictly manual pending approval while Host A owns the lock so we can trigger onApproval('settled') later.
  const approvalPromise = s.rt.requestActionApproval(
    { agent: s.agentOf('a'), toolName: 'bash', reason: 'lease test', privacy: true },
    { kind: 'privacy' },
  )
  await waitFor(() => s.rt.approvalsView().length === 1, { label: 'approval opened' })
  const approvalId = s.rt.approvalsView()[0].id

  // Host B steals state.lock on disk while Host A's runtimes is empty and rt.readOnly() is still undefined.
  stealLock(s.home)
  assert.equal(s.rt.readOnly(), undefined)
  assert.equal(s.rt.teamWriteAccess(), undefined)

  // Settling the approval while lockless triggers settleCard -> dataOf(conn.id) -> loadRuntime(conn.id),
  // caching offset 10 in runtimes with no write lease (held.lease === undefined, leaseEnforced === true).
  s.rt.answerApproval(approvalId, 'allow', { channel: 'local' })
  await approvalPromise
  await s.rt.imWhenIdle()

  // Host B advances im/<id>.json to offset 99 (without touching state.json) and releases state.lock.
  writeFileSync(runtimeFile, JSON.stringify({
    runtime: { offset: 99 },
    cards: {},
    legacyViewCodeCutoff: 0,
    privacyCardsScrubbed: true,
  }))
  rmSync(join(s.home, 'state.lock'), { force: true })

  // Host A reclaims lock via standalone rt.refresh() (wasWritable=true, writable=true, tookOver=false, no adopt())
  // and re-enables the connection. The unleased cached runtime MUST be invalidated and reloaded from disk.
  await s.rt.refresh()
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await s.rt.imWhenIdle()

  assert.equal(s.fake.connects, 1, 're-enabled connection starts after reclaiming lock')
  assert.equal(s.fake.env.runtime.get().offset, 99, 'reclaim must reload offset 99 instead of reusing unleased offset 10 cache')

  // Writing a follow-up update must preserve offset 99 (not clobber it with stale offset 10).
  s.fake.env.runtime.set({ cursor: 'after-reclaim' })
  await waitFor(() => JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.cursor === 'after-reclaim', { label: 'follow-up cursor written' })
  assert.equal(JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset, 99, 'disk offset 99 must not be clobbered by unleased cache')
})

test('P1-2: offAdopted async resetForLockChange serializes ahead of offRefresh and sync(), preventing runner overlap and orphaned cursor writes', async (t) => {
  let stop1Entered
  const stop1Started = new Promise(resolve => { stop1Entered = resolve })
  let releaseStop1
  const stop1Gate = new Promise(resolve => { releaseStop1 = resolve })
  let stop1Finished = false
  let connect2BeforeStop1Finished = false

  const adapter = makeFakeAdapter({
    onConnect: (connIndex) => {
      if (connIndex === 2 && !stop1Finished) connect2BeforeStop1Finished = true
    },
    onStop: async (connIndex) => {
      if (connIndex === 1) {
        stop1Entered()
        await stop1Gate
        stop1Finished = true
      }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  const conn = await s.addConn()
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)
  const stateFile = join(s.home, 'state.json')
  const runner1Env = s.fake.allEnvs[0]

  runner1Env.runtime.set({ offset: 10 })
  await waitFor(() => existsSync(runtimeFile) && JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset === 10, { label: 'runner1 offset 10 persisted' })

  // Simulate brief lock loss during which Host B updates BOTH state.json and im/<id>.json, then exits.
  stealLock(s.home)
  const diskState = JSON.parse(readFileSync(stateFile, 'utf8'))
  diskState.updatedAt = (diskState.updatedAt ?? 0) + 1
  writeFileSync(stateFile, JSON.stringify(diskState))
  writeFileSync(runtimeFile, JSON.stringify({
    runtime: { offset: 25 },
    cards: {},
    legacyViewCodeCutoff: 0,
    privacyCardsScrubbed: true,
  }))
  rmSync(join(s.home, 'state.lock'), { force: true })

  // Trigger the exact reconcile chain: rt.refresh() followed by sync() (via im-login-start).
  let refreshDone = false
  const refreshPromise = s.rt.refresh().then(() => { refreshDone = true })
  await stop1Started

  // While runner1.handle.stop() is still pending, offRefresh must wait for the in-flight reset,
  // and any concurrent sync() must queue behind it rather than starting runner2 prematurely.
  await delay(30)
  assert.equal(refreshDone, false, 'rt.refresh() must await in-flight offAdopted resetForLockChange()')
  assert.equal(s.fake.connects, 1, 'runner2 must not start before runner1.handle.stop() finishes')

  // Fire a concurrent sync() (same shape as reconcile timer / onSaved) while stop1 is still parked.
  const concurrentEndpoint = s.rt.imEndpoint('im-login-start', { platform: 'telegram', botId: 'a' })
  await delay(30)
  assert.equal(s.fake.connects, 1, 'concurrent sync() must queue behind resetForLockChange()')

  // Late cursor write from superseded runner1 during adopt/stop must be ignored.
  runner1Env.runtime.set({ offset: 999 })

  // Release runner1.handle.stop(); runner2 must start cleanly afterward with intact runtime cache.
  releaseStop1()
  await Promise.all([refreshPromise, concurrentEndpoint])
  await s.rt.imWhenIdle()

  assert.equal(connect2BeforeStop1Finished, false, 'runner2 must never connect before runner1 finishes stopping')
  assert.equal(s.fake.connects, 2, 'runner2 starts cleanly after lock-change reset completes')
  assert.equal(s.fake.env.runtime.get().offset, 25, 'runner2 reloads Host B offset 25 from disk')

  // runner2 cursor writes must persist to disk (not be orphaned by a late clearRuntimeCacheSync()).
  s.fake.env.runtime.set({ offset: 42 })
  await waitFor(() => JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset === 42, { label: 'runner2 offset 42 persisted to disk' })

  // Late write from old runner1 after runner2 is live must still be ignored.
  runner1Env.runtime.set({ offset: 888 })
  await delay(460)
  assert.equal(JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset, 42, 'stale runner1 env.runtime.set must never clobber runner2 cursor')
})

test('P2: lock loss drops in-flight aborted sends and clears stale failedSends/sendStatuses so takeover and im-retry never resend pre-lock-loss messages', async (t) => {
  let inFlightStarted
  const sendEntered = new Promise(resolve => { inFlightStarted = resolve })
  let rejectInFlightSend

  const adapter = makeFakeAdapter({
    onSend: async (record) => {
      if (record.text === 'stale failed reply') {
        throw Object.assign(new Error('403 forbidden'), { status: 403, permanent: true })
      }
      if (record.text === 'in-flight reply during lock loss') {
        inFlightStarted()
        await new Promise((_resolve, reject) => { rejectInFlightSend = reject })
      }
      return { messageId: record.messageId }
    },
    onStop: () => {
      // Simulate transport aborting the in-flight HTTP send with a retryable network error.
      if (rejectInFlightSend !== undefined) {
        const reject = rejectInFlightSend
        rejectInFlightSend = undefined
        reject(new Error('socket hang up'))
      }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'hello')
  s.imTurn('a')

  // 1. Populate failedSends + sendStatuses with an already-failed message before lock loss.
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'stale failed reply' }] } })
  await waitFor(() => s.rt.imStatusView()[conn.id]?.state === 'error', { label: 'pre-lock-loss send error recorded' })

  // 2. Start a second send that stays in-flight when lock loss hits.
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'in-flight reply during lock loss' }] } })
  await sendEntered

  // 3. Host B takes state.lock; Host A refreshes -> lock loss stops runner and aborts in-flight send.
  stealLock(s.home)
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  assert.equal(s.fake.stopped, 1)
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'off')

  // 4. Host B releases state.lock; Host A takes over and restarts connection.
  rmSync(join(s.home, 'state.lock'), { force: true })
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  assert.equal(s.fake.connects, 2, 'takeover restarted runner')
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'ready', 'stale pre-lock-loss send error must not resurface after takeover')

  // 5. Clicking im-retry must NOT resend either pre-lock-loss message.
  const sentBeforeRetry = s.fake.sent.length
  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.length, sentBeforeRetry, 'im-retry after lock takeover must not resend dropped pre-lock-loss messages')
})

test('R1-P1: lock-change drop of an in-flight card never calls unmarkCard against post-reclaim im/<id>.json or duplicates Host B delivered cards', async (t) => {
  let cardSendEntered
  const cardInFlight = new Promise(resolve => { cardSendEntered = resolve })
  let rejectInFlightCard
  let cardAttempts = 0

  const adapter = makeFakeAdapter({
    onSend: async (record) => {
      if (/run deploy/.test(String(record.text ?? ''))) {
        cardAttempts += 1
        if (cardAttempts === 1) {
          cardSendEntered()
          await new Promise((_resolve, reject) => { rejectInFlightCard = reject })
        }
      }
      return { messageId: record.messageId }
    },
    onStop: () => {
      if (rejectInFlightCard !== undefined) {
        const reject = rejectInFlightCard
        rejectInFlightCard = undefined
        // Reject asynchronously right after stop() so drainQueue catch runs while Host A holds the reclaimed lease.
        setTimeout(() => reject(new Error('socket hang up')), 20)
      }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'deploy now')
  s.imTurn('a')

  // Open an ordinary (non-privacy) approval card and park runner1's send in-flight.
  const approvalPromise = s.rt.requestActionApproval(
    { agent: s.agentOf('a'), toolName: 'bash', reason: 'run deploy' },
    { kind: 'tool', arguments: { command: 'echo deploy' } },
  )
  await cardInFlight
  const approvalId = s.rt.approvalsView()[0].id
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)

  // Host B steals lock, delivers the approval card to dm-u1, persists delivered: true to im/<id>.json, and releases lock.
  stealLock(s.home)
  writeFileSync(runtimeFile, JSON.stringify({
    runtime: {},
    cards: {
      [`a:${approvalId}`]: [{
        chatKey: 'dm-u1',
        binding: 'bot:a',
        numbered: true,
        messageId: 'host-b-card-1',
        text: 'Chief asks approval: bash — run deploy',
        delivered: true,
      }],
    },
    legacyViewCodeCutoff: 0,
    privacyCardsScrubbed: true,
  }))
  rmSync(join(s.home, 'state.lock'), { force: true })

  // Host A reclaims lock via refresh() -> resetForLockChange() -> stops runner1 -> rejects in-flight card send
  // while Host A already holds the new write lease. Stale onDrop/unmarkCard MUST NOT erase Host B's delivered card.
  await s.rt.refresh()
  await delay(60)
  await s.rt.imWhenIdle()
  await delay(460)

  const diskAfter = JSON.parse(readFileSync(runtimeFile, 'utf8'))
  assert.equal(diskAfter.cards?.[`a:${approvalId}`]?.[0]?.messageId, 'host-b-card-1', 'Host B delivered card record must not be erased by stale-epoch unmarkCard')
  assert.equal(diskAfter.cards?.[`a:${approvalId}`]?.[0]?.delivered, true)
  assert.equal(cardAttempts, 1, 'restarted Host A runner must not duplicate the approval card already delivered by Host B')

  s.rt.answerApproval(approvalId, 'allow', { channel: 'local' })
  await approvalPromise
})

test('R1-Devin1: failed non-form approval reservation persisted with delivered=false is recovered and dispatched after lock handoff', async (t) => {
  let failApprovalOnce = true
  const adapter = makeFakeAdapter({
    onSend: async (record) => {
      if (/approve migration/.test(String(record.text ?? '')) && failApprovalOnce) {
        failApprovalOnce = false
        throw Object.assign(new Error('403 temporary refusal'), { status: 403, permanent: true })
      }
      return { messageId: record.messageId }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'migrate db')
  s.imTurn('a')

  const approvalPromise = s.rt.requestActionApproval(
    { agent: s.agentOf('a'), toolName: 'bash', reason: 'approve migration' },
    { kind: 'tool', arguments: { command: 'echo migrate' } },
  )
  await waitFor(() => s.rt.imStatusView()[conn.id]?.state === 'error', { label: 'approval card send failed permanently' })
  const approvalId = s.rt.approvalsView()[0].id
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)

  // Wait for the unsent reservation (delivered: false) to flush to disk before lock loss.
  await waitFor(() => {
    if (!existsSync(runtimeFile)) return false
    const saved = JSON.parse(readFileSync(runtimeFile, 'utf8'))
    return saved.cards?.[`a:${approvalId}`]?.[0]?.delivered === false
  }, { label: 'undelivered approval reservation persisted to disk' })

  // Host B takes and releases state.lock without modifying im/<id>.json; Host A loses lock then takes over.
  stealLock(s.home)
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'off')

  rmSync(join(s.home, 'state.lock'), { force: true })
  await s.rt.refresh()
  await s.rt.imWhenIdle()

  // Restarted Host A reloads the delivered=false reservation into resendCards and dispatches the still-open approval.
  const sentApprovals = s.fake.sent.filter(m => /approve migration/.test(String(m.text ?? '')))
  assert.equal(sentApprovals.length, 2, 'still-open undelivered approval must be dispatched once after lock takeover')
  // markCard must flush delivered=true immediately (without waiting for RUNTIME_SAVE_MS debounce)
  // so an immediate lock handoff cannot replay the acknowledged card.
  assert.equal(JSON.parse(readFileSync(runtimeFile, 'utf8')).cards?.[`a:${approvalId}`]?.[0]?.delivered, true, 'acknowledged non-form card must flush delivered=true immediately')

  // Immediately lose and reclaim lock right after acknowledgement; the card must NOT be duplicated.
  stealLock(s.home)
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  rmSync(join(s.home, 'state.lock'), { force: true })
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.filter(m => /approve migration/.test(String(m.text ?? ''))).length, 2, 'immediate lock handoff after acknowledgement must not duplicate the approval card')

  s.rt.answerApproval(approvalId, 'allow', { channel: 'local' })
  await approvalPromise
})

test('R1-Devin2: adopting a snapshot that disables a connection synchronously fences queued retry sends even while sync() is busy', async (t) => {
  let retryArmed = false
  let sendCount = 0
  let releaseSecondConnect
  let secondConnectStarted
  const secondConnConnecting = new Promise(resolve => { secondConnectStarted = resolve })
  const secondConnGate = new Promise(resolve => { releaseSecondConnect = resolve })
  t.after(() => releaseSecondConnect?.())

  const adapter = makeFakeAdapter({
    onSend: async (record) => {
      if (record.text === 'retryable reply') {
        sendCount += 1
        if (sendCount === 1) {
          retryArmed = true
          throw Object.assign(new Error('429 rate limited'), { status: 429, retryAfter: 0.25 })
        }
      }
      return { messageId: record.messageId }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  const conn1 = await s.addConn()
  const one = s.rt.state.im.connections[conn1.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'trigger rate limit')
  s.imTurn('a')

  // Park syncing FIRST inside start(conn2) -> loadRuntime(conn2.id) initial migration write
  // so slow disk I/O in addConn() can never race conn1's retry timer.
  let barrierEntered = false
  s.rt.imRuntimeWriteBarrier = async (id) => {
    if (id !== conn1.id && !barrierEntered) {
      barrierEntered = true
      secondConnectStarted()
      await secondConnGate
    }
  }
  const addConn2 = s.addConn()
  await secondConnConnecting

  // Now arm conn1's 250ms retry timer while syncing is already parked on conn2.
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'retryable reply' }] } })
  await waitFor(() => retryArmed === true, { label: 'c1 retry timer armed' })
  assert.equal(sendCount, 1)

  // Adopt an external state.json snapshot that disables conn1 while syncing stays parked on conn2.
  let adoptedResolve
  const adoptedFired = new Promise(resolve => { adoptedResolve = resolve })
  const offAdoptedProbe = s.rt.onAdopted(() => adoptedResolve())
  t.after(offAdoptedProbe)

  stealLock(s.home)
  const stateFile = join(s.home, 'state.json')
  const diskState = JSON.parse(readFileSync(stateFile, 'utf8'))
  diskState.im.connections[conn1.id].enabled = false
  diskState.updatedAt = (diskState.updatedAt ?? 0) + 1
  writeFileSync(stateFile, JSON.stringify(diskState))
  rmSync(join(s.home, 'state.lock'), { force: true })

  const refreshing = s.rt.refresh()
  await adoptedFired
  assert.equal(sendCount, 1, 'retry must not have fired before adoption')

  // Wait past conn1's 250ms retryAfter while syncing is STILL parked on conn2.
  await delay(350)
  assert.equal(sendCount, 1, 'adopted disabled connection must NOT fire retry send while syncing is busy')

  releaseSecondConnect()
  s.rt.imRuntimeWriteBarrier = undefined
  await Promise.all([addConn2, refreshing])
  await s.rt.imWhenIdle()
  assert.equal(sendCount, 1, 'disabled connection must never resend after reset completes')
})

test('R2-P1-1: retry timer firing after silent lock loss clears retry.promise so imWhenIdle() never hangs and triggers lock-change reset', async (t) => {
  let retryArmed = false
  let sendCount = 0
  const adapter = makeFakeAdapter({
    onSend: async (record) => {
      if (record.text === 'lock-loss retry msg') {
        sendCount += 1
        retryArmed = true
        throw Object.assign(new Error('429 rate limited'), { status: 429, retryAfter: 0.08 })
      }
      return { messageId: record.messageId }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'hi')
  s.imTurn('a')
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'lock-loss retry msg' }] } })
  await waitFor(() => retryArmed === true, { label: 'retry timer armed' })

  // Silently lose disk lock BEFORE rt.refresh()/sync() runs, then let the 80ms retry timer fire.
  stealLock(s.home)
  await delay(140)

  // imWhenIdle() MUST resolve promptly (retry.promise was resolved by clearSendRetry) and runner must be stopped without resending.
  const idleResult = await Promise.race([
    s.rt.imWhenIdle().then(() => 'idle'),
    delay(1500).then(() => 'hung'),
  ])
  assert.equal(idleResult, 'idle', 'imWhenIdle() must not hang on an unresolved retry.promise')
  assert.equal(sendCount, 1, 'retry timer must not fire another send after lock loss')
  assert.equal(s.fake.stopped, 1, 'lock-lost retry timer triggers resetForLockChange')
})

test('R2-P1-1b: retry timer firing during transient conn.enabled pause clears retry.promise and resumes draining via sync() once re-enabled', async (t) => {
  let retryArmed = false
  let sendCount = 0
  let secondConnConnectingResolve
  const secondConnConnecting = new Promise(resolve => { secondConnConnectingResolve = resolve })
  let releaseSecondConnect
  const adapter = makeFakeAdapter({
    onSend: async (record) => {
      if (record.text === 'transient pause msg') {
        sendCount += 1
        if (sendCount === 1) {
          retryArmed = true
          throw Object.assign(new Error('429 rate limited'), { status: 429, retryAfter: 0.08 })
        }
      }
      return { messageId: record.messageId }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  t.after(() => releaseSecondConnect?.())
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'hi')
  s.imTurn('a')

  // Park syncing on a second connection so the retry timer fires while sync() is queued behind it.
  s.rt.imRuntimeWriteBarrier = async (id) => {
    if (id === conn.id) return
    secondConnConnectingResolve()
    await new Promise(resolve => { releaseSecondConnect = resolve })
  }
  const addConn2 = s.addConn()
  await secondConnConnecting

  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'transient pause msg' }] } })
  await waitFor(() => retryArmed === true, { label: 'retry timer armed' })

  // Simulate an in-flight staged mutation temporarily marking conn.enabled = false across the retry timer fire,
  // then rolling back conn.enabled = true before the queued sync() runs.
  one.enabled = false
  await delay(140)
  one.enabled = true

  releaseSecondConnect()
  s.rt.imRuntimeWriteBarrier = undefined
  await addConn2

  const idleResult = await Promise.race([
    s.rt.imWhenIdle().then(() => 'idle'),
    delay(1500).then(() => 'hung'),
  ])
  assert.equal(idleResult, 'idle', 'imWhenIdle() must resolve cleanly after transient pause recovery')
  assert.equal(sendCount, 2, 'sync() must un-wedge and drain the queued message once conn.enabled recovers')
})

test('R2-P1-4: silent disk lock loss immediately rejects inbound onMessage and onAction before refresh/sync without admitting turns or approving tools', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'open approval')
  s.imTurn('a')
  const approvalPromise = s.rt.requestActionApproval(
    { agent: s.agentOf('a'), toolName: 'bash', reason: 'sensitive op' },
    { kind: 'tool', arguments: { command: 'rm -rf /tmp/demo' } },
  )
  await waitFor(() => s.fake.sent.some(m => /sensitive op/.test(String(m.text ?? ''))), { label: 'approval card delivered' })
  const approvalId = s.rt.approvalsView()[0].id
  const promptsBefore = s.prompts.length

  // Host B steals state.lock on disk before Host A runs rt.refresh() or sync().
  stealLock(s.home)
  assert.equal(s.rt.readOnly(), undefined, 'cached readOnly() is still undefined')
  assert.equal(s.rt.teamWriteAccess(), undefined, 'live lock ownership is lost')

  // Inbound button action to allow approval MUST reject retryably and NOT settle the approval.
  await assert.rejects(
    () => s.fake.handlers.onAction({
      id: 'act-1',
      chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
      sender: { id: 'u1', name: 'u1' },
      data: `a:${approvalId}:allow`,
    }),
    err => err?.staleRunner === true,
    'lock-lost host must reject inbound onAction retryably',
  )
  assert.equal(s.rt.approvalsView().length, 1, 'lock-lost host must NOT settle pending approval')

  // Inbound text/numeric message MUST also reject retryably and NOT admit a prompt or answer the approval.
  await assert.rejects(
    () => s.dm('u1', '1'),
    err => err?.staleRunner === true,
    'lock-lost host must reject inbound onMessage retryably',
  )
  assert.equal(s.prompts.length, promptsBefore, 'lock-lost host must NOT admit inbound user prompts')
  assert.equal(s.rt.approvalsView().length, 1, 'numeric reply on lock-lost host must NOT answer approval')

  // Clean up pending approval after restoring lock.
  rmSync(join(s.home, 'state.lock'), { force: true })
  await s.rt.refresh()
  s.rt.answerApproval(approvalId, 'reject', { channel: 'local' })
  await approvalPromise
})

test('R2-P1-5: transient write failure in markCard re-arms debounced write so delivered=true still persists to disk', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'approve task')
  s.imTurn('a')
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)

  // Delay the approval send past RUNTIME_SAVE_MS so the pre-send `delivered: false` reservation flushes first,
  // then fail ONLY markCard's immediate writeRuntime() once with a transient EBUSY error.
  let releaseSend
  let sendEntered
  const sendWaiting = new Promise(resolve => { sendEntered = resolve })
  const origSend = s.fake.handle.send
  s.fake.handle.send = async (chat, body) => {
    if (/transient markCard/.test(String(body?.text ?? ''))) {
      sendEntered()
      await new Promise(resolve => { releaseSend = resolve })
    }
    return origSend(chat, body)
  }

  const approvalPromise = s.rt.requestActionApproval(
    { agent: s.agentOf('a'), toolName: 'bash', reason: 'transient markCard' },
    { kind: 'tool', arguments: { command: 'echo ok' } },
  )
  await sendWaiting
  const approvalId = s.rt.approvalsView()[0].id
  await waitFor(() => existsSync(runtimeFile) && JSON.parse(readFileSync(runtimeFile, 'utf8')).cards?.[`a:${approvalId}`]?.[0]?.delivered === false, { label: 'delivered=false reservation flushed before send returns' })

  let failedOnce = false
  s.rt.imRuntimeWriteBarrier = async () => {
    if (!failedOnce) {
      failedOnce = true
      throw Object.assign(new Error('transient EBUSY on markCard flush'), { code: 'EBUSY' })
    }
  }
  releaseSend()
  await s.rt.imWhenIdle()
  assert.equal(failedOnce, true, 'immediate writeRuntime in markCard hit transient EBUSY')

  // Debounced retry armed by markCard catch must persist delivered: true automatically.
  await waitFor(() => JSON.parse(readFileSync(runtimeFile, 'utf8')).cards?.[`a:${approvalId}`]?.[0]?.delivered === true, { label: 'debounced retry persisted delivered=true after transient markCard write failure' })
  s.rt.imRuntimeWriteBarrier = undefined

  s.rt.answerApproval(approvalId, 'allow', { channel: 'local' })
  await approvalPromise
})

test('R2-P1-2: sendCard resuming after await writeRuntime across lock loss does not call stopTyping, enqueue stale jobs, or block settleGone', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'show form')
  s.imTurn('a')
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)

  // Park tokenView sendCard inside writeRuntime() right before atomic rename completes.
  let barrierHit
  const atBarrier = new Promise(resolve => { barrierHit = resolve })
  let releaseBarrier
  const gate = new Promise(resolve => { releaseBarrier = resolve })
  let armed = true
  s.rt.imRuntimeWriteBarrier = async () => {
    if (!armed) return
    armed = false
    barrierHit()
    await gate
  }

  const showTool = s.rt.teamTools.find(tool => tool.name === 'show_view')
  const showPromise = showTool.execute({
    title: 'Reset Race Form',
    view: {
      type: 'stack',
      children: [
        { type: 'number', id: 'n', label: 'Count', min: 1, max: 5, value: 1 },
        { type: 'submit', id: 'ok' },
      ],
    },
  }, { agent: { id: 'a' }, concludeTurn() {} })
  await atBarrier
  const stopTypingsBefore = s.fake.stopTypings

  // Model Host B stealing state.lock during the atomic replaceFile() syscall
  // right after persistRuntime()'s pre-rename checkWritable() passes (2 assertTeamWriteLease checks),
  // so writeRuntime({ required: true }) resolves while the host has already lost the lock.
  const origAssertTeamWriteLease = s.rt.assertTeamWriteLease
  let preRenameChecksRemaining = 2
  s.rt.assertTeamWriteLease = (...args) => {
    const result = origAssertTeamWriteLease(...args)
    if (preRenameChecksRemaining > 0) {
      preRenameChecksRemaining -= 1
      if (preRenameChecksRemaining === 0) {
        s.rt.assertTeamWriteLease = origAssertTeamWriteLease
        stealLock(s.home)
      }
    }
    return result
  }
  t.after(() => { s.rt.assertTeamWriteLease = origAssertTeamWriteLease })

  releaseBarrier()
  s.rt.imRuntimeWriteBarrier = undefined
  await Promise.allSettled([showPromise])
  await delay(40)

  // Resuming sendCard after lock loss must NOT touch stopTypingFor, inFlightCards, or enqueue on the dead runner.
  assert.equal(s.fake.stopTypings, stopTypingsBefore, 'lock-lost sendCard resuming after writeRuntime must not call stopTypingFor or enqueue')
  assert.equal(s.fake.sent.filter(m => /Reset Race Form/.test(String(m.text ?? ''))).length, 0, 'lock-lost sendCard must not send form card')

  // Release the stolen lock and let refresh() reset + reconnect a fresh runner that dispatches the form once.
  rmSync(join(s.home, 'state.lock'), { force: true })
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  assert.equal(s.fake.connects >= 2, true, 'replacement runner connected cleanly after lock reclaim')
  await waitFor(
    () => s.fake.sent.filter(m => /Reset Race Form/.test(String(m.text ?? ''))).length === 1,
    { label: 'replacement runner dispatches Reset Race Form once' },
  )

  // Clear the view (answered elsewhere) and verify settleGone flushes entry.answer cleanly.
  const viewId = s.rt.state.views.a?.id
  assert.ok(viewId !== undefined)
  delete s.rt.state.views.a
  await s.rt.save()
  await s.rt.imWhenIdle()
  await waitFor(
    () => existsSync(runtimeFile) && JSON.parse(readFileSync(runtimeFile, 'utf8')).cards?.[`v:${viewId}`]?.[0]?.answer !== undefined,
    { tries: 150, step: 20, label: 'card settled cleanly without inFlightCards deadlock' },
  )
})

test('R2-P1-3: drainQueue refuses to send through a runner whose cached runtime lease is stale even when hasWriteLease() is true', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'hello')
  s.imTurn('a')
  const sentBefore = s.fake.sent.length

  // Simulate Host B briefly taking and releasing state.lock (without modifying state.json),
  // then Host A reclaiming the lock via rt.save() (bumping lockLeaseSerial while hasWriteLease() === true).
  // Fire an outbound reply inside an onSaved listener BEFORE the async sync() reset runs.
  stealLock(s.home)
  rmSync(join(s.home, 'state.lock'), { force: true })

  let emittedDuringStaleLease = false
  const offProbe = s.rt.onSaved(() => {
    if (emittedDuringStaleLease) return
    emittedDuringStaleLease = true
    // Right here, hasWriteLease() is true (serial 2) while runner1's cached held.lease is stale (serial 1).
    s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'must not send on stale lease' }] } })
  })
  t.after(offProbe)

  await s.rt.save()
  await s.rt.imWhenIdle()

  assert.equal(emittedDuringStaleLease, true)
  assert.equal(
    s.fake.sent.slice(sentBefore).some(m => m.text === 'must not send on stale lease'),
    false,
    'drainQueue must not send through a runner whose cached runtime lease is already stale',
  )
})

test('R3-P1: typed numeric approval suspended across checkPriorImAdmission rejects after adoption/reset and never approves with stale conn', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'open approval')
  s.imTurn('a')
  const approvalPromise = s.rt.requestActionApproval(
    { agent: s.agentOf('a'), toolName: 'bash', reason: 'stale conn approval' },
    { kind: 'tool', arguments: { command: 'echo dangerous' } },
  )
  await waitFor(() => s.fake.sent.some(m => /stale conn approval/.test(String(m.text ?? ''))), { label: 'approval card delivered' })
  const approvalId = s.rt.approvalsView()[0].id

  // Suspend checkPriorImAdmission() on a typed numeric approval '1'.
  const origFindAdmitted = s.rt.findAdmittedForSend
  let scanEntered
  const atScan = new Promise(resolve => { scanEntered = resolve })
  let releaseScan
  const scanGate = new Promise(resolve => { releaseScan = resolve })
  let armed = true
  s.rt.findAdmittedForSend = async (...args) => {
    if (armed) {
      armed = false
      scanEntered()
      await scanGate
      return { admitted: false }
    }
    return origFindAdmitted?.(...args) ?? { admitted: false }
  }
  t.after(() => {
    releaseScan?.()
    s.rt.findAdmittedForSend = origFindAdmitted
  })

  const typedApproval = s.dm('u1', '1', { messageId: 'msg-approve-r3' })
  await atScan

  // While suspended, Host B adopts state.json that UNPAIRS u1, releases lock, and Host A refreshes + starts a fresh runner.
  stealLock(s.home)
  const stateFile = join(s.home, 'state.json')
  const diskState = JSON.parse(readFileSync(stateFile, 'utf8'))
  diskState.im.connections[conn.id].paired = []
  diskState.updatedAt = (diskState.updatedAt ?? 0) + 1
  writeFileSync(stateFile, JSON.stringify(diskState))
  rmSync(join(s.home, 'state.lock'), { force: true })

  await s.rt.refresh()
  await waitFor(() => s.fake.connects >= 2, { label: 'replacement runner is live under new epoch' })
  assert.equal(s.rt.state.im.connections[conn.id].paired.length, 0, 'u1 is unpaired in adopted state')
  assert.equal(s.fake.connects >= 2, true, 'replacement runner is live under new epoch')

  // Resume the pre-adoption numeric approval delivery: must reject retryably and MUST NOT approve the tool.
  releaseScan()
  await assert.rejects(
    () => typedApproval,
    err => err?.staleRunner === true,
    'pre-adoption typed approval resuming after reset must reject retryably',
  )
  assert.equal(s.rt.approvalsView().length, 1, 'stale pre-adoption delivery must NOT settle pending approval')

  s.rt.answerApproval(approvalId, 'reject', { channel: 'local' })
  await approvalPromise
})

test('R3-P2: /stop on a new chat rejects retryably without calling rt.stopChat if lock is lost during initial rt.save()', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  let stopChatCalls = 0
  const origStopChat = s.rt.stopChat
  s.rt.stopChat = async (...args) => {
    stopChatCalls += 1
    return origStopChat(...args)
  }
  t.after(() => { s.rt.stopChat = origStopChat })

  // Lose disk lock right as processInboundInner saves the newly seen chat dm-u1.
  const origSave = s.rt.save
  let stealOnNextSave = true
  s.rt.save = async (...args) => {
    if (stealOnNextSave) {
      stealOnNextSave = false
      stealLock(s.home)
    }
    return origSave(...args)
  }
  t.after(() => { s.rt.save = origSave })

  await assert.rejects(
    () => s.dm('u1', '/stop'),
    err => err?.staleRunner === true,
    'lock loss during initial chat save must reject /stop retryably instead of acking cursor',
  )
  assert.equal(stopChatCalls, 0, 'lock-lost host must NOT execute rt.stopChat')
})

test('R3-Devin1: disabling a connection while form reservation write is in flight releases resend eligibility so re-enabling delivers the form once', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'open reconnect form')
  s.imTurn('a')

  let barrierHit
  const atBarrier = new Promise(resolve => { barrierHit = resolve })
  let releaseBarrier
  const gate = new Promise(resolve => { releaseBarrier = resolve })
  let armed = true
  s.rt.imRuntimeWriteBarrier = async () => {
    if (!armed) return
    armed = false
    barrierHit()
    await gate
  }
  t.after(() => {
    releaseBarrier?.()
    s.rt.imRuntimeWriteBarrier = undefined
  })

  const showTool = s.rt.teamTools.find(tool => tool.name === 'show_view')
  const showPromise = showTool.execute({
    title: 'Reconnect Form',
    view: {
      type: 'stack',
      children: [
        { type: 'number', id: 'n', label: 'Count', min: 1, max: 5, value: 1 },
        { type: 'submit', id: 'ok' },
      ],
    },
  }, { agent: { id: 'a' }, concludeTurn() {} })
  await atBarrier

  // Disable connection cleanly (stops runner without clearing cached runtime) while reservation write is parked.
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  releaseBarrier()
  s.rt.imRuntimeWriteBarrier = undefined
  await Promise.allSettled([showPromise])
  await s.rt.imWhenIdle()
  assert.equal(s.fake.sent.filter(m => /Reconnect Form/.test(String(m.text ?? ''))).length, 0, 'disabled connection must not send form')

  // Re-enabling the connection must deliver the form once rather than leaving it stranded in cached runtimes.
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await s.rt.imWhenIdle()
  await waitFor(
    () => s.fake.sent.filter(m => /Reconnect Form/.test(String(m.text ?? ''))).length === 1,
    { label: 're-enabled connection delivers Reconnect Form once' },
  )
  assert.equal(s.fake.sent.filter(m => /Reconnect Form/.test(String(m.text ?? ''))).length, 1)
})

test('R3-Devin2: send retry expiring behind a queued lease-reclaim sync does not tear down replacement runners or drop their replies', async (t) => {
  let retryArmed = false
  let secondConnConnectingResolve
  const secondConnConnecting = new Promise(resolve => { secondConnConnectingResolve = resolve })
  let releaseSecondConnect
  let s
  let conn1Connects = 0
  let conn1ReplacementIndex
  const stoppedIndices = []
  const adapter = makeFakeAdapter({
    onConnect: (connIndex, fields) => {
      if (fields?.token !== 'tok-c1') return
      conn1Connects += 1
      // As soon as conn1's replacement runner (2nd connect for tok-c1) connects during saveReclaim's sync(),
      // emit a reply on it so any trailing resetForLockChange() would tear it down and drop the reply.
      if (conn1Connects === 2) {
        conn1ReplacementIndex = connIndex
        queueMicrotask(() => {
          s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'post-recovery reply' }] } })
        })
      }
    },
    onStop: (connIndex) => {
      stoppedIndices.push(connIndex)
    },
    onSend: async (record, connIndex) => {
      if (record.text === 'old-epoch-retry' && connIndex === 1) {
        retryArmed = true
        throw Object.assign(new Error('429 rate limited'), { status: 429, retryAfter: 0.12 })
      }
      if (record.text === 'post-recovery reply') {
        await delay(30)
      }
      return { messageId: record.messageId }
    },
  })

  s = await startHarness({ adapter })
  t.after(s.stop)
  t.after(() => releaseSecondConnect?.())
  const conn1 = await s.rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'tok-c1' } })
  const one = s.rt.state.im.connections[conn1.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'hi')
  s.imTurn('a')

  // Park syncing on a second connection so both offSaved's reconciliation sync and the retry timer queue behind it.
  s.rt.imRuntimeWriteBarrier = async (id) => {
    if (id === conn1.id) return
    secondConnConnectingResolve()
    await new Promise(resolve => { releaseSecondConnect = resolve })
  }
  const addConn2 = s.rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'tok-c2' } })
  await secondConnConnecting

  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'old-epoch-retry' }] } })
  await waitFor(() => retryArmed === true, { label: 'conn1 retry timer armed' })

  // Reclaim the disk lock via rt.save(), which queues a reconciliation sync() behind addConn2.
  stealLock(s.home)
  rmSync(join(s.home, 'state.lock'), { force: true })
  const saveReclaim = s.rt.save()

  // Let conn1's 120ms retry timer expire BEFORE addConn2 finishes and BEFORE saveReclaim's sync() runs.
  await delay(170)

  // Release addConn2 so saveReclaim's sync() resets stale runners and starts replacements, followed by the timer's follow-up.
  releaseSecondConnect()
  s.rt.imRuntimeWriteBarrier = undefined
  await Promise.all([addConn2, saveReclaim])
  await s.rt.imWhenIdle()

  // conn1's replacement runner must NOT be stopped or restarted a third time by the trailing timer callback.
  assert.ok(conn1ReplacementIndex !== undefined, 'conn1 replacement runner connected during lease-reclaim sync')
  assert.equal(stoppedIndices.includes(conn1ReplacementIndex), false, 'trailing retry callback must NOT tear down conn1 replacement runner')
  assert.equal(conn1Connects, 2, 'conn1 must connect only twice (initial + single lease-reclaim replacement)')
  assert.equal(s.rt.imStatusView()[conn1.id]?.state, 'ready', 'recovered replacement runner must stay ready after trailing retry callback')
  assert.equal(
    s.fake.sent.some(m => m.text === 'post-recovery reply'),
    true,
    'reply queued on the replacement runner must be delivered instead of dropped by a trailing reset',
  )
})

test('R4-P1: suspended inbound onAction from a superseded same-epoch runner rejects after im-update runner replacement without answering card', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'ask me something')
  s.imTurn('a')
  const askTool = s.rt.teamTools.find(tool => tool.name === 'ask_user')
  await askTool.execute({
    question: 'Ship release?',
    options: [{ label: 'Yes' }, { label: 'No' }],
  }, { agent: { id: 'a' }, concludeTurn() {} })
  const qId = s.rt.state.questions.a?.id
  assert.ok(qId !== undefined)
  await waitFor(() => s.fake.sent.some(m => /Ship release\?/.test(String(m.text ?? ''))), { label: 'question card delivered' })

  // Capture runner1's onAction handler and suspend it inside answerQuestionCard -> confirmActionAdmission().
  const runner1Handlers = s.fake.handlers
  const origFindAdmitted = s.rt.findAdmittedForSend
  let scanEntered
  const atScan = new Promise(resolve => { scanEntered = resolve })
  let releaseScan
  const scanGate = new Promise(resolve => { releaseScan = resolve })
  let armed = true
  s.rt.findAdmittedForSend = async (...args) => {
    if (armed) {
      armed = false
      scanEntered()
      await scanGate
      return { admitted: false }
    }
    return origFindAdmitted?.(...args) ?? { admitted: false }
  }
  t.after(() => {
    releaseScan?.()
    s.rt.findAdmittedForSend = origFindAdmitted
  })

  const staleAction = runner1Handlers.onAction({
    id: 'act-r4-p1',
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'u1' },
    data: `q:${qId}:0`,
  })
  await atScan

  // Locally replace runner1 with runner2 via disable + re-enable (same runtimeEpoch, same mutated conn object).
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await waitFor(() => s.fake.connects >= 2, { label: 'replacement runner2 connected in same epoch' })

  // Resume runner1's suspended action: must reject retryably and MUST NOT answer the question.
  releaseScan()
  await assert.rejects(
    () => staleAction,
    err => err?.staleRunner === true,
    'superseded same-epoch runner action must reject retryably after runner replacement',
  )
  assert.ok(s.rt.state.questions.a !== undefined, 'superseded runner must NOT answer the pending question')
})

test('R4-P2-1: cold loadRuntime racing a lock-serial reclaim without adopt retries with fresh lease so start() connects instead of failing', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)

  // Lose lock and refresh so runner stops and runtimes cache is cold/empty.
  stealLock(s.home)
  await s.rt.refresh()
  await s.rt.imWhenIdle()
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'off')

  // Write a pre-migration runtime file so cold loadRuntime() pauses deterministically at
  // imRuntimeWriteBarrier while runtimes is STILL empty.
  writeFileSync(runtimeFile, JSON.stringify({ runtime: { offset: 7 }, cards: {} }))
  rmSync(join(s.home, 'state.lock'), { force: true })

  let barrierHit
  const atBarrier = new Promise(resolve => { barrierHit = resolve })
  let releaseBarrier
  const gate = new Promise(resolve => { releaseBarrier = resolve })
  let armed = true
  s.rt.imRuntimeWriteBarrier = async () => {
    if (!armed) return
    armed = false
    barrierHit()
    await gate
  }
  t.after(() => {
    releaseBarrier?.()
    s.rt.imRuntimeWriteBarrier = undefined
  })

  const reclaim = s.rt.refresh()
  await atBarrier

  // While cold loadRuntime() is paused (runtimes is empty), steal + release state.lock and
  // run another refresh() with unchanged state.json: lockLeaseSerial bumps without adopt()
  // and offRefresh sees empty runtimes so it schedules no reset/sync.
  stealLock(s.home)
  rmSync(join(s.home, 'state.lock'), { force: true })
  await s.rt.refresh()

  releaseBarrier()
  s.rt.imRuntimeWriteBarrier = undefined
  await reclaim
  await s.rt.imWhenIdle()

  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'ready', 'cold loadRuntime must retry stale lease so connection starts ready instead of failing')
  assert.equal(s.fake.connects >= 2, true, 'connection restarted cleanly after cold load retry')
})

test('R4-P2-2: offAdopted triggered via adoptAfterReclaim inside rt.save() reschedules sync() after reset so active connections reconnect', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'ready')
  assert.equal(s.fake.connects, 1)

  // Externally modify state.json on disk while this host holds the lock so rt.save() triggers adoptAfterReclaim()
  // (which fires onAdopted without onRefresh or onSaved).
  const stateFile = join(s.home, 'state.json')
  const diskState = JSON.parse(readFileSync(stateFile, 'utf8'))
  diskState.updatedAt = (diskState.updatedAt ?? 0) + 1
  writeFileSync(stateFile, JSON.stringify(diskState))

  await s.rt.save().catch(() => {})
  await s.rt.imWhenIdle()

  await waitFor(() => s.fake.connects >= 2 && s.rt.imStatusView()[conn.id]?.state === 'ready', {
    label: 'offAdopted rescheduled sync() and reconnected active IM connection',
  })
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'ready')
  assert.equal(s.fake.connects, 2)
})

test('R5-P1a: resetForLockChangeLocked clears cache before async stop() and does not double-bump runtimeEpoch during concurrent clearSwapCursor', async (t) => {
  let conn2StopEntered
  const atConn2Stop = new Promise(resolve => { conn2StopEntered = resolve })
  let releaseConn2Stop
  const conn2StopGate = new Promise(resolve => { releaseConn2Stop = resolve })
  let parkConn2Stop = false
  const connIndexByToken = new Map()
  const adapter = makeFakeAdapter({
    accountOf: (fields) => {
      if (fields?.token === 'tok-c1-new') return { id: 'bot1-new', name: '@bot1new' }
      if (fields?.token === 'tok-c2') return { id: 'bot2', name: '@bot2' }
      return { id: 'bot1', name: '@bot1' }
    },
    onConnect: (connIndex, fields) => {
      connIndexByToken.set(connIndex, fields?.token)
    },
    onStop: async (connIndex) => {
      if (parkConn2Stop && connIndexByToken.get(connIndex) === 'tok-c2') {
        parkConn2Stop = false
        conn2StopEntered()
        await conn2StopGate
      }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  t.after(() => releaseConn2Stop?.())

  const conn1 = await s.rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'tok-c1' } })
  const conn2 = await s.rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'tok-c2' } })
  const rt1File = join(s.home, 'im', `${conn1.id}.json`)
  const rt2File = join(s.home, 'im', `${conn2.id}.json`)
  s.fake.allEnvs[0].runtime.set({ offset: 41 })
  s.fake.allEnvs[1].runtime.set({ offset: 92 })
  await waitFor(
    () => existsSync(rt1File) && JSON.parse(readFileSync(rt1File, 'utf8')).runtime?.offset === 41
      && existsSync(rt2File) && JSON.parse(readFileSync(rt2File, 'utf8')).runtime?.offset === 92,
    { label: 'both connections persisted initial offsets' },
  )

  // Host B steals and releases state.lock without modifying state.json (lock serial 1 -> 2, no adopt).
  stealLock(s.home)
  rmSync(join(s.home, 'state.lock'), { force: true })

  // Park resetForLockChangeLocked inside conn2's async stop().
  parkConn2Stop = true
  const refreshPromise = s.rt.refresh()
  await atConn2Stop

  // While resetForLockChangeLocked is awaiting stop(conn2), run an im-update account swap on conn1.
  // Park clearSwapCursor's durable write right before rename so conn2's stop() resolves mid-write:
  // previously (a) runtimeOf(conn1) returned the stale un-evicted held and (b) post-stop
  // clearRuntimeCacheSync() double-bumped runtimeEpoch, failing Phase 4 with spurious ELOCKLOST.
  let barrierHit
  const atBarrier = new Promise(resolve => { barrierHit = resolve })
  let releaseBarrier
  const barrierGate = new Promise(resolve => { releaseBarrier = resolve })
  let armed = true
  s.rt.imRuntimeWriteBarrier = async (id) => {
    if (!armed || id !== conn1.id) return
    armed = false
    barrierHit()
    await barrierGate
  }
  t.after(() => {
    releaseBarrier?.()
    s.rt.imRuntimeWriteBarrier = undefined
  })

  const swapPromise = s.rt.imEndpoint('im-update', { id: conn1.id, fields: { token: 'tok-c1-new' } })
  await atBarrier

  // Let conn2's stop() finish and resetForLockChangeLocked() complete while conn1's durable write is parked.
  releaseConn2Stop()
  await refreshPromise

  // Now release conn1's pre-rename barrier: Phase 4 must succeed without ELOCKLOST or fencing conn1.
  releaseBarrier()
  s.rt.imRuntimeWriteBarrier = undefined
  const updated = await swapPromise
  await s.rt.imWhenIdle()

  assert.equal(updated.account?.id, 'bot1-new', 'account swap must complete cleanly on new account')
  assert.equal(s.rt.state.im.connections[conn1.id].pendingCursorReset, undefined, 'pendingCursorReset must be cleared')
  assert.equal(s.rt.state.im.connections[conn1.id].pendingAccountSwap, undefined, 'pendingAccountSwap must be cleared')
  assert.equal(JSON.parse(readFileSync(rt1File, 'utf8')).runtime?.offset, undefined, 'conn1 old offset must be cleared durably on disk')
  assert.equal(s.rt.imStatusView()[conn1.id]?.state, 'ready', 'conn1 must stay ready and unfenced')
  assert.equal(s.rt.imStatusView()[conn2.id]?.state, 'ready', 'conn2 must recover to ready')
})

test('R5-P1b: runtimeOf evicts stale-lease cache on silent lock reclaim while sync() still detects and replaces detached stale runner', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  one.chats['dm-u1'] = { kind: 'direct', title: 'u1', at: 1 }
  await s.rt.save()

  s.fake.env.runtime.set({ offset: 12 })
  await waitFor(() => existsSync(runtimeFile) && JSON.parse(readFileSync(runtimeFile, 'utf8')).runtime?.offset === 12, { label: 'offset 12 persisted' })
  assert.equal(s.fake.connects, 1)

  // Host B steals lock, writes offset 77 to im/<id>.json, and exits without changing state.json.
  stealLock(s.home)
  writeFileSync(runtimeFile, JSON.stringify({
    runtime: { offset: 77 },
    cards: {},
    sent: { 'dm-u1': [{ ids: ['m1'], text: 'old quote', at: 1 }] },
    legacyViewCodeCutoff: 0,
    privacyCardsScrubbed: true,
  }))
  rmSync(join(s.home, 'state.lock'), { force: true })

  // Host A reclaims the lock silently via rt.save() (lock serial 1 -> 2, no adopt) and immediately
  // calls im-chat remove (which calls dataOf -> runtimeOf) before sync() runs.
  await s.rt.imEndpoint('im-chat', { id: conn.id, chatKey: 'dm-u1', remove: true })
  await s.rt.imWhenIdle()

  // runtimeOf() evicted the stale cache and loaded fresh disk state (offset 77, removing sent['dm-u1']),
  // AND sync() still detected that runner1 was bound to the old held entry and replaced it cleanly.
  assert.equal(s.fake.connects, 2, 'sync() must still replace the stale runner whose runner.held was evicted')
  assert.equal(s.fake.env.runtime.get().offset, 77, 'replacement runner must see Host B offset 77')
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'ready')
})

test('R5-P2a-1: runner stopped before lock turnover does not retain failedSends after lock regain', async (t) => {
  let sendEntered
  const atSend = new Promise(resolve => { sendEntered = resolve })
  let rejectOldSend
  const oldSendGate = new Promise((_resolve, reject) => { rejectOldSend = reject })

  const adapter = makeFakeAdapter({
    onSend: async (record, connIndex) => {
      if (connIndex === 1 && record.text === 'pre-lock-fail') {
        sendEntered()
        return oldSendGate
      }
      return { messageId: record.messageId }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  t.after(() => rejectOldSend?.(Object.assign(new Error('cleanup'), { stopped: true })))

  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'hello')
  s.imTurn('a')
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'pre-lock-fail' }] } })
  await atSend

  // Stop runner1 normally (non-lock-change -> runner.dropOnLockChange === false) while send is still in flight.
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })

  // Undergo lock loss + lock regain (advancing runtimeEpoch) and re-enable on the new epoch.
  stealLock(s.home)
  await s.rt.refresh()
  rmSync(join(s.home, 'state.lock'), { force: true })
  await s.rt.refresh()
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await waitFor(() => s.fake.connects === 2 && s.rt.imStatusView()[conn.id]?.state === 'ready', { label: 'runner2 connected on new epoch' })

  // Reject detached pre-lock-turnover send with a non-drop 400 error.
  rejectOldSend(Object.assign(new Error('400 bad request'), { status: 400 }))
  await s.rt.imWhenIdle()

  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'ready', 'stale-epoch rejected send must NOT resurface error in sendStatuses/failedSends')
})

test('R5-P2a-2: runner stopped before lock turnover does not write stale sent quotes after lock regain', async (t) => {
  let quoteSendEntered
  const atQuoteSend = new Promise(resolve => { quoteSendEntered = resolve })
  let resolveQuoteSend
  const quoteSendGate = new Promise(resolve => { resolveQuoteSend = resolve })

  const adapter = makeFakeAdapter({
    quote: true,
    onSend: async (record, connIndex) => {
      if (connIndex === 1 && record.text === 'pre-lock-quote') {
        quoteSendEntered()
        await quoteSendGate
        return { messageId: 'stale-quote-id' }
      }
      return { messageId: record.messageId }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  t.after(() => resolveQuoteSend?.())

  const conn = await s.addConn()
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'hello')
  s.imTurn('a')
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'pre-lock-quote' }] } })
  await atQuoteSend

  // Stop runner1 normally (non-lock-change -> runner.dropOnLockChange === false) while send is still in flight.
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: false })

  // Undergo lock loss + lock regain (advancing runtimeEpoch) and re-enable on the new epoch.
  stealLock(s.home)
  await s.rt.refresh()
  rmSync(join(s.home, 'state.lock'), { force: true })
  await s.rt.refresh()
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await waitFor(() => s.fake.connects === 2 && s.rt.imStatusView()[conn.id]?.state === 'ready', { label: 'runner2 connected on new epoch' })

  // Resolve detached pre-lock-turnover send with a quote messageId.
  resolveQuoteSend()
  await s.rt.imWhenIdle()
  await delay(80)

  if (existsSync(runtimeFile)) {
    const disk = JSON.parse(readFileSync(runtimeFile, 'utf8'))
    const sentForChat = disk.sent?.['dm-u1'] ?? []
    assert.equal(
      sentForChat.some(entry => entry.ids?.includes('stale-quote-id')),
      false,
      'stale-epoch resolved send must NOT write sent quote record into the new epoch runtime',
    )
  }
})

test('R5-P2b: im-retry stops stale runner and syncs when status is still ready after silent disk lock loss', async (t) => {
  const adapter = makeFakeAdapter({
    onSend: async (record) => {
      if (record.text === 'will-fail-perm') {
        throw Object.assign(new Error('400 permanent send failure'), { permanent: true })
      }
      return { messageId: record.messageId }
    },
  })
  const s = await startHarness({ adapter })
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'hi')
  s.imTurn('a')
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'will-fail-perm' }] } })
  await waitFor(() => s.rt.imStatusView()[conn.id]?.state === 'error', { label: 'permanent send failure retained in failedSends' })
  assert.equal(s.fake.stopped, 0)

  // Host B steals state.lock on disk while Host A's adapter status is still 'ready' (before refresh()).
  stealLock(s.home)
  const sendsBeforeRetry = s.fake.sent.length

  await s.rt.imEndpoint('im-retry', { id: conn.id })
  await s.rt.imWhenIdle()

  assert.equal(s.fake.stopped, 1, 'im-retry must stop the stale runner when write lease is lost')
  assert.equal(s.fake.sent.length, sendsBeforeRetry, 'im-retry must NOT send through a dead-lease runner')
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'off', 'im-retry must transition to off instead of getting stuck in retrying')
})

test('R5-P2c: inbound file upload rejects with staleRunner if write lease is lost before env.uploadFile', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  let uploadCalls = 0
  const origGet = s.ctx.get
  s.ctx.get = (name) => {
    if (name === 'fileUploads') {
      return {
        uploadStream: async () => {
          uploadCalls += 1
          return { receiptId: 'rcpt-1' }
        },
      }
    }
    return origGet(name)
  }

  // Simulate silent disk lock loss right after checkPriorImAdmission() / assertInboundWriteLease(),
  // during the pre-upload await window (chatOf -> quotedText -> envFor).
  const origChatOf = s.rt.chatOf
  let loseLockOnce = true
  s.rt.chatOf = (...args) => {
    if (loseLockOnce) {
      loseLockOnce = false
      stealLock(s.home)
    }
    return origChatOf(...args)
  }
  t.after(() => {
    s.ctx.get = origGet
    s.rt.chatOf = origChatOf
  })

  const sentBefore = s.fake.sent.length
  await assert.rejects(
    () => s.dm('u1', 'attach this', {
      messageId: 'm-upload-lock-loss',
      files: [{ name: 'doc.txt', data: Buffer.from('hello') }],
    }),
    err => err?.staleRunner === true,
    'inbound message must reject with staleRunner when lock is lost before env.uploadFile',
  )
  await s.rt.imWhenIdle()

  assert.equal(uploadCalls, 0, 'env.uploadFile must NOT execute after write lease is lost')
  assert.equal(s.fake.sent.length, sentBefore, 'noFile fallback message must NOT be sent after write lease is lost')
  assert.equal(s.prompts.length, 0, 'prompt must NOT be admitted after write lease is lost')
})

test('R6-P1: unmarkCard after stale-lease writeRuntime ELOCKLOST never reloads and deletes Host B delivered card under unchanged runtimeEpoch', async (t) => {
  const s = await startHarness()
  t.after(s.stop)
  const conn = await s.addConn()
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'open form')
  s.imTurn('a')

  let barrierHit
  const atBarrier = new Promise(resolve => { barrierHit = resolve })
  let releaseBarrier
  const barrierGate = new Promise(resolve => { releaseBarrier = resolve })
  let armed = true
  s.rt.imRuntimeWriteBarrier = async () => {
    if (!armed) return
    armed = false
    barrierHit()
    await barrierGate
  }
  t.after(() => {
    releaseBarrier?.()
    s.rt.imRuntimeWriteBarrier = undefined
  })

  const showTool = s.rt.teamTools.find(tool => tool.name === 'show_view')
  const showPromise = showTool.execute({
    title: 'Cross-Lease Form',
    view: {
      type: 'stack',
      children: [
        { type: 'number', id: 'n', label: 'Count', min: 1, max: 5, value: 1 },
        { type: 'submit', id: 'ok' },
      ],
    },
  }, { agent: { id: 'a' }, concludeTurn() {} })
  await atBarrier

  const viewId = s.rt.state.views.a?.id
  assert.ok(viewId !== undefined, 'pending view exists')
  const cardKey = `v:${viewId}`

  // Host B steals the lock, delivers the exact same form card into im/<id>.json without touching state.json,
  // and releases the lock. Host A then reclaims the lock via rt.save() (lockLeaseSerial rotates 1 -> 2,
  // hasWriteLease() === true, adopt() does NOT fire so runtimeEpoch stays unchanged).
  stealLock(s.home)
  writeFileSync(runtimeFile, JSON.stringify({
    runtime: {},
    cards: {
      [cardKey]: [{
        chatKey: 'dm-u1',
        binding: 'bot:a',
        numbered: false,
        messageId: 'host-b-m1',
        text: 'Host B delivered form',
        delivered: true,
        code: 'V1',
        replyVersion: 3,
      }],
    },
    viewCodeSeq: 1,
    legacyViewCodeCutoff: 0,
    privacyCardsScrubbed: true,
  }))
  rmSync(join(s.home, 'state.lock'), { force: true })
  await s.rt.save()

  // Release Host A's pre-rename barrier: persistRuntime fails with ELOCKLOST -> sendCard catch invokes unmarkCard.
  // unmarkCard must NOT call runtimeOf() to reload Host B's runtime under the fresh lease and delete Host B's card.
  releaseBarrier()
  s.rt.imRuntimeWriteBarrier = undefined
  await Promise.allSettled([showPromise])
  await s.rt.imWhenIdle()
  await delay(80)

  const disk = JSON.parse(readFileSync(runtimeFile, 'utf8'))
  const entry = disk.cards?.[cardKey]?.find(item => item.chatKey === 'dm-u1')
  assert.ok(entry !== undefined, 'Host B delivered card must NOT be deleted by Host A stale-lease unmarkCard')
  assert.equal(entry.delivered, true)
  assert.equal(entry.messageId, 'host-b-m1')
  assert.equal(s.fake.sent.filter(m => /Cross-Lease Form/.test(String(m.text ?? ''))).length, 0, 'Host A must not duplicate Host B delivered form')
})

test('R6-P2: retryable send failure after silent lock loss drops without setting retrying status or arming a retry timer', async (t) => {
  let sendEntered
  const atSend = new Promise(resolve => { sendEntered = resolve })
  let rejectSend
  const sendGate = new Promise((_resolve, reject) => { rejectSend = reject })

  const adapter = makeFakeAdapter({
    onSend: async (record) => {
      if (record.text === 'retry-after-lock-loss') {
        sendEntered()
        return sendGate
      }
      return { messageId: record.messageId }
    },
  })
  const s = await startHarness({ adapter })
  t.after(s.stop)
  t.after(() => rejectSend?.(Object.assign(new Error('cleanup'), { stopped: true })))

  const conn = await s.addConn()
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'hi')
  s.imTurn('a')
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'retry-after-lock-loss' }] } })
  await atSend

  // Lose lock silently on disk BEFORE runner.stopped becomes true, then reject send with a long retryAfter.
  stealLock(s.home)
  rejectSend(Object.assign(new Error('429 rate limited'), { status: 429, retryAfter: 30 }))

  // If a 30s retry timer were armed, imWhenIdle() would hang for 30s and sendStatuses would show 'retrying'.
  const startedAt = Date.now()
  await s.rt.imWhenIdle()
  assert.ok(Date.now() - startedAt < 5_000, 'imWhenIdle() must settle immediately without waiting on a 30s retry timer')
  assert.equal(s.rt.imStatusView()[conn.id]?.state, 'off', 'stale runner must transition to off instead of spurious retrying status')
})

test('R7-P1-1a: im-retry on detached stale runner after silent lock reclaim and runtime eviction resets cleanly without resending failedSends or leaking inFlightCards', async (t) => {
  let secondConnConnectingResolve
  const secondConnConnecting = new Promise(resolve => { secondConnConnectingResolve = resolve })
  let releaseSecondConnect
  const secondConnGate = new Promise(resolve => { releaseSecondConnect = resolve })

  const adapter = makeFakeAdapter({
    onSend: async (record, connIndex) => {
      if (connIndex === 1 && (record.text === 'pre-lock-failed-reply' || /run backup/.test(String(record.text ?? '')))) {
        throw Object.assign(new Error('403 forbidden'), { status: 403, permanent: true })
      }
      return { messageId: record.messageId }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  t.after(() => releaseSecondConnect?.())

  const conn1 = await s.rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'tok-c1' } })
  const one = s.rt.state.im.connections[conn1.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'backup now')
  s.imTurn('a')

  // Populate failedSends on runner1 with both a plain reply and an approval card job.
  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'pre-lock-failed-reply' }] } })
  const approvalPromise = s.rt.requestActionApproval(
    { agent: s.agentOf('a'), toolName: 'bash', reason: 'run backup' },
    { kind: 'tool', arguments: { command: 'echo backup' } },
  )
  await waitFor(() => s.rt.approvalsView().length === 1, { label: 'approval opened' })
  const approvalId = s.rt.approvalsView()[0].id
  const rt1File = join(s.home, 'im', `${conn1.id}.json`)

  await waitFor(
    () => s.fake.sent.filter(m => m.text === 'pre-lock-failed-reply').length === 1
      && s.fake.sent.filter(m => /run backup/.test(String(m.text ?? ''))).length === 1
      && s.rt.imStatusView()[conn1.id]?.state === 'error'
      && existsSync(rt1File)
      && JSON.parse(readFileSync(rt1File, 'utf8')).cards?.[`a:${approvalId}`]?.[0]?.delivered === false,
    { label: 'failedSends populated and approval reservation persisted' },
  )

  // Park syncing on adding conn2 so offSaved's diffCards()->dataOf(conn1) evicts stale held1
  // and reloads fresh held2 BEFORE offSaved's queued sync() can run.
  let barrierArmed = true
  s.rt.imRuntimeWriteBarrier = async (id) => {
    if (id === conn1.id || !barrierArmed) return
    barrierArmed = false
    secondConnConnectingResolve()
    await secondConnGate
  }
  const addConn2 = s.rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'tok-c2' } })
  await secondConnConnecting

  // Host B takes state.lock, delivers the approval card + advances offset in im/<c1>.json (without touching state.json), and releases state.lock.
  stealLock(s.home)
  writeFileSync(rt1File, JSON.stringify({
    runtime: { offset: 77 },
    cards: {
      [`a:${approvalId}`]: [{
        chatKey: 'dm-u1',
        binding: 'bot:a',
        numbered: true,
        messageId: 'host-b-card-1',
        text: 'Host B delivered backup approval',
        delivered: true,
      }],
    },
    legacyViewCodeCutoff: 0,
    privacyCardsScrubbed: true,
  }))
  rmSync(join(s.home, 'state.lock'), { force: true })

  // Host A silently reclaims the lock via rt.save() (L1 -> L2, runtimeEpoch still 0).
  // offSaved's diffCards() calls dataOf(conn1) immediately, evicting held1 and caching fresh held2
  // while runners.get(conn1) still holds detached stale runner1.
  await s.rt.save()
  await delay(50)

  // Invoke im-retry while syncing is still parked behind addConn2: previously im-retry called stop(conn1)
  // before sync(), deleting runner1 so sync() skipped resetForLockChangeLocked(), resent pre-lock-loss failedSends,
  // and leaked inFlightCards.
  const retryPromise = s.rt.imEndpoint('im-retry', { id: conn1.id })
  await delay(30)

  releaseSecondConnect()
  s.rt.imRuntimeWriteBarrier = undefined
  await Promise.all([addConn2, retryPromise])
  await s.rt.imWhenIdle()

  assert.equal(s.fake.sent.filter(m => m.text === 'pre-lock-failed-reply').length, 1, 'im-retry must NOT resend pre-lock-loss failed reply on replacement runner')
  assert.equal(s.fake.sent.filter(m => /run backup/.test(String(m.text ?? ''))).length, 1, 'im-retry must NOT resend pre-lock-loss failed card on replacement runner')
  assert.equal(s.rt.imStatusView()[conn1.id]?.state, 'ready', 'conn1 must recover cleanly to ready')
  const latestConn1Env = s.fake.allEnvs.findLast(env => env.runtime.get().offset === 77)
  assert.ok(latestConn1Env !== undefined, 'replacement runner must see Host B offset 77')

  // Verify inFlightCards did NOT leak: settling the approval locally must let settleGone() prune the card from disk.
  s.rt.answerApproval(approvalId, 'allow', { channel: 'local' })
  await approvalPromise
  await s.rt.save()
  await s.rt.imWhenIdle()
  await waitFor(
    () => JSON.parse(readFileSync(rt1File, 'utf8')).cards?.[`a:${approvalId}`] === undefined,
    { label: 'settleGone prunes settled card without leaked inFlightCards blocking it' },
  )
})

test('R7-P1-1b: im-update stopping a detached stale runner clears failedSends/inFlightCards and still triggers lock-change reset on sync()', async (t) => {
  let secondConnConnectingResolve
  const secondConnConnecting = new Promise(resolve => { secondConnConnectingResolve = resolve })
  let releaseSecondConnect
  const secondConnGate = new Promise(resolve => { releaseSecondConnect = resolve })

  const adapter = makeFakeAdapter({
    onSend: async (record, connIndex) => {
      if (connIndex === 1 && (record.text === 'pre-update-failed-reply' || /run cleanup/.test(String(record.text ?? '')))) {
        throw Object.assign(new Error('403 forbidden'), { status: 403, permanent: true })
      }
      return { messageId: record.messageId }
    },
  })

  const s = await startHarness({ adapter })
  t.after(s.stop)
  t.after(() => releaseSecondConnect?.())

  const conn1 = await s.rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'tok-c1' } })
  const one = s.rt.state.im.connections[conn1.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'cleanup now')
  s.imTurn('a')

  s.emitEvent('a', 'assistant/message', { message: { content: [{ type: 'text', text: 'pre-update-failed-reply' }] } })
  const approvalPromise = s.rt.requestActionApproval(
    { agent: s.agentOf('a'), toolName: 'bash', reason: 'run cleanup' },
    { kind: 'tool', arguments: { command: 'echo cleanup' } },
  )
  await waitFor(() => s.rt.approvalsView().length === 1, { label: 'approval opened' })
  const approvalId = s.rt.approvalsView()[0].id
  const rt1File = join(s.home, 'im', `${conn1.id}.json`)

  await waitFor(
    () => s.fake.sent.filter(m => m.text === 'pre-update-failed-reply').length === 1
      && s.fake.sent.filter(m => /run cleanup/.test(String(m.text ?? ''))).length === 1
      && s.rt.imStatusView()[conn1.id]?.state === 'error'
      && existsSync(rt1File)
      && JSON.parse(readFileSync(rt1File, 'utf8')).cards?.[`a:${approvalId}`]?.[0]?.delivered === false,
    { label: 'failedSends populated before im-update' },
  )

  // Park syncing on adding conn2 so offSaved's diffCards()->dataOf(conn1) evicts held1 first.
  let barrierArmed = true
  s.rt.imRuntimeWriteBarrier = async (id) => {
    if (id === conn1.id || !barrierArmed) return
    barrierArmed = false
    secondConnConnectingResolve()
    await secondConnGate
  }
  const addConn2 = s.rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'tok-c2' } })
  await secondConnConnecting

  stealLock(s.home)
  writeFileSync(rt1File, JSON.stringify({
    runtime: { offset: 81 },
    cards: {
      [`a:${approvalId}`]: [{
        chatKey: 'dm-u1',
        binding: 'bot:a',
        numbered: true,
        messageId: 'host-b-card-2',
        text: 'Host B delivered cleanup approval',
        delivered: true,
      }],
    },
    legacyViewCodeCutoff: 0,
    privacyCardsScrubbed: true,
  }))
  rmSync(join(s.home, 'state.lock'), { force: true })

  await s.rt.save()
  await delay(50)

  // im-update runs updateConnection() -> stop(conn1) BEFORE awaiting sync().
  // Confirm stop(conn1) executes while syncing is STILL parked on addConn2.
  const updatePromise = s.rt.imEndpoint('im-update', { id: conn1.id, botId: 'a' })
  await waitFor(() => s.fake.stopped >= 1, { label: 'im-update stopped detached stale runner1 before sync()' })

  releaseSecondConnect()
  s.rt.imRuntimeWriteBarrier = undefined
  await Promise.all([addConn2, updatePromise])
  await s.rt.imWhenIdle()

  // Subsequent im-retry must NOT replay pre-lock-loss failedSends or leak inFlightCards.
  await s.rt.imEndpoint('im-retry', { id: conn1.id })
  await s.rt.imWhenIdle()

  assert.equal(s.fake.sent.filter(m => m.text === 'pre-update-failed-reply').length, 1, 'im-update + im-retry must NOT resend pre-lock-loss failed reply')
  assert.equal(s.fake.sent.filter(m => /run cleanup/.test(String(m.text ?? ''))).length, 1, 'im-update + im-retry must NOT resend pre-lock-loss failed card')
  assert.equal(s.rt.imStatusView()[conn1.id]?.state, 'ready')

  s.rt.answerApproval(approvalId, 'allow', { channel: 'local' })
  await approvalPromise
  await s.rt.save()
  await s.rt.imWhenIdle()
  await waitFor(
    () => JSON.parse(readFileSync(rt1File, 'utf8')).cards?.[`a:${approvalId}`] === undefined,
    { label: 'settleGone prunes settled card after im-update stale stop' },
  )
})

test('R7-P1-2a: consumedCardAction suspended across im-update account swap rejects before settleCard or settledEdits on replacement runner', async (t) => {
  const adapter = makeFakeAdapter({
    accountOf: fields => (fields?.token === 'tok-bot2' ? { id: 'bot2', name: '@bot2' } : { id: 'bot1', name: '@bot1' }),
    onEdit: async () => {},
  })
  const s = await startHarness({ adapter })
  t.after(s.stop)

  const conn = await s.addConn()
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'ask me')
  s.imTurn('a')
  const askTool = s.rt.teamTools.find(tool => tool.name === 'ask_user')
  await askTool.execute({
    question: 'Deploy v2?',
    options: [{ label: 'Yes' }, { label: 'No' }],
  }, { agent: { id: 'a' }, concludeTurn() {} })
  const qId = s.rt.state.questions.a?.id
  assert.ok(qId !== undefined)
  await waitFor(
    () => existsSync(runtimeFile) && JSON.parse(readFileSync(runtimeFile, 'utf8')).cards?.[`q:${qId}`]?.[0]?.delivered === true,
    { label: 'question card delivered and persisted' },
  )

  const runner1Handlers = s.fake.handlers
  const origFindAdmitted = s.rt.findAdmittedForSend
  let scanEntered
  const atScan = new Promise(resolve => { scanEntered = resolve })
  let releaseScan
  const scanGate = new Promise(resolve => { releaseScan = resolve })
  let armed = true
  s.rt.findAdmittedForSend = async (...args) => {
    if (armed) {
      armed = false
      scanEntered()
      await scanGate
      return { admitted: true, sessionId: 'a', durable: true, userMessage: true }
    }
    return origFindAdmitted?.(...args) ?? { admitted: false }
  }
  t.after(() => {
    releaseScan?.()
    s.rt.findAdmittedForSend = origFindAdmitted
  })

  // Trigger consumedCardAction via an out-of-range option index while the question stays open in state.questions
  // (so im-update's save/settleGone does not settle q:<qId> on its own).
  const staleAction = runner1Handlers.onAction({
    id: 'act-r7-p1-2a',
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'u1' },
    data: `q:${qId}:9`,
  })
  await atScan

  // Swap conn to a new bot account (runner1 -> runner2; clearSwapCursor preserves data.cards).
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-bot2' } })
  await waitFor(() => s.fake.connects >= 2, { label: 'replacement runner2 connected for bot2' })
  assert.equal(s.fake.edits.length, 0)

  // Resume confirmStaleActionReceipt with status='confirmed': consumedCardAction must reject immediately
  // BEFORE calling settleCard() or settledEdits() on replacement runner2 / bot2.
  releaseScan()
  await assert.rejects(
    () => staleAction,
    err => err?.code === 'ELOCKLOST' && err?.staleRunner === true,
    'superseded runner consumedCardAction must reject with ELOCKLOST/staleRunner',
  )
  await s.rt.imWhenIdle()
  await delay(460)

  assert.equal(s.fake.edits.length, 0, 'superseded runner must NEVER fire handle.edit() on swapped replacement runner2')
  const disk = JSON.parse(readFileSync(runtimeFile, 'utf8'))
  assert.equal(disk.cards?.[`q:${qId}`]?.[0]?.answer, undefined, 'superseded runner must NEVER mutate post-swap card record via settleCard()')
})

test('R7-P1-2b: consumedCardAction suspended across lock turnover and reclaim rejects before mutating reloaded im/<id>.json or editing on replacement runner', async (t) => {
  const adapter = makeFakeAdapter({ onEdit: async () => {} })
  const s = await startHarness({ adapter })
  t.after(s.stop)

  const conn = await s.addConn()
  const runtimeFile = join(s.home, 'im', `${conn.id}.json`)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()

  await s.dm('u1', 'ask me')
  s.imTurn('a')
  const askTool = s.rt.teamTools.find(tool => tool.name === 'ask_user')
  await askTool.execute({
    question: 'Ship hotfix?',
    options: [{ label: 'Yes' }, { label: 'No' }],
  }, { agent: { id: 'a' }, concludeTurn() {} })
  const qId = s.rt.state.questions.a?.id
  assert.ok(qId !== undefined)
  await waitFor(
    () => existsSync(runtimeFile) && JSON.parse(readFileSync(runtimeFile, 'utf8')).cards?.[`q:${qId}`]?.[0]?.delivered === true,
    { label: 'question card delivered and persisted' },
  )

  // Simulate the question having already left state.questions before redelivery while im/<id>.json is still unsettled.
  delete s.rt.state.questions.a

  const runner1Handlers = s.fake.handlers
  const origFindAdmitted = s.rt.findAdmittedForSend
  let scanEntered
  const atScan = new Promise(resolve => { scanEntered = resolve })
  let releaseScan
  const scanGate = new Promise(resolve => { releaseScan = resolve })
  let armed = true
  s.rt.findAdmittedForSend = async (...args) => {
    if (armed) {
      armed = false
      scanEntered()
      await scanGate
      return { admitted: true, sessionId: 'a', durable: true, userMessage: true }
    }
    return origFindAdmitted?.(...args) ?? { admitted: false }
  }
  t.after(() => {
    releaseScan?.()
    s.rt.findAdmittedForSend = origFindAdmitted
  })

  const staleAction = runner1Handlers.onAction({
    id: 'act-r7-p1-2b',
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'u1' },
    data: `q:${qId}:0`,
  })
  await atScan

  // Host B takes state.lock, writes its own unsettled card entry into im/<id>.json, and releases state.lock.
  // Host A reclaims lock via refresh() (bumping runtimeEpoch and starting replacement runner2).
  stealLock(s.home)
  writeFileSync(runtimeFile, JSON.stringify({
    runtime: { offset: 55 },
    cards: {
      [`q:${qId}`]: [{
        chatKey: 'dm-u1',
        binding: 'bot:a',
        numbered: true,
        messageId: 'host-b-q1',
        text: 'Host B question card',
        delivered: true,
      }],
    },
    legacyViewCodeCutoff: 0,
    privacyCardsScrubbed: true,
  }))
  rmSync(join(s.home, 'state.lock'), { force: true })
  await s.rt.refresh()
  await waitFor(() => s.fake.connects >= 2, { label: 'replacement runner2 connected after lock reclaim' })
  assert.equal(s.fake.edits.length, 0)

  // Resume runner1's confirmStaleActionReceipt: must reject BEFORE settleCard() or settledEdits().
  releaseScan()
  await assert.rejects(
    () => staleAction,
    err => err?.code === 'ELOCKLOST' && err?.staleRunner === true,
    'stale-lease runner consumedCardAction must reject with ELOCKLOST/staleRunner after lock reclaim',
  )
  await s.rt.imWhenIdle()
  await delay(460)

  assert.equal(s.fake.edits.length, 0, 'stale-lease runner must NEVER fire handle.edit() on post-reclaim runner2')
  const disk = JSON.parse(readFileSync(runtimeFile, 'utf8'))
  assert.equal(disk.cards?.[`q:${qId}`]?.[0]?.messageId, 'host-b-q1')
  assert.equal(disk.cards?.[`q:${qId}`]?.[0]?.answer, undefined, 'stale-lease runner must NEVER mutate post-reclaim Host B card record via settleCard()')
})
