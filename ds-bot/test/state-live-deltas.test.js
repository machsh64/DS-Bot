import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { install as installChannel } from '../src/host/channel.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installLiveVersions, LIVE_DOMAINS, LIVE_DOMAIN_DEPENDENTS, REMOTE_EXCLUDED_LIVE_DOMAINS } from '../src/host/live-versions.js'
import { install as installPhone } from '../src/host/phone.js'
import { createTeamPull, createTeamStore, indexRoster, LIVE_ROSTER_FIELDS, mergeLiveRosterDelta } from '../src/client/team-core/index.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { outputFiles: sidebarBundle } = await build({
  stdin: { contents: "export { TeamSidebar } from './src/client/sidebar.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const sidebarReact = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  Fragment: Symbol('Fragment'),
  useEffect() {},
  useLayoutEffect() {},
  useState: initial => [initial, () => {}],
  useMemo: make => make(),
  useRef: current => ({ current }),
  useId: () => 'id',
}
const sidebarMod = { exports: {} }
runInNewContext(sidebarBundle[0].text, {
  module: sidebarMod,
  exports: sidebarMod.exports,
  window: { innerWidth: 1280, addEventListener() {}, removeEventListener() {} },
  setTimeout: () => 0,
  clearTimeout() {},
  document: { body: {}, documentElement: { hasAttribute: () => false }, querySelector: () => null, addEventListener() {}, removeEventListener() {} },
  require: name => (name === 'react' ? sidebarReact : name === 'react-dom' ? { createPortal: child => child } : {}),
})
const { TeamSidebar } = sidebarMod.exports

function makeChannelHarness({ readOnly = undefined, speech = false, telemetryPrompt = false } = {}) {
  const counts = Object.create(null)
  const bumpCount = (name) => { counts[name] = (counts[name] ?? 0) + 1 }
  const resetCounts = () => { for (const k of Object.keys(counts)) counts[k] = 0 }

  let roValue = readOnly
  let speechController = speech ? {} : undefined
  let shouldPrompt = telemetryPrompt
  let workState = { 'bot-a': { sessionId: 'bot-a', since: 100 } }
  let activityState = { 'bot-a': 'working' }
  let approvalsState = [{ id: 'ap-1', botId: 'bot-a', tool: 'bash', alwaysAllow: true, answerable: true, at: 10 }]
  let botTailState = { 'bot-a': { lastAt: 1000, preview: 'Hello world', latestTurn: 1 } }
  let catalogState = [
    { ref: 'deepseek/v4', label: 'DeepSeek V4', needsKey: false },
    { ref: 'openai/gpt-5', label: 'GPT-5', needsKey: true },
  ]
  let defaultModelState = 'deepseek/v4'

  const savedListeners = new Set()
  const approvalListeners = new Set()
  const holdListeners = new Set()
  const inboxListeners = new Set()
  const disposers = []

  const state = {
    revision: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['bot-a'],
    bots: {
      'bot-a': { id: 'bot-a', sessionId: 'bot-a', name: 'Chief', role: 'Lead', createdAt: 1 },
    },
    rooms: {},
    agents: {},
    sections: [],
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    resolvedViews: {},
    closedCards: {},
    secretRequests: {},
    connectorRequests: {},
    mailRequests: {},
    prefs: { theme: 'deepseek' },
    lastSeenVersion: '0.4.14',
  }

  let routeHandler
  const ctx = {
    get: (name) => (name === 'speechController' ? speechController : undefined),
    on: () => () => {},
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    connection: {
      fetch: {
        register: (route) => {
          if (route.path === '/api/bot') routeHandler = route.fetch
          return () => {}
        },
      },
    },
  }

  const rt = {
    ctx,
    state,
    home: '/tmp/ds-bot-live-delta-test',
    dshHome: '/tmp/ds-bot-live-delta-dsh',
    teamTools: [],
    refresh: async () => {},
    bootstrap: async () => {},
    prepareStateCatalog: async () => {},
    loadSecrets: async () => {},
    load: async () => {},
    save: async () => {
      state.revision += 1
      for (const fn of savedListeners) fn()
    },
    onSaved: (fn) => { savedListeners.add(fn); return () => savedListeners.delete(fn) },
    onAdopted: () => () => {},
    onApproval: (fn) => { approvalListeners.add(fn); return () => approvalListeners.delete(fn) },
    onInboxChanged: (fn) => { inboxListeners.add(fn); return () => inboxListeners.delete(fn) },
    browserChannel: {
      holdSnapshot: () => { bumpCount('browserHolds'); return { 'bot-a': { by: 'bot', reason: 'login' } } },
      subscribeHolds: (fn) => { holdListeners.add(fn); return () => holdListeners.delete(fn) },
    },
    readOnly: () => roValue,
    cachedCatalog: () => catalogState,
    cachedDefault: () => defaultModelState,
    defaultRef: () => defaultModelState,
    permissionCatalog: () => null,
    chatOf: id => state.bots[id]?.sessionId ?? id,
    chatTail: (id) => { bumpCount('botTails'); return botTailState[id] },
    latestTurnOf: (id) => botTailState[id]?.latestTurn,
    sessionOfRoom: room => room.id,
    archivesView: () => [],
    capabilityLibraryView: () => [],
    secretStoreStatus: () => { bumpCount('secretStore'); return { mode: 'plaintext', locked: false, source: null } },
    secretsView: () => { bumpCount('secrets'); return [{ name: 'API_KEY', scope: 'all' }] },
    activityView: () => { bumpCount('activity'); return activityState },
    workView: () => { bumpCount('work'); return workState },
    agentWorkView: () => ({}),
    roomWorkView: () => ({}),
    roomDelegationsView: () => ({}),
    approvalsView: () => { bumpCount('approvals'); return approvalsState },
    waitingView: () => ({}),
    pausedWorksView: () => [],
    turnsView: () => ({}),
    steeredView: () => ({}),
    canBackgroundView: () => ({}),
    memoryNews: () => { bumpCount('memoryNews'); return {} },
    memoryReviews: () => { bumpCount('memoryReviews'); return 0 },
    learningView: () => { bumpCount('learning'); return {} },
    learningSettledView: () => { bumpCount('learningSettled'); return {} },
    connectorsView: () => { bumpCount('connectors'); return [{ id: 'github', connected: true }] },
    capabilityStatusesView: () => { bumpCount('capabilityStatuses'); return {} },
    phoneView: () => { bumpCount('phone'); return { on: false, devices: [] } },
    cloudAuthView: () => { bumpCount('cloudAuth'); return { signedIn: false, user: null } },
    apiView: () => { bumpCount('api'); return { enabled: false, tokens: [] } },
    imStatusView: () => { bumpCount('imStatus'); return {} },
    imViaView: () => { bumpCount('imVia'); return {} },
    apiViaView: () => { bumpCount('apiVia'); return {} },
    computerLive: () => { bumpCount('computerLive'); return {} },
    inboxView: () => { bumpCount('inbox'); return { count: 1, items: [{ id: 'approval:ap-1', kind: 'approval', group: 'decide', ref: 'ap-1', botId: 'bot-a' }] } },
    pluginsSummary: () => { bumpCount('plugins'); return { installed: 2, active: 2 } },
    userQuestionsView: () => { bumpCount('userQuestions'); return [{ id: 'q-1', sessionId: 'bot-a' }] },
    sessionQueuesView: () => { bumpCount('sessionQueues'); return { 'bot-a': [{ text: 'queued' }] } },
    telemetry: { shouldPromptNotice: () => shouldPrompt },
    currentReleaseVersion: () => '0.4.14',
    releaseNotesView: () => { bumpCount('releaseNotes'); return { current: '0.4.14', lastSeenVersion: '0.4.14', pending: [] } },
    sideAppOpensView: () => { bumpCount('sideAppOpens'); return { 'bot-a': { openId: 'o1' } } },
    corruptSessionsView: () => { bumpCount('corruptSessions'); return { 'bad-1': { status: 'repairable' } } },
    slimAvatars: out => out,
    browserEnabled: true,
    memoryEnabled: true,
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    phoneServe: () => {},
  }

  installLiveVersions(rt)
  installChannel(rt)

  const callState = async (payload = {}, { remote = false } = {}) => {
    if (remote) return rt.channelCall('state', payload, undefined, true)
    const req = new Request('http://localhost/api/bot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'state', payload }),
    })
    const res = await routeHandler(req)
    return res.json()
  }

  return {
    rt,
    state,
    counts,
    resetCounts,
    callState,
    setReadOnly: v => { roValue = v },
    setSpeech: v => { speechController = v ? {} : undefined },
    setTelemetryPrompt: v => { shouldPrompt = v },
    setWork: (next) => { workState = next; rt.bumpLive('work') },
    setBotTail: (botId, tail) => { botTailState[botId] = tail; rt.bumpLive('botTails') },
    setApprovals: (next) => { approvalsState = next; for (const fn of approvalListeners) fn() },
    setCatalog: (nextCatalog, nextDefault = defaultModelState) => { catalogState = nextCatalog; defaultModelState = nextDefault },
    dispose: () => { for (const d of disposers) d() },
  }
}

test('unchanged state polls run zero subview rebuilds and zero JSON.stringify calls inside liveAnswer', async (t) => {
  const harness = makeChannelHarness()
  t.after(harness.dispose)

  // Initial delta-capable poll seeds liveVersions.
  const first = await harness.callState({ since: -1, models: '', liveVersions: {} })
  assert.equal(first.ok, true)
  assert.equal(first.value.liveDelta, true)
  assert.equal(Object.keys(first.value.liveVersions).length, LIVE_DOMAINS.length)
  for (const [domain, token] of Object.entries(first.value.liveVersions)) {
    assert.ok(token.startsWith(`${harness.rt.liveVersions.run}:`), `token for ${domain} must be prefixed with liveRun`)
  }

  harness.resetCounts()
  let stringifyCalls = 0
  const origStringify = JSON.stringify
  JSON.stringify = (...args) => {
    stringifyCalls += 1
    return origStringify(...args)
  }
  try {
    // Call channelCall directly so test Request/Response serialization is not counted.
    for (let i = 0; i < 50; i += 1) {
      const res = await harness.rt.channelCall('state', {
        since: first.value.revision,
        models: first.value.modelsKey,
        live: first.value.liveKey,
        liveVersions: first.value.liveVersions,
      })
      assert.equal(res.ok, true)
      assert.equal(res.value.unchanged, true)
      assert.equal(res.value.liveKey, first.value.liveKey)
      assert.equal(res.value.liveDelta, undefined)
    }
  } finally {
    JSON.stringify = origStringify
  }

  assert.equal(stringifyCalls, 0, 'unchanged state polls must run zero JSON.stringify calls')
  for (const [domain, count] of Object.entries(harness.counts)) {
    if (domain === 'memoryReviews') continue // O(1) integer probe
    assert.equal(count, 0, `unchanged state poll must not rebuild ${domain} (called ${count} times)`)
  }
})

test('single volatile change transmits only changed domain keys and shrinks serialized payload bytes', async (t) => {
  const harness = makeChannelHarness()
  t.after(harness.dispose)

  const initial = await harness.rt.channelCall('state', { since: -1, models: '', liveVersions: {} })
  const clientVersions = { ...initial.value.liveVersions }

  // Baseline: legacy full 29-field response on a single work change.
  harness.setWork({ 'bot-a': { sessionId: 'bot-a', since: 200, tool: 'read' } })
  const legacyFull = await harness.rt.channelCall('state', {
    since: initial.value.revision,
    models: initial.value.modelsKey,
    live: initial.value.liveKey,
  })
  const fullBytes = Buffer.byteLength(JSON.stringify(legacyFull.value))

  // Delta client poll after the same work change:
  harness.resetCounts()
  const deltaRes = await harness.rt.channelCall('state', {
    since: initial.value.revision,
    models: initial.value.modelsKey,
    live: initial.value.liveKey,
    liveVersions: clientVersions,
  })
  assert.equal(deltaRes.ok, true)
  assert.equal(deltaRes.value.unchanged, true)
  assert.equal(deltaRes.value.liveDelta, true)
  // DAG propagates `work` -> `inbox` so derived inbox state can never drift.
  assert.deepEqual(Object.keys(deltaRes.value.liveVersions), ['work', 'inbox'])
  assert.ok('work' in deltaRes.value)
  assert.ok('inbox' in deltaRes.value)
  assert.equal('secrets' in deltaRes.value, false)
  assert.equal('connectors' in deltaRes.value, false)
  assert.equal('plugins' in deltaRes.value, false)
  assert.equal('botTails' in deltaRes.value, false)
  assert.equal('releaseNotes' in deltaRes.value, false)
  assert.equal(harness.counts.secrets ?? 0, 0)
  assert.equal(harness.counts.connectors ?? 0, 0)
  assert.equal(harness.counts.plugins ?? 0, 0)

  const deltaBytes = Buffer.byteLength(JSON.stringify(deltaRes.value))
  assert.ok(deltaBytes < fullBytes * 0.5, `expected delta payload (${deltaBytes}B) to be <50% of full payload (${fullBytes}B)`)

  // Single botTails change returns only botTails:
  Object.assign(clientVersions, deltaRes.value.liveVersions)
  harness.resetCounts()
  harness.setBotTail('bot-a', { lastAt: 2000, preview: 'Updated reply', latestTurn: 2 })
  const tailDelta = await harness.rt.channelCall('state', {
    since: initial.value.revision,
    models: initial.value.modelsKey,
    live: deltaRes.value.liveKey,
    liveVersions: clientVersions,
  })
  assert.equal(tailDelta.value.liveDelta, true)
  assert.deepEqual(Object.keys(tailDelta.value.liveVersions), ['botTails'])
  assert.deepEqual(tailDelta.value.botTails, { 'bot-a': { lastAt: 2000, preview: 'Updated reply', latestTurn: 2 } })
  assert.equal(harness.counts.work ?? 0, 0)
  assert.equal(harness.counts.secrets ?? 0, 0)
})

test('remote redaction excludes local domains and strips alwaysAllow on delta payloads', async (t) => {
  const harness = makeChannelHarness()
  t.after(harness.dispose)

  const initial = await harness.rt.channelCall('state', { since: -1, models: '', liveVersions: {} }, undefined, true)
  assert.equal(initial.ok, true)
  for (const excluded of REMOTE_EXCLUDED_LIVE_DOMAINS) {
    assert.equal(excluded in initial.value, false, `initial remote state must exclude ${excluded}`)
    assert.equal(excluded in initial.value.liveVersions, false, `initial remote liveVersions must exclude ${excluded}`)
  }
  assert.equal('alwaysAllow' in initial.value.work.approvals[0], false)

  // Bump both a local-only domain and work approvals with alwaysAllow: true.
  harness.rt.bumpLive('api', 'telemetryPrompt', 'releaseNotes', 'userQuestions', 'sessionQueues', 'sideAppOpens', 'corruptSessions')
  harness.setApprovals([{ id: 'ap-2', botId: 'bot-a', tool: 'write', alwaysAllow: true, answerable: true, at: 20 }])

  const delta = await harness.rt.channelCall('state', {
    since: initial.value.revision,
    models: initial.value.modelsKey,
    liveVersions: initial.value.liveVersions,
  }, undefined, true)
  assert.equal(delta.ok, true)
  assert.equal(delta.value.liveDelta, true)
  for (const excluded of REMOTE_EXCLUDED_LIVE_DOMAINS) {
    assert.equal(excluded in delta.value, false, `remote delta must exclude ${excluded}`)
    assert.equal(excluded in delta.value.liveVersions, false, `remote delta liveVersions must exclude ${excluded}`)
  }
  assert.equal(delta.value.work.approvals[0].id, 'ap-2')
  assert.equal('alwaysAllow' in delta.value.work.approvals[0], false, 'remote delta must strip alwaysAllow')
})

test('readOnly lock transitions and speech flag toggles update immediately without stale cache', async (t) => {
  const harness = makeChannelHarness({ readOnly: undefined, speech: false, telemetryPrompt: false })
  t.after(harness.dispose)

  const initial = await harness.rt.channelCall('state', { since: -1, models: '', liveVersions: {} })
  const versions = { ...initial.value.liveVersions }
  assert.equal(initial.value.readOnly, null)
  assert.equal(initial.value.speech, false)
  assert.equal(initial.value.telemetryPrompt, false)

  harness.setReadOnly('Another host holds the lock')
  harness.setSpeech(true)
  harness.setTelemetryPrompt(true)

  const delta = await harness.rt.channelCall('state', {
    since: initial.value.revision,
    models: initial.value.modelsKey,
    liveVersions: versions,
  })
  assert.equal(delta.value.liveDelta, true)
  assert.equal(delta.value.readOnly, 'Another host holds the lock')
  assert.equal(delta.value.speech, true)
  assert.equal(delta.value.telemetryPrompt, true)
})

test('revision change with matching modelsKey omits models while client pull preserves roster.models', async (t) => {
  const harness = makeChannelHarness()
  t.after(harness.dispose)

  const store = createTeamStore({ storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } })
  const responses = []
  const { pull } = createTeamPull({
    call: async (_endpoint, payload) => {
      const res = await harness.rt.channelCall('state', payload)
      responses.push(res.value)
      return res.value
    },
    store,
  })

  // Initial pull includes full models catalog.
  assert.equal(await pull(), true)
  assert.equal(Array.isArray(responses[0].models), true)
  assert.equal(store.roster.getSnapshot().models.length, 2)
  assert.equal(store.roster.getSnapshot().models[0].ref, 'deepseek/v4')

  // Revision bump with unchanged modelsKey omits `models` from wire payload, but client preserves it.
  await harness.rt.save()
  assert.equal(await pull(), true)
  assert.equal('models' in responses[1], false, 'revision-only state response must omit unchanged models')
  assert.equal(store.roster.getSnapshot().revision, 2)
  assert.equal(store.roster.getSnapshot().models.length, 2)
  assert.equal(store.roster.getSnapshot().models[0].ref, 'deepseek/v4')

  // When modelsKey actually changes, host sends updated models and client updates them.
  harness.setCatalog([{ ref: 'deepseek/v5', label: 'DeepSeek V5', needsKey: false }], 'deepseek/v5')
  assert.equal(await pull(), true)
  assert.equal(Array.isArray(responses[2].models), true)
  assert.equal(store.roster.getSnapshot().models.length, 1)
  assert.equal(store.roster.getSnapshot().models[0].ref, 'deepseek/v5')
})

test('client pull merges liveDelta without scanning or deep-diffing unchanged LIVE_ROSTER_FIELDS', async () => {
  const store = createTeamStore({ storage: { getItem: () => null, setItem: () => {} } })
  const sentPayloads = []
  const replies = [
    {
      revision: 1,
      modelsKey: 'm1',
      liveKey: 'run-1:1',
      liveDelta: true,
      liveVersions: { botTails: 'run-1:1', secrets: 'run-1:1', connectors: 'run-1:1', work: 'run-1:1' },
      bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
      rooms: [],
      agents: [],
      sections: [],
      models: [{ ref: 'deepseek/v4' }],
      secrets: [{ name: 'TOKEN' }],
      connectors: [{ id: 'gh' }],
      botTails: { 'bot-a': { lastAt: 10, preview: 'Initial' } },
      work: { bots: {}, approvals: [] },
    },
    {
      revision: 1,
      unchanged: true,
      liveKey: 'run-1:2',
      liveDelta: true,
      liveVersions: { botTails: 'run-1:2' },
      botTails: { 'bot-a': { lastAt: 20, preview: 'Delta update' } },
    },
  ]

  const { pull } = createTeamPull({
    call: async (_endpoint, payload) => {
      sentPayloads.push(payload)
      return replies.shift()
    },
    store,
  })

  assert.equal(await pull(), true)
  assert.deepEqual(sentPayloads[0].liveVersions, {})

  // Install a getter trap on an unchanged LIVE_ROSTER_FIELDS entry to prove
  // mergeLiveRosterDelta never reads or deep-diffs omitted fields!
  const current = store.roster.getSnapshot()
  let secretsAccessed = false
  const trapped = { ...current }
  Object.defineProperty(trapped, 'secrets', {
    enumerable: true,
    configurable: true,
    get() {
      secretsAccessed = true
      return current.secrets
    },
  })
  const merged = mergeLiveRosterDelta({ botTails: { 'bot-a': { lastAt: 20, preview: 'Delta update' } } }, trapped)
  assert.equal(secretsAccessed, false, 'mergeLiveRosterDelta must not read omitted LIVE_ROSTER_FIELDS')
  assert.deepEqual(merged, { botTails: { 'bot-a': { lastAt: 20, preview: 'Delta update' } } })

  // Second pull sends applied liveVersions and updates only botTails
  // (existing-bot tail-only churn updates roster.botTails without resetting poll backoff).
  const prevSecrets = store.roster.getSnapshot().secrets
  const prevConnectors = store.roster.getSnapshot().connectors
  assert.equal(await pull(), false)
  assert.deepEqual(sentPayloads[1].liveVersions, { botTails: 'run-1:1', secrets: 'run-1:1', connectors: 'run-1:1', work: 'run-1:1' })
  assert.deepEqual(store.roster.getSnapshot().botTails, { 'bot-a': { lastAt: 20, preview: 'Delta update' } })
  assert.equal(store.roster.getSnapshot().secrets, prevSecrets, 'unchanged secrets reference must stay intact')
  assert.equal(store.roster.getSnapshot().connectors, prevConnectors, 'unchanged connectors reference must stay intact')
  assert.ok(LIVE_ROSTER_FIELDS.length >= 23)
})

test('TeamSidebar narrows useRoster selectors and skips re-renders on unrelated live roster fields', () => {
  const store = createTeamStore({ storage: { getItem: () => null, setItem: () => {} } })
  store.roster.set(indexRoster({
    revision: 1,
    mainBotId: 'bot-a',
    mainBotIds: ['bot-a'],
    bots: [{ id: 'bot-a', sessionId: 'bot-a', name: 'Chief', parts: ['bot-a'] }],
    rooms: [],
    agents: [],
    sections: [],
    secrets: [{ name: 'A' }],
    connectors: [],
    plugins: { installed: 1 },
    botTails: { 'bot-a': { lastAt: 10, preview: 'hi' } },
  }))

  // Capture every selector passed to useRoster during TeamSidebar render.
  const selectors = []
  const useRoster = (selector) => {
    selectors.push(selector)
    return selector(store.roster.getSnapshot())
  }
  const useUi = selector => selector(store.ui.getSnapshot())
  const useSessions = selector => selector({ ids: [], byId: {} })
  const useRegistry = selector => selector({})
  const useUpdate = selector => selector({ available: false, phase: 'idle' })

  const tree = TeamSidebar({
    wide: true,
    hideTitleToggle: true,
    useRoster,
    useUi,
    useSessions,
    useRegistry,
    useUpdate,
    useActivity: selector => selector({}),
    useWork: selector => selector({ bots: {}, approvals: [] }),
    useMemoryNews: selector => selector({}),
    useLive: selector => selector({}),
    useFrame: selector => selector({ viewport: 1280, sidebarWidth: 260, collapsedWidth: 0 }),
    useSidebarPref: selector => selector('open'),
    actions: {},
  })
  assert.ok(tree !== null && typeof tree === 'object')
  assert.ok(selectors.length > 0, 'TeamSidebar must call useRoster')

  const before = store.roster.getSnapshot()
  const beforeValues = selectors.map(fn => fn(before))

  // Mutating unrelated live fields must leave every single TeamSidebar selector output identical (Object.is).
  const afterUnrelated = {
    ...before,
    secrets: [{ name: 'A' }, { name: 'B' }],
    connectors: [{ id: 'github' }],
    plugins: { installed: 3 },
    imStatus: { tg: { state: 'ok' } },
    speech: true,
    releaseNotes: { current: '0.4.15', pending: ['0.4.15'] },
    corruptSessions: { x: { status: 'repairable' } },
  }
  const afterUnrelatedValues = selectors.map(fn => fn(afterUnrelated))
  for (let i = 0; i < selectors.length; i += 1) {
    assert.equal(Object.is(beforeValues[i], afterUnrelatedValues[i]), true, `selector #${i} must not change on unrelated live fields`)
  }

  // Mutating a sidebar-relevant field (`botTails`) must trigger at least one selector change.
  const afterRelevant = { ...before, botTails: { 'bot-a': { lastAt: 20, preview: 'new' } } }
  const relevantChanged = selectors.some((fn, i) => !Object.is(beforeValues[i], fn(afterRelevant)))
  assert.equal(relevantChanged, true, 'sidebar-relevant botTails change must trigger a selector update')
})

test('regression guard: channel.js liveAnswer() must not revert to full-object JSON.stringify polling', () => {
  const src = readFileSync(new URL('../src/host/channel.js', import.meta.url), 'utf8')
  const start = src.indexOf('const liveAnswer =')
  assert.ok(start !== -1, 'liveAnswer definition must exist in channel.js')
  const slice = src.slice(start, start + 1200)
  assert.equal(slice.includes('JSON.stringify'), false, 'liveAnswer() must not call JSON.stringify on state polls')
})

test('DAG propagates upstream invalidations to all transitive dependents', () => {
  const rt = {}
  installLiveVersions(rt)
  assert.ok(LIVE_DOMAIN_DEPENDENTS.readOnly.includes('api'))
  assert.ok(LIVE_DOMAIN_DEPENDENTS.readOnly.includes('phone'))
  assert.ok(LIVE_DOMAIN_DEPENDENTS.readOnly.includes('inbox'))
  assert.ok(LIVE_DOMAIN_DEPENDENTS.computerLive.includes('inbox'))

  const snapBefore = Object.fromEntries(LIVE_DOMAINS.map(d => [d, rt.liveVersions.versionOf(d)]))
  rt.bumpLive('readOnly')
  for (const d of ['readOnly', 'work', 'activity', 'api', 'phone', 'inbox']) {
    assert.equal(rt.liveVersions.versionOf(d), snapBefore[d] + 1, `readOnly bump must propagate to ${d}`)
  }
  assert.equal(rt.liveVersions.versionOf('secrets'), snapBefore.secrets, 'unrelated domain must not bump')

  const beforeComputer = rt.liveVersions.versionOf('inbox')
  rt.bumpLive('computerLive')
  assert.equal(rt.liveVersions.versionOf('inbox'), beforeComputer + 1, 'computerLive bump must propagate to inbox')

  assert.ok(LIVE_DOMAIN_DEPENDENTS.secretStore.includes('work'))
  assert.ok(LIVE_DOMAIN_DEPENDENTS.secretStore.includes('memoryNews'))
  assert.ok(LIVE_DOMAIN_DEPENDENTS.secrets.includes('work'))
  assert.ok(LIVE_DOMAIN_DEPENDENTS.secrets.includes('memoryNews'))
  const beforeSecretStore = Object.fromEntries(LIVE_DOMAINS.map(d => [d, rt.liveVersions.versionOf(d)]))
  rt.bumpLive('secretStore')
  for (const d of ['secretStore', 'secrets', 'work', 'memoryNews', 'inbox']) {
    assert.equal(rt.liveVersions.versionOf(d), beforeSecretStore[d] + 1, `secretStore bump must propagate to ${d}`)
  }
  const beforeSecrets = Object.fromEntries(LIVE_DOMAINS.map(d => [d, rt.liveVersions.versionOf(d)]))
  rt.bumpLive('secrets')
  for (const d of ['secrets', 'work', 'memoryNews', 'inbox']) {
    assert.equal(rt.liveVersions.versionOf(d), beforeSecrets[d] + 1, `secrets bump must propagate to ${d}`)
  }
})

function startRealHost(initialState) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-live-delta-'))
  if (initialState) writeFileSync(join(home, 'state.json'), JSON.stringify(initialState))
  const ctx = fakeContext()
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const sessionEventListeners = []
  const origOn = ctx.on.bind(ctx)
  ctx.on = (name, listener, options) => {
    if (name === 'session/event') sessionEventListeners.push(listener)
    return origOn(name, listener, options)
  }
  const emitSessionEvent = (session, event) => {
    for (const listener of sessionEventListeners) listener(session, event)
  }
  const rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, home, call, stop, emitSessionEvent }
}

test('real host end-to-end: secrets, api, coordDb/handoffs, turns, computer, plugins, connectors, side-app, and readOnly deltas propagate without manual bumpLive', async (t) => {
  const { rt, call, stop } = startRealHost({
    version: 1,
    revision: 1,
    mainBotIds: ['bot-1'],
    bots: {
      'bot-1': { id: 'bot-1', name: 'Alice', color: 'blue', model: 'm1', createdAt: 1 },
    },
    rooms: {},
    agents: {},
    sections: [],
  })
  t.after(stop)

  // Initial cold poll to establish baseline liveVersions.
  const init = await call('state', { since: -1, models: '', liveVersions: {} })
  assert.equal(init.ok, true)
  const versions = { ...init.value.liveVersions }
  let rev = init.value.revision
  let modelsKey = init.value.modelsKey

  const poll = async () => {
    const res = await call('state', { since: rev, models: modelsKey, liveVersions: versions })
    assert.equal(res.ok, true)
    if (res.value.revision !== undefined) rev = res.value.revision
    if (res.value.modelsKey !== undefined) modelsKey = res.value.modelsKey
    if (res.value.liveVersions) Object.assign(versions, res.value.liveVersions)
    return res.value
  }

  // Confirm idle poll is unchanged.
  const idle = await poll()
  assert.equal(idle.unchanged, true)
  assert.equal(idle.liveDelta, undefined)

  // 1. Real secrets.js: set secret, encrypt/decrypt secretStore, and delete secret.
  const savedSecret = await call('secret-set', { name: 'DELTA_TEST_KEY', value: 's3cr3t', scope: 'all' })
  assert.equal(savedSecret.ok, true)
  const afterSecretSave = await poll()
  assert.equal(afterSecretSave.liveDelta, true)
  assert.ok('secrets' in afterSecretSave, 'secret-set must invalidate secrets domain')
  assert.ok(afterSecretSave.secrets.some(s => s.name === 'DELTA_TEST_KEY'))

  const encrypted = await call('secret-encrypt', { passphrase: 'delta-test-passphrase-123' })
  assert.equal(encrypted.ok, true)
  const afterEncrypt = await poll()
  assert.equal(afterEncrypt.liveDelta, true)
  assert.ok('secretStore' in afterEncrypt, 'secret-encrypt must invalidate secretStore domain')
  assert.equal(afterEncrypt.secretStore.mode, 'encrypted')

  const decrypted = await call('secret-decrypt', { passphrase: 'delta-test-passphrase-123' })
  assert.equal(decrypted.ok, true)
  const afterDecrypt = await poll()
  assert.equal(afterDecrypt.liveDelta, true)
  assert.ok('secretStore' in afterDecrypt, 'secret-decrypt must invalidate secretStore domain')
  assert.equal(afterDecrypt.secretStore.mode, 'plaintext')

  const deletedSecret = await call('secret-delete', { name: 'DELTA_TEST_KEY' })
  assert.equal(deletedSecret.ok, true)
  const afterSecretDelete = await poll()
  assert.equal(afterSecretDelete.liveDelta, true)
  assert.ok('secrets' in afterSecretDelete, 'secret-delete must invalidate secrets domain')
  assert.equal(afterSecretDelete.secrets.some(s => s.name === 'DELTA_TEST_KEY'), false)

  // 2. Real api/index.js: create, update, and revoke API token.
  const createdTok = await call('api-token-create', { name: 'delta-ci', scopes: ['read'] })
  assert.equal(createdTok.ok, true)
  const afterTokCreate = await poll()
  assert.equal(afterTokCreate.liveDelta, true)
  assert.ok('api' in afterTokCreate, 'api-token-create must invalidate api domain')
  assert.ok(afterTokCreate.api.tokens.some(tok => tok.keyId === createdTok.value.meta.keyId))

  const updatedTok = await call('api-token-update', { keyId: createdTok.value.meta.keyId, name: 'delta-ci-v2' })
  assert.equal(updatedTok.ok, true)
  const afterTokUpdate = await poll()
  assert.equal(afterTokUpdate.liveDelta, true)
  assert.ok('api' in afterTokUpdate, 'api-token-update must invalidate api domain')
  assert.ok(afterTokUpdate.api.tokens.some(tok => tok.name === 'delta-ci-v2'))

  const revokedTok = await call('api-token-revoke', { keyId: createdTok.value.meta.keyId })
  assert.equal(revokedTok.ok, true)
  const afterTokRevoke = await poll()
  assert.equal(afterTokRevoke.liveDelta, true)
  assert.ok('api' in afterTokRevoke, 'api-token-revoke must invalidate api domain')
  assert.equal(afterTokRevoke.api.tokens.some(tok => tok.keyId === createdTok.value.meta.keyId), false)

  // 3. Real coordination-db.js + handoffs.js: paused work written directly to coordDb.
  const db = rt.coordDb
  const createdWork = db.createWork({
    workId: 'w-paused-delta',
    botId: 'bot-1',
    kind: 'task',
    originKind: 'user',
    title: 'Paused delta check',
    status: 'paused',
    pauseReason: 'no_progress',
  })
  assert.ok(createdWork?.work?.workId)
  const afterPausedWork = await poll()
  assert.equal(afterPausedWork.liveDelta, true)
  assert.ok('work' in afterPausedWork, 'coordDb write must invalidate work domain via changeVersion()')
  assert.ok('inbox' in afterPausedWork, 'coordDb write must propagate to inbox via DAG')
  assert.ok(afterPausedWork.work.paused.some(w => w.id === 'w-paused-delta'))

  // 4. Real turns.js: live Map set & delete.
  rt.live.set('bot-1', { turn: 1, since: 1234, texts: [], shown: 0 })
  const afterLiveSet = await poll()
  assert.equal(afterLiveSet.liveDelta, true)
  assert.ok('work' in afterLiveSet && 'activity' in afterLiveSet, 'rt.live.set must invalidate work and activity')
  rt.live.delete('bot-1')
  const afterLiveDel = await poll()
  assert.equal(afterLiveDel.liveDelta, true)
  assert.ok('work' in afterLiveDel && 'activity' in afterLiveDel, 'rt.live.delete must invalidate work and activity')

  // 5. Real computer/index.js: takeover and give-back mutate control/holds -> computerLive + inbox.
  const takeover = await call('computer-takeover', { botId: 'bot-1' })
  assert.equal(takeover.ok, true)
  const afterTakeover = await poll()
  assert.equal(afterTakeover.liveDelta, true)
  assert.ok('computerLive' in afterTakeover, 'computer-takeover must invalidate computerLive')
  assert.ok('inbox' in afterTakeover, 'computerLive change must propagate to inbox via DAG')
  assert.equal(afterTakeover.computerLive.bots['bot-1']?.state, 'user')

  await call('computer-handback', { botId: 'bot-1' })
  const afterHandback = await poll()
  assert.equal(afterHandback.liveDelta, true)
  assert.ok('computerLive' in afterHandback, 'computer-handback must invalidate computerLive')
  assert.equal(afterHandback.computerLive.bots['bot-1']?.state, 'idle')

  // 6. Real plugins/index.js: reconcilePlugins invalidates plugins domain.
  await rt.reconcilePlugins()
  const afterPluginReconcile = await poll()
  assert.equal(afterPluginReconcile.liveDelta, true)
  assert.ok('plugins' in afterPluginReconcile, 'reconcilePlugins must invalidate plugins domain')

  // 7. Real connectors/index.js: non-X connector connect/remove invalidates connectors domain.
  const addedConn = await call('connector-add', { name: 'Delta MCP', url: 'https://example.com/mcp' })
  assert.equal(addedConn.ok, true)
  const afterConnAdd = await poll()
  assert.equal(afterConnAdd.liveDelta, true)
  assert.ok('connectors' in afterConnAdd, 'connector-add must invalidate connectors domain')
  const customConn = afterConnAdd.connectors.connectors.find(c => c.name === 'Delta MCP')
  assert.ok(customConn, 'custom connector must appear in connectors delta')
  const removedConn = await call('connector-remove', { id: customConn.id })
  assert.equal(removedConn.ok, true)
  const afterConnRemove = await poll()
  assert.equal(afterConnRemove.liveDelta, true)
  assert.ok('connectors' in afterConnRemove, 'connector-remove must invalidate connectors domain')
  assert.equal(afterConnRemove.connectors.connectors.some(c => c.id === customConn.id), false)

  // 8. Real side-app.js: expired pending open is swept and invalidates sideAppOpens on poll.
  const expiredId = 'open-expired-1'
  rt.sideAppInternals.pendingOpens.set(expiredId, {
    openId: expiredId,
    app: 'canvas',
    sessionId: 'bot-1',
    descriptor: { v: 1, app: 'canvas', sessionId: 'bot-1', workspaceTag: 't', displayPath: 'a.html' },
    at: Date.now() - 31 * 60_000,
  })
  const afterSweep = await poll()
  assert.equal(afterSweep.liveDelta, true)
  assert.ok('sideAppOpens' in afterSweep, 'expired sideAppOpens sweep must invalidate sideAppOpens')
  assert.equal(rt.sideAppInternals.pendingOpens.has(expiredId), false)

  // 8. Real readOnly transition invalidates readOnly, api, phone, work, activity, inbox via DAG.
  const origReadOnly = rt.readOnly
  rt.readOnly = () => 'Another host holds the lock'
  try {
    const afterRo = await poll()
    assert.equal(afterRo.liveDelta, true)
    assert.equal(afterRo.readOnly, 'Another host holds the lock')
    assert.ok('api' in afterRo, 'readOnly transition must invalidate api')
    assert.equal(afterRo.api.status, 'readonly')
    assert.ok('phone' in afterRo, 'readOnly transition must invalidate phone')
    assert.ok('work' in afterRo, 'readOnly transition must invalidate work')
    assert.ok('activity' in afterRo, 'readOnly transition must invalidate activity')
    assert.ok('inbox' in afterRo, 'readOnly transition must invalidate inbox')
  } finally {
    rt.readOnly = origReadOnly
  }
})

test('real host review regressions: recordTurn single-bump, group same-activity tool/call bump, and state save bumps imVia/apiVia', async (t) => {
  const { rt, call, stop, emitSessionEvent } = startRealHost({
    version: 1,
    revision: 1,
    mainBotIds: ['bot-1'],
    bots: {
      'bot-1': { id: 'bot-1', name: 'Alice', color: 'blue', model: 'm1', createdAt: 1 },
    },
    rooms: {
      'room-1': { id: 'room-1', name: 'Team', members: ['bot-1'], createdAt: 1 },
    },
    agents: {},
    sections: [],
  })
  t.after(stop)

  const init = await call('state', { since: -1, models: '', liveVersions: {} })
  assert.equal(init.ok, true)
  const versions = { ...init.value.liveVersions }
  let rev = init.value.revision
  let modelsKey = init.value.modelsKey

  const poll = async () => {
    const res = await call('state', { since: rev, models: modelsKey, liveVersions: versions })
    assert.equal(res.ok, true)
    if (res.value.revision !== undefined) rev = res.value.revision
    if (res.value.modelsKey !== undefined) modelsKey = res.value.modelsKey
    if (res.value.liveVersions) Object.assign(versions, res.value.liveVersions)
    return res.value
  }

  // 1. Group member running two consecutive 'searching' tools (read -> grep) must still bump work.
  const memberSessionId = 'group-member-session-1'
  rt.groupOwners.set(memberSessionId, { roomId: 'room-1', botId: 'bot-1' })
  const fakeSession = { id: memberSessionId }
  emitSessionEvent(fakeSession, { type: 'turn/start', data: { turn: 1 } })
  emitSessionEvent(fakeSession, { type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: '{"path":"a.js"}' } })
  const afterRead = await poll()
  assert.equal(afterRead.liveDelta, true)
  assert.ok('work' in afterRead, 'first tool/call must bump work')
  assert.equal(afterRead.work.rooms['room-1']?.find(item => item.botId === 'bot-1')?.tool, 'read')

  emitSessionEvent(fakeSession, { type: 'tool/result', data: { callId: 'c1' } })
  emitSessionEvent(fakeSession, { type: 'tool/call', data: { callId: 'c2', name: 'grep', arguments: '{"pattern":"foo"}' } })
  const afterGrep = await poll()
  assert.equal(afterGrep.liveDelta, true)
  assert.ok('work' in afterGrep, 'consecutive same-activity tool/call on group member must still bump work')
  assert.equal(afterGrep.work.rooms['room-1']?.find(item => item.botId === 'bot-1')?.tool, 'grep')

  // 2. recordTurn: new higher turn bumps botTails once; duplicate/lower turn does not bump botTails.
  const botTailsBefore = rt.liveVersions.versionOf('botTails')
  emitSessionEvent(fakeSession, { type: 'turn/start', data: { turn: 2 } })
  assert.equal(rt.liveVersions.versionOf('botTails'), botTailsBefore + 1, 'higher turn must bump botTails exactly once')
  emitSessionEvent(fakeSession, { type: 'turn/start', data: { turn: 2 } })
  assert.equal(rt.liveVersions.versionOf('botTails'), botTailsBefore + 1, 'same turn must not bump botTails')
  emitSessionEvent(fakeSession, { type: 'turn/start', data: { turn: 1 } })
  assert.equal(rt.liveVersions.versionOf('botTails'), botTailsBefore + 1, 'lower turn must not bump botTails')

  // 3. State save must bump both imVia and apiVia, and clean up stale imVia ownership in delta polls.
  const chatSid = 'bot-1-im-chat'
  rt.chatOwners.set(chatSid, 'bot-1')
  emitSessionEvent({ id: chatSid }, { type: 'user/message', seq: 7, data: { source: { rpcId: 'im:telegram:req-1' } } })
  const afterImMsg = await poll()
  assert.equal(afterImMsg.liveDelta, true)
  assert.ok('imVia' in afterImMsg, 'IM user/message must invalidate imVia')
  assert.equal(afterImMsg.imVia[chatSid]?.[7], 'telegram')

  const imViaBefore = rt.liveVersions.versionOf('imVia')
  const apiViaBefore = rt.liveVersions.versionOf('apiVia')
  rt.chatOwners.delete(chatSid)
  await rt.save()
  assert.ok(rt.liveVersions.versionOf('imVia') > imViaBefore, 'state save must bump imVia')
  assert.ok(rt.liveVersions.versionOf('apiVia') > apiViaBefore, 'state save must bump apiVia')
  const afterImCleanup = await poll()
  assert.equal(afterImCleanup.liveDelta, true)
  assert.ok('imVia' in afterImCleanup, 'state save must deliver cleaned imVia delta')
  assert.equal(afterImCleanup.imVia[chatSid], undefined, 'removed session ownership must be cleared from imVia')
})

test('real host review regressions: mail Google pending url backfill, phone write failure, and phone connecting transition', async (t) => {
  const prevId = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
  const prevSecret = process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = 'delta-google-client-id'
  process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = 'delta-google-client-secret'
  t.after(() => {
    if (prevId === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_ID = prevId
    if (prevSecret === undefined) delete process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET
    else process.env.DS_BOT_GOOGLE_OAUTH_CLIENT_SECRET = prevSecret
  })

  const { rt, home, call, stop } = startRealHost({
    version: 1,
    revision: 1,
    mainBotIds: ['bot-1'],
    bots: {
      'bot-1': { id: 'bot-1', name: 'Alice', color: 'blue', model: 'm1', createdAt: 1 },
    },
    rooms: {},
    agents: {},
    sections: [],
  })
  t.after(stop)

  const init = await call('state', { since: -1, models: '', liveVersions: {} })
  assert.equal(init.ok, true)
  const versions = { ...init.value.liveVersions }
  let rev = init.value.revision
  let modelsKey = init.value.modelsKey

  const poll = async () => {
    const res = await call('state', { since: rev, models: modelsKey, liveVersions: versions })
    assert.equal(res.ok, true)
    if (res.value.revision !== undefined) rev = res.value.revision
    if (res.value.modelsKey !== undefined) modelsKey = res.value.modelsKey
    if (res.value.liveVersions) Object.assign(versions, res.value.liveVersions)
    return res.value
  }

  // 1. Mail Google sign-in: pending.url backfill must bump connectors after initial googlePendings.set.
  const discoveryDoc = {
    issuer: 'https://accounts.google.com',
    authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    token_endpoint: 'https://oauth2.googleapis.com/token',
    jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
    response_types_supported: ['code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
  }
  rt.config.mail = {
    fetch: async (url) => {
      if (String(url).includes('.well-known/openid-configuration')) {
        return new Response(JSON.stringify(discoveryDoc), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('not found', { status: 404 })
    },
  }
  const connectorsBefore = rt.liveVersions.versionOf('connectors')
  const mailAdd = await call('mail-account-add', { google: true, address: 'alice@example.com' })
  assert.equal(mailAdd.ok, true)
  assert.ok(rt.liveVersions.versionOf('connectors') >= connectorsBefore + 2, 'beginGoogle must bump connectors again after populating pending.url')
  const afterMailAdd = await poll()
  assert.equal(afterMailAdd.liveDelta, true)
  assert.ok('connectors' in afterMailAdd, 'mail-account-add must deliver connectors delta')
  const mailPending = afterMailAdd.connectors?.mail?.pending?.find(entry => entry.address === 'alice@example.com')
  assert.ok(mailPending?.url?.startsWith('https://accounts.google.com/o/oauth2/v2/auth'), 'connectors delta must include populated Google OAuth URL')

  // 2. Phone write() failure: in-memory phone mutations must still invalidate phone domain via finally.
  const phoneJsonPath = join(home, 'phone.json')
  mkdirSync(phoneJsonPath, { recursive: true })
  const failedWrite = await call('phone-set', { on: true, mode: 'custom-relay', server: 'wss://relay.example.test/link' })
  assert.equal(failedWrite.ok, false, 'phone-set must fail when phone.json cannot be replaced')
  const afterFailedWrite = await poll()
  assert.equal(afterFailedWrite.liveDelta, true)
  assert.ok('phone' in afterFailedWrite, 'failed phone write() must still bump phone domain')
  assert.equal(afterFailedWrite.phone.on, true, 'delta poll must reflect mutated in-memory phone state after write() error')
  rmSync(phoneJsonPath, { recursive: true, force: true })
  await call('phone-set', { on: false })

  // 3. Phone connecting transition: startTailscaleLink must bump phone before runProbe() settles.
  let releaseProbe
  const probeHome = mkdtempSync(join(tmpdir(), 'ds-bot-phone-delta-'))
  const phoneCtx = fakeContext()
  const phoneRt = {
    home: probeHome,
    ctx: phoneCtx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: (...domains) => phoneRt.bumpLive?.(...domains),
  }
  installLiveVersions(phoneRt)
  installPhone(phoneRt, {
    probeTailscaleFn: () => new Promise((resolve) => {
      releaseProbe = () => resolve({ installed: true, running: false, error: 'Tailscale is not running on this computer' })
    }),
    probeSshFn: async () => ({ available: false }),
  })
  phoneRt.phoneServe(async (endpoint) => ({ ok: true, value: { endpoint, ok: true } }))
  t.after(async () => {
    releaseProbe?.()
    await phoneCtx.dispose()
    rmSync(probeHome, { recursive: true, force: true, maxRetries: 5 })
  })

  const phoneVersionBeforeSet = phoneRt.liveVersions.versionOf('phone')
  const connectingView = await phoneRt.phoneEndpoint('phone-set', { mode: 'tailscale', on: true })
  assert.equal(connectingView.status, 'connecting')
  assert.ok(phoneRt.liveVersions.versionOf('phone') >= phoneVersionBeforeSet + 2, 'startTailscaleLink must bump phone when entering connecting state')

  const phoneVersionBeforeOffline = phoneRt.liveVersions.versionOf('phone')
  releaseProbe()
  for (let i = 0; i < 40 && phoneRt.phoneView().status === 'connecting'; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const offlineView = phoneRt.phoneView()
  assert.equal(offlineView.status, 'offline')
  assert.ok(phoneRt.liveVersions.versionOf('phone') > phoneVersionBeforeOffline, 'probe failure must bump phone when transitioning to offline')
})

test('legacy clients without liveVersions keep models on revision updates, and remote deltas exclude cloudAuth', async (t) => {
  const harness = makeChannelHarness()
  t.after(harness.dispose)

  const initial = await harness.rt.channelCall('state', { since: -1, models: '' })
  assert.equal(initial.ok, true)
  assert.equal(Array.isArray(initial.value.models), true)
  const modelsKey = initial.value.modelsKey

  // Revision bump: legacy/mobile poll WITHOUT `liveVersions` must still receive `models`.
  await harness.rt.save()
  const legacyUpdate = await harness.rt.channelCall('state', { since: initial.value.revision, models: modelsKey })
  assert.equal(legacyUpdate.ok, true)
  assert.equal(Array.isArray(legacyUpdate.value.models), true, 'legacy/mobile clients without liveVersions must still receive models on revision updates')
  assert.equal(legacyUpdate.value.models.length, 2)

  // Remote delta must exclude `cloudAuth` and not advance remote liveKey on `cloudAuth` bumps.
  const remoteInit = await harness.rt.channelCall('state', { since: -1, models: '', liveVersions: {} }, undefined, true)
  assert.equal(remoteInit.ok, true)
  assert.equal('cloudAuth' in remoteInit.value, false, 'remote state must exclude cloudAuth')
  const remoteKeyBefore = remoteInit.value.liveKey
  harness.rt.bumpLive('cloudAuth')
  const remoteAfter = await harness.rt.channelCall('state', {
    since: remoteInit.value.revision,
    models: remoteInit.value.modelsKey,
    liveVersions: remoteInit.value.liveVersions,
  }, undefined, true)
  assert.equal(remoteAfter.ok, true)
  assert.equal(remoteAfter.value.liveKey, remoteKeyBefore, 'cloudAuth bump must not churn remote liveKey')
  assert.equal(remoteAfter.value.liveDelta, undefined)
})

test('mergeLiveRosterDelta and createTeamPull preserve roster reference when DAG-propagated delta field is equal', async () => {
  const store = createTeamStore({ storage: { getItem: () => null, setItem: () => {} } })
  const inboxValue = { count: 0, counts: { decide: 0, fix: 0, suggest: 0 }, items: [] }
  const replies = [
    {
      revision: 1,
      modelsKey: 'm1',
      liveKey: 'run-1:1',
      liveDelta: true,
      liveVersions: { work: 'run-1:1', inbox: 'run-1:1' },
      bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
      rooms: [],
      agents: [],
      sections: [],
      models: [{ ref: 'deepseek/v4' }],
      inbox: inboxValue,
      work: { bots: {}, approvals: [] },
    },
    {
      revision: 1,
      unchanged: true,
      liveKey: 'run-1:2',
      liveDelta: true,
      liveVersions: { work: 'run-1:2', inbox: 'run-1:2' },
      work: { bots: { 'bot-a': { turn: 1, tool: 'read' } }, approvals: [] },
      // Equal JSON content propagated by work -> inbox DAG:
      inbox: { count: 0, counts: { decide: 0, fix: 0, suggest: 0 }, items: [] },
    },
  ]

  const { pull } = createTeamPull({
    call: async () => replies.shift(),
    store,
  })

  assert.equal(await pull(), true)
  const rosterBefore = store.roster.getSnapshot()
  const inboxBefore = rosterBefore.inbox

  // `work` changed so pull returns true, but equal `inbox` must NOT replace roster snapshot or inbox reference.
  assert.equal(await pull(), true)
  assert.equal(store.roster.getSnapshot(), rosterBefore, 'equal DAG-propagated inbox must preserve roster snapshot reference')
  assert.equal(store.roster.getSnapshot().inbox, inboxBefore, 'equal DAG-propagated inbox must preserve inbox reference')
  assert.deepEqual(mergeLiveRosterDelta({ inbox: { count: 0, counts: { decide: 0, fix: 0, suggest: 0 }, items: [] } }, rosterBefore), {})
})

test('writable host ignores non-projection coordDb writes and bumps secrets on external refresh', async (t) => {
  const { rt, call, stop } = startRealHost({
    version: 1,
    revision: 1,
    mainBotIds: ['bot-a'],
    bots: {
      'bot-a': { id: 'bot-a', name: 'Alice', color: 'blue', model: 'm1', createdAt: 1 },
    },
    rooms: {},
    agents: {},
    sections: [],
  })
  t.after(stop)

  let liveVersions = {}
  let revision = -1
  let modelsKey = ''
  const poll = async () => {
    const res = await call('state', { since: revision, models: modelsKey, liveVersions })
    assert.equal(res.ok, true)
    const val = res.value
    if (val.revision !== undefined) revision = val.revision
    if (val.modelsKey !== undefined) modelsKey = val.modelsKey
    if (val.liveVersions) liveVersions = { ...liveVersions, ...val.liveVersions }
    return val
  }

  await poll()
  // Open coordDb and perform a baseline poll so lastCoordDb / lastCoordDbView initialize.
  const db = rt.coordDb
  await poll()

  // Insert an unrelated work row that does NOT change waiting/paused/delegations views.
  db.createWork({
    workId: 'w-unrelated-meta',
    kind: 'foreground',
    originKind: 'user',
    status: 'running',
    botId: 'bot-a',
    title: 'background metadata only',
  })
  const afterUnrelated = await poll()
  assert.equal(afterUnrelated.unchanged, true)
  assert.equal(afterUnrelated.liveDelta, undefined, 'writable coordDb writes that do not alter waiting/paused/delegations must not emit work/activity/inbox deltas')

  // External secret refresh must bump secrets.
  const secretsBefore = rt.liveVersions.versionOf('secrets')
  const refreshRes = await call('secret-refresh-external', {})
  assert.equal(refreshRes.ok, true)
  assert.ok(rt.liveVersions.versionOf('secrets') > secretsBefore, 'secret-refresh-external must bump secrets domain')

  // State save must also invalidate memoryNews (STATE_DERIVED_LIVE_DOMAINS).
  const memoryNewsBeforeSave = rt.liveVersions.versionOf('memoryNews')
  await rt.save()
  assert.ok(rt.liveVersions.versionOf('memoryNews') > memoryNewsBeforeSave, 'rt.save() must bump memoryNews domain')
})

test('resolveExternalForBot bumps secrets, work, and memoryNews on external status/value changes', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-ext-secret-delta-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['bot-a'],
    bots: {
      'bot-a': { id: 'bot-a', name: 'Alice', color: 'blue', model: 'm1', createdAt: 1 },
    },
    rooms: {},
    agents: {},
    sections: [],
  }))
  const modeFile = join(home, 'op-mode.txt')
  writeFileSync(modeFile, 'ok:val-1')
  const opScript = join(home, 'fake-op.mjs')
  writeFileSync(opScript, [
    "import { readFileSync } from 'node:fs'",
    `const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim()`,
    "if (mode.startsWith('ok:')) { process.stdout.write(mode.slice(3)); process.exit(0) }",
    "process.stderr.write(mode.slice(4) || 'op failed'); process.exit(1)",
  ].join('\n'))

  const ctx = fakeContext()
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, {
    home,
    secretProviders: { onepassword: { bin: process.execPath, binArgs: [opScript], tempDir: home } },
  })
  t.after(async () => {
    try { await ctx.dispose() } catch {}
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  let liveVersions = {}
  let revision = -1
  let modelsKey = ''
  const poll = async () => {
    const res = await call('state', { since: revision, models: modelsKey, liveVersions })
    assert.equal(res.ok, true)
    const val = res.value
    if (val.revision !== undefined) revision = val.revision
    if (val.modelsKey !== undefined) modelsKey = val.modelsKey
    if (val.liveVersions) liveVersions = { ...liveVersions, ...val.liveVersions }
    return val
  }

  await poll()
  const setRes = await call('secret-set', {
    name: 'EXT_DELTA_KEY',
    kind: 'external',
    reference: 'op://vault/item/field',
    purpose: 'delta test',
    scope: 'all',
  })
  assert.equal(setRes.ok, true)
  const afterSet = await poll()
  assert.equal(afterSet.secrets.find(s => s.name === 'EXT_DELTA_KEY')?.externalStatus, 'pending')

  // Resolving pending -> ready must bump secrets (and transitively work & memoryNews).
  const workBefore = rt.liveVersions.versionOf('work')
  const memBefore = rt.liveVersions.versionOf('memoryNews')
  const resolved = await rt.resolveExternalForBot('bot-a')
  assert.equal(resolved.resolved, 1)
  assert.ok(rt.liveVersions.versionOf('work') > workBefore, 'resolveExternalForBot must propagate to work')
  assert.ok(rt.liveVersions.versionOf('memoryNews') > memBefore, 'resolveExternalForBot must propagate to memoryNews')
  const afterResolve = await poll()
  assert.equal(afterResolve.liveDelta, true)
  assert.equal(afterResolve.secrets.find(s => s.name === 'EXT_DELTA_KEY')?.externalStatus, 'ready')

  // Re-resolving with identical cached value must not emit a spurious delta.
  const unchangedResolve = await rt.resolveExternalForBot('bot-a')
  assert.equal(unchangedResolve.resolved, 1)
  const afterNoopResolve = await poll()
  assert.equal(afterNoopResolve.liveDelta, undefined, 'unchanged external resolution must not bump secrets')

  // Invalidating + failing resolution must surface externalStatus: 'error'.
  writeFileSync(modeFile, 'err:provider down')
  const refreshRes = await call('secret-refresh-external', { resolve: true })
  assert.equal(refreshRes.ok, true)
  const afterFail = await poll()
  assert.equal(afterFail.liveDelta, true)
  assert.equal(afterFail.secrets.find(s => s.name === 'EXT_DELTA_KEY')?.externalStatus, 'error')
})

test('writable host coordDb changeVersion() detects external connection writes via PRAGMA data_version', async (t) => {
  const { rt, home, call, stop } = startRealHost({
    version: 1,
    revision: 1,
    mainBotIds: ['bot-1'],
    bots: {
      'bot-1': { id: 'bot-1', name: 'Alice', color: 'blue', model: 'm1', createdAt: 1 },
    },
    rooms: {},
    agents: {},
    sections: [],
  })
  let externalDb = null
  t.after(async () => {
    try { externalDb?.close() } catch {}
    await stop()
  })

  let liveVersions = {}
  let revision = -1
  let modelsKey = ''
  const poll = async () => {
    const res = await call('state', { since: revision, models: modelsKey, liveVersions })
    assert.equal(res.ok, true)
    const val = res.value
    if (val.revision !== undefined) revision = val.revision
    if (val.modelsKey !== undefined) modelsKey = val.modelsKey
    if (val.liveVersions) liveVersions = { ...liveVersions, ...val.liveVersions }
    return val
  }

  await poll()
  // Ensure the host's writable coordination DB handle is open and probed.
  const hostDb = rt.coordDb
  const verBefore = hostDb.changeVersion()
  assert.equal(typeof verBefore, 'string')
  await poll()
  const steady = await poll()
  assert.equal(steady.liveDelta, undefined, 'idle poll before external write must be unchanged')

  // Simulate another process writing directly to coordination.sqlite (e.g. lockBroken fallback)
  // without touching state.json or calling any method on the host's own DB handle.
  externalDb = openCoordinationDb({ home })
  const created = externalDb.createWork({
    workId: 'w-ext-paused',
    botId: 'bot-1',
    kind: 'task',
    originKind: 'user',
    title: 'External paused work',
    status: 'paused',
    pauseReason: 'no_progress',
  })
  assert.ok(created?.work?.workId)
  assert.notEqual(hostDb.changeVersion(), verBefore, 'writable changeVersion() must advance on external DB commit')

  const afterExternalPaused = await poll()
  assert.equal(afterExternalPaused.liveDelta, true, 'external coordDb paused work must trigger delta')
  assert.ok('work' in afterExternalPaused, 'external coordDb paused work must include work domain')
  assert.ok('inbox' in afterExternalPaused, 'external coordDb paused work must propagate to inbox')
  assert.ok(afterExternalPaused.work.paused.some(w => w.id === 'w-ext-paused'))

  // An external write that does not change waiting/paused/delegations must not emit a spurious delta.
  externalDb.createWork({
    workId: 'w-ext-running',
    botId: 'bot-1',
    kind: 'task',
    originKind: 'user',
    title: 'External running work',
    status: 'running',
  })
  const afterExternalNoop = await poll()
  assert.equal(afterExternalNoop.liveDelta, undefined, 'external write without projection change must not emit spurious delta')
})


