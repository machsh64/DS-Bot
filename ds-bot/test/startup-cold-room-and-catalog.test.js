// Regression tests for startup team-view loading and multi-room cold recovery storms:
// 1. models.js: parallel provider model listing, shared base-listing flight between
//    concurrent cold `syncModels()` and `prepareStateCatalog()`, and bounded cold
//    `prepareStateCatalog()` wait with `'live'` feed wakeup once late providers settle.
// 2. providers.js: O(1) `configEditor.configuration()` per repair pass regardless of
//    provider count, single-flight coalesced `repairRoutes()`, and unchanged-input skip
//    with automatic invalidation on settings mutations / events (#4771).
// 3. groups.js: default `HISTORY_TIMEOUT_MS` (20s, not 2s) on cold room evidence reads,
//    disposal-linked abort, bounded cross-room cold-read concurrency whose per-read
//    timeout starts after permit acquisition, and event-loop yields in `settleRoomBatches`.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { install as installModels } from '../src/host/models.js'
import { install as installProviders } from '../src/host/providers.js'
import { fakeContext, fakePiAiImageRequestTarget } from './fake-ctx.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeModelsRuntime({ providers, listModels, resolveModelInfo, config = {} }) {
  const warnings = []
  const feedEvents = []
  const ctx = fakeContext()
  ctx.llm = {
    listProviders: () => providers,
    listModels,
    ...(resolveModelInfo ? { resolveModelInfo } : {}),
  }
  const rt = {
    ctx,
    config,
    state: { bots: {}, rooms: {}, prefs: {} },
    save: () => {},
    warn: (...args) => warnings.push(format(...args)),
    publishFeed: (event, data) => feedEvents.push([event, data]),
    isLocalAgentRoute: id => id === 'claude-code',
    isLocalAgentRef: ref => typeof ref === 'string' && ref.startsWith('claude-code/'),
    isLocalAgentAvailable: () => true,
  }
  installModels(rt)
  return { rt, ctx, warnings, feedEvents }
}

test('models.readCatalog lists providers in parallel while preserving provider order and failure isolation', async () => {
  const started = []
  const gateP1 = deferred()
  const bothOthersStarted = deferred()
  let othersStarted = 0

  const { rt } = makeModelsRuntime({
    providers: [
      { id: 'p1', name: 'Provider One' },
      { id: 'p2', name: 'Provider Two' },
      { id: 'p3', name: 'Provider Three' },
    ],
    listModels: async (id) => {
      started.push(id)
      if (id === 'p1') {
        await gateP1.promise
        return [{ id: 'm1', name: 'M1' }]
      }
      othersStarted += 1
      if (othersStarted === 2) bothOthersStarted.resolve()
      if (id === 'p2') throw new Error('upstream timeout')
      return [{ id: 'm3', name: 'M3' }]
    },
  })

  const catalogPromise = rt.catalog({ fresh: true })
  // If listModels ran sequentially, p2 and p3 could never start while p1 is held.
  await bothOthersStarted.promise
  assert.deepEqual(started, ['p1', 'p2', 'p3'])
  gateP1.resolve()

  const entries = await catalogPromise
  assert.deepEqual(entries.map(e => e.ref), ['p1/m1', 'p3/m3'])
})

test('concurrent cold syncModels and prepareStateCatalog share one base provider listing without doubling calls', async () => {
  const listCalls = new Map()
  let missingKeyCalls = 0
  const localReasoningGate = deferred()
  const localReasoningStarted = deferred()

  const { rt } = makeModelsRuntime({
    providers: [
      { id: 'deepseek-account', name: 'DeepSeek Account' },
      { id: 'claude-code', name: 'Claude Code' },
    ],
    listModels: async (id) => {
      listCalls.set(id, (listCalls.get(id) ?? 0) + 1)
      await delay(10)
      return id === 'deepseek-account' ? [{ id: 'deepseek-chat' }] : [{ id: 'default' }]
    },
    resolveModelInfo: async (provider) => {
      if (provider === 'claude-code') {
        localReasoningStarted.resolve()
        await localReasoningGate.promise
        return { reasoning: { efforts: [{ id: 'high', name: 'High' }] } }
      }
      return { reasoning: { efforts: [{ id: 'medium', name: 'Medium' }] } }
    },
  })
  rt.state.bots = {
    b1: { id: 'b1', model: 'claude-code/default' },
    b2: { id: 'b2', model: 'deepseek-account/deepseek-chat' },
  }
  rt.missingKeys = async () => {
    missingKeyCalls += 1
    return new Set()
  }
  rt.syncRoomSessions = async () => {}

  // Simulate `channel.js` cold `state`: `bootstrap()` fires `void syncModels()` right
  // before `await prepareStateCatalog()`.
  const syncPromise = rt.syncModels()
  await rt.prepareStateCatalog()

  assert.equal(listCalls.get('deepseek-account'), 1, 'deepseek-account listModels must run once, not twice')
  assert.equal(listCalls.get('claude-code'), 1, 'claude-code listModels must run once, not twice')
  assert.equal(missingKeyCalls, 1, 'missingKeys must run once across shared base flight')
  // Cold preview finished without waiting for slow local-agent reasoning probe.
  assert.deepEqual(rt.cachedCatalog().map(e => e.ref), ['deepseek-account/deepseek-chat', 'claude-code/default'])
  assert.equal(rt.cachedCatalog().find(e => e.ref === 'claude-code/default')?.reasoning, undefined)

  await localReasoningStarted.promise
  localReasoningGate.resolve()
  await syncPromise

  assert.deepEqual(
    rt.cachedCatalog().find(e => e.ref === 'claude-code/default')?.reasoning?.efforts.map(e => e.id),
    ['high'],
  )

  // Explicit `fresh: true` still runs a brand-new provider listing.
  await rt.catalog({ fresh: true })
  assert.equal(listCalls.get('deepseek-account'), 2)
})

test('prepareStateCatalog returns within stateCatalogWaitMs when a provider hangs and wakes clients on late completion', async () => {
  const slowProvider = deferred()
  let listCalls = 0
  const { rt, feedEvents } = makeModelsRuntime({
    providers: [{ id: 'deepseek-account', name: 'DeepSeek Account' }],
    listModels: async () => {
      listCalls += 1
      await slowProvider.promise
      return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }]
    },
    config: { stateCatalogWaitMs: 35 },
  })

  const startedAt = Date.now()
  await rt.prepareStateCatalog()
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 500, `cold prepareStateCatalog should return promptly after wait budget, took ${elapsed}ms`)
  assert.deepEqual(rt.cachedCatalog(), [])
  assert.equal(feedEvents.length, 0)

  // A follow-up `state` call while the same cold preview has already timed out returns
  // immediately instead of stalling for another `stateCatalogWaitMs`.
  const secondStart = Date.now()
  await rt.prepareStateCatalog()
  assert.ok(Date.now() - secondStart < 25, 'follow-up prepareStateCatalog after timeout must not re-wait')

  slowProvider.resolve()
  const deadline = Date.now() + 2_000
  while (rt.cachedCatalog().length === 0 && Date.now() < deadline) {
    await delay(10)
  }
  await delay(30)
  assert.equal(listCalls, 1, 'preview and background warmup must share one base provider listing')
  assert.deepEqual(rt.cachedCatalog().map(e => e.ref), ['deepseek-account/deepseek-chat'])
  assert.equal(
    feedEvents.filter(([event]) => event === 'live').length,
    1,
    'late cold catalog completion must publish one live feed wakeup so open clients refresh models',
  )
})

test('prepareStateCatalog swallows late preview rejections cleanly after wait timeout', async () => {
  const slowMissingKeys = deferred()
  const { rt, warnings } = makeModelsRuntime({
    providers: [{ id: 'deepseek-account', name: 'DeepSeek Account' }],
    listModels: async () => [{ id: 'deepseek-chat' }],
    config: { stateCatalogWaitMs: 25 },
  })
  let failOnce = true
  rt.missingKeys = async () => {
    if (failOnce) {
      failOnce = false
      await slowMissingKeys.promise
      throw new Error('transient credentials failure')
    }
    return new Set()
  }

  await rt.prepareStateCatalog()
  slowMissingKeys.reject(new Error('late boom'))
  await delay(40)
  assert.ok(
    warnings.some(line => line.includes('cold model catalog preview failed')),
    'late background preview failure should be logged instead of becoming an unhandled rejection',
  )
})

test('prepareStateCatalog mid-flight dropCatalog() after timeout still warms replacement catalog and emits live wakeup', async () => {
  const firstListing = deferred()
  let call = 0
  const { rt, feedEvents } = makeModelsRuntime({
    providers: [{ id: 'deepseek-account', name: 'DeepSeek Account' }],
    listModels: async () => {
      call += 1
      if (call === 1) {
        await firstListing.promise
        return [{ id: 'stale-model', name: 'Stale Model' }]
      }
      return [{ id: 'fresh-model', name: 'Fresh Model' }]
    },
    config: { stateCatalogWaitMs: 30 },
  })

  await rt.prepareStateCatalog()
  assert.deepEqual(rt.cachedCatalog(), [])
  assert.equal(call, 1)

  // Invalidate while the timed-out cold flight is still pending (e.g. settings/document-updated
  // or providers.js repairStoredRoutes() calling rt.dropCatalog()).
  rt.dropCatalog()

  const deadline = Date.now() + 2_000
  while (rt.cachedCatalog().length === 0 && Date.now() < deadline) {
    await delay(10)
  }
  assert.deepEqual(rt.cachedCatalog().map(e => e.ref), ['deepseek-account/fresh-model'])
  assert.ok(
    feedEvents.some(([event]) => event === 'live'),
    'replacement cold warmup after mid-flight dropCatalog must publish a live feed wakeup',
  )

  // Settling the obsolete generation afterwards must not overwrite the fresh catalog.
  firstListing.resolve()
  await delay(30)
  assert.deepEqual(rt.cachedCatalog().map(e => e.ref), ['deepseek-account/fresh-model'])
})

test('dropCatalog() multi-tick burst after cold timeout debounces into one replacement listing', async () => {
  const firstListing = deferred()
  let listCalls = 0
  const { rt } = makeModelsRuntime({
    providers: [{ id: 'deepseek-account', name: 'DeepSeek Account' }],
    listModels: async () => {
      listCalls += 1
      if (listCalls === 1) {
        await firstListing.promise
        return [{ id: 'stale-model' }]
      }
      return [{ id: 'fresh-model' }]
    },
    config: { stateCatalogWaitMs: 25, coldCatalogRefreshDebounceMs: 40 },
  })

  await rt.prepareStateCatalog()
  assert.equal(listCalls, 1)

  // Simulate 4 adapter/settings invalidations arriving across separate ticks during startup.
  for (let i = 0; i < 4; i += 1) {
    rt.dropCatalog()
    await delay(8)
  }

  const deadline = Date.now() + 2_000
  while (rt.cachedCatalog().length === 0 && Date.now() < deadline) {
    await delay(10)
  }
  await delay(60)
  assert.equal(listCalls, 2, `4 multi-tick dropCatalog bursts must coalesce into 1 replacement listing, got ${listCalls - 1}`)
  assert.deepEqual(rt.cachedCatalog().map(e => e.ref), ['deepseek-account/fresh-model'])
  firstListing.resolve()
})

test('catalogEntriesDiffer compares answerable subsets so refused models never trigger duplicate live wakeups', async () => {
  let gate = null
  const { rt, feedEvents } = makeModelsRuntime({
    providers: [{ id: 'deepseek-account', name: 'DeepSeek Account' }],
    listModels: async () => {
      if (gate !== null) await gate.promise
      return [
        { id: 'refused-model', name: 'Refused Model' },
        { id: 'good-model', name: 'Good Model' },
      ]
    },
    config: { stateCatalogWaitMs: 25 },
  })
  // Record a refused route via the real routeRefused seam, then drop the catalog back
  // to cold state while `refused` retains the entry.
  await rt.routeRefused('deepseek-account/refused-model')
  rt.dropCatalog()
  feedEvents.length = 0

  gate = deferred()
  await rt.prepareStateCatalog()
  gate.resolve()
  const deadline = Date.now() + 2_000
  while (rt.cachedCatalog().length === 0 && Date.now() < deadline) {
    await delay(10)
  }
  await delay(30)
  assert.deepEqual(rt.cachedCatalog().map(e => e.ref), ['deepseek-account/good-model'])
  assert.equal(
    feedEvents.filter(([event]) => event === 'live').length,
    1,
    'full catalog commit matching the answerable preview must not emit a duplicate live wakeup',
  )
})

test('providers repairStoredRoutes reads configEditor.configuration() once per pass and skips unchanged steady-state polls (#4771)', async () => {
  const repairedCompat = {
    supportsDeveloperRole: false,
    supportsStore: false,
    maxTokensField: 'max_tokens',
    requiresReasoningContentOnAssistantMessages: true,
  }
  const userProviders = {}
  for (let i = 1; i <= 12; i += 1) {
    userProviders[`magpie-by-${i}`] = {
      displayName: `Magpie ${i}`,
      api: 'openai-completions',
      baseURL: `https://gateway-${i}.example.com/v1`,
      apiKeyEnv: `MAGPIE_${i}_API_KEY`,
      compat: { ...repairedCompat },
      models: [{ id: `m-${i}`, contextWindow: 128_000, maxTokens: 8_192 }],
    }
  }
  let revision = 1
  let piUser = { providers: structuredClone(userProviders) }
  let configReads = 0
  const writes = []
  const listeners = new Map()
  const emit = (name, ...args) => {
    for (const fn of listeners.get(name) ?? []) fn(...args)
  }
  const routes = () => Object.keys(piUser.providers)
  const services = {
    settings: {
      writable: true,
      describe: () => [
        { ns: 'llm-deepseek', revision: 0, value: {}, user: {}, base: {} },
        { ns: 'llm-pi-ai', revision, value: structuredClone(piUser), user: structuredClone(piUser), base: {} },
      ],
      mutate: async (ns, ops, expected) => {
        assert.equal(ns, 'llm-pi-ai')
        assert.equal(expected, revision)
        writes.push(ops)
        const next = structuredClone(piUser)
        for (const op of ops) {
          const parent = op.path.slice(0, -1).reduce((acc, key) => (acc[key] ??= {}), next)
          if (op.op === 'set') parent[op.path.at(-1)] = op.value
          else delete parent[op.path.at(-1)]
        }
        piUser = next
        revision += 1
        emit('settings/document-updated', ns)
      },
    },
    credentials: {
      describe: async () => ({ configured: true, writable: true }),
      set: async () => {},
      unset: async () => {},
    },
    configEditor: {
      configuration: () => {
        configReads += 1
        return [{ entry: { options: { id: 'llm-pi-ai' } }, inherited: { providers: {} } }]
      },
    },
  }
  const ctx = {
    effect: (fn) => { fn() },
    on: (name, fn) => {
      const set = listeners.get(name) ?? new Set()
      set.add(fn)
      listeners.set(name, set)
      return () => set.delete(fn)
    },
    get: name => services[name],
    llm: {
      listProviders: () => routes().map(id => ({ id, name: piUser.providers[id].displayName ?? id })),
      listModels: async id => piUser.providers[id]?.models ?? [],
      listConfigurableProviders: () => routes().map(id => ({
        provider: id,
        displayName: piUser.providers[id].displayName ?? id,
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', id],
        declared: true,
      })),
      imageRequestTarget: fakePiAiImageRequestTarget(() => routes()),
      discoverModels: async () => [],
    },
  }
  const rt = { ctx, state: { bots: {} } }
  installModels(rt)
  installProviders(rt)

  // Hammer missingKeys and providersView concurrently and sequentially.
  await Promise.all([
    rt.missingKeys(routes()),
    rt.missingKeys(routes()),
    rt.providersView(),
  ])
  for (let i = 0; i < 5; i += 1) {
    await rt.missingKeys(routes())
    await rt.providersView()
  }

  assert.equal(
    configReads,
    1,
    `expected exactly 1 configEditor.configuration() call across 12 providers and repeated polls, got ${configReads}`,
  )
  // Opening a single provider detail page reads raw inherited defaults once directly,
  // without re-running repairStoredRoutes across all 12 providers.
  await rt.providerDetail('magpie-by-1')
  assert.equal(configReads, 2)

  // Mutating settings directly (even without emitting an event) must still be detected and repaired.
  piUser.providers['local-ollama'] = {
    displayName: 'Local Ollama',
    api: 'openai-completions',
    baseURL: 'http://127.0.0.1:11434/v1',
    compat: { ...repairedCompat },
    models: [{ id: 'llama', contextWindow: 32_000 }],
  }
  revision += 1
  await rt.missingKeys(routes())
  assert.equal(writes.length, 1, 'newly added local route must receive the 4 MiB image budget repair')
  assert.equal(piUser.providers['local-ollama'].requestImageMaxBytes, 4 * 1024 * 1024)

  // Once the post-repair state settles clean, steady-state calls stop reading configEditor again.
  await rt.missingKeys(routes())
  const readsAfterConverge = configReads
  await rt.missingKeys(routes())
  await rt.providersView()
  assert.equal(configReads, readsAfterConverge, 'steady-state calls after repair must not re-read configEditor')
})

test('providers repairStoredRoutes does not cache a clean snapshot when configEditor.configuration() throws transiently', async () => {
  let revision = 1
  const piUser = {
    providers: {
      'local-vllm': {
        displayName: 'Local vLLM',
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:8000/v1',
        compat: {
          supportsDeveloperRole: false,
          supportsStore: false,
          maxTokensField: 'max_tokens',
          requiresReasoningContentOnAssistantMessages: true,
        },
        models: [{ id: 'qwen', contextWindow: 32_000 }],
      },
    },
  }
  let configCalls = 0
  let mutated = false
  const services = {
    settings: {
      writable: true,
      describe: () => [
        { ns: 'llm-deepseek', revision: 0, value: {}, user: {}, base: {} },
        {
          ns: 'llm-pi-ai',
          revision,
          value: structuredClone(piUser),
          user: structuredClone(piUser),
          // Schema-expanded base carries default 1 MiB, which would mask the 4 MiB backfill
          // while raw configEditor is unavailable.
          base: { providers: { 'local-vllm': { requestImageMaxBytes: 1 * 1024 * 1024 } } },
        },
      ],
      mutate: async (_ns, ops) => {
        mutated = true
        for (const op of ops) {
          const parent = op.path.slice(0, -1).reduce((acc, key) => (acc[key] ??= {}), piUser)
          parent[op.path.at(-1)] = op.value
        }
        revision += 1
      },
    },
    credentials: {
      describe: async () => ({ configured: true, writable: true }),
      set: async () => {},
      unset: async () => {},
    },
    configEditor: {
      configuration: () => {
        configCalls += 1
        if (configCalls === 1) throw new Error('transient config editor failure')
        return [{ entry: { options: { id: 'llm-pi-ai' } }, inherited: { providers: {} } }]
      },
    },
  }
  const ctx = {
    effect: (fn) => { fn() },
    on: () => () => {},
    get: name => services[name],
    llm: {
      listProviders: () => [{ id: 'local-vllm', name: 'Local vLLM' }],
      listModels: async () => piUser.providers['local-vllm'].models,
      listConfigurableProviders: () => [{
        provider: 'local-vllm',
        displayName: 'Local vLLM',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'local-vllm'],
        declared: true,
      }],
      imageRequestTarget: fakePiAiImageRequestTarget(() => ['local-vllm']),
      discoverModels: async () => [],
    },
  }
  const rt = { ctx, state: { bots: {} } }
  installModels(rt)
  installProviders(rt)

  // First pass hits transient configEditor throw -> falls back conservatively (no write),
  // but must NOT poison the clean repair snapshot.
  await rt.missingKeys(['local-vllm'])
  assert.equal(configCalls, 1)
  assert.equal(mutated, false)

  // Second pass retries configEditor, succeeds, and applies the 4 MiB backfill.
  await rt.missingKeys(['local-vllm'])
  assert.equal(configCalls, 2)
  assert.equal(mutated, true)
  assert.equal(piUser.providers['local-vllm'].requestImageMaxBytes, 4 * 1024 * 1024)
})

test('providers repairStoredRoutes does not cache a clean snapshot on malformed non-throwing configEditor output', async () => {
  let revision = 1
  const piUser = {
    providers: {
      'local-lmstudio': {
        displayName: 'Local LM Studio',
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:1234/v1',
        compat: {
          supportsDeveloperRole: false,
          supportsStore: false,
          maxTokensField: 'max_tokens',
          requiresReasoningContentOnAssistantMessages: true,
        },
        models: [{ id: 'qwen', contextWindow: 32_000 }],
      },
    },
  }
  let configCalls = 0
  let mutated = false
  const services = {
    settings: {
      writable: true,
      describe: () => [
        { ns: 'llm-deepseek', revision: 0, value: {}, user: {}, base: {} },
        {
          ns: 'llm-pi-ai',
          revision,
          value: structuredClone(piUser),
          user: structuredClone(piUser),
          base: { providers: { 'local-lmstudio': { requestImageMaxBytes: 1 * 1024 * 1024 } } },
        },
      ],
      mutate: async (_ns, ops) => {
        mutated = true
        for (const op of ops) {
          const parent = op.path.slice(0, -1).reduce((acc, key) => (acc[key] ??= {}), piUser)
          parent[op.path.at(-1)] = op.value
        }
        revision += 1
      },
    },
    credentials: {
      describe: async () => ({ configured: true, writable: true }),
      set: async () => {},
      unset: async () => {},
    },
    configEditor: {
      configuration: () => {
        configCalls += 1
        // First pass returns malformed array `inherited` without throwing.
        if (configCalls === 1) return [{ entry: { options: { id: 'llm-pi-ai' } }, inherited: [] }]
        return [{ entry: { options: { id: 'llm-pi-ai' } }, inherited: { providers: {} } }]
      },
    },
  }
  const ctx = {
    effect: (fn) => { fn() },
    on: () => () => {},
    get: name => services[name],
    llm: {
      listProviders: () => [{ id: 'local-lmstudio', name: 'Local LM Studio' }],
      listModels: async () => piUser.providers['local-lmstudio'].models,
      listConfigurableProviders: () => [{
        provider: 'local-lmstudio',
        displayName: 'Local LM Studio',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'local-lmstudio'],
        declared: true,
      }],
      imageRequestTarget: fakePiAiImageRequestTarget(() => ['local-lmstudio']),
      discoverModels: async () => [],
    },
  }
  const rt = { ctx, state: { bots: {} } }
  installModels(rt)
  installProviders(rt)

  await rt.missingKeys(['local-lmstudio'])
  assert.equal(configCalls, 1)
  assert.equal(mutated, false)

  await rt.missingKeys(['local-lmstudio'])
  assert.equal(configCalls, 2)
  assert.equal(mutated, true)
  assert.equal(piUser.providers['local-lmstudio'].requestImageMaxBytes, 4 * 1024 * 1024)
})

function makeColdRoomHarness(t, { roomCount = 1, config = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-cold-room-'))
  const ctx = fakeContext()
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(format(...args))
  const rooms = {}
  for (let i = 1; i <= roomCount; i += 1) {
    const id = `session-room-${i}`
    rooms[id] = {
      id,
      name: `Room ${i}`,
      members: ['bot-1'],
      mode: 'everyone',
      sessions: { 'bot-1': `session-member-${i}` },
      log: [],
      seq: 0,
    }
  }
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-chat' }],
      resolveModelInfo: async () => ({}),
    },
    agents: new Map(),
    sessions: {
      get: () => undefined,
      flush: async () => true,
    },
    sessionQuery: {
      observeSession: async () => ({ source: 'prepared', events: [], [Symbol.dispose]() {} }),
    },
  })
  const rt = createRuntime(ctx, { home, browserExecutablePath: process.execPath, ...config })
  rt.state.bots = { 'bot-1': { id: 'bot-1', name: 'Bot 1', model: 'deepseek/deepseek-chat' } }
  rt.state.rooms = rooms
  rt.roomOf = id => rt.state.rooms[id]
  rt.botOf = id => rt.state.bots[id]
  rt.sessionOfRoom = room => room.id

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  return { rt, ctx, warnings, roomIds: Object.keys(rooms) }
}

test('groups cold room recovery bounds concurrent reads and starts per-read timeout after acquiring a permit', async (t) => {
  // 7 cold rooms with concurrency=2 and per-read work=70ms takes ~280ms end-to-end.
  // With roomEvidenceTimeoutMs=160ms, queued rooms would falsely time out if their
  // deadline started before acquiring a permit.
  const { rt, warnings, roomIds } = makeColdRoomHarness(t, {
    roomCount: 7,
    config: { roomEvidenceTimeoutMs: 160, coldRoomEvidenceConcurrency: 2 },
  })
  let inFlight = 0
  let maxInFlight = 0
  let completed = 0

  rt.readSessionEvidence = async (_sid, signal) => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      await new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('session observation was aborted'))
          return
        }
        const timer = setTimeout(resolve, 70)
        const onAbort = () => {
          clearTimeout(timer)
          reject(new Error('session observation was aborted'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
      })
      completed += 1
      return { status: 'ok', events: [], persisted: true, source: 'persisted' }
    } finally {
      inFlight -= 1
    }
  }

  await Promise.all(roomIds.map(id => rt.recoverPendingRoomLedgerDispatches(id)))

  assert.equal(maxInFlight, 2, `peak concurrent cold room reads must be capped at 2, got ${maxInFlight}`)
  assert.equal(completed, 7, 'all 7 cold rooms must finish without queued timeout aborts')
  assert.equal(
    warnings.filter(line => line.includes('deferring cold room turn reconstruction')).length,
    0,
    `expected zero cold reconstruction deferral warnings, got:\n${warnings.join('\n')}`,
  )
})

test('groups cold room recovery default timeout exceeds 2s and aborts immediately on plugin disposal', async (t) => {
  // Part A: real >2s cold read completes cleanly under default HISTORY_TIMEOUT_MS (20s).
  const { rt: slowRt, warnings: slowWarnings, roomIds: slowRooms } = makeColdRoomHarness(t, { roomCount: 1 })
  let slowAborted = false
  slowRt.readSessionEvidence = async (_sid, signal) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 2_150)
      signal?.addEventListener('abort', () => {
        slowAborted = true
        clearTimeout(timer)
        reject(new Error('session observation was aborted'))
      }, { once: true })
    })
    return { status: 'ok', events: [], persisted: true, source: 'persisted' }
  }
  await slowRt.recoverPendingRoomLedgerDispatches(slowRooms[0])
  assert.equal(slowAborted, false, 'a 2.15s cold room evidence read must not abort at the old 2s cliff')
  assert.equal(slowWarnings.length, 0)

  // Part B: plugin disposal immediately aborts active and permit-queued reads without hanging or warning.
  const { rt, ctx, warnings, roomIds } = makeColdRoomHarness(t, {
    roomCount: 4,
    config: { coldRoomEvidenceConcurrency: 1 },
  })
  const firstEntered = deferred()
  let observedSignal
  rt.readSessionEvidence = async (_sid, signal) => {
    observedSignal = signal
    firstEntered.resolve()
    await new Promise((_resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('session observation was aborted'))
        return
      }
      signal?.addEventListener('abort', () => reject(new Error('session observation was aborted')), { once: true })
    })
  }

  const pending = Promise.all(roomIds.map(id => rt.recoverPendingRoomLedgerDispatches(id)))
  await firstEntered.promise
  assert.equal(observedSignal.aborted, false)

  const disposeStart = Date.now()
  await ctx.dispose()
  await pending
  assert.equal(observedSignal.aborted, true, 'disposal must abort in-flight cold evidence read immediately')
  assert.ok(Date.now() - disposeStart < 1_000, 'disposal must release queued cold-read permits promptly')
  assert.equal(warnings.length, 0, `disposal must not emit spurious warnings, got: ${warnings.join('\n')}`)
})

test('settleRoomBatches yields between rooms so event-loop callbacks interleave during startup', async (t) => {
  const { rt, roomIds } = makeColdRoomHarness(t, { roomCount: 3 })
  const trace = []
  let interleaved = false
  rt.readSessionEvidence = async (sid) => {
    trace.push(`read:${sid}`)
    if (sid === roomIds[0] && !interleaved) {
      interleaved = true
      setImmediate(() => trace.push('http-tick'))
    }
    return { status: 'ok', events: [], persisted: true, source: 'persisted' }
  }

  await rt.settleRoomBatches()
  const idxFirst = trace.indexOf(`read:${roomIds[0]}`)
  const idxTick = trace.indexOf('http-tick')
  const idxSecond = trace.indexOf(`read:${roomIds[1]}`)
  assert.ok(idxFirst >= 0 && idxTick > idxFirst && idxSecond > idxTick, `expected event-loop tick between rooms, got ${JSON.stringify(trace)}`)
})

test('settleRoomBatches reconciles urgent rooms before slow idle rooms and bounds idle startup sweep without aborting reads', async (t) => {
  const { rt, roomIds } = makeColdRoomHarness(t, {
    roomCount: 4,
    config: { startupIdleRoomSweepBudgetMs: 60, roomEvidenceTimeoutMs: 5_000 },
  })
  // Mark room 4 as urgent via a pending secret request; room 1 only has a settled
  // historical secret request (must stay idle, not urgent).
  rt.state.secretRequests = {
    'bot-1': [
      { id: 'sr-settled', roomId: roomIds[0], status: 'answered', answerDelivered: true },
      { id: 'sr-1', roomId: roomIds[3], status: 'pending' },
    ],
  }
  // Ensure classification never triggers synchronous `rt.ledger.records()` on uncached cold books.
  const origIsCached = rt.ledger?.isCached?.bind(rt.ledger)
  const origRecords = rt.ledger?.records?.bind(rt.ledger)
  let syncColdLedgerReads = 0
  if (rt.ledger && origIsCached && origRecords) {
    rt.ledger.records = (book) => {
      if (!origIsCached(book)) syncColdLedgerReads += 1
      return origRecords(book)
    }
  }
  const slowGate = deferred()
  let slowAborted = false
  let secretRecoveryRanAt = -1
  const readOrder = []
  let slowFinished = false

  rt.recoverGroupSecretAnswers = async () => {
    secretRecoveryRanAt = readOrder.length
    return new Set()
  }
  rt.readSessionEvidence = async (sid, signal) => {
    readOrder.push(sid)
    if (sid === roomIds[3]) {
      return { status: 'ok', events: [], persisted: true, source: 'persisted' }
    }
    if (sid === roomIds[0]) {
      await new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => {
          slowAborted = true
          reject(new Error('session observation was aborted'))
        }, { once: true })
        void slowGate.promise.then(resolve)
      })
      slowFinished = true
    }
    return { status: 'ok', events: [], persisted: true, source: 'persisted' }
  }

  const startedAt = Date.now()
  await rt.settleRoomBatches()
  const elapsed = Date.now() - startedAt

  assert.equal(readOrder[0], roomIds[3], 'urgent room must be recovered before slow idle rooms')
  assert.equal(secretRecoveryRanAt, 1, 'saved group secret/work reconciliation must run right after urgent rooms, before idle sweep')
  assert.equal(syncColdLedgerReads, 0, 'startup room classification must not synchronously open uncached cold ledger books')
  assert.ok(elapsed < 500, `settleRoomBatches must return after startupIdleRoomSweepBudgetMs, took ${elapsed}ms`)
  assert.equal(slowAborted, false, 'handing off an in-flight idle room past startup budget must NOT abort its cold read')

  // Let the handed-off idle room finish in background and verify it completes cleanly.
  slowGate.resolve()
  const deadline = Date.now() + 2_000
  while (!slowFinished && Date.now() < deadline) {
    await delay(10)
  }
  assert.equal(slowFinished, true, 'handed-off idle cold room read must finish warming in background')
})

test('same-session interactive stopRoomWork shares the active cold-read permit until every joined caller settles', async (t) => {
  const { rt, roomIds } = makeColdRoomHarness(t, {
    roomCount: 2,
    config: { coldRoomEvidenceConcurrency: 1, roomEvidenceTimeoutMs: 5_000 },
  })
  const firstGate = deferred()
  const secondGate = deferred()
  const firstEntered = deferred()
  const secondEnteredSameSession = deferred()
  let room0Reads = 0
  let room1Entered = false

  rt.readSessionEvidence = async (sid) => {
    if (sid === roomIds[0]) {
      room0Reads += 1
      if (room0Reads === 1) {
        firstEntered.resolve()
        await firstGate.promise
      } else if (room0Reads === 2) {
        secondEnteredSameSession.resolve()
        await secondGate.promise
      }
      return { status: 'ok', events: [], persisted: true, source: 'persisted' }
    }
    room1Entered = true
    return { status: 'ok', events: [], persisted: true, source: 'persisted' }
  }

  // Fill the single cold-read permit with room 0's background recovery.
  const recovery = rt.recoverPendingRoomLedgerDispatches(roomIds[0])
  await firstEntered.promise

  // Queue another distinct room (room 1) behind the single permit.
  const room1Recovery = rt.recoverPendingRoomLedgerDispatches(roomIds[1])

  // While room 0 holds the only permit, an interactive stopRoomWork on the SAME room
  // must enter readSessionEvidence immediately (coalescing via sessionQuery.observeSession).
  const stopPromise = rt.stopRoomWork(roomIds[0])
  await Promise.race([
    secondEnteredSameSession.promise,
    delay(500).then(() => {
      throw new Error('same-session stopRoomWork blocked behind its own active cold-read permit')
    }),
  ])

  // Even after the original permit holder (recovery) settles first, the shared permit must
  // stay held until the joined stopRoomWork also settles, so room 1 cannot exceed cap=1.
  firstGate.resolve()
  await recovery
  await delay(30)
  assert.equal(room1Entered, false, 'shared session permit must not release to another room while joined stopRoomWork is still active')

  // Once the joined stopRoomWork finishes, the permit releases and room 1 proceeds.
  secondGate.resolve()
  await Promise.all([stopPromise, room1Recovery])
  assert.equal(room0Reads, 2)
  assert.equal(room1Entered, true)
})
