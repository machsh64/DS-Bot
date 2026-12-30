import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import type { TeamState } from '../connection.ts'
import { pendingCountOf } from '../nav/pending.ts'
import { createStreamingStore } from '../screens/chat/streaming-store.ts'

let hooks: ReturnType<typeof registerHooks> | undefined
let useTeamLinkFn: any
let errorTextFn: (error: unknown) => string
let reconnectDelayMsFn: (hadLink: boolean, failStreak: number, authError?: boolean, capacityError?: boolean, random?: () => number) => number
let authRetryMs = 30_000
let rateLimitRetryMs = 15_000
let rateLimitMaxRetryMs = 60_000
let rateLimitJitter = 0.2
let bgDisconnectMs = 15_000
let foregroundProbeMs = 5_000
let resumeConnectMs = 4_000

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react' || specifier === 'react-native' || specifier === '../connection.ts' || specifier === './gate' || specifier === '../ui/i18n.ts') {
        return { url: `mock:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:react') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const useState = (...args) => globalThis.__syncTestHooks.useState(...args)
            export const useRef = (...args) => globalThis.__syncTestHooks.useRef(...args)
            export const useCallback = (...args) => globalThis.__syncTestHooks.useCallback(...args)
            export const useEffect = (...args) => globalThis.__syncTestHooks.useEffect(...args)
          `,
        }
      }
      if (url === 'mock:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const AppState = { addEventListener: (_ev, fn) => { globalThis.__syncTestHooks.setAppStateListener(fn); return { remove() {} } } }
            export const Platform = { get OS() { return globalThis.__syncTestHooks.platform } }
          `,
        }
      }
      if (url === 'mock:../connection.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const openLink = (...args) => globalThis.__syncTestHooks.openLink(...args)
            export const callBot = (...args) => globalThis.__syncTestHooks.callBot(...args)
            export const callBotBinary = (...args) => (globalThis.__syncTestHooks.callBotBinary ?? globalThis.__syncTestHooks.callBot)(...args)
            export const callBotState = (...args) => globalThis.__syncTestHooks.callBotState(...args)
          `,
        }
      }
      if (url === 'mock:./gate') {
        return { format: 'module', shortCircuit: true, source: `export const ensureUnlock = async () => {}` }
      }
      if (url === 'mock:../ui/i18n.ts') {
        return { format: 'module', shortCircuit: true, source: `export const t = (s) => s` }
      }
      return nextLoad(url, context)
    },
  })
  ;(globalThis as any).__syncTestHooks = {}
  const mod = await import('./link.ts')
  useTeamLinkFn = mod.useTeamLink
  errorTextFn = mod.errorText
  reconnectDelayMsFn = mod.reconnectDelayMs
  authRetryMs = mod.AUTH_RETRY_MS
  rateLimitRetryMs = mod.RATE_LIMIT_RETRY_MS
  rateLimitMaxRetryMs = mod.RATE_LIMIT_MAX_RETRY_MS
  rateLimitJitter = mod.RATE_LIMIT_JITTER
  bgDisconnectMs = mod.BACKGROUND_DISCONNECT_MS
  foregroundProbeMs = mod.FOREGROUND_PROBE_MS
  resumeConnectMs = mod.RESUME_CONNECT_MS
})

after(() => {
  hooks?.deregister()
  delete (globalThis as any).__syncTestHooks
})

function mountUseTeamLink(options: {
  platform?: string
  onStateCall: (payload: { since?: number; live?: string; models?: string }) => Promise<TeamState>
  onCallBotState?: (endpoint: string, payload: unknown, state: unknown) => Promise<{ value: unknown; state?: TeamState }>
  onHelloCall?: () => Promise<{ api: number | null; capabilities: string[]; boot: string; seq: number }>
  onNoticesCall?: (payload: any) => Promise<any>
  onRawCallBot?: (endpoint: string, payload: unknown) => Promise<unknown>
  onOpen?: (attempt: number, signal?: AbortSignal, args?: unknown[]) => void | Promise<void>
  onClose?: () => void
  onProbe?: (timeoutMs?: number) => void
  linkHooks?: any
}) {
  let states: any[] = []
  let refs: { current: any }[] = []
  let callbacks: { fn: unknown; deps?: unknown[] }[] = []
  let effects: { deps?: unknown[]; cleanup?: () => void }[] = []
  let cursor = 0
  let refCursor = 0
  let cbCursor = 0
  let effectCursor = 0
  let pendingEffects: (() => void)[] = []
  let eventListener: ((ev: { event: string; data: any }) => void) | undefined
  let closeListener: (() => void) | undefined
  let activeClientMock: { closeReason?: Error } | undefined
  let appStateListener: ((status: string) => void) | undefined
  let opens = 0
  const openArgs: unknown[][] = []

  ;(globalThis as any).__syncTestHooks = {
    platform: options.platform ?? 'ios',
    setAppStateListener(fn: (status: string) => void) { appStateListener = fn },
    useState(init: unknown) {
      const idx = cursor++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? (init as () => unknown)() : init
      const set = (next: unknown) => { states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next }
      return [states[idx], set]
    },
    useRef(init: unknown) {
      const idx = refCursor++
      if (!(idx in refs)) refs[idx] = { current: init }
      return refs[idx]
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      const idx = cbCursor++
      const prev = callbacks[idx]
      const changed = prev === undefined || deps === undefined || prev.deps === undefined || deps.some((d, i) => !Object.is(d, prev.deps![i]))
      if (changed) callbacks[idx] = { fn, deps }
      return callbacks[idx].fn
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const idx = effectCursor++
      const prev = effects[idx]
      const changed = prev === undefined || deps === undefined || prev.deps === undefined || deps.some((d, i) => !Object.is(d, prev.deps![i]))
      if (changed) {
        effects[idx] = { deps, cleanup: prev?.cleanup }
        pendingEffects.push(() => {
          prev?.cleanup?.()
          const cleanup = fn()
          effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
    },
    openLink: async (...args: unknown[]) => {
      opens += 1
      openArgs.push(args)
      const openOpts = args[3] as { signal?: AbortSignal; handshakeTimeoutMs?: number } | undefined
      await options.onOpen?.(opens, openOpts?.signal, args)
      const clientMock = {
        closeReason: undefined as Error | undefined,
        onEvent(fn: (ev: { event: string; data: any }) => void) { eventListener = fn },
        onClose(fn: () => void) { closeListener = fn },
        close: async () => { options.onClose?.() },
        probe(timeoutMs?: number) { options.onProbe?.(timeoutMs) },
      }
      activeClientMock = clientMock
      return clientMock
    },
    callBot: async (_client: unknown, endpoint: string, payload: unknown) => {
      if (endpoint === 'state') return options.onStateCall(payload as { since?: number; live?: string })
      if (endpoint === 'hello') return options.onHelloCall ? options.onHelloCall() : { api: 1, capabilities: [], boot: 'boot-1', seq: 0 }
      if (endpoint === 'notices') return options.onNoticesCall ? options.onNoticesCall(payload) : { reset: false, notices: [] }
      if (options.onRawCallBot) return options.onRawCallBot(endpoint, payload)
      return {}
    },
    callBotState: async (_client: unknown, endpoint: string, payload: unknown, state: unknown) => {
      if (options.onCallBotState) return options.onCallBotState(endpoint, payload, state)
      return { value: true }
    },
  }

  const computer = { server: 's', hostDeviceId: 'h1', hostKey: 'k1', name: 'PC' }
  const identity = { deviceId: 'p1', publicKey: 'k', privateKey: 's', accessToken: 't' }

  const render = (nextComputer = computer, nextIdentity = identity) => {
    for (let pass = 0; pass < 4; pass += 1) {
      cursor = 0; refCursor = 0; cbCursor = 0; effectCursor = 0; pendingEffects = []
      const out = useTeamLinkFn(nextComputer, nextIdentity, options.linkHooks)
      if (pendingEffects.length === 0) return out
      for (const run of pendingEffects) run()
    }
    cursor = 0; refCursor = 0; cbCursor = 0; effectCursor = 0; pendingEffects = []
    return useTeamLinkFn(nextComputer, nextIdentity, options.linkHooks)
  }

  return {
    render,
    emit: (event: string, data: any = {}) => eventListener?.({ event, data }),
    dropLink: (reason?: Error) => {
      if (activeClientMock !== undefined) activeClientMock.closeReason = reason
      closeListener?.()
    },
    appState: (s: string) => appStateListener?.(s),
    openArgs,
    cleanup: () => { for (const effect of effects) effect?.cleanup?.() },
  }
}

async function flushAsync(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

test('useTeamLink forwards hello and replay events to chat feed listeners in order', async (t) => {
  const link = mountUseTeamLink({ onStateCall: async () => ({ revision: 1, bots: [], rooms: [] }) as TeamState })
  t.after(link.cleanup)
  link.render()
  await new Promise(resolve => setImmediate(resolve))
  const events: string[] = []
  const off = link.render().onFeed((event: string) => events.push(event))
  t.after(off)
  link.emit('hello', { revision: 1 })
  link.emit('stream', { phase: 'start', sessionId: 's1', attemptId: 'a1' })
  link.emit('stream', { text: 'Replay', sessionId: 's1', attemptId: 'a1' })
  assert.deepEqual(events, ['hello', 'stream', 'stream'])
})

test('a new connection resets the stream before it dispatches the events it buffered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const hellos: ((value: { api: number; capabilities: string[]; boot: string; seq: number }) => void)[] = []
  const link = mountUseTeamLink({
    onStateCall: async () => ({ revision: 1, bots: [], rooms: [] }) as TeamState,
    onHelloCall: () => new Promise(resolve => { hellos.push(resolve) }),
  })
  t.after(link.cleanup)
  link.render()
  await flushAsync()
  assert.equal(hellos.length, 1, 'the link did not reach the expected state')
  const store = createStreamingStore('s1')
  const seen: string[] = []
  const off = link.render().onFeed((event: string, data: any) => { seen.push(event); store.feed(event, data) })
  t.after(off)
  // The first connection is up: a reply starts, and its `end` is lost with the link.
  hellos.shift()!({ api: 1, capabilities: [], boot: 'boot-1', seq: 0 })
  await flushAsync()
  link.emit('stream', { phase: 'start', sessionId: 's1', attemptId: 'old' })
  link.emit('stream', { text: '如果想', sessionId: 's1', attemptId: 'old' })
  assert.equal(store.getSnapshot(), '如果想')
  link.dropLink()
  t.mock.timers.tick(0)
  await flushAsync()
  assert.equal(hellos.length, 1, 'the link did not reach the expected state')
  // The new connection already carries stream events before its handshake completes.
  link.emit('stream', { phase: 'start', sessionId: 's1', attemptId: 'new' })
  link.emit('stream', { text: '接着写', sessionId: 's1', attemptId: 'new' })
  assert.equal(store.getSnapshot(), '如果想', 'nothing is dispatched before the handshake')
  hellos.shift()!({ api: 1, capabilities: [], boot: 'boot-2', seq: 0 })
  await flushAsync()
  // The reset came first: the new connection's own stream is on screen, the old one is gone.
  assert.deepEqual(seen.slice(-3), ['hello', 'stream', 'stream'])
  assert.equal(store.getSnapshot(), '接着写')
})

test('Android discovers file staging on a legacy host without blocking the handshake', async (t) => {
  let refuseProbe!: (failure: Error) => void
  const link = mountUseTeamLink({
    platform: 'android',
    onStateCall: async () => ({ revision: 1, bots: [], rooms: [] }) as TeamState,
    onRawCallBot: async (endpoint, payload) => {
      assert.equal(endpoint, 'stage-file')
      assert.deepEqual(payload, {})
      return new Promise((_resolve, reject) => { refuseProbe = reject })
    },
  })
  t.after(link.cleanup)
  link.render()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(link.render().online, true)
  assert.deepEqual(link.render().hello?.capabilities, [])
  refuseProbe(Object.assign(new Error('Missing filename'), { code: 'bot/invalid' }))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(link.render().hello?.capabilities, ['stage-file'])
})

test('useTeamLink continues polling after a transient state error and reconciles settled pending items', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let phase = 0
  const hostSnapshots: TeamState[] = [
    {
      revision: 5,
      liveKey: 'run:1',
      bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
      questions: { s1: { id: 'q1', question: 'Confirm?' } },
      work: { approvals: [] },
    },
    {
      revision: 6,
      liveKey: 'run:2',
      bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
      questions: {},
      work: { approvals: [] },
    },
  ]

  const h = mountUseTeamLink({
    async onStateCall() {
      phase += 1
      if (phase === 1) return hostSnapshots[0]
      if (phase === 2) throw new Error('Transient relay timeout')
      return hostSnapshots[1]
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(phase, 1)
  assert.equal(pendingCountOf(h.render().team), 1)

  // Next periodic poll fails transiently.
  t.mock.timers.tick(15_000)
  await flushAsync()
  assert.equal(phase, 2)
  assert.equal(h.render().error !== null, true)
  // Polling timer MUST still be rescheduled despite the failed poll so recovery happens automatically.
  t.mock.timers.tick(15_000)
  await flushAsync()
  assert.equal(phase, 3, 'poll timer must stay scheduled after transient failure')
  assert.equal(pendingCountOf(h.render().team), 0)
})

test('useTeamLink reconciles settled approvals and browserHolds via refresh and non-revision write calls', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let stateCalls = 0
  let settled = false
  const openSnapshot: TeamState = {
    revision: 10,
    liveKey: 'run:1',
    bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
    questions: {},
    views: {},
    browserHolds: { b1: { callId: 'hold-1', reason: 'verification', note: 'Log in' } },
    work: { approvals: [{ id: 'a1', sessionId: 's1', botId: 'b1', tool: 'bash', reason: 'test', answerable: true }] },
  }
  const h = mountUseTeamLink({
    async onStateCall() {
      stateCalls += 1
      if (!settled) return openSnapshot
      return {
        revision: 10,
        unchanged: true,
        liveKey: 'run:2',
        browserHolds: {},
        work: { approvals: [] },
      } as unknown as TeamState
    },
    async onCallBotState(endpoint) {
      if (endpoint === 'approval-answer') settled = true
      return { value: true } // host phone.js omits state when revision did not change
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  const first = h.render()
  assert.equal(pendingCountOf(first.team), 2)

  // Calling approval-answer returns no embedded state (revision didn't bump); link should still poll & settle.
  await first.call('approval-answer', { id: 'a1', choice: 'allow' })
  await flushAsync()
  const afterCall = h.render()
  assert.equal(pendingCountOf(afterCall.team), 0)
  assert.ok(stateCalls >= 2)
  assert.equal(typeof afterCall.refresh, 'function', 'useTeamLink should expose refresh() for screen reconciliation')

  // Also verify live feed event and refresh() reconcile desktop-side open and settlement.
  settled = false
  h.emit('live', {})
  await flushAsync()
  assert.equal(pendingCountOf(h.render().team), 2)

  settled = true
  h.emit('live', {})
  await flushAsync()
  assert.equal(pendingCountOf(h.render().team), 0)

  settled = false
  afterCall.refresh()
  await flushAsync()
  assert.equal(pendingCountOf(h.render().team), 2)

  settled = true
  afterCall.refresh()
  await flushAsync()
  assert.equal(pendingCountOf(h.render().team), 0)
})

test('learning answers immediately reconcile idle pending cards without a revision bump', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const approve of [false, true]) {
    let stateCalls = 0
    let settled = false
    const openSnapshot: TeamState = {
      revision: 10,
      bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
      learning: { b1: [{ id: 'learn-1', botId: 'b1', kind: 'agents', folder: '/project', edits: [] }] },
    }
    const h = mountUseTeamLink({
      async onStateCall() {
        stateCalls += 1
        return settled ? { ...openSnapshot, unchanged: true, learning: {} } : openSnapshot
      },
      async onCallBotState(endpoint, payload) {
        assert.equal(endpoint, 'learning-answer')
        assert.deepEqual(payload, { id: 'learn-1', approve })
        settled = true
        return { value: { applied: approve } }
      },
    })
    t.after(h.cleanup)
    h.render()
    await flushAsync()
    assert.equal(pendingCountOf(h.render().team), 1)
    await h.render().call('learning-answer', { id: 'learn-1', approve })
    await flushAsync()
    assert.equal(pendingCountOf(h.render().team), 0, `approve=${approve} should settle without the 15s poll`)
    assert.equal(stateCalls, 2)
    h.cleanup()
  }
})

test('useTeamLink keeps connection retry timer when initial handshake fails before concurrent poll rejects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let openCount = 0
  let attempt = 0
  let stateCalls = 0
  let rejectFirstState!: (err: Error) => void
  const h = mountUseTeamLink({
    onOpen() { openCount += 1 },
    async onHelloCall() {
      attempt += 1
      if (attempt === 1) throw new Error('handshake failed')
      return { api: 1, capabilities: [], boot: 'boot-1', seq: 0 }
    },
    async onStateCall() {
      stateCalls += 1
      if (stateCalls === 1) {
        return new Promise<TeamState>((_resolve, reject) => { rejectFirstState = reject })
      }
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], questions: {} }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()

  // First hello failed, so connect() scheduled a 2_000ms retry timer.
  // Now the concurrent first poll rejects because the socket closed: it MUST NOT cancel the 2_000ms retry timer!
  rejectFirstState(new Error('closed'))
  await flushAsync()

  // Retry timer must fire at 2_000ms (not earlier, and not cancelled by the failed concurrent poll).
  t.mock.timers.tick(1_999)
  await flushAsync()
  assert.equal(openCount, 1)

  t.mock.timers.tick(1)
  await flushAsync()
  assert.equal(openCount, 2, 'expected 2_000ms reconnect timer to fire after failed concurrent poll')
  const reconnected = h.render()
  assert.equal(reconnected.online, true)
  assert.equal(reconnected.team?.revision, 1)
})

test('reconnectDelayMs retries at once on first drop after a live link, then backs off', () => {
  assert.equal(reconnectDelayMsFn(false, 0), 2_000)
  assert.equal(reconnectDelayMsFn(true, 0), 0)
  assert.equal(reconnectDelayMsFn(true, 1), 2_000)
})

test('useTeamLink reconnects at once when returning to foreground while disconnected, and probes with FOREGROUND_PROBE_MS while linked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let opens = 0
  const probes: (number | undefined)[] = []
  let failOpen = false
  const h = mountUseTeamLink({
    async onOpen(attempt) {
      opens = attempt
      if (failOpen) throw new Error('offline')
    },
    onProbe(ms) { probes.push(ms) },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], questions: {} }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(opens, 1)
  assert.equal(h.render().online, true)

  // Foreground while connected: probes with FOREGROUND_PROBE_MS budget.
  h.appState('active')
  assert.deepEqual(probes, [foregroundProbeMs])

  // Drop link, fail the immediate retry so a 2_000ms timer is pending, then go to background
  // (which clears timers). Returning to active must connect immediately instead of staying stuck offline.
  failOpen = true
  h.dropLink()
  t.mock.timers.tick(0)
  await flushAsync()
  assert.equal(opens, 2, 'first drop after live session retried immediately at 0ms')
  assert.equal(h.render().online, false)

  h.appState('background')
  failOpen = false
  h.appState('active')
  await flushAsync()
  assert.equal(opens, 3, 'returning to foreground while disconnected connects at once')
  assert.equal(h.render().online, true)
})

test('useTeamLink closes socket after grace window in background when keepAliveInBackground is false, and reconnects on return', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let opens = 0
  let closes = 0
  let disconnectedCalls = 0
  let keepAlive = false
  const h = mountUseTeamLink({
    onOpen(attempt) { opens = attempt },
    onClose() { closes += 1 },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], questions: {} }
    },
    linkHooks: {
      keepAliveInBackground: () => keepAlive,
      onDisconnected: () => { disconnectedCalls += 1 },
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(h.render().online, true)

  // Backgrounding in periodic/off mode schedules the grace disconnect timer.
  h.appState('background')
  t.mock.timers.tick(bgDisconnectMs - 1)
  assert.equal(closes, 0)
  t.mock.timers.tick(1)
  assert.equal(closes, 1)
  assert.equal(disconnectedCalls, 1)
  assert.equal(h.render().online, false)

  // Returning to foreground reconnects immediately.
  h.appState('active')
  await flushAsync()
  assert.equal(opens, 2)
  assert.equal(h.render().online, true)

  // In Instant keepalive mode, backgrounding does NOT schedule a grace disconnect.
  keepAlive = true
  h.appState('background')
  t.mock.timers.tick(bgDisconnectMs)
  assert.equal(closes, 1)
  assert.equal(h.render().online, true)
})

test('useTeamLink distinguishes transient hello RPC failure from outdated desktop (api === null) and routes push-register via plain callBot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let helloMode: 'network' | 'old' | 'ok' = 'network'
  const rawCalls: string[] = []
  const stateCalls: string[] = []
  const h = mountUseTeamLink({
    async onHelloCall() {
      if (helloMode === 'network') throw new Error('Relay timeout')
      if (helloMode === 'old') return { api: null, capabilities: [], boot: 'b0', seq: 0 }
      return { api: 1, capabilities: ['push-register'], boot: 'boot-2', seq: 4 }
    },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [], questions: {} }
    },
    async onRawCallBot(endpoint) {
      rawCalls.push(endpoint)
      return { registered: true }
    },
    async onCallBotState(endpoint) {
      stateCalls.push(endpoint)
      return { value: true }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  // Transient hello error must show the real network error, not "Update DS Bot on the computer..."
  assert.equal(h.render().error, 'Relay timeout')

  // Simulate returning to foreground with an outdated desktop (api: null).
  helloMode = 'old'
  h.appState('active')
  await flushAsync()
  assert.equal(h.render().error, 'Update DS Bot on the computer to use this phone.')

  // Recover with current desktop and verify push-register bypasses callBotState.
  helloMode = 'ok'
  h.appState('active')
  await flushAsync()
  assert.equal(h.render().online, true)
  await h.render().call('push-register', { kind: 'unifiedpush', endpoint: 'https://ntfy.sh/x' })
  assert.deepEqual(rawCalls, ['push-register'])
  assert.deepEqual(stateCalls, [])
})

for (const transferEndpoint of ['file-download', 'stage-file', 'stage-image']) test(`useTeamLink holds background disconnect until an active ${transferEndpoint} finishes`, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let closes = 0
  let resolveDownload!: (v: { value: unknown }) => void
  const h = mountUseTeamLink({
    onClose() { closes += 1 },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [], questions: {} }
    },
    async onCallBotState(endpoint) {
      if (endpoint === transferEndpoint) {
        return new Promise(resolve => { resolveDownload = resolve })
      }
      return { value: true }
    },
    linkHooks: { keepAliveInBackground: () => false },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(h.render().online, true)

  // Start a transfer, then background the app past the 4s grace timer.
  const dlPromise = h.render().call(transferEndpoint, {})
  await flushAsync()
  h.appState('background')
  t.mock.timers.tick(bgDisconnectMs)
  await flushAsync()
  // Socket must stay open while the transfer is in flight.
  assert.equal(closes, 0)
  assert.equal(h.render().online, true)

  // Once the transfer finishes while still backgrounded, the deferred disconnect applies immediately.
  resolveDownload({ value: { bytes: '', done: true } })
  await dlPromise
  assert.equal(closes, 1)
  assert.equal(h.render().online, false)
  assert.equal(h.render().error, null)
})

test('useTeamLink backs off on ACCOUNT_AUTH_REQUIRED and reconnects immediately when cloud auth changes', async (t) => {
  assert.equal(reconnectDelayMsFn(true, 0, true), authRetryMs)
  assert.equal(reconnectDelayMsFn(false, 0, true), authRetryMs)
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let signedIn = false
  let authListener: (() => void) | undefined
  let openAttempts = 0
  const h = mountUseTeamLink({
    async onOpen() {
      openAttempts += 1
      if (!signedIn) {
        throw Object.assign(new Error('Sign in required'), { code: 'ACCOUNT_AUTH_REQUIRED' })
      }
    },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [], questions: {} }
    },
    linkHooks: {
      subscribeCloudAuth: (fn: () => void) => {
        authListener = fn
        return () => { authListener = undefined }
      },
    },
  })
  t.after(h.cleanup)

  h.render()
  await flushAsync()

  // First attempt fails with ACCOUNT_AUTH_REQUIRED and schedules long backoff (30s)
  const failed = h.render()
  assert.equal(failed.online, false)
  assert.equal(failed.authError, 'ACCOUNT_AUTH_REQUIRED')
  assert.equal(openAttempts, 1)
  t.mock.timers.tick(authRetryMs - 1)
  await flushAsync()
  assert.equal(openAttempts, 1, 'expected 30s auth backoff timer to hold off retries')

  // Completing sign-in triggers subscribeCloudAuth -> cancels backoff and reconnects immediately
  signedIn = true
  authListener?.()
  await flushAsync()

  const recovered = h.render()
  assert.equal(openAttempts, 2)
  assert.equal(recovered.online, true)
  assert.equal(recovered.authError, null)
  assert.equal(recovered.error, null)
})

test('useTeamLink recovers without deadlocking when onClose fires while loadCursor is still pending', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let opens = 0
  let cursorCalls = 0
  let resolveSlowCursor!: (val: { boot: string; seq: number } | null) => void
  const h = mountUseTeamLink({
    onOpen(attempt) { opens = attempt },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], questions: {} }
    },
    linkHooks: {
      loadCursor: () => {
        cursorCalls += 1
        if (cursorCalls === 2) {
          return new Promise(resolve => { resolveSlowCursor = resolve })
        }
        return Promise.resolve(null)
      },
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(opens, 1)
  assert.equal(h.render().online, true)

  // Drop attempt #1, then foreground-resume resets failStreak=0 and starts attempt #2
  // with hadLink=true and failStreak=0.
  h.dropLink()
  t.mock.timers.tick(0)
  await flushAsync()
  assert.equal(opens, 2)
  h.appState('active')
  // Drop attempt #2 while loadCursor is still pending: its 0 ms retry fires while connecting === true.
  h.dropLink()
  t.mock.timers.tick(0)
  await flushAsync()
  // Now resolve the slow loadCursor so attempt #2 unwinds. It must NOT deadlock!
  resolveSlowCursor(null)
  await flushAsync()
  t.mock.timers.tick(0)
  await flushAsync()
  assert.equal(opens, 3, 'must automatically retry once the unwinding connect finishes')
  assert.equal(h.render().online, true)
})

test('useTeamLink supersedes a stalled pre-background dial on foreground resume and ignores same-endpoint object churn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let opens = 0
  let closes = 0
  let releaseFirstOpen!: () => void
  let firstSignal: AbortSignal | undefined
  const h = mountUseTeamLink({
    async onOpen(attempt, signal) {
      opens = attempt
      if (attempt === 1) {
        firstSignal = signal
        await new Promise<void>(resolve => { releaseFirstOpen = resolve })
      }
    },
    onClose() { closes += 1 },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [], questions: {} }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(opens, 1)
  assert.equal(firstSignal?.aborted, false)
  assert.equal(h.render().online, false)

  // App backgrounds and returns while attempt #1 is still stalled: attempt #1's dial
  // signal is aborted immediately and attempt #2 starts at once.
  h.appState('background')
  h.appState('active')
  assert.equal(firstSignal?.aborted, true, 'superseded dial signal must be aborted to prevent CONNECTION_REPLACED')
  await flushAsync()
  assert.equal(opens, 2, 'foreground resume must supersede stalled pre-background dial')
  assert.equal(h.render().online, true)

  // When the superseded attempt #1 finally resolves later, it closes quietly without touching attempt #2.
  releaseFirstOpen()
  await flushAsync()
  assert.equal(closes, 1, 'late-resolving superseded client must be closed')
  assert.equal(h.render().online, true)

  // Re-rendering with a new computer object reference for the exact same endpoint must not reconnect.
  h.render({ server: 's', hostDeviceId: 'h1', hostKey: 'k1', name: 'Renamed PC' })
  await flushAsync()
  assert.equal(opens, 2, 'same-endpoint computer object refresh must keep live connection')
  assert.equal(h.render().online, true)
})

test('useTeamLink does not retry NOT_PAIRED even if foreground woke while the rejected dial was in flight', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let opens = 0
  let rejectFirst!: (err: Error) => void
  const h = mountUseTeamLink({
    async onOpen(attempt) {
      opens = attempt
      if (attempt === 1) {
        await new Promise<void>((_resolve, reject) => { rejectFirst = reject })
      }
    },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [], questions: {} }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(opens, 1)

  // Active transition while attempt #1 is still dialing (not from background) marks pendingReconnect.
  h.appState('active')
  rejectFirst(Object.assign(new Error('not paired'), { code: 'NOT_PAIRED' }))
  await flushAsync()
  t.mock.timers.tick(60_000)
  await flushAsync()
  assert.equal(opens, 1, 'revoked phone must NOT retry after NOT_PAIRED')
})

test('useTeamLink reports onDialState while dialing and polls after inbox-mutating writes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let releaseOpen!: () => void
  const dialStates: boolean[] = []
  let stateCalls = 0
  const h = mountUseTeamLink({
    async onOpen() {
      await new Promise<void>(resolve => { releaseOpen = resolve })
    },
    async onStateCall() {
      stateCalls += 1
      return { revision: 1, liveKey: `lk-${stateCalls}`, bots: [], questions: {} }
    },
    async onCallBotState() {
      return { value: true }
    },
    linkHooks: {
      onDialState: (dialing: boolean) => { dialStates.push(dialing) },
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.deepEqual(dialStates, [true], 'onDialState(true) fires immediately while openLink is pending')

  releaseOpen()
  await flushAsync()
  assert.deepEqual(dialStates, [true, false], 'onDialState(false) clears once handshake settles')

  const before = stateCalls
  await h.render().call('resume-room-pause', { roomId: 'r1' })
  await h.render().call('resume', { botId: 'b1' })
  await h.render().call('connector-request-cancel', { requestId: 'c1' })
  await flushAsync()
  assert.ok(stateCalls > before, 'inbox-mutating endpoints trigger state poll when revision is unchanged')
})

test('a refused write keeps asking for the whole state when an older read answers unchanged after it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host: TeamState = {
    revision: 5,
    liveKey: 'lk',
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'workspace-write' }],
  }
  const asked: number[] = []
  let holdNext = false
  let releaseHeld: (() => void) | undefined
  let rejectWrite: (error: Error) => void = () => {}
  const h = mountUseTeamLink({
    async onStateCall(payload) {
      const since = payload.since ?? -1
      asked.push(since)
      // As the host answers: the asked revision is current, so only "unchanged" comes back.
      const answer = since === host.revision ? { revision: host.revision, unchanged: true, liveKey: 'lk' } as TeamState : structuredClone(host)
      if (holdNext) {
        holdNext = false
        await new Promise<void>(resolve => { releaseHeld = resolve })
      }
      return answer
    },
    onCallBotState: endpoint => endpoint === 'update-room'
      ? new Promise((_resolve, reject) => { rejectWrite = reject })
      : Promise.resolve({ value: true }),
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write')

  // An ordinary read goes out and is still on the wire...
  holdNext = true
  h.render().refresh()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(asked.at(-1), 5)
  // ...when a permission write shows its guess and the computer refuses it.
  const clearing = h.render().call('update-room', { id: 'r1', permission: null })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal('permission' in h.render().team!.rooms![0], false)
  const refused = assert.rejects(clearing, /Preset change rejected/)
  rejectWrite(new Error('Preset change rejected'))
  await refused

  // The older read lands late and answers "unchanged" for the revision it asked about.
  releaseHeld!()
  await flushAsync()
  assert.equal(asked.at(-1), -1, 'the queued read still asks for the whole state')
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write', 'the refused guess is rolled back')

  // Once a full answer has landed, reads go back to asking for changes only.
  h.render().refresh()
  await flushAsync()
  assert.equal(asked.at(-1), 5)
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write')
})

test('a refused write is not undone by an older full answer and a read still on the wire that answers unchanged', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // The computer is at revision 5 when the opening read reaches it, then turns read-only (6).
  let host: TeamState = {
    revision: 5,
    liveKey: 'lk',
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'workspace-write' }],
  }
  const asked: number[] = []
  const answer = (since: number) => since === host.revision
    ? { revision: host.revision, unchanged: true, liveKey: 'lk' } as TeamState
    : structuredClone(host)
  let releaseOpening: (() => void) | undefined
  let releaseForced: (() => void) | undefined
  let releaseUnchanged: (() => void) | undefined
  let rejectWrite: (error: Error) => void = () => {}
  const h = mountUseTeamLink({
    async onStateCall(payload) {
      const since = payload.since ?? -1
      asked.push(since)
      const reply = answer(since)
      // The opening read leaves at revision 5 and comes back late; the refusal's
      // whole-state read comes back last.
      if (asked.length === 1) await new Promise<void>(resolve => { releaseOpening = resolve })
      else if (since === -1) await new Promise<void>(resolve => { releaseForced = resolve })
      return reply
    },
    async onCallBotState(endpoint, _payload, state) {
      const since = (state as { since: number }).since
      if (endpoint === 'update-room') return new Promise((_resolve, reject) => { rejectWrite = reject })
      const reply = { value: true, state: answer(since) }
      if (endpoint === 'mark-later') await new Promise<void>(resolve => { releaseUnchanged = resolve })
      return reply
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.ok(releaseOpening, 'the opening read is on the wire')

  // The computer turns read-only; a write's reply carries that whole state (revision 6).
  host = { ...structuredClone(host), revision: 6, readOnly: 'Opened in another window' }
  await h.render().call('mark-now', {})
  assert.equal(h.render().team?.revision, 6)
  assert.equal(h.render().team?.readOnly, 'Opened in another window')
  // Another write leaves at revision 6; its reply ("unchanged") stays on the wire.
  const later = h.render().call('mark-later', {})
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(releaseUnchanged)

  // A permission change shows its guess and the computer refuses it.
  const changing = h.render().call('update-room', { id: 'r1', permission: 'danger-full-access' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.render().team?.rooms?.[0].permission, 'danger-full-access')
  const refused = assert.rejects(changing, /Read only/)
  rejectWrite(new Error('Read only'))
  await refused

  // The opening read (revision 5, a whole state) lands late: older than what the phone took.
  releaseOpening!()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.render().team?.revision, 6)
  assert.equal(h.render().team?.readOnly, 'Opened in another window', 'the older whole state does not roll the phone back')
  assert.ok(releaseForced, 'the refusal still asks for the whole state')
  assert.equal(asked.at(-1), -1)
  // Then the reply still on the wire answers "unchanged" for revision 6.
  releaseUnchanged!()
  await later
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.render().team?.readOnly, 'Opened in another window')
  // The whole state the refusal asked for puts the computer's truth back.
  releaseForced!()
  await flushAsync()
  assert.equal(h.render().team?.readOnly, 'Opened in another window')
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write', 'the refused guess is rolled back')

  h.render().refresh()
  await flushAsync()
  assert.equal(asked.at(-1), 6, 'once the whole state landed, reads ask for changes again')
})

test('a refused write whose save failed lets the whole state rebuild at the lower revision the computer went back to', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // The computer is at revision 5 on disk.
  let host: TeamState = {
    revision: 5,
    liveKey: 'lk',
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'workspace-write' }],
  }
  const saved = structuredClone(host)
  const asked: number[] = []
  const answer = (since: number) => since === host.revision
    ? { revision: host.revision, unchanged: true, liveKey: 'lk' } as TeamState
    : structuredClone(host)
  let releaseLate: (() => void) | undefined
  let releaseUnchanged: (() => void) | undefined
  let rejectWrite: (error: Error) => void = () => {}
  const h = mountUseTeamLink({
    async onStateCall(payload) {
      const since = payload.since ?? -1
      asked.push(since)
      return answer(since)
    },
    async onCallBotState(endpoint, _payload, state) {
      const since = (state as { since: number }).since
      if (endpoint === 'update-room') return new Promise((_resolve, reject) => { rejectWrite = reject })
      // 'mark-later' answers with the whole unsaved revision 6, 'mark-unchanged' with "unchanged" for it.
      const reply = { value: true, state: endpoint === 'mark-later' ? structuredClone(host) : answer(since) }
      if (endpoint === 'mark-later') await new Promise<void>(resolve => { releaseLate = resolve })
      if (endpoint === 'mark-unchanged') await new Promise<void>(resolve => { releaseUnchanged = resolve })
      return reply
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(h.render().team?.revision, 5)

  // The computer bumps its revision to 6 in memory before the save; a write's reply carries it.
  host = { ...structuredClone(host), revision: 6, rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'danger-full-access' }] }
  await h.render().call('mark-now', {})
  assert.equal(h.render().team?.revision, 6)
  assert.equal(h.render().team?.rooms?.[0].permission, 'danger-full-access')
  // Another write leaves at revision 6; its reply (the unsaved revision 6) stays on the wire.
  const late = h.render().call('mark-later', {})
  const unchanged = h.render().call('mark-unchanged', {})
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(releaseLate)
  assert.ok(releaseUnchanged)

  // The save fails because the file was replaced: the computer refuses the write and
  // goes back to what is on disk, revision 5.
  const changing = h.render().call('update-room', { id: 'r1', permission: 'read-only' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.render().team?.rooms?.[0].permission, 'read-only')
  host = structuredClone(saved)
  const refused = assert.rejects(changing, /changed on disk/)
  rejectWrite(new Error('The team file changed on disk'))
  await refused
  await flushAsync()

  // The whole state the refusal asked for rebuilds the phone at revision 5.
  assert.equal(asked.at(-1), -1)
  assert.equal(h.render().team?.revision, 5)
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write', 'the phone takes the computer back at its lower revision')

  // The answers for the unsaved revision 6 still on the wire come back late and lose.
  releaseLate!()
  await late
  await flushAsync()
  assert.equal(h.render().team?.revision, 5)
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write', 'an answer from before the rebuild never brings the unsaved state back')
  releaseUnchanged!()
  await unchanged
  await flushAsync()
  assert.equal(h.render().team?.revision, 5, 'an old "unchanged" does not lift the phone back to revision 6')

  h.render().refresh()
  await flushAsync()
  assert.equal(asked.at(-1), 5, 'after the rebuild, reads ask for changes since revision 5')
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write')
})

for (const lateRead of [false, true]) test(`a computer that restarts at the lower revision on disk takes the phone back there${lateRead ? ' when the first read lands after the handshake' : ''}`, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // Revision 6 is on disk; the computer runs as boot-1.
  const saved: TeamState = {
    revision: 6,
    liveKey: 'lk',
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'workspace-write' }],
  }
  let host = structuredClone(saved)
  let boot = 'boot-1'
  const asked: number[] = []
  let opens = 0
  let holdRead: Promise<void> | undefined
  let releaseRead: (() => void) | undefined
  let rejectWrite: (error: Error) => void = () => {}
  const h = mountUseTeamLink({
    onOpen(attempt) { opens = attempt },
    onHelloCall: async () => ({ api: 1, capabilities: [], boot, seq: 0 }),
    async onStateCall(payload) {
      const since = payload.since ?? -1
      asked.push(since)
      const reply = since === host.revision ? { revision: host.revision, unchanged: true, liveKey: 'lk' } as TeamState : structuredClone(host)
      const held = holdRead
      holdRead = undefined
      if (held) await held
      return reply
    },
    async onCallBotState(endpoint) {
      if (endpoint === 'update-room') return new Promise((_resolve, reject) => { rejectWrite = reject })
      return { value: true, state: structuredClone(host) }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(h.render().team?.revision, 6)

  // The computer takes a change in memory (revision 7) whose save then fails.
  host = { ...structuredClone(saved), revision: 7, rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'danger-full-access' }] }
  await h.render().call('mark-now', {})
  assert.equal(h.render().team?.revision, 7)
  // A write is refused; the computer keeps revision 7 in memory, so the re-read still answers 7.
  const changing = h.render().call('update-room', { id: 'r1', permission: 'read-only' })
  await new Promise(resolve => setImmediate(resolve))
  const refused = assert.rejects(changing, /changed on disk/)
  rejectWrite(new Error('The team file changed on disk'))
  await refused
  await flushAsync()
  assert.equal(asked.at(-1), -1)
  assert.equal(h.render().team?.revision, 7)
  assert.equal(h.render().team?.rooms?.[0].permission, 'danger-full-access')

  // The computer restarts: a new boot loads revision 6 from disk.
  host = structuredClone(saved)
  boot = 'boot-2'
  if (lateRead) holdRead = new Promise<void>(resolve => { releaseRead = resolve })
  h.dropLink()
  t.mock.timers.tick(0)
  await flushAsync()
  assert.equal(opens, 2)
  releaseRead?.()
  await flushAsync()
  assert.equal(asked.at(-1), -1, 'a new boot makes the phone read the whole state')
  assert.equal(h.render().team?.revision, 6, 'the phone goes back to the revision the restarted computer has')
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write', 'the unsaved change is gone')

  h.render().refresh()
  await flushAsync()
  assert.equal(asked.at(-1), 6, 'after the rebuild, reads ask for changes since revision 6')
  assert.equal(h.render().team?.revision, 6)
})

test('a link that drops before the first handshake says the boot still rebuilds when the computer restarted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // Revision 6 is on disk; the running computer (boot-1) holds an unsaved revision 7.
  const saved: TeamState = {
    revision: 6,
    liveKey: 'lk',
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'workspace-write' }],
  }
  let host: TeamState = { ...structuredClone(saved), revision: 7, rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'danger-full-access' }] }
  const asked: number[] = []
  let opens = 0
  let hellos = 0
  let failFirstHello: (error: Error) => void = () => {}
  const h = mountUseTeamLink({
    onOpen(attempt) { opens = attempt },
    onHelloCall() {
      hellos += 1
      if (hellos === 1) return new Promise((_resolve, reject) => { failFirstHello = reject })
      return Promise.resolve({ api: 1, capabilities: [], boot: 'boot-2', seq: 0 })
    },
    async onStateCall(payload) {
      const since = payload.since ?? -1
      asked.push(since)
      return since === host.revision ? { revision: host.revision, unchanged: true, liveKey: 'lk' } as TeamState : structuredClone(host)
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  // The first read lands before the handshake answers.
  assert.equal(h.render().team?.revision, 7)
  assert.equal(h.render().online, false)

  // The link drops before the handshake names the boot; the computer restarts at revision 6.
  host = structuredClone(saved)
  h.dropLink()
  h.appState('active')
  failFirstHello(Object.assign(new Error('closed'), { code: 'TRANSPORT_CLOSED' }))
  await flushAsync()
  t.mock.timers.tick(0)
  await flushAsync()
  assert.equal(opens, 2)
  assert.equal(h.render().online, true)
  assert.equal(asked.at(-1), -1, 'the handshake cannot rule out a restart, so the phone reads the whole state')
  assert.equal(h.render().team?.revision, 6, 'the phone goes back to the revision the restarted computer has')
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write')

  h.render().refresh()
  await flushAsync()
  assert.equal(asked.at(-1), 6)
  assert.equal(h.render().team?.revision, 6)
})

test('a first link whose state lands before the handshake does not read the whole state twice', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const asked: number[] = []
  const h = mountUseTeamLink({
    async onStateCall(payload) {
      const since = payload.since ?? -1
      asked.push(since)
      return since === 5 ? { revision: 5, unchanged: true, liveKey: 'lk' } as TeamState : { revision: 5, liveKey: 'lk', bots: [], rooms: [] } as TeamState
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.deepEqual(asked, [-1])
})

test('a revision event below the phone\'s revision from the same computer takes the phone back down', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // Revision 6 is on disk; the computer runs as boot-1 and never restarts.
  const saved: TeamState = {
    revision: 6,
    liveKey: 'lk',
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'workspace-write' }],
  }
  let host = structuredClone(saved)
  const asked: number[] = []
  let releaseLate: (() => void) | undefined
  const h = mountUseTeamLink({
    async onStateCall(payload) {
      const since = payload.since ?? -1
      asked.push(since)
      return since === host.revision ? { revision: host.revision, unchanged: true, liveKey: 'lk' } as TeamState : structuredClone(host)
    },
    async onCallBotState(endpoint) {
      // 'mark-later' answers with the unsaved revision 7, but only after the computer went back.
      const reply = { value: true, state: structuredClone(host) }
      if (endpoint === 'mark-later') await new Promise<void>(resolve => { releaseLate = resolve })
      return reply
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(h.render().team?.revision, 6)

  // A change made on the computer takes it to revision 7 in memory; the phone reads it.
  host = { ...structuredClone(saved), revision: 7, rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'danger-full-access' }] }
  h.emit('revision', { revision: 7 })
  await flushAsync()
  assert.equal(h.render().team?.revision, 7)
  assert.equal(h.render().team?.rooms?.[0].permission, 'danger-full-access')
  const late = h.render().call('mark-later', {})
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(releaseLate)

  // The team file is replaced on disk; the same process goes back to revision 6 and says so.
  host = structuredClone(saved)
  h.emit('revision', { revision: 6 })
  await flushAsync()
  assert.equal(asked.at(-1), -1, 'a lower revision makes the phone read the whole state')
  assert.equal(h.render().team?.revision, 6, 'the phone goes back to the revision the computer has')
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write')

  // A reply carrying the unsaved revision 7, sent before the computer went back, loses.
  releaseLate!()
  await late
  await flushAsync()
  assert.equal(h.render().team?.revision, 6, 'an answer from before the rebuild never brings revision 7 back')
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write')

  h.render().refresh()
  await flushAsync()
  assert.equal(asked.at(-1), 6, 'after the rebuild, reads ask for changes since revision 6')
})

test('a same-boot host that rolled back while disconnected makes the reconnected phone rebuild from hello.revision', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const saved: TeamState = {
    revision: 6,
    liveKey: 'lk',
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'danger-full-access' }],
  }
  let host: TeamState = {
    ...structuredClone(saved),
    revision: 9,
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'read-only' }],
  }
  const asked: number[] = []
  let opens = 0
  let releaseFirstReconnectPoll: (() => void) | undefined
  let releaseHello: (() => void) | undefined
  let reconnectPolls = 0
  const h = mountUseTeamLink({
    onOpen(attempt) { opens = attempt },
    async onHelloCall() {
      if (opens === 2) {
        await new Promise<void>(resolve => { releaseHello = resolve })
      }
      return { api: 1, capabilities: [], boot: 'boot-same', seq: 0, revision: host.revision }
    },
    async onStateCall(payload) {
      const since = payload.since ?? -1
      asked.push(since)
      const snapshot = since === host.revision
        ? { revision: host.revision, unchanged: true, liveKey: 'lk' } as TeamState
        : structuredClone(host)
      if (opens === 2) {
        reconnectPolls += 1
        if (reconnectPolls === 1) {
          await new Promise<void>(resolve => { releaseFirstReconnectPoll = resolve })
        }
      }
      return snapshot
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(opens, 1)
  assert.equal(h.render().team?.revision, 9)
  assert.equal(h.render().team?.rooms?.[0].permission, 'read-only')

  // Phone disconnects; while offline, the same host process adopts disk revision 6.
  h.dropLink()
  host = structuredClone(saved)
  t.mock.timers.tick(0)
  await flushAsync()
  assert.equal(opens, 2)
  assert.ok(releaseHello, 'reconnect hello is in flight')
  assert.ok(releaseFirstReconnectPoll, 'initial reconnect poll is in flight')

  // Hello finishes first with same boot and lower revision 6 while the first reconnect
  // poll is still in flight; once that pre-rebuild poll returns a stale rev 9 answer,
  // it is voided and the queued full rebuild read lands rev 6.
  releaseHello!()
  await flushAsync()
  releaseFirstReconnectPoll!()
  await flushAsync()
  assert.equal(asked.at(-1), -1, 'lower hello.revision triggers a full rebuild read')
  assert.equal(h.render().team?.revision, 6)
  assert.equal(h.render().team?.rooms?.[0].permission, 'danger-full-access')

  h.render().refresh()
  await flushAsync()
  assert.equal(asked.at(-1), 6, 'subsequent reads resume incremental sync from revision 6')
})

test('concurrent optimistic room permission writes serialize and reconcile when a host reply omits state', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host: TeamState = {
    revision: 5,
    liveKey: 'lk',
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'workspace-write' }],
  }
  const asked: number[] = []
  const sentOrder: string[] = []
  let releaseFirst: (() => void) | undefined
  const h = mountUseTeamLink({
    async onStateCall(payload) {
      const since = payload.since ?? -1
      asked.push(since)
      return since === host.revision
        ? { revision: host.revision, unchanged: true, liveKey: 'lk' } as TeamState
        : structuredClone(host)
    },
    async onCallBotState(endpoint, payload) {
      if (endpoint !== 'update-room') return { value: true }
      const perm = String((payload as { permission?: unknown }).permission ?? '')
      sentOrder.push(perm)
      if (sentOrder.length === 1) {
        await new Promise<void>(resolve => { releaseFirst = resolve })
        host.revision += 1
        host.rooms![0].permission = perm
        // Host may omit state on a successful write reply (phone.js).
        return { value: true }
      }
      host.revision += 1
      host.rooms![0].permission = perm
      return { value: true, state: structuredClone(host) }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write')

  // User picks Read only, then immediately picks Full access while Read only is still on the wire.
  const first = h.render().call('update-room', { id: 'r1', permission: 'read-only' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.render().team?.rooms?.[0].permission, 'read-only')

  const second = h.render().call('update-room', { id: 'r1', permission: 'danger-full-access' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.render().team?.rooms?.[0].permission, 'danger-full-access')
  assert.deepEqual(sentOrder, ['read-only'], 'second write waits for the first write to the same room')

  // Release the first write: second write now runs after it and wins on both host and phone.
  releaseFirst!()
  await Promise.all([first, second])
  await flushAsync()
  assert.deepEqual(sentOrder, ['read-only', 'danger-full-access'])
  assert.equal(host.rooms![0].permission, 'danger-full-access')
  assert.equal(h.render().team?.rooms?.[0].permission, 'danger-full-access')
})

test('a same-revision event from the computer rebuilds full state instead of staying unchanged', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let host: TeamState = {
    revision: 5,
    liveKey: 'lk',
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'read-only' }],
  }
  const asked: number[] = []
  const h = mountUseTeamLink({
    async onStateCall(payload) {
      const since = payload.since ?? -1
      asked.push(since)
      return since === host.revision
        ? { revision: host.revision, unchanged: true, liveKey: 'lk' } as TeamState
        : structuredClone(host)
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(h.render().team?.rooms?.[0].permission, 'read-only')

  // Host adopts a disk snapshot with the same revision 5 but different group permission.
  host = {
    ...structuredClone(host),
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'danger-full-access' }],
  }
  h.emit('revision', { revision: 5 })
  await flushAsync()
  assert.equal(asked.at(-1), -1, 'a same-revision event asks for the whole state')
  assert.equal(h.render().team?.rooms?.[0].permission, 'danger-full-access')
})

test('a same-boot host that replaced state at the same revision while disconnected rebuilds once on reconnect', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let host: TeamState = {
    revision: 5,
    liveKey: 'lk',
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'read-only' }],
  }
  const asked: number[] = []
  let opens = 0
  const h = mountUseTeamLink({
    onOpen(attempt) { opens = attempt },
    async onHelloCall() {
      return { api: 1, capabilities: [], boot: 'boot-same', seq: 0, revision: host.revision }
    },
    async onStateCall(payload) {
      const since = payload.since ?? -1
      asked.push(since)
      return since === host.revision
        ? { revision: host.revision, unchanged: true, liveKey: 'lk' } as TeamState
        : structuredClone(host)
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(opens, 1)
  assert.equal(h.render().team?.rooms?.[0].permission, 'read-only')

  // Phone disconnects; while offline, same host adopts a different team file that happens to have revision 5.
  h.dropLink()
  host = {
    ...structuredClone(host),
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'danger-full-access' }],
  }
  t.mock.timers.tick(0)
  await flushAsync()
  assert.equal(opens, 2)
  assert.equal(asked.at(-1), -1, 'same-boot same-revision reconnect reads full state once')
  assert.equal(h.render().team?.rooms?.[0].permission, 'danger-full-access')

  // Subsequent refreshes resume incremental sync.
  h.render().refresh()
  await flushAsync()
  assert.equal(asked.at(-1), 5)
})

test('a queued optimistic write aborts without sending an RPC once the phone learns the host turned read-only', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let host: TeamState = {
    revision: 5,
    liveKey: 'lk',
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'read-only' }],
  }
  const sent: Array<[string, unknown]> = []
  let releaseRename!: () => void
  const h = mountUseTeamLink({
    async onStateCall(payload) {
      const since = payload.since ?? -1
      return since === host.revision
        ? { revision: host.revision, unchanged: true, liveKey: 'lk' } as TeamState
        : structuredClone(host)
    },
    async onCallBotState(endpoint, payload) {
      sent.push([endpoint, payload])
      if ((payload as any)?.name === 'Renamed') {
        await new Promise<void>(resolve => { releaseRename = resolve })
        return { value: true }
      }
      return { value: true, state: structuredClone(host) }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()

  // First write on r1 (rename) is in flight; second write (clear permission) queues behind it.
  const first = h.render().call('update-room', { id: 'r1', name: 'Renamed' })
  await new Promise(resolve => setImmediate(resolve))
  const second = h.render().call('update-room', { id: 'r1', permission: null })
  await new Promise(resolve => setImmediate(resolve))

  // Host turns read-only and phone receives that state before the first write finishes.
  host = { ...structuredClone(host), revision: 6, readOnly: 'Opened in another window' }
  h.emit('revision', { revision: 6 })
  await flushAsync()
  assert.equal(h.render().team?.readOnly, 'Opened in another window')

  // Release the first write: the queued clear-permission write must reject locally without hitting the wire.
  releaseRename()
  await first
  await assert.rejects(second, (err: any) => err?.code === 'READ_ONLY')
  await flushAsync()
  assert.equal(sent.length, 1, 'only the first write went on the wire; the queued write aborted after readOnly')
  assert.equal(h.render().team?.rooms?.[0].permission, 'read-only')
})

test('a bot/read-only write refusal marks read-only before dequeuing the next write and blocks stale replies from clearing it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host: TeamState = {
    revision: 5,
    liveKey: 'lk',
    readOnly: 'Opened in another window',
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'read-only' }],
  }
  let writable = true
  const sent: Array<[string, unknown]> = []
  let releaseFirst!: () => void
  let releaseStaleOther!: () => void
  const h = mountUseTeamLink({
    async onStateCall(payload) {
      const since = payload.since ?? -1
      const current = writable ? { ...structuredClone(host), readOnly: undefined } : structuredClone(host)
      return since === current.revision && writable
        ? { revision: current.revision, unchanged: true, liveKey: 'lk' } as TeamState
        : current
    },
    async onCallBotState(endpoint, payload) {
      sent.push([endpoint, payload])
      if (endpoint === 'mark-other') {
        await new Promise<void>(resolve => { releaseStaleOther = resolve })
        return { value: true, state: { ...structuredClone(host), readOnly: undefined } }
      }
      if ((payload as any)?.name === 'Renamed') {
        await new Promise<void>(resolve => { releaseFirst = resolve })
        writable = false
        throw Object.assign(new Error('Read only'), { code: 'bot/read-only' })
      }
      return { value: true, state: structuredClone(host) }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()

  // An unrelated write leaves while the host still looked writable.
  const other = h.render().call('mark-other', {})
  await new Promise(resolve => setImmediate(resolve))
  // First write on r1 is in flight; second write queues behind it.
  const first = h.render().call('update-room', { id: 'r1', name: 'Renamed' })
  await new Promise(resolve => setImmediate(resolve))
  const second = h.render().call('update-room', { id: 'r1', permission: null })
  await new Promise(resolve => setImmediate(resolve))

  // First write fails with `bot/read-only`; queued second write must abort locally without hitting the wire.
  releaseFirst()
  await assert.rejects(first, (err: any) => err?.code === 'bot/read-only')
  await assert.rejects(second, (err: any) => err?.code === 'READ_ONLY')
  assert.equal(sent.filter(([ep]) => ep === 'update-room').length, 1, 'second queued write never hit the wire after bot/read-only')

  // Stale write reply from before the refusal cannot clear read-only.
  releaseStaleOther()
  await other
  await flushAsync()
  assert.equal(h.render().team?.readOnly, 'Opened in another window')
})

test('a guessed write still on the wire when the link drops makes the next link to that computer read the whole state', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host: TeamState = {
    revision: 5,
    liveKey: 'lk',
    bots: [{ id: 'b1', name: 'Chief' }],
    rooms: [{ id: 'r1', name: 'Group', members: ['b1'], permission: 'workspace-write' }],
  }
  const asked: number[] = []
  let opens = 0
  let rejectWrite: (error: Error) => void = () => {}
  const h = mountUseTeamLink({
    onOpen(attempt) { opens = attempt },
    async onStateCall(payload) {
      const since = payload.since ?? -1
      asked.push(since)
      return since === host.revision ? { revision: host.revision, unchanged: true, liveKey: 'lk' } as TeamState : structuredClone(host)
    },
    onCallBotState: endpoint => endpoint === 'update-room'
      ? new Promise((_resolve, reject) => { rejectWrite = reject })
      : Promise.resolve({ value: true }),
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(opens, 1)
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write')

  // The guess shows, then the link drops before the computer took the write.
  const changing = h.render().call('update-room', { id: 'r1', permission: 'read-only' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.render().team?.rooms?.[0].permission, 'read-only')
  h.dropLink()
  // The phone links to the same computer again while the write is still unsettled.
  t.mock.timers.tick(0)
  await flushAsync()
  assert.equal(opens, 2)
  assert.equal(asked.at(-1), -1, 'the first read on the new link asks for the whole state, not "since 5"')
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write', 'the guess the computer never took is gone')

  // The old write now fails as the link that carried it closed.
  const failed = assert.rejects(changing)
  rejectWrite(Object.assign(new Error('closed'), { code: 'TRANSPORT_CLOSED' }))
  await failed
  h.render().refresh()
  await flushAsync()
  assert.equal(asked.at(-1), 5, 'with the whole state in, reads ask for changes again')
  assert.equal(h.render().team?.rooms?.[0].permission, 'workspace-write')
})

test('a link that drops with no guessed write on the wire keeps asking for changes only', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const asked: number[] = []
  let opens = 0
  const h = mountUseTeamLink({
    onOpen(attempt) { opens = attempt },
    async onStateCall(payload) {
      const since = payload.since ?? -1
      asked.push(since)
      return since === 5 ? { revision: 5, unchanged: true, liveKey: 'lk' } as TeamState : { revision: 5, liveKey: 'lk', bots: [], rooms: [] } as TeamState
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  h.dropLink()
  t.mock.timers.tick(0)
  await flushAsync()
  assert.equal(opens, 2)
  assert.equal(asked.at(-1), 5)
})

test('useTeamLink does not redial after NOT_PAIRED even when cloud auth changed mid-dial', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let opens = 0
  let rejectFirst!: (err: Error) => void
  let authListener: (() => void) | undefined
  const h = mountUseTeamLink({
    async onOpen(attempt) {
      opens = attempt
      if (attempt === 1) {
        await new Promise<void>((_resolve, reject) => { rejectFirst = reject })
      }
    },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [], questions: {} }
    },
    linkHooks: {
      subscribeCloudAuth: (fn: () => void) => {
        authListener = fn
        return () => { authListener = undefined }
      },
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(opens, 1)

  // The cloud account state flips while attempt #1 is still dialing. That arms
  // reconnectAfterConnect so the dial's outcome is followed by a fresh dial — unless the
  // outcome is a terminal pairing error, which must stop every form of automatic reconnect.
  authListener?.()
  rejectFirst(Object.assign(new Error('not paired'), { code: 'NOT_PAIRED' }))
  await flushAsync()
  t.mock.timers.tick(60_000)
  await flushAsync()
  assert.equal(opens, 1, 'an unpaired phone must not redial even when cloud auth changed mid-dial')
})

test('useTeamLink leaves the opening dial unbounded, bounds the dial after waking, and retries a stalled bounded dial at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const budgetOf = (args: unknown[] | undefined) => (args?.[3] as { handshakeTimeoutMs?: number } | undefined)?.handshakeTimeoutMs
  let opens = 0
  const h = mountUseTeamLink({
    async onOpen(attempt, _signal, args) {
      opens = attempt
      // The dial right after waking is the one that stalls on a phone whose network is not
      // back yet: without a bound it would hold the screen for the transports' 10 s timeout.
      if (attempt === 2 && budgetOf(args) !== undefined) throw Object.assign(new Error('relay handshake timed out'), { code: 'SERVER_UNREACHABLE' })
    },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], questions: {} }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()

  // Opening the app keeps the transports' default budget.
  assert.equal(opens, 1)
  assert.equal(budgetOf(h.openArgs[0]), undefined)
  assert.ok(resumeConnectMs < 10_000)

  // Background past the grace window, then come back: the dial is bounded again.
  h.appState('background')
  t.mock.timers.tick(bgDisconnectMs)
  h.appState('active')
  await flushAsync()
  t.mock.timers.tick(0)
  await flushAsync()
  assert.equal(budgetOf(h.openArgs[1]), resumeConnectMs, 'the dial after waking is bounded')

  // That bounded dial gave up early, so the retry starts at once with the normal budget
  // instead of waiting for a backoff timer.
  assert.equal(opens, 3)
  assert.equal(budgetOf(h.openArgs[2]), undefined)
  assert.equal(h.render().online, true)
})

test('useTeamLink starts no second dial when the app wakes while the instant retry is in flight', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const budgetOf = (args: unknown[] | undefined) => (args?.[3] as { handshakeTimeoutMs?: number } | undefined)?.handshakeTimeoutMs
  let opens = 0
  let releaseRetry: (() => void) | undefined
  const h = mountUseTeamLink({
    async onOpen(attempt) {
      opens = attempt
      if (attempt === 2) throw Object.assign(new Error('relay handshake timed out'), { code: 'SERVER_UNREACHABLE' })
      // The instant retry is deliberately slow: the network is still coming back.
      if (attempt === 3) await new Promise<void>(resolve => { releaseRetry = resolve })
    },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], questions: {} }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(opens, 1)

  h.appState('background')
  t.mock.timers.tick(bgDisconnectMs)
  h.appState('active')
  // Let the bounded dial fail and its zero-delay retry reach the pending attempt.
  await flushAsync()
  t.mock.timers.tick(0)
  await flushAsync()
  assert.ok(releaseRetry, 'expected instant retry to be pending')
  assert.equal(opens, 3, 'the bounded dial failed and the full-budget retry started')

  // The retry keeps the full budget even though the wake armed one for the next dial.
  assert.equal(budgetOf(h.openArgs[2]), undefined, 'the instant retry must not inherit the wake bound')

  // The user flips away and back while that retry is still dialing.
  h.appState('active')
  await flushAsync()
  assert.equal(opens, 3, 'a wake during the retry must not start a parallel dial')

  releaseRetry?.()
  await flushAsync()
  assert.equal(opens, 3)
  assert.equal(h.render().online, true)
})

test('useTeamLink does not retry a bounded dial that failed because the account is signed out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let opens = 0
  const budgetOf = (args: unknown[] | undefined) => (args?.[3] as { handshakeTimeoutMs?: number } | undefined)?.handshakeTimeoutMs
  const h = mountUseTeamLink({
    async onOpen(attempt, _signal, args) {
      opens = attempt
      if (budgetOf(args) !== undefined) throw Object.assign(new Error('the account sign-in expired'), { code: 'ACCOUNT_AUTH_EXPIRED' })
    },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], questions: {} }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(opens, 1)

  h.appState('background')
  t.mock.timers.tick(bgDisconnectMs)
  h.appState('active')
  await flushAsync()

  t.mock.timers.tick(authRetryMs - 1)
  await flushAsync()
  assert.equal(opens, 2, 'a signed-out bounded dial must not be retried at once')
  t.mock.timers.tick(1)
  await flushAsync()
  assert.equal(opens, 3, 'the auth backoff takes over')
})

test('useTeamLink forwards modelsKey on state polls and callBotState so refreshed CLI models update without a revision bump', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const seenPolls: { since?: number; live?: string; models?: string }[] = []
  const seenWrites: { endpoint: string; state: { since?: number; live?: string; models?: string } }[] = []
  let pollCount = 0
  const h = mountUseTeamLink({
    async onStateCall(payload) {
      seenPolls.push(payload)
      pollCount += 1
      if (pollCount === 1) {
        return {
          revision: 5,
          liveKey: 'live-1',
          modelsKey: 'mk-1',
          bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
          models: [{ ref: 'deepseek-official/deepseek-chat', name: 'DeepSeek Chat' }],
        }
      }
      return {
        revision: 5,
        liveKey: 'live-1',
        modelsKey: 'mk-3',
        bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
        models: [
          { ref: 'deepseek-official/deepseek-chat', name: 'DeepSeek Chat' },
          { ref: 'local-codex-cli/gpt-5.4', name: 'GPT-5.4' },
        ],
      }
    },
    async onCallBotState(endpoint, _payload, state) {
      seenWrites.push({ endpoint, state: state as { since?: number; live?: string; models?: string } })
      return {
        value: [{ ref: 'local-antigravity/gemini-4-neon', name: 'Gemini 4 Neon' }],
        state: {
          revision: 5,
          liveKey: 'live-1',
          modelsKey: 'mk-2',
          bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
          models: [
            { ref: 'deepseek-official/deepseek-chat', name: 'DeepSeek Chat' },
            { ref: 'local-antigravity/gemini-4-neon', name: 'Gemini 4 Neon' },
          ],
        },
      }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(seenPolls[0]?.models, undefined)
  assert.equal(h.render().team?.models?.length, 1)

  await h.render().call('local-agent-models', { route: 'local-antigravity' })
  assert.equal(seenWrites[0]?.endpoint, 'local-agent-models')
  assert.equal(seenWrites[0]?.state?.models, 'mk-1')
  assert.equal(h.render().team?.models?.length, 2)
  assert.equal(h.render().team?.modelsKey, 'mk-2')

  h.render().refresh()
  await flushAsync()
  assert.equal(seenPolls[1]?.models, 'mk-2')
  assert.equal(h.render().team?.models?.some((m: { ref: string }) => m.ref === 'local-codex-cli/gpt-5.4'), true)
})

test('direct call("state", { since: -1 }) merges fresh sideChats into team immediately', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let stateCalls = 0
  const h = mountUseTeamLink({
    async onStateCall() {
      stateCalls += 1
      if (stateCalls === 1) {
        return { revision: 3, liveKey: 'lk-1', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], sideChats: { b1: [] } } as TeamState
      }
      return {
        revision: 3,
        liveKey: 'lk-2',
        bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
        sideChats: { b1: [{ chatId: 'sc-new', entries: [] }] },
      } as TeamState
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.deepEqual((h.render().team as any)?.sideChats?.b1, [])

  await h.render().call('state', { since: -1 })
  await flushAsync()
  assert.deepEqual((h.render().team as any)?.sideChats?.b1, [{ chatId: 'sc-new', entries: [] }])
})

test('errorText and useTeamLink surface friendly relay capacity copy and back off on dial failure and mid-session drops', async (t) => {
  assert.equal(errorTextFn(Object.assign(new Error('RATE_LIMITED'), { code: 'RATE_LIMITED' })), 'The relay server is busy right now due to high traffic. Please try again later.')
  assert.equal(errorTextFn(new Error('RATE_LIMITED')), 'The relay server is busy right now due to high traffic. Please try again later.')
  assert.equal(errorTextFn(Object.assign(new Error('SERVER_FULL'), { code: 'SERVER_FULL' })), 'The relay server is currently at capacity. Please try again later.')
  assert.equal(errorTextFn(Object.assign(new Error('HOST_BUSY'), { code: 'HOST_BUSY' })), 'The computer has too many remote connections right now. Please try again shortly.')
  assert.equal(errorTextFn(Object.assign(new Error('SLOW_CONSUMER'), { code: 'SLOW_CONSUMER' })), 'The relay connection was interrupted by heavy traffic. Please try again shortly.')
  assert.equal(errorTextFn(Object.assign(new Error('Too many calls at once.'), { code: 'RATE_LIMITED', source: 'rpc' })), 'Too many calls at once.')
  assert.equal(reconnectDelayMsFn(true, 0, false, true, () => 0.5), rateLimitRetryMs)
  assert.equal(reconnectDelayMsFn(false, 0, false, true, () => 0.5), rateLimitRetryMs)
  // Capped exponential backoff (15s -> 30s -> 60s -> 60s) with ±20% jitter.
  assert.equal(reconnectDelayMsFn(true, 0, false, true, () => 0), Math.round(rateLimitRetryMs * (1 - rateLimitJitter)))
  assert.equal(reconnectDelayMsFn(true, 0, false, true, () => 1), Math.round(rateLimitRetryMs * (1 + rateLimitJitter)))
  assert.equal(reconnectDelayMsFn(true, 1, false, true, () => 0.5), rateLimitRetryMs * 2)
  assert.equal(reconnectDelayMsFn(true, 2, false, true, () => 0.5), rateLimitMaxRetryMs)
  assert.equal(reconnectDelayMsFn(true, 5, false, true, () => 0.5), rateLimitMaxRetryMs)
  assert.equal(reconnectDelayMsFn(true, 5, false, true, () => 0), Math.round(rateLimitMaxRetryMs * (1 - rateLimitJitter)))
  assert.equal(reconnectDelayMsFn(true, 5, false, true, () => 1), Math.round(rateLimitMaxRetryMs * (1 + rateLimitJitter)))

  const inJitterRange = (ms: number, base: number) =>
    ms >= Math.round(base * (1 - rateLimitJitter)) && ms <= Math.round(base * (1 + rateLimitJitter))

  const scheduled: { id: number; ms: number; run: () => void }[] = []
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  let nextId = 1
  const timers = new Map<number, { cleared: boolean }>()
  ;(globalThis as any).setTimeout = (fn: () => void, ms?: number) => {
    const id = nextId++
    timers.set(id, { cleared: false })
    scheduled.push({ id, ms: ms ?? 0, run: fn })
    return id
  }
  ;(globalThis as any).clearTimeout = (id: number) => {
    const entry = timers.get(id)
    if (entry) entry.cleared = true
  }
  t.after(() => {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  })

  // 1. Mid-session drop with closeReason=RATE_LIMITED surfaces error immediately and backs off (~15s ±20%).
  let openAttempts = 0
  const h = mountUseTeamLink({
    async onOpen(attempt) {
      openAttempts = attempt
      if (attempt >= 2) throw Object.assign(new Error('RATE_LIMITED'), { code: 'RATE_LIMITED' })
    },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], questions: {} } as TeamState
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  assert.equal(h.render().online, true)
  assert.equal(openAttempts, 1)

  h.dropLink(Object.assign(new Error('RATE_LIMITED'), { code: 'RATE_LIMITED' }))
  const dropped = h.render()
  assert.equal(dropped.online, false)
  assert.equal(dropped.error, 'The relay server is busy right now due to high traffic. Please try again later.')
  const dropRetry = scheduled.find(entry => inJitterRange(entry.ms, rateLimitRetryMs) && !timers.get(entry.id)?.cleared)
  assert.ok(dropRetry, 'mid-session RATE_LIMITED drop must schedule jittered ~15s backoff instead of 0ms reconnect')

  // 2. Subsequent dial rejection with RATE_LIMITED escalates to ~30s ±20%, then caps at ~60s ±20%.
  scheduled.length = 0
  dropRetry.run()
  await flushAsync()
  assert.equal(openAttempts, 2)
  assert.equal(h.render().error, 'The relay server is busy right now due to high traffic. Please try again later.')
  const secondRetry = scheduled.find(entry => inJitterRange(entry.ms, rateLimitRetryMs * 2) && !timers.get(entry.id)?.cleared)
  assert.ok(secondRetry, 'second consecutive RATE_LIMITED failure must back off to ~30s ±20%')

  scheduled.length = 0
  secondRetry.run()
  await flushAsync()
  assert.equal(openAttempts, 3)
  const thirdRetry = scheduled.find(entry => inJitterRange(entry.ms, rateLimitMaxRetryMs) && !timers.get(entry.id)?.cleared)
  assert.ok(thirdRetry, 'third consecutive RATE_LIMITED failure must back off to capped ~60s ±20%')

  // 3. Dedicated capacityStreak: repeated hello -> mid-session SLOW_CONSUMER drops STILL escalate
  //    (15s -> 30s -> 60s) instead of resetting on hello, AND prior non-capacity failures do NOT
  //    inflate the first capacity backoff beyond ~15s!
  scheduled.length = 0
  let isoAttempts = 0
  const hIso = mountUseTeamLink({
    async onOpen(attempt) {
      isoAttempts = attempt
      if (attempt <= 2) throw new Error('offline')
      if (attempt === 3) throw Object.assign(new Error('RATE_LIMITED'), { code: 'RATE_LIMITED' })
      // Attempts 4, 5, 6 succeed hello cleanly, then drop with SLOW_CONSUMER.
    },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], questions: {} } as TeamState
    },
  })
  t.after(hIso.cleanup)
  hIso.render()
  await flushAsync()
  assert.equal(isoAttempts, 1)
  // Attempt 1 failed non-capacity (2000ms) -> run attempt 2 (also non-capacity, failStreak becomes 2).
  const nonCap1 = scheduled.find(entry => entry.ms === 2_000 && !timers.get(entry.id)?.cleared)
  assert.ok(nonCap1)
  scheduled.length = 0
  nonCap1.run()
  await flushAsync()
  assert.equal(isoAttempts, 2)
  const nonCap2 = scheduled.find(entry => entry.ms === 2_000 && !timers.get(entry.id)?.cleared)
  assert.ok(nonCap2)
  scheduled.length = 0
  nonCap2.run()
  await flushAsync()
  assert.equal(isoAttempts, 3)
  // First capacity failure AFTER 2 non-capacity failures MUST start at ~15s (not 60s!).
  const capAfterNonCap = scheduled.find(entry => inJitterRange(entry.ms, rateLimitRetryMs) && !timers.get(entry.id)?.cleared)
  assert.ok(capAfterNonCap, 'prior non-capacity failStreak must not inflate first capacity backoff')

  // Attempt 4 succeeds hello, then immediately drops with SLOW_CONSUMER -> MUST escalate to ~30s (NOT reset to 15s on hello!).
  scheduled.length = 0
  capAfterNonCap.run()
  await flushAsync()
  assert.equal(isoAttempts, 4)
  assert.equal(hIso.render().online, true)
  hIso.dropLink(Object.assign(new Error('SLOW_CONSUMER'), { code: 'SLOW_CONSUMER' }))
  const capAfterHello1 = scheduled.find(entry => inJitterRange(entry.ms, rateLimitRetryMs * 2) && !timers.get(entry.id)?.cleared)
  assert.ok(capAfterHello1, 'hello followed by immediate SLOW_CONSUMER drop must escalate capacityStreak to ~30s')

  // Attempt 5 succeeds hello, then immediately drops with SLOW_CONSUMER -> MUST cap at ~60s!
  scheduled.length = 0
  capAfterHello1.run()
  await flushAsync()
  assert.equal(isoAttempts, 5)
  hIso.dropLink(Object.assign(new Error('SLOW_CONSUMER'), { code: 'SLOW_CONSUMER' }))
  const capAfterHello2 = scheduled.find(entry => inJitterRange(entry.ms, rateLimitMaxRetryMs) && !timers.get(entry.id)?.cleared)
  assert.ok(capAfterHello2, 'repeated hello -> SLOW_CONSUMER loop must escalate to capped ~60s')
})

test('useTeamLink preserves capacity and auth closeReason errors when link drops while initial hello RPC is in flight', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const scenario of [
    {
      code: 'RATE_LIMITED',
      expectedError: 'The relay server is busy right now due to high traffic. Please try again later.',
      expectedAuthError: null,
    },
    {
      code: 'ACCOUNT_AUTH_REQUIRED',
      expectedError: 'Sign in with your DS Bot account to use this Relay Server.',
      expectedAuthError: 'ACCOUNT_AUTH_REQUIRED',
    },
  ]) {
    let rejectHello!: (error: Error) => void
    const h = mountUseTeamLink({
      async onHelloCall() {
        return await new Promise((_resolve, reject) => { rejectHello = reject })
      },
      async onStateCall() {
        return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], questions: {} } as TeamState
      },
    })
    t.after(h.cleanup)
    h.render()
    await flushAsync()

    // Mirror RpcClient.handleTransportClose(): reject in-flight hello with TRANSPORT_CLOSED and fire onClose with closeReason.
    rejectHello(Object.assign(new Error('RPC hello ended because the link closed'), { code: 'TRANSPORT_CLOSED' }))
    h.dropLink(Object.assign(new Error(scenario.code), { code: scenario.code }))
    await flushAsync()

    const view = h.render()
    assert.equal(view.online, false)
    assert.equal(view.error, scenario.expectedError, `${scenario.code}: catch(TRANSPORT_CLOSED) must not overwrite closeReason copy`)
    assert.equal(view.authError, scenario.expectedAuthError, `${scenario.code}: catch(TRANSPORT_CLOSED) must preserve authError`)
  }
})

test('useTeamLink treats ANDROID_RELAY_TLS_REQUIRED as non-retryable without wiping state', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const h = mountUseTeamLink({
    async onOpen() {
      throw Object.assign(new Error('TLS is required for nonlocal Android relay addresses'), { code: 'ANDROID_RELAY_TLS_REQUIRED' })
    },
    async onStateCall() {
      return { revision: 1, bots: [] }
    },
  })
  t.after(h.cleanup)
  h.render()
  await flushAsync()
  t.mock.timers.tick(60_000)
  await flushAsync()
  assert.equal(h.openArgs.length, 1, 'ANDROID_RELAY_TLS_REQUIRED must not schedule reconnect timers')
  assert.match(String(h.render().error), /wss:\/\//)

  // Foreground wake must not retry a deterministic TLS configuration error either.
  h.appState('background')
  h.appState('active')
  await flushAsync()
  t.mock.timers.tick(60_000)
  await flushAsync()
  assert.equal(h.openArgs.length, 1, 'foreground wake must not retry ANDROID_RELAY_TLS_REQUIRED')
})

test('useTeamLink treats NOT_PAIRED closeReason as terminal both mid-session and during initial hello RPC', async (t) => {
  const origSetTimeout = globalThis.setTimeout
  const scheduledMs: number[] = []
  ;(globalThis as any).setTimeout = (fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (typeof ms === 'number' && ms >= 500) scheduledMs.push(ms)
    return origSetTimeout(fn, ms, ...args)
  }
  t.after(() => { globalThis.setTimeout = origSetTimeout })

  // 1. Mid-session unpair via onClose(NOT_PAIRED): wipes team, sets error copy, and stops all reconnects.
  const mid = mountUseTeamLink({
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }] } as TeamState
    },
  })
  t.after(mid.cleanup)
  mid.render()
  await new Promise(resolve => origSetTimeout(resolve, 25))
  assert.equal(mid.render().online, true)
  assert.ok(mid.render().team !== null)
  scheduledMs.length = 0

  mid.dropLink(Object.assign(new Error('NOT_PAIRED'), { code: 'NOT_PAIRED' }))
  await new Promise(resolve => origSetTimeout(resolve, 25))
  assert.equal(mid.render().online, false)
  assert.equal(mid.render().team, null, 'mid-session NOT_PAIRED closeReason must clear team state')
  assert.ok(mid.render().error !== null, 'mid-session NOT_PAIRED closeReason must surface pairing error copy')
  assert.deepEqual(scheduledMs, [], 'mid-session NOT_PAIRED closeReason must not schedule reconnects')

  // 2. Unpair during initial hello RPC (hello rejects with TRANSPORT_CLOSED, closeReason is NOT_PAIRED):
  //    catch(failure) uses effectiveFailure so it also stays terminal and wipes team state cleanly.
  let rejectHello!: (error: Error) => void
  const duringHello = mountUseTeamLink({
    async onHelloCall() {
      return await new Promise((_resolve, reject) => { rejectHello = reject })
    },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }] } as TeamState
    },
  })
  t.after(duringHello.cleanup)
  duringHello.render()
  await new Promise(resolve => origSetTimeout(resolve, 20))
  scheduledMs.length = 0

  rejectHello(Object.assign(new Error('RPC hello ended because the link closed'), { code: 'TRANSPORT_CLOSED' }))
  duringHello.dropLink(Object.assign(new Error('NOT_PAIRED'), { code: 'NOT_PAIRED' }))
  await new Promise(resolve => origSetTimeout(resolve, 25))
  assert.equal(duringHello.render().online, false)
  assert.equal(duringHello.render().team, null, 'NOT_PAIRED closeReason during hello must clear team state')
  assert.ok(duringHello.render().error !== null, 'NOT_PAIRED closeReason during hello must surface error copy')
  assert.deepEqual(scheduledMs, [], 'NOT_PAIRED closeReason during hello must not schedule reconnects')
})

test('useTeamLink clears photoCache on host switch and ignores stale avatar replies from the old host', async (t) => {
  const hostA = { server: 's-a', hostDeviceId: 'host-a', hostKey: 'ka', name: 'Mac A' }
  const hostB = { server: 's-b', hostDeviceId: 'host-b', hostKey: 'kb', name: 'Mac B' }
  let currentHost = 'host-a'
  const avatarFetches: string[] = []
  let resolveStaleHostAAvatar: ((val: { ref: string; image: string }) => void) | undefined

  const h = mountUseTeamLink({
    async onStateCall() {
      return {
        revision: 1,
        bots: [
          { id: 'b1', name: 'Chief', avatar: { imageRef: 'shared-ref' } },
          ...(currentHost === 'host-a' ? [{ id: 'b2', name: 'Slow', avatar: { imageRef: 'slow-ref' } }] : []),
        ],
      } as TeamState
    },
    async onRawCallBot(endpoint, payload) {
      if (endpoint !== 'avatar') return {}
      const botId = (payload as { botId?: string }).botId ?? ''
      avatarFetches.push(`${currentHost}:${botId}`)
      if (botId === 'b2') {
        return await new Promise(resolve => { resolveStaleHostAAvatar = resolve })
      }
      return { ref: 'shared-ref', image: `img-from-${currentHost}` }
    },
  })
  t.after(h.cleanup)

  h.render(hostA)
  await new Promise(resolve => setTimeout(resolve, 30))
  const teamA = h.render(hostA).team as TeamState
  assert.equal(teamA.bots[0].avatar?.image, 'img-from-host-a')
  assert.deepEqual(avatarFetches, ['host-a:b1', 'host-a:b2'])

  // Switch to host B: photoCache clears, so `shared-ref` fetches host B's image rather than reusing host A's.
  currentHost = 'host-b'
  h.render(hostB)
  await new Promise(resolve => setTimeout(resolve, 30))
  const teamB = h.render(hostB).team as TeamState
  assert.equal(teamB.bots[0].avatar?.image, 'img-from-host-b')
  assert.deepEqual(avatarFetches, ['host-a:b1', 'host-a:b2', 'host-b:b1'])

  // Late avatar response from host A must be ignored and must not overwrite host B's state or cache.
  resolveStaleHostAAvatar?.({ ref: 'shared-ref', image: 'poison-from-host-a' })
  await new Promise(resolve => setTimeout(resolve, 20))
  const teamBAfterStale = h.render(hostB).team as TeamState
  assert.equal(teamBAfterStale.bots[0].avatar?.image, 'img-from-host-b')
})

test('useTeamLink fetches each avatar at most once when active team photos exceed MAX_PHOTO_CACHE_CHARS', async (t) => {
  const host = { server: 's-big', hostDeviceId: 'host-big-avatars', hostKey: 'kbig', name: 'Mac Big' }
  // 3 active bots × 1.8 MiB = 5.4 MiB (> 4 MiB MAX_PHOTO_CACHE_CHARS) plus 1 oversized 4.2 MiB bot.
  const payloadByBot: Record<string, { ref: string; image: string }> = {
    b0: { ref: 'big-ref-0', image: '0'.repeat(1_800_000) },
    b1: { ref: 'big-ref-1', image: '1'.repeat(1_800_000) },
    b2: { ref: 'big-ref-2', image: '2'.repeat(1_800_000) },
    bHuge: { ref: 'huge-ref', image: 'H'.repeat(4_300_000) },
  }
  const fetchCounts = new Map<string, number>()
  let revision = 1

  const h = mountUseTeamLink({
    async onStateCall() {
      return {
        revision,
        bots: Object.entries(payloadByBot).map(([id, { ref }]) => ({
          id,
          name: id,
          avatar: { imageRef: ref },
        })),
      } as TeamState
    },
    async onRawCallBot(endpoint, payload) {
      if (endpoint !== 'avatar') return {}
      const botId = (payload as { botId?: string }).botId ?? ''
      fetchCounts.set(botId, (fetchCounts.get(botId) ?? 0) + 1)
      // Stagger resolutions slightly so evictions happen across separate setTeam flushes.
      await new Promise(resolve => setTimeout(resolve, botId === 'bHuge' ? 10 : 2))
      return payloadByBot[botId] ?? {}
    },
  })
  t.after(h.cleanup)

  h.render(host)
  await new Promise(resolve => setTimeout(resolve, 60))
  const teamAfterLoad = h.render(host).team as TeamState
  for (const [id, { image }] of Object.entries(payloadByBot)) {
    const bot = teamAfterLoad.bots.find(entry => entry.id === id)
    assert.equal(bot?.avatar?.image?.length, image.length, `expected ${id} avatar hydrated`)
    assert.equal(fetchCounts.get(id), 1, `expected ${id} fetched exactly once`)
  }

  // Trigger a fresh state poll at a higher revision (carrying only imageRef): zero refetches.
  revision = 2
  h.render(host).refresh()
  await new Promise(resolve => setTimeout(resolve, 40))
  const teamAfterPoll = h.render(host).team as TeamState
  assert.equal(teamAfterPoll.revision, 2)
  for (const [id, { image }] of Object.entries(payloadByBot)) {
    const bot = teamAfterPoll.bots.find(entry => entry.id === id)
    assert.equal(bot?.avatar?.image?.length, image.length, `expected ${id} avatar retained after poll`)
    assert.equal(fetchCounts.get(id), 1, `expected ${id} not refetched after cache eviction`)
  }
})

test('rapid Host A -> Host B -> Host A switch does not let stale Host A finally() clear active photoFetching entry', async (t) => {
  const hostA = { server: 's-a', hostDeviceId: 'host-aba-a', hostKey: 'ka', name: 'Mac A' }
  const hostB = { server: 's-b', hostDeviceId: 'host-aba-b', hostKey: 'kb', name: 'Mac B' }
  let currentHost = 'host-aba-a'
  let revision = 1
  const pendingHostAFetches: ((val: { ref: string; image: string }) => void)[] = []
  const avatarCalls: string[] = []

  const h = mountUseTeamLink({
    async onStateCall() {
      return {
        revision,
        bots: [{ id: 'b1', name: 'Chief', avatar: { imageRef: currentHost === 'host-aba-a' ? 'ref-aba' : 'ref-b' } }],
      } as TeamState
    },
    async onRawCallBot(endpoint) {
      if (endpoint !== 'avatar') return {}
      avatarCalls.push(currentHost)
      if (currentHost === 'host-aba-a') {
        return await new Promise(resolve => { pendingHostAFetches.push(resolve) })
      }
      return { ref: 'ref-b', image: 'img-b' }
    },
  })
  t.after(h.cleanup)

  // 1. Mount on Host A: starts fetch #1 for `ref-aba` and leaves it pending.
  h.render(hostA)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(pendingHostAFetches.length, 1, 'initial Host A avatar fetch should be in flight')

  // 2. Switch to Host B (clears photoCache + photoFetching and advances epoch).
  currentHost = 'host-aba-b'
  h.render(hostB)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal((h.render(hostB).team as TeamState).bots[0].avatar?.image, 'img-b')

  // 3. Switch back to Host A before fetch #1 settles: starts fetch #2 for `ref-aba`.
  currentHost = 'host-aba-a'
  revision = 2
  h.render(hostA)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(pendingHostAFetches.length, 2, 'returning to Host A starts a fresh in-flight fetch for ref-aba')

  // 4. Stale fetch #1 settles while fetch #2 is still pending: its .then() must be ignored AND
  //    its .finally() must NOT delete `ref-aba` from photoFetching for the new epoch.
  pendingHostAFetches[0]({ ref: 'ref-aba', image: 'stale-img-from-first-visit' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal((h.render(hostA).team as TeamState).bots[0].avatar?.image, undefined)

  // 5. Trigger a fresh state poll on Host A while fetch #2 is still pending: must NOT launch a 3rd duplicate fetch!
  revision = 3
  h.render(hostA).refresh()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(pendingHostAFetches.length, 2, 'photoFetching entry must still deduplicate while fetch #2 is pending')
  assert.deepEqual(avatarCalls, ['host-aba-a', 'host-aba-b', 'host-aba-a'])

  // 6. Resolving fetch #2 hydrates Host A cleanly.
  pendingHostAFetches[1]({ ref: 'ref-aba', image: 'fresh-img-from-second-visit' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal((h.render(hostA).team as TeamState).bots[0].avatar?.image, 'fresh-img-from-second-visit')
})

test('stale client bot/read-only write rejection after host switch does not poison readOnly on the new host', async (t) => {
  const hostA = { server: 's-a', hostDeviceId: 'host-ro-a', hostKey: 'ka', name: 'Mac A' }
  const hostB = { server: 's-b', hostDeviceId: 'host-ro-b', hostKey: 'kb', name: 'Mac B' }
  let currentHost = 'host-ro-a'
  let rejectHostAWrite: ((err: Error) => void) | undefined
  let hostBWriteCalls = 0

  const h = mountUseTeamLink({
    async onStateCall() {
      return {
        revision: 1,
        bots: [{ id: 'b1', name: currentHost === 'host-ro-a' ? 'Alpha' : 'Beta' }],
      } as TeamState
    },
    async onCallBotState(endpoint) {
      if (endpoint === 'bot-update') {
        if (currentHost === 'host-ro-a') {
          return await new Promise((_resolve, reject) => { rejectHostAWrite = reject })
        }
        hostBWriteCalls += 1
        return { value: { ok: true }, state: { revision: 2, bots: [{ id: 'b1', name: 'Beta2' }] } as TeamState }
      }
      return { value: true }
    },
  })
  t.after(h.cleanup)

  // 1. Mount on Host A and start an optimistic write that stays in flight.
  h.render(hostA)
  await new Promise(resolve => setTimeout(resolve, 30))
  const staleWrite = h.render(hostA).call('bot-update', { id: 'b1', name: 'Alpha2' }).catch((err: unknown) => err)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(rejectHostAWrite, 'Host A write should be in flight')

  // 2. Switch to writable Host B.
  currentHost = 'host-ro-b'
  h.render(hostB)
  await new Promise(resolve => setTimeout(resolve, 30))

  // 3. Stale Host A write rejects with bot/read-only after switch -> MUST NOT mark Host B read-only!
  rejectHostAWrite(Object.assign(new Error('read-only'), { code: 'bot/read-only' }))
  const err = await staleWrite
  assert.equal((err as { code?: string })?.code, 'bot/read-only')
  await new Promise(resolve => setTimeout(resolve, 20))

  // 4. Subsequent write on Host B must still go through without failing READ_ONLY.
  await h.render(hostB).call('bot-update', { id: 'b1', name: 'Beta2' })
  assert.equal(hostBWriteCalls, 1, 'writable Host B must not be poisoned by stale Host A read-only rejection')
})
