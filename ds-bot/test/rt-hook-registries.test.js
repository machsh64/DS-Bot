import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createRuntime } from '../index.js'
import { install as installApprovals } from '../src/host/approvals.js'
import { install as installBrowserPlugins } from '../src/host/browser-plugins.js'
import { install as installBtw } from '../src/host/btw.js'
import { install as installCapabilities } from '../src/host/capabilities.js'
import { install as installComputer } from '../src/host/computer/index.js'
import { install as installConnectors } from '../src/host/connectors/index.js'
import { install as installLearning } from '../src/host/learning.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { install as installSecrets } from '../src/host/secrets.js'
import { install as installSide } from '../src/host/side.js'
import { install as installStore } from '../src/host/store.js'
import { fakeContext } from './fake-ctx.js'

const tempDirs = []
after(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})

const makeTempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const seedTeamState = (extra = {}) => ({
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', name: 'Chief', role: 'Lead', sessionId: 'chief', createdAt: 1 },
    ...extra.bots,
  },
  rooms: extra.rooms ?? {},
  ...extra,
})

test('rt.secretsChanged notifies connectors, capabilities, and local-agents regardless of install order', async () => {
  const orders = [
    ['connectors', 'capabilities', 'local-agents'],
    ['capabilities', 'local-agents', 'connectors'],
    ['local-agents', 'connectors', 'capabilities'],
  ]

  for (const order of orders) {
    const home = makeTempDir('ds-bot-secrets-order-')
    const ctx = fakeContext()
    const state = seedTeamState()
    const rt = {
      ctx,
      config: { home, diagnosticsFile: false, github: false },
      dshHome: home,
      home,
      statePath: join(home, 'state.json'),
      state,
      teamTools: [],
      readOnly: () => undefined,
      hasLoaded: () => true,
      load: async () => {},
      save: async () => {},
      botOf: id => state.bots[id],
      roomOf: id => state.rooms[id],
      isMain: id => state.mainBotIds.includes(id),
      chatOf: id => state.bots[id]?.sessionId ?? id,
      selfOf: id => id,
      isBotSession: id => Object.hasOwn(state.bots, id),
      groupSessionsOf: () => [],
      onAdopted: () => () => {},
      onSaved: () => () => {},
      warn() {},
    }

    installSecrets(rt)
    const ownerSecretsChanged = rt.secretsChanged
    assert.equal(typeof ownerSecretsChanged, 'function')
    assert.equal(typeof rt.onSecretsChanged, 'function')

    const observed = []
    const origOnSecretsChanged = rt.onSecretsChanged
    let currentModule = ''
    rt.onSecretsChanged = (listener) => {
      const tag = currentModule
      return origOnSecretsChanged(() => {
        observed.push(tag)
        return listener()
      })
    }

    const installers = {
      connectors: () => installConnectors(rt),
      capabilities: () => installCapabilities(rt),
      'local-agents': () => installLocalAgents(rt),
    }
    for (const name of order) {
      currentModule = name
      installers[name]()
    }
    // None of the subscribers should overwrite rt.secretsChanged.
    assert.equal(rt.secretsChanged, ownerSecretsChanged, `order ${order.join(' -> ')} must not overwrite rt.secretsChanged`)

    observed.length = 0
    rt.secretsChanged()
    assert.deepEqual(
      [...observed].sort(),
      ['capabilities', 'connectors', 'local-agents'],
      `all three subscribers must be notified for install order ${order.join(' -> ')}`,
    )

    // Verify idempotent disposer behavior directly.
    let directCalls = 0
    const off = origOnSecretsChanged(() => { directCalls += 1 })
    rt.secretsChanged()
    assert.equal(directCalls, 1)
    off()
    off()
    rt.secretsChanged()
    assert.equal(directCalls, 1)

    await ctx.dispose()
    observed.length = 0
    rt.secretsChanged()
    assert.deepEqual(observed, [], 'disposing ctx must clean up all secretsChanged listeners')
  }
})

test('learning.js cleans up learned entries on both rt.capabilityDelete and rt.capabilityEndpoint without wrapping either', async (t) => {
  const home = makeTempDir('ds-bot-cap-delete-hooks-')
  const state = seedTeamState({
    capabilities: {
      items: {
        'skill-direct': { name: 'skill-direct', kind: 'skill', description: 'd1', content: 'c1', createdBy: 'chief', createdAt: 1, updatedAt: 1 },
        'skill-endpoint': { name: 'skill-endpoint', kind: 'skill', description: 'd2', content: 'c2', createdBy: 'chief', createdAt: 1, updatedAt: 1 },
      },
    },
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  mkdirSync(join(home, 'learning'), { recursive: true })
  const learningPath = join(home, 'learning', 'state.json')
  writeFileSync(learningPath, JSON.stringify({
    version: 1,
    cursors: {},
    pending: {},
    proposals: {},
    settled: {},
    learned: { chief: ['skill-direct', 'skill-endpoint', 'skill-keep'] },
  }))

  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = {
    ctx,
    config: { home, diagnosticsFile: false, github: false },
    dshHome: home,
    home,
    statePath: join(home, 'state.json'),
    teamTools: [],
    onBotDelete: () => () => {},
    warn() {},
  }
  installStore(rt)
  installSecrets(rt)
  installCapabilities(rt)

  const capDeleteRef = rt.capabilityDelete
  const capEndpointRef = rt.capabilityEndpoint
  assert.equal(typeof rt.onCapabilityDelete, 'function')

  installLearning(rt)
  assert.equal(rt.capabilityDelete, capDeleteRef, 'learning.js must not overwrite rt.capabilityDelete')
  assert.equal(rt.capabilityEndpoint, capEndpointRef, 'learning.js must not overwrite rt.capabilityEndpoint')

  await rt.load()

  const hookEvents = []
  const offHook = rt.onCapabilityDelete((name) => { hookEvents.push(name) })

  await rt.capabilityDelete('skill-direct', { ui: true })
  let savedLearning = JSON.parse(readFileSync(learningPath, 'utf8'))
  assert.deepEqual(savedLearning.learned.chief, ['skill-endpoint', 'skill-keep'])
  assert.deepEqual(hookEvents, ['skill-direct'])

  await rt.capabilityEndpoint('capability-delete', { name: 'skill-endpoint' })
  savedLearning = JSON.parse(readFileSync(learningPath, 'utf8'))
  assert.deepEqual(savedLearning.learned.chief, ['skill-keep'])
  assert.deepEqual(hookEvents, ['skill-direct', 'skill-endpoint'])

  offHook()
  offHook()
})

test('btw.js and side.js recover from transient read errors on rt.load and hydrate on early rt.load calls', async (t) => {
  const home = makeTempDir('ds-bot-load-hooks-')
  const state = seedTeamState()
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))

  const btwFile = join(home, 'btw', 'chief', 'chief.json')
  const sideFile = join(home, 'side', 'chief.json')
  mkdirSync(join(home, 'btw', 'chief'), { recursive: true })
  mkdirSync(join(home, 'side'), { recursive: true })
  writeFileSync(btwFile, JSON.stringify([{ id: 'card-1', status: 'done', question: 'q', answer: 'a' }]))
  writeFileSync(sideFile, JSON.stringify([{ id: 'chat-1', createdAt: 1, entries: [{ id: 'e1', status: 'done', text: 'hi' }] }]))

  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = {
    ctx,
    config: { home, diagnosticsFile: false, github: false },
    dshHome: home,
    home,
    statePath: join(home, 'state.json'),
    teamTools: [],
    onBotDelete: () => () => {},
    warn() {},
  }
  installStore(rt)
  const storeLoadRef = rt.load
  const storeRefreshRef = rt.refresh

  installBtw(rt)
  installSide(rt)
  t.after(async () => {
    await rt.btwDispose()
    await rt.sideDispose()
  })

  assert.equal(rt.load, storeLoadRef, 'btw.js and side.js must not overwrite rt.load')
  assert.equal(rt.refresh, storeRefreshRef, 'btw.js and side.js must not overwrite rt.refresh')

  // Inject a transient error during btw.js hydration on the first rt.load(), then another
  // during side.js hydration on the second rt.load(), and verify the third rt.load() recovers.
  const origChatOf = rt.chatOf
  let failBtwOnce = true
  rt.chatOf = (botId) => {
    if (failBtwOnce) {
      failBtwOnce = false
      throw Object.assign(new Error('transient btw hydration failure'), { code: 'EIO' })
    }
    return origChatOf(botId)
  }

  let failSideOnce = true
  const origReadOnly = rt.readOnly
  rt.readOnly = () => {
    if (!failBtwOnce && failSideOnce) {
      failSideOnce = false
      throw Object.assign(new Error('transient side hydration failure'), { code: 'EIO' })
    }
    return origReadOnly()
  }

  await assert.rejects(() => rt.load(), { code: 'EIO' })
  await assert.rejects(() => rt.load(), { code: 'EIO' })

  // Retry succeeds and hydrates both btwView() and sideView() without poisoned promises.
  await rt.load()
  assert.equal(rt.btwView().chief?.length, 1)
  assert.equal(rt.btwView().chief[0].id, 'card-1')
  assert.equal(rt.sideView().chief?.length, 1)
  assert.equal(rt.sideView().chief[0].id, 'chat-1')

  // Early rt.load() called BEFORE btw.js / side.js install still triggers hydration.
  const earlyHome = makeTempDir('ds-bot-early-load-')
  writeFileSync(join(earlyHome, 'state.json'), JSON.stringify(state))
  mkdirSync(join(earlyHome, 'btw', 'chief'), { recursive: true })
  mkdirSync(join(earlyHome, 'side'), { recursive: true })
  writeFileSync(join(earlyHome, 'btw', 'chief', 'chief.json'), JSON.stringify([{ id: 'early-card', status: 'done', question: 'q', answer: 'a' }]))
  writeFileSync(join(earlyHome, 'side', 'chief.json'), JSON.stringify([{ id: 'early-chat', createdAt: 1, entries: [{ id: 'e1', status: 'done', text: 'hi' }] }]))

  const earlyCtx = fakeContext()
  t.after(() => earlyCtx.dispose())
  const earlyRt = {
    ctx: earlyCtx,
    config: { home: earlyHome, diagnosticsFile: false, github: false },
    dshHome: earlyHome,
    home: earlyHome,
    statePath: join(earlyHome, 'state.json'),
    teamTools: [],
    onBotDelete: () => () => {},
    warn() {},
  }
  installStore(earlyRt)
  // Simulate an early module (like memory.js) invoking rt.load() before btw/side install.
  await earlyRt.load()
  installBtw(earlyRt)
  installSide(earlyRt)
  t.after(async () => {
    await earlyRt.btwDispose()
    await earlyRt.sideDispose()
  })

  // Wait briefly for the background early-load hook kickoff to settle, without calling rt.load() again.
  const deadline = Date.now() + 2000
  while (Date.now() < deadline && (!earlyRt.btwView().chief?.length || !earlyRt.sideView().chief?.length)) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(earlyRt.btwView().chief?.[0]?.id, 'early-card', 'early rt.load() must hydrate btw.js')
  assert.equal(earlyRt.sideView().chief?.[0]?.id, 'early-chat', 'early rt.load() must hydrate side.js')
})

test('computer/index.js participates in rt.waitsForApproval and rt.cancelApprovals via registerApprovalSource', async (t) => {
  const home = makeTempDir('ds-bot-approval-source-')
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const state = seedTeamState()
  const rt = {
    ctx,
    config: { home, diagnosticsFile: false, github: false },
    dshHome: home,
    home,
    statePath: join(home, 'state.json'),
    state,
    teamTools: [],
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    botOf: id => state.bots[id],
    roomOf: () => undefined,
    isMain: id => id === 'chief',
    chatOf: id => id,
    selfOf: id => id,
    isBotSession: id => id === 'chief',
    onSaved: () => () => {},
    onBotDelete: () => () => {},
    onSessionReleased: () => () => {},
    closeComputerWaiters: () => {},
    warn() {},
  }
  installApprovals(rt)
  const waitsRef = rt.waitsForApproval
  const cancelRef = rt.cancelApprovals
  assert.equal(typeof rt.registerApprovalSource, 'function')

  installComputer(rt)
  assert.equal(rt.waitsForApproval, waitsRef, 'computer/index.js must not overwrite rt.waitsForApproval')
  assert.equal(rt.cancelApprovals, cancelRef, 'computer/index.js must not overwrite rt.cancelApprovals')

  // Verify registerApprovalSource integrates with waitsForApproval, cancelApprovals, and idempotent disposer.
  let pendingAsk = { sessionId: 'chief', activityTurn: 3, cancelled: false }
  const offSource = rt.registerApprovalSource({
    waitsForApproval: (sessionId) => pendingAsk !== null && pendingAsk.sessionId === sessionId,
    cancelApprovals: (sessionId, turn) => {
      if (pendingAsk === null || pendingAsk.sessionId !== sessionId) return false
      if (Number.isInteger(turn) && pendingAsk.activityTurn !== turn) return false
      pendingAsk.cancelled = true
      pendingAsk = null
      return true
    },
  })

  assert.equal(rt.waitsForApproval('chief'), true)
  assert.equal(rt.waitsForApproval('other'), false)
  assert.equal(rt.cancelApprovals('chief', 99), false)
  assert.equal(rt.waitsForApproval('chief'), true)
  assert.equal(rt.cancelApprovals('chief', 3), true)
  assert.equal(rt.waitsForApproval('chief'), false)

  // Re-arm and dispose: disposed source must no longer report waiting or cancel.
  pendingAsk = { sessionId: 'chief', activityTurn: 4, cancelled: false }
  assert.equal(rt.waitsForApproval('chief'), true)
  offSource()
  offSource()
  assert.equal(rt.waitsForApproval('chief'), false)
  assert.equal(rt.cancelApprovals('chief', 4), false)
})

test('browser-plugins.js drops browser profile on bot deletion without wrapping rt.deleteBot', async (t) => {
  const home = makeTempDir('ds-bot-browser-delete-')
  const state = seedTeamState({
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Lead', sessionId: 'chief', createdAt: 1 },
      worker: { id: 'worker', name: 'Worker', role: 'Helper', sessionId: 'worker', createdAt: 2 },
    },
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const profileDir = join(home, 'browser-profiles', 'worker')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'cookies.db'), 'dummy')

  const ctx = fakeContext()
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  await rt.load()

  assert.equal(existsSync(profileDir), true)
  await rt.deleteBot('worker')
  assert.equal(existsSync(profileDir), false, 'browser profile dir must be removed after deleteBot completes')

  // Also verify standalone browser-plugins.install does not overwrite rt.deleteBot.
  const standaloneCtx = fakeContext()
  t.after(() => standaloneCtx.dispose())
  const deleteRef = async () => {}
  const hooks = []
  const standaloneRt = {
    ctx: standaloneCtx,
    config: {},
    home,
    state,
    teamTools: [],
    deleteBot: deleteRef,
    onBotDelete: (hook, opts) => {
      hooks.push({ hook, opts })
      return () => {}
    },
    warn() {},
  }
  installBrowserPlugins(standaloneRt)
  assert.equal(standaloneRt.deleteBot, deleteRef, 'browser-plugins.js must not overwrite rt.deleteBot')
  assert.equal(hooks.length, 1)
  assert.equal(hooks[0].opts?.after, true, 'browser-plugins.js must register a post-delete cleanup hook')
})

test('secretsChanged isolates throwing listeners, cancelApprovals respects empty scopedIds, and refresh honors rt.readOnly overrides', async (t) => {
  const home = makeTempDir('ds-bot-review-followups-')
  const state = seedTeamState()
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))

  const warnings = []
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = {
    ctx,
    config: { home, diagnosticsFile: false, github: false },
    dshHome: home,
    home,
    statePath: join(home, 'state.json'),
    teamTools: [],
    onBotDelete: () => () => {},
    warn: (...args) => warnings.push(args),
  }
  installStore(rt)
  installSecrets(rt)
  installApprovals(rt)

  // 1. secretsChanged isolates synchronous errors from one listener so subsequent listeners still run.
  let secondListenerCalled = 0
  const offThrow = rt.onSecretsChanged(() => { throw new Error('boom') })
  const offSecond = rt.onSecretsChanged(() => { secondListenerCalled += 1 })
  rt.secretsChanged()
  assert.equal(secondListenerCalled, 1, 'subsequent secretsChanged listeners must run even if an earlier listener throws')
  assert.ok(warnings.some(args => String(args[0]).includes('secretsChanged listener failed')), 'throwing secretsChanged listener must log a warning')
  offThrow()
  offSecond()

  // 2. cancelApprovals short-circuits on empty scopedIds without invoking approvalSources.
  let sourceCancelCalls = 0
  const offSource = rt.registerApprovalSource({
    waitsForApproval: () => true,
    cancelApprovals: () => {
      sourceCancelCalls += 1
      return true
    },
  })
  assert.equal(rt.cancelApprovals('chief', { approvalIds: new Set() }), false)
  assert.equal(sourceCancelCalls, 0, 'empty scopedIds must not invoke approval sources')
  assert.equal(rt.cancelApprovals('chief', { approvalIds: new Set(['ask-1']) }), true)
  assert.equal(sourceCancelCalls, 1)
  offSource()

  // 3. store.refresh honors rt.readOnly overrides when computing tookOver for onRefresh hooks.
  await rt.load()
  const refreshEvents = []
  const offRefresh = rt.onRefresh((info) => { refreshEvents.push(info) })
  let readOnlyChecks = 0
  const origReadOnly = rt.readOnly
  rt.readOnly = () => {
    readOnlyChecks += 1
    // First call (before refreshCore) reports read-only; subsequent call (after refreshCore) reports writable.
    return readOnlyChecks === 1 ? 'locked by another host' : undefined
  }
  await rt.refresh()
  rt.readOnly = origReadOnly
  offRefresh()
  assert.equal(refreshEvents.length, 1)
  assert.deepEqual(refreshEvents[0], { wasWritable: false, writable: true, tookOver: true })
})

test('computer/index.js cancelApprovals filters real pendingAsks by approvalIds key and turn', async (t) => {
  const home = makeTempDir('ds-bot-computer-scoped-cancel-')
  const state = seedTeamState()
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const live = new Map([['chief', { turn: 1 }]])
  const rt = {
    ctx,
    config: { home, diagnosticsFile: false, github: false },
    dshHome: home,
    home,
    statePath: join(home, 'state.json'),
    live,
    teamTools: [],
    inboxChanged: () => {},
    onBotDelete: () => () => {},
    onSessionReleased: () => () => {},
    closeComputerWaiters: () => {},
    warn() {},
  }
  installStore(rt)
  installApprovals(rt)
  installComputer(rt)
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  await rt.computerEndpoint('set-level', { botId: 'chief', level: 'background' })

  const consent = ctx.listeners.get('user-questions/request').find(fn => fn.name === 'computerConsent')
  assert.equal(typeof consent, 'function', 'computer/index.js must register computerConsent listener')

  // Open two real pendingAsks on different turns for the same session.
  const ask1Promise = consent({
    agent: { id: 'chief', session: { id: 'chief' } },
    questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Notes' } } }],
  }, async () => ({ answers: [] }))
  await new Promise(resolve => setImmediate(resolve))
  const [ask1] = Object.values(rt.computerLive().asks)
  assert.ok(ask1?.id, 'first pendingAsk must expose its id in computerLive().asks')

  live.set('chief', { turn: 2 })
  const ask2Promise = consent({
    agent: { id: 'chief', session: { id: 'chief' } },
    questions: [{ id: 'cua-app-access', intent: { subject: { name: 'Safari' } } }],
  }, async () => ({ answers: [] }))
  await new Promise(resolve => setImmediate(resolve))
  const asks = Object.values(rt.computerLive().asks)
  assert.equal(asks.length, 2)
  const ask2 = asks.find(a => a.id !== ask1.id)
  assert.ok(ask2?.id, 'second pendingAsk must expose a distinct id in computerLive().asks')
  assert.equal(rt.waitsForApproval('chief'), true)

  // Unrelated approvalIds (e.g., DSH approval IDs from groups.js) and empty sets must not cancel computer pendingAsks.
  assert.equal(rt.cancelApprovals('chief', { approvalIds: new Set() }), false)
  assert.equal(rt.cancelApprovals('chief', { approvalIds: new Set(['unrelated-dsh-approval-id']) }), false)
  assert.equal(Object.keys(rt.computerLive().asks).length, 2)

  // Passing ask1.id in approvalIds matches the pendingAsks map key and cancels only ask1.
  assert.equal(rt.cancelApprovals('chief', { approvalIds: new Set([ask1.id]) }), true)
  assert.deepEqual(await ask1Promise, { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] })
  assert.equal(Object.keys(rt.computerLive().asks).length, 1)
  assert.equal(rt.computerLive().asks[ask2.id]?.id, ask2.id)
  assert.equal(rt.waitsForApproval('chief'), true)

  // Turn-scoped cancel ignores non-matching turns and cancels ask2 on its matching turn.
  assert.equal(rt.cancelApprovals('chief', 1), false)
  assert.equal(rt.waitsForApproval('chief'), true)
  assert.equal(rt.cancelApprovals('chief', 2), true)
  assert.deepEqual(await ask2Promise, { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] })
  assert.equal(Object.keys(rt.computerLive().asks).length, 0)
  assert.equal(rt.waitsForApproval('chief'), false)
})


