import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import { deviceIdFor, dshDeviceIdFor, generateKeyPair, sealPushEnvelope } from '../../../link/src/index.ts'

let hooks: ReturnType<typeof registerHooks> | undefined
let bgMod: typeof import('./background-task.ts')

const phoneKeys = generateKeyPair()
const hostKeys = generateKeyPair()
const rogueKeys = generateKeyPair()
const hostDeviceId = deviceIdFor(hostKeys.publicKey)

interface BgMocks {
  appState: string
  foregroundOnline: boolean
  prefs: Record<string, string>
  savedCursor: { boot: string; seq: number } | null
  savedCursors: { hostId: string; boot: string; seq: number }[]
  delivered: { notice: any; options: any }[]
  statusTexts: string[]
  liveUpdates: any[]
  liveClears: number
  cloudSession: { issuer: string; refreshToken: string } | null
  openImpl: () => Promise<any>
  callBotImpl: (client: any, endpoint: string, payload: any) => Promise<any>
  deliverImpl?: (notice: any, options: any) => Promise<boolean>
  statusTextImpl?: (text: string) => Promise<void>
  readPrefsImpl?: () => Promise<Record<string, string>>
  liveUpdateImpl?: (payload: any) => Promise<boolean>
  resolveDshIdentityImpl?: (serverUrl: string, base: any) => Promise<any>
}

const mocks: BgMocks = {
  appState: 'background',
  foregroundOnline: false,
  prefs: { notifyEnabled: 'on', notifyBgMode: 'periodic' },
  savedCursor: null,
  savedCursors: [],
  delivered: [],
  statusTexts: [],
  liveUpdates: [],
  liveClears: 0,
  cloudSession: null,
  openImpl: async () => ({
    onClose: () => () => {},
    onEvent: () => () => {},
    close: async () => {},
  }),
  callBotImpl: async () => ({}),
}

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === 'react-native'
        || specifier === '../connection.ts'
        || specifier === '../store.ts'
        || specifier === '../ui/i18n.ts'
        || specifier === './cloud-auth.ts'
        || specifier === './dsh-auth.ts'
        || specifier === './notice-cursor-store.ts'
        || specifier === './notification-bridge.ts'
        || specifier === './notifications-native'
        || specifier === './live-activity-native'
      ) {
        return { url: `mock:bg:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:bg:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Platform = { OS: 'android' }
            export const AppState = { get currentState() { return globalThis.__bgMocks.appState } }
          `,
        }
      }
      if (url === 'mock:bg:../connection.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const openLink = () => globalThis.__bgMocks.openImpl()
            export const callBot = (...args) => globalThis.__bgMocks.callBotImpl(...args)
          `,
        }
      }
      if (url === 'mock:bg:../store.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const readPrefs = async () => globalThis.__bgMocks.readPrefsImpl
              ? globalThis.__bgMocks.readPrefsImpl()
              : ({ ...globalThis.__bgMocks.prefs })
            export const loadIdentity = async () => globalThis.__bgIdentity
            export const loadComputer = async () => globalThis.__bgComputer
            export const listComputers = async () => ({
              activeId: globalThis.__bgActiveId ?? globalThis.__bgComputer.hostDeviceId,
              computers: globalThis.__bgComputers ?? [globalThis.__bgComputer],
            })
          `,
        }
      }
      if (url === 'mock:bg:./cloud-auth.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const loadCloudSession = async () => globalThis.__bgMocks.cloudSession
          `,
        }
      }
      if (url === 'mock:bg:./dsh-auth.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const resolveDshClientIdentity = async (serverUrl, base) => (
              globalThis.__bgMocks.resolveDshIdentityImpl
                ? globalThis.__bgMocks.resolveDshIdentityImpl(serverUrl, base)
                : base
            )
          `,
        }
      }
      if (url === 'mock:bg:../ui/i18n.ts') {
        return { format: 'module', shortCircuit: true, source: `export const setLang = () => {}; export const getLang = () => 'en'; export const resolvedLang = () => 'en'; export const t = (s) => s` }
      }
      if (url === 'mock:bg:./notice-cursor-store.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const loadNoticeCursor = async () => globalThis.__bgMocks.savedCursor
            export const saveNoticeCursor = async (hostId, boot, seq) => {
              globalThis.__bgMocks.savedCursor = { boot, seq }
              globalThis.__bgMocks.savedCursors.push({ hostId, boot, seq })
            }
          `,
        }
      }
      if (url === 'mock:bg:./notification-bridge.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const isForegroundLinkOnline = () => globalThis.__bgMocks.foregroundOnline
            export const deliverSystemNotice = async (notice, options) => {
              if (globalThis.__bgMocks.deliverImpl) return globalThis.__bgMocks.deliverImpl(notice, options)
              globalThis.__bgMocks.delivered.push({ notice, options })
              return true
            }
          `,
        }
      }
      if (url === 'mock:bg:./notifications-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const onStopKeepalive = () => () => {}
            export const updateBackgroundStatusText = async (text) => {
              globalThis.__bgMocks.statusTexts.push(text)
              if (globalThis.__bgMocks.statusTextImpl) await globalThis.__bgMocks.statusTextImpl(text)
            }
          `,
        }
      }
      if (url === 'mock:bg:./live-activity-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const updateNativeLiveActivity = async (payload) => {
              globalThis.__bgMocks.liveUpdates.push(payload)
              if (globalThis.__bgMocks.liveUpdateImpl) return globalThis.__bgMocks.liveUpdateImpl(payload)
              return true
            }
            export const clearNativeLiveActivity = async () => {
              globalThis.__bgMocks.liveClears += 1
              return true
            }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  ;(globalThis as any).__bgMocks = mocks
  ;(globalThis as any).__bgIdentity = {
    deviceId: deviceIdFor(phoneKeys.publicKey),
    publicKey: phoneKeys.publicKey,
    privateKey: phoneKeys.privateKey,
    accessToken: 'tok',
  }
  ;(globalThis as any).__bgComputer = {
    server: 'wss://relay.example.com',
    hostDeviceId,
    hostKey: hostKeys.publicKey,
    name: 'Studio Mac',
  }
  bgMod = await import('./background-task.ts')
})

after(() => {
  hooks?.deregister()
  delete (globalThis as any).__bgMocks
  delete (globalThis as any).__bgIdentity
  delete (globalThis as any).__bgComputer
})

function resetMocks() {
  bgMod.stopHeadlessKeepalive()
  mocks.appState = 'background'
  mocks.foregroundOnline = false
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'periodic' }
  mocks.savedCursor = null
  mocks.savedCursors = []
  mocks.delivered = []
  mocks.statusTexts = []
  mocks.liveUpdates = []
  mocks.liveClears = 0
  mocks.deliverImpl = undefined
  mocks.statusTextImpl = undefined
  mocks.readPrefsImpl = undefined
  mocks.liveUpdateImpl = undefined
}

async function flushAsync(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

test('push wakeup delivers host-authenticated E2E notices and drops forged envelopes', async () => {
  resetMocks()
  const valid = sealPushEnvelope(
    hostKeys.privateKey,
    hostKeys.publicKey,
    phoneKeys.publicKey,
    {
      boot: 'boot-9',
      hostName: 'Studio Mac',
      notice: { seq: 12, kind: 'approval', botId: 'b1', name: 'Chief', text: 'run test', time: Date.now() },
    },
  )
  await bgMod.runBackgroundTask({ kind: 'push', rawPayload: JSON.stringify(valid) })
  assert.equal(mocks.delivered.length, 1)
  assert.equal(mocks.delivered[0].notice.seq, 12)
  assert.equal(mocks.delivered[0].options.boot, 'boot-9')

  // Forged envelope signed with rogue host key claiming the paired hostDeviceId must be dropped.
  const rogue = sealPushEnvelope(
    rogueKeys.privateKey,
    rogueKeys.publicKey,
    phoneKeys.publicKey,
    {
      boot: 'boot-9',
      hostName: 'Fake',
      notice: { seq: 13, kind: 'approval', botId: 'b1', name: 'Evil', text: 'bad', time: Date.now() },
    },
  )
  const forged = { ...rogue, h: hostDeviceId }
  await bgMod.runBackgroundTask({ kind: 'push', rawPayload: JSON.stringify(forged) })
  assert.equal(mocks.delivered.length, 1)
})

test('periodic sync delivers retained notices after host restart and skips when foreground link is active', async () => {
  resetMocks()
  mocks.savedCursor = { boot: 'boot-old', seq: 5 }
  let opened = 0
  mocks.openImpl = async () => {
    opened += 1
    return { onClose: () => () => {}, onEvent: () => () => {}, close: async () => {} }
  }
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-new', seq: 2 }
    if (endpoint === 'notices') {
      return {
        boot: 'boot-new',
        seq: 2,
        reset: true,
        notices: [
          { seq: 1, kind: 'message', botId: 'b1', name: 'Chief', text: 'Back online' },
          { seq: 2, kind: 'approval', botId: 'b1', name: 'Chief', text: 'Approve deploy' },
        ],
      }
    }
    return {}
  }

  await bgMod.runBackgroundTask({ kind: 'sync' })
  assert.equal(opened, 1)
  assert.equal(mocks.delivered.length, 2)
  assert.equal(mocks.delivered[1].options.boot, 'boot-new')
  assert.equal(mocks.savedCursor?.boot, 'boot-new')
  assert.equal(mocks.savedCursor?.seq, 2)

  // When UI is in foreground or foreground link is online, periodic sync must not open a second socket.
  mocks.foregroundOnline = true
  await bgMod.runBackgroundTask({ kind: 'sync' })
  assert.equal(opened, 1)

  mocks.foregroundOnline = false
  mocks.appState = 'active'
  await bgMod.runBackgroundTask({ kind: 'sync' })
  assert.equal(opened, 1)
})

test('keepalive handles early socket close and stopHeadlessKeepalive during handshake without hanging', async () => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }

  let closeHandler: (() => void) | undefined
  let closeCalls = 0
  mocks.openImpl = async () => ({
    onClose(fn: () => void) { closeHandler = fn; return () => { closeHandler = undefined } },
    onEvent() { return () => {} },
    async close() { closeCalls += 1 },
  })
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') {
      // Socket closes BEFORE hello returns and BEFORE await closed is reached!
      closeHandler?.()
      bgMod.stopHeadlessKeepalive()
      return { api: 1, boot: 'boot-1', seq: 1 }
    }
    return { boot: 'boot-1', seq: 1, reset: false, notices: [] }
  }

  await bgMod.runBackgroundTask({ kind: 'keepalive' })
  assert.ok(closeCalls >= 1)
})

test('keepalive delivers entire fetched catch-up batch and reconnects when socket closes mid-batch', async (t) => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let openCount = 0
  let closeHandler: (() => void) | undefined
  mocks.openImpl = async () => {
    openCount += 1
    return {
      onClose(fn: () => void) { closeHandler = fn; return () => { closeHandler = undefined } },
      onEvent() { return () => {} },
      async close() {},
    }
  }
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 3 }
    if (endpoint === 'notices') {
      if (openCount === 1) {
        return {
          boot: 'boot-1',
          seq: 3,
          reset: false,
          notices: [
            { seq: 2, kind: 'approval', botId: 'b1', name: 'Chief', text: 'First missed' },
            { seq: 3, kind: 'message', botId: 'b1', name: 'Chief', text: 'Second missed' },
          ],
        }
      }
      // Second attempt proves keepalive reconnected rather than exiting.
      bgMod.stopHeadlessKeepalive()
      return { boot: 'boot-1', seq: 3, reset: false, notices: [] }
    }
    return {}
  }
  mocks.deliverImpl = async (notice, options) => {
    // Drop the WebSocket mid-batch while notice 2 is being delivered (without aborting keepalive).
    if (notice.seq === 2) closeHandler?.()
    await Promise.resolve()
    mocks.delivered.push({ notice, options })
    return true
  }

  const runPromise = bgMod.runBackgroundTask({ kind: 'keepalive' })
  await flushAsync()
  assert.equal(openCount, 1)
  t.mock.timers.tick(5_000)
  await runPromise
  assert.deepEqual(mocks.delivered.map(d => d.notice.seq), [2, 3], 'both catch-up notices must be delivered before cursor advances')
  assert.equal(mocks.savedCursor?.seq, 3)
  assert.equal(openCount, 2, 'keepalive must reconnect after socket close mid-batch')
})

test('keepalive does not advance watermark when explicitly aborted mid-batch', async () => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }

  mocks.openImpl = async () => ({
    onClose() { return () => {} },
    onEvent() { return () => {} },
    async close() {},
  })
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 3 }
    if (endpoint === 'notices') {
      return {
        boot: 'boot-1',
        seq: 3,
        reset: false,
        notices: [
          { seq: 2, kind: 'approval', botId: 'b1', name: 'Chief', text: 'First' },
          { seq: 3, kind: 'message', botId: 'b1', name: 'Chief', text: 'Second' },
        ],
      }
    }
    return {}
  }
  mocks.deliverImpl = async (notice, options) => {
    mocks.delivered.push({ notice, options })
    if (notice.seq === 2) bgMod.stopHeadlessKeepalive()
    return true
  }

  await bgMod.runBackgroundTask({ kind: 'keepalive' })
  assert.deepEqual(mocks.delivered.map(d => d.notice.seq), [2])
  assert.equal(mocks.savedCursors.length, 0, 'aborted partial batch must never save final answer watermark')
  assert.equal(mocks.savedCursor?.seq, 1)
})

test('keepalive retries after transient socket closure during Connected status update instead of exiting', async (t) => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let openCount = 0
  let closeHandler: (() => void) | undefined
  mocks.openImpl = async () => {
    openCount += 1
    return {
      onClose(fn: () => void) { closeHandler = fn; return () => { closeHandler = undefined } },
      onEvent() { return () => {} },
      async close() {},
    }
  }
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 1 }
    if (endpoint === 'notices') {
      bgMod.stopHeadlessKeepalive()
      return { boot: 'boot-1', seq: 1, reset: false, notices: [] }
    }
    return {}
  }
  mocks.statusTextImpl = async (text) => {
    // Simulate transport drop while updating the Connected foreground-service subtitle on attempt 1.
    if (openCount === 1 && text.startsWith('Connected')) {
      closeHandler?.()
    }
  }

  const runPromise = bgMod.runBackgroundTask({ kind: 'keepalive' })
  await flushAsync()
  assert.equal(openCount, 1)
  t.mock.timers.tick(5_000)
  await runPromise
  assert.equal(openCount, 2, 'socket closure during subtitle update must retry instead of exiting keepalive')
  assert.ok(mocks.statusTexts.includes('Reconnecting…'))
})

test('keepalive does not drain buffered live notices past a failed notices catch-up RPC', async (t) => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let openCount = 0
  let eventHandler: ((ev: { event: string; data: unknown }) => void) | undefined
  mocks.openImpl = async () => {
    openCount += 1
    return {
      onClose() { return () => {} },
      onEvent(fn: (ev: { event: string; data: unknown }) => void) { eventHandler = fn; return () => { eventHandler = undefined } },
      async close() {},
    }
  }
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 3 }
    if (endpoint === 'notices') {
      if (openCount === 1) {
        eventHandler?.({ event: 'notice', data: { seq: 4, kind: 'message', botId: 'b1', name: 'Chief', text: 'Live 4' } })
        throw new Error('notices RPC timed out')
      }
      return {
        boot: 'boot-1',
        seq: 4,
        reset: false,
        notices: [
          { seq: 2, kind: 'message', botId: 'b1', name: 'Chief', text: 'Missed 2' },
          { seq: 3, kind: 'message', botId: 'b1', name: 'Chief', text: 'Missed 3' },
          { seq: 4, kind: 'message', botId: 'b1', name: 'Chief', text: 'Live 4' },
        ],
      }
    }
    return {}
  }
  mocks.deliverImpl = async (notice, options) => {
    mocks.delivered.push({ notice, options })
    if (notice.seq === 4) {
      // Stop right after catch-up finishes and saveNoticeCursor runs.
      setImmediate(() => bgMod.stopHeadlessKeepalive())
    }
    return true
  }

  const runPromise = bgMod.runBackgroundTask({ kind: 'keepalive' })
  await flushAsync()
  assert.equal(openCount, 1)
  t.mock.timers.tick(5_000)
  await runPromise
  assert.equal(openCount, 2)
  assert.deepEqual(mocks.delivered.map(d => d.notice.seq), [2, 3, 4])
  assert.equal(mocks.savedCursor?.seq, 4)
})

test('periodic sync yields and closes its socket when stopBackgroundSync runs or foreground resumes mid-flight', async () => {
  resetMocks()
  let opened = 0
  let closed = 0
  let resolveOpen!: () => void
  let openEntered!: () => void
  const openEnteredPromise = new Promise<void>(resolve => { openEntered = resolve })
  mocks.openImpl = async () => {
    opened += 1
    openEntered()
    await new Promise<void>(resolve => { resolveOpen = resolve })
    return {
      onClose: () => () => {},
      onEvent: () => () => {},
      close: async () => { closed += 1 },
    }
  }
  let helloCalls = 0
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') helloCalls += 1
    return { api: 1, boot: 'b1', seq: 1 }
  }

  const syncPromise = bgMod.runBackgroundTask({ kind: 'sync' })
  await openEnteredPromise
  assert.equal(opened, 1)

  // User brings app back to foreground while sync's openLink is still in flight.
  mocks.appState = 'active'
  bgMod.stopBackgroundSync()
  resolveOpen()
  await syncPromise

  assert.equal(closed, 1, 'aborted sync must immediately close its socket without running RPCs')
  assert.equal(helloCalls, 0)
})

test('periodic sync keeps socket open until catch-up batch finishes delivering and drains live notices emitted mid-batch', async () => {
  resetMocks()
  mocks.savedCursor = { boot: 'boot-1', seq: 40 }
  const order: string[] = []
  let eventHandler: ((ev: { event: string; data: unknown }) => void) | undefined
  mocks.openImpl = async () => ({
    onClose: () => () => {},
    onEvent(fn: (ev: { event: string; data: unknown }) => void) {
      eventHandler = fn
      return () => { eventHandler = undefined }
    },
    close: async () => { order.push('close') },
  })
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 42 }
    if (endpoint === 'notices') {
      // Duplicate live notice already covered by the snapshot must not be delivered twice.
      eventHandler?.({ event: 'notice', data: { seq: 42, kind: 'message', botId: 'b1', name: 'Chief', text: 'Second' } })
      return {
        boot: 'boot-1',
        seq: 42,
        reset: false,
        notices: [
          { seq: 41, kind: 'message', botId: 'b1', name: 'Chief', text: 'First' },
          { seq: 42, kind: 'message', botId: 'b1', name: 'Chief', text: 'Second' },
        ],
      }
    }
    return {}
  }
  mocks.deliverImpl = async (notice) => {
    order.push(`deliver:${notice.seq}`)
    if (notice.seq === 41) {
      // Host emits a new live notice while the sync tunnel is open and posting the fetched batch.
      eventHandler?.({ event: 'notice', data: { seq: 43, kind: 'approval', botId: 'b1', name: 'Chief', text: 'Approve live' } })
    }
    return true
  }

  await bgMod.runBackgroundTask({ kind: 'sync' })
  assert.deepEqual(order, ['deliver:41', 'deliver:42', 'deliver:43', 'close'])
  assert.equal(mocks.savedCursor?.seq, 42)
})

test('keepalive debounces live/revision events, polls state, updates Live Activity, and clears on background stop', async (t) => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant', notifyLiveActivity: 'on' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  t.mock.timers.enable({ apis: ['setTimeout'] })

  let eventHandler: ((ev: { event: string; data: unknown }) => void) | undefined
  let stateCalls = 0
  mocks.openImpl = async () => ({
    onClose() { return () => {} },
    onEvent(fn: (ev: { event: string; data: unknown }) => void) {
      eventHandler = fn
      return () => { eventHandler = undefined }
    },
    async close() {},
  })
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 1 }
    if (endpoint === 'notices') return { boot: 'boot-1', seq: 1, reset: false, notices: [] }
    if (endpoint === 'state') {
      stateCalls += 1
      if (stateCalls === 1) {
        return {
          revision: 2,
          liveKey: 'k1',
          bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
          work: { bots: { b1: { tool: 'web_search', target: 'docs' } }, turns: { s1: 1_700_000_000_000 } },
        }
      }
      return {
        revision: 3,
        liveKey: 'k2',
        bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
        inbox: {
          count: 1,
          counts: { decide: 1, fix: 0, suggest: 0 },
          items: [{ id: 'approval:a1', kind: 'approval', group: 'decide', ref: 'a1', at: 1_700_000_005_000, botId: 'b1', tool: 'bash', text: 'npm test' }],
        },
        work: { bots: {}, approvals: [{ id: 'a1', sessionId: 's1', botId: 'b1', tool: 'bash', reason: 'npm test', answerable: true }] },
      }
    }
    return {}
  }

  const runPromise = bgMod.runBackgroundTask({ kind: 'keepalive' })
  // Wait for initial state hydration
  await flushAsync()
  assert.equal(stateCalls, 1)
  assert.equal(mocks.liveUpdates.length, 1)
  assert.equal(mocks.liveUpdates[0].kind, 'running')
  assert.equal(mocks.liveUpdates[0].title, 'Chief')

  // Burst of live + revision events coalesces into a single debounced state poll
  eventHandler?.({ event: 'live', data: {} })
  eventHandler?.({ event: 'revision', data: { revision: 3 } })
  t.mock.timers.tick(800)
  await flushAsync()
  assert.equal(stateCalls, 2)
  assert.equal(mocks.liveUpdates.length, 2)
  assert.equal(mocks.liveUpdates[1].kind, 'waiting')
  assert.equal(mocks.liveUpdates[1].deepLink, `dsbot://open?kind=bot&id=b1&host=${hostDeviceId}`)

  bgMod.stopHeadlessKeepalive()
  await runPromise
  assert.equal(mocks.liveClears, 1, 'keepalive stopping in background should clear Live Activity')
})

test('keepalive serializes overlapping settle timer and state poll Live Activity pushes in strict order', async (t) => {
  resetMocks()
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant', notifyLiveActivity: 'on' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 })

  let eventHandler: ((ev: { event: string; data: unknown }) => void) | undefined
  let stateCalls = 0
  let inFlight = 0
  let maxConcurrent = 0
  const events: string[] = []
  let releaseDonePush: (() => void) | undefined
  let doneEntered!: () => void
  const doneEnteredPromise = new Promise<void>(resolve => { doneEntered = resolve })

  mocks.openImpl = async () => ({
    onClose() { return () => {} },
    onEvent(fn: (ev: { event: string; data: unknown }) => void) {
      eventHandler = fn
      return () => { eventHandler = undefined }
    },
    async close() {},
  })
  mocks.callBotImpl = async (_client, endpoint) => {
    if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 1 }
    if (endpoint === 'notices') return { boot: 'boot-1', seq: 1, reset: false, notices: [] }
    if (endpoint === 'state') {
      stateCalls += 1
      if (stateCalls === 1) {
        return {
          revision: 2,
          liveKey: 'k1',
          bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
          work: { bots: { b1: { tool: 'read_file' } }, turns: { s1: Date.now() } },
        }
      }
      if (stateCalls === 2) {
        return {
          revision: 3,
          liveKey: 'k2',
          bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
          work: { bots: {} },
        }
      }
      return {
        revision: 4,
        liveKey: 'k3',
        bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
        work: { bots: { b1: { tool: 'web_search', target: 'next' } }, turns: { s1: Date.now() } },
      }
    }
    return {}
  }
  mocks.liveUpdateImpl = async (payload) => {
    inFlight += 1
    maxConcurrent = Math.max(maxConcurrent, inFlight)
    const tag = payload.active ? payload.kind : 'idle'
    events.push(`enter:${tag}`)
    if (tag === 'done') {
      doneEntered()
      await new Promise<void>(resolve => { releaseDonePush = resolve })
    }
    events.push(`exit:${tag}`)
    inFlight -= 1
    return true
  }

  const runPromise = bgMod.runBackgroundTask({ kind: 'keepalive' })
  // 1) Initial running state
  await flushAsync()
  assert.equal(stateCalls, 1)

  // 2) Transition to idle -> enters 'done' settle push and pauses inside updateNativeLiveActivity
  t.mock.timers.tick(2_000)
  eventHandler?.({ event: 'live', data: {} })
  t.mock.timers.tick(800)
  await doneEnteredPromise

  // 3) While 'done' push is still in flight, both the settle timer fires AND a new 'running' state arrives
  eventHandler?.({ event: 'revision', data: { revision: 4 } })
  t.mock.timers.tick(20_000)
  await flushAsync()
  assert.equal(maxConcurrent, 1, 'overlapping Live Activity pushes must stay strictly serialized')
  assert.equal(events.includes('enter:running'), true)
  // Second running push must NOT have entered updateNativeLiveActivity yet while done push is blocked
  assert.deepEqual(events, ['enter:running', 'exit:running', 'enter:done'])

  // 4) Release blocked 'done' push -> queued updates drain sequentially and settle on latest 'running' state
  releaseDonePush?.()
  await flushAsync()
  assert.equal(maxConcurrent, 1)
  assert.equal(events[events.length - 1], 'exit:running')
  assert.equal(mocks.liveUpdates[mocks.liveUpdates.length - 1].kind, 'running')

  bgMod.stopHeadlessKeepalive()
  await runPromise
  assert.equal(mocks.liveClears, 1)
})

test('keepalive exits immediately on ANDROID_RELAY_TLS_REQUIRED and terminal account auth errors without looping to Reconnecting', async () => {
  // 1. Custom relay without a local cloud session stops immediately on terminal auth errors.
  for (const authCode of ['ANDROID_RELAY_TLS_REQUIRED', 'ACCOUNT_AUTH_REQUIRED', 'ACCOUNT_AUTH_EXPIRED', 'ACCOUNT_AUTH_INVALID'] as const) {
    resetMocks()
    mocks.cloudSession = null
    mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
    mocks.savedCursor = { boot: 'boot-1', seq: 1 }

    let openCount = 0
    mocks.openImpl = async () => {
      openCount += 1
      throw Object.assign(new Error(`Stop keepalive: ${authCode}`), { code: authCode })
    }

    await bgMod.runBackgroundTask({ kind: 'keepalive' })
    assert.equal(openCount, 1, `keepalive must not retry ${authCode} when signed out`)
    assert.ok(!mocks.statusTexts.includes('Reconnecting…'), `keepalive must not cycle notification to Reconnecting… on ${authCode}`)
  }

  // 2. Signed-in custom relay user keeps retrying when transient token refresh failure (e.g. HTTP 503)
  //    preserves the local cloud session and the relay returns ACCOUNT_AUTH_REQUIRED.
  resetMocks()
  mocks.cloudSession = { issuer: 'https://auth.dsbot.app', refreshToken: 'still-valid-refresh' }
  mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
  mocks.savedCursor = { boot: 'boot-1', seq: 1 }
  let customAttempts = 0
  const origSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => (
    origSetTimeout(fn, ms === 5_000 ? 5 : ms, ...rest)
  )) as typeof setTimeout
  try {
    mocks.openImpl = async () => {
      customAttempts += 1
      if (customAttempts === 1) {
        throw Object.assign(new Error('Relay requires sign-in'), { code: 'ACCOUNT_AUTH_REQUIRED' })
      }
      return {
        onClose: () => () => {},
        onEvent: () => () => {},
        close: async () => {},
      }
    }
    mocks.callBotImpl = async (_client, endpoint) => {
      if (endpoint === 'hello') return { api: 1, boot: 'boot-1', seq: 1 }
      bgMod.stopHeadlessKeepalive()
      return { boot: 'boot-1', seq: 1, notices: [] }
    }
    await bgMod.runBackgroundTask({ kind: 'keepalive' })
    assert.equal(customAttempts, 2, 'signed-in custom relay must retry ACCOUNT_AUTH_REQUIRED after transient refresh error')
    assert.ok(mocks.statusTexts.includes('Reconnecting…'))
  } finally {
    globalThis.setTimeout = origSetTimeout
    mocks.cloudSession = null
  }

  // 3. Official DSH Remote stops immediately on terminal auth errors even if an unrelated cloudSession exists.
  const prevComputer = (globalThis as any).__bgComputer
  ;(globalThis as any).__bgComputer = {
    protocol: 'dsh-remote',
    server: 'https://dsh.r2049.cn',
    hostDeviceId: dshDeviceIdFor(hostKeys.publicKey),
    hostKey: hostKeys.publicKey,
    name: 'DSH Mac',
  }
  try {
    for (const authCode of ['ACCOUNT_AUTH_REQUIRED', 'ACCOUNT_AUTH_EXPIRED', 'ACCOUNT_AUTH_INVALID', 'DEVICE_REVOKED'] as const) {
      resetMocks()
      mocks.cloudSession = { issuer: 'https://auth.dsbot.app', refreshToken: 'unrelated-cloud-session' }
      mocks.prefs = { notifyEnabled: 'on', notifyBgMode: 'instant' }
      mocks.savedCursor = { boot: 'boot-1', seq: 1 }
      let dshOpenCount = 0
      mocks.openImpl = async () => {
        dshOpenCount += 1
        throw Object.assign(new Error(`Stop DSH keepalive: ${authCode}`), { code: authCode })
      }
      await bgMod.runBackgroundTask({ kind: 'keepalive' })
      assert.equal(dshOpenCount, 1, `DSH keepalive must stop immediately on ${authCode}`)
      assert.ok(!mocks.statusTexts.includes('Reconnecting…'))
    }
  } finally {
    mocks.cloudSession = null
    ;(globalThis as any).__bgComputer = prevComputer
  }
})

test('background push wakeup and periodic sync support official DSH Remote HTTPS computers and rotated phone identities', async () => {
  resetMocks()
  const prevComputer = (globalThis as any).__bgComputer
  const dshHostId = dshDeviceIdFor(hostKeys.publicKey)
  const rotatedKeys = generateKeyPair()
  const rotatedIdentity = { deviceId: dshDeviceIdFor(rotatedKeys.publicKey), ...rotatedKeys }
  ;(globalThis as any).__bgComputer = {
    protocol: 'dsh-remote',
    server: 'https://dsh.r2049.cn',
    hostDeviceId: dshHostId,
    hostKey: hostKeys.publicKey,
    name: 'DSH Mac',
  }
  mocks.resolveDshIdentityImpl = async () => rotatedIdentity
  try {
    // 1. UnifiedPush sealed with host X25519 key to rotated phone identity decrypts and routes under UUIDv8 hostDeviceId.
    const envelope = sealPushEnvelope(hostKeys.privateKey, hostKeys.publicKey, rotatedIdentity.publicKey, {
      hostName: 'DSH Mac',
      boot: 'boot-dsh',
      notice: { seq: 5, kind: 'done', botId: 'm1', name: 'Chief', text: 'DSH wakeup ok', time: Date.now() },
    })
    await bgMod.runBackgroundTask({ kind: 'push', rawPayload: JSON.stringify(envelope) })
    assert.equal(mocks.delivered.length, 1)
    assert.equal(mocks.delivered[0].options.hostId, dshHostId)
    assert.equal(mocks.delivered[0].notice.text, 'DSH wakeup ok')

    // 2. Periodic sync dials DSH Remote HTTPS computer instead of skipping it.
    let synced = false
    mocks.openImpl = async () => {
      synced = true
      return { onClose: () => () => {}, onEvent: () => () => {}, close: async () => {} }
    }
    mocks.callBotImpl = async (_client, endpoint) => (
      endpoint === 'hello' ? { api: 1, boot: 'boot-dsh', seq: 5 } : { boot: 'boot-dsh', seq: 5, notices: [] }
    )
    await bgMod.runBackgroundTask({ kind: 'sync' })
    assert.equal(synced, true)

    // 3. When the same host keypair is saved under BOTH an earlier direct/custom-relay entry
    //    and a DSH Remote entry with a rotated phone identity, UnifiedPush falls through the
    //    earlier non-DSH entry and decrypts + routes cleanly to the DSH Remote hostDeviceId.
    mocks.delivered = []
    ;(globalThis as any).__bgActiveId = prevComputer.hostDeviceId
    ;(globalThis as any).__bgComputers = [
      {
        protocol: 'custom-relay',
        server: 'wss://custom.example.test/v1/link',
        hostDeviceId: prevComputer.hostDeviceId,
        hostKey: hostKeys.publicKey,
        name: 'Custom Mac',
      },
      (globalThis as any).__bgComputer,
    ]
    await bgMod.runBackgroundTask({ kind: 'push', rawPayload: JSON.stringify(envelope) })
    assert.equal(mocks.delivered.length, 1)
    assert.equal(mocks.delivered[0].options.hostId, dshHostId)
    assert.equal(mocks.delivered[0].notice.text, 'DSH wakeup ok')
  } finally {
    delete (globalThis as any).__bgComputers
    delete (globalThis as any).__bgActiveId
    delete mocks.resolveDshIdentityImpl
    ;(globalThis as any).__bgComputer = prevComputer
  }
})
