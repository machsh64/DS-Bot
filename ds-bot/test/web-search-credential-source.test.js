import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { apply, routeOf } from '../web-search.js'

// A gateway base URL in any launch-environment layer (process env, project .env, user
// .env) makes an env-sourced DEEPSEEK_API_KEY the gateway's key, never an official
// api.deepseek.com key. The snapshot is the real DSH layered one because get() exposes
// only the winning layer while the credential provider can still fall back to a lower one.
const OFFICIAL_BASE = 'https://api.deepseek.com'
const GATEWAY_BASE = 'https://gateway.corp.example/v1'
const KEY_REF = 'DEEPSEEK_API_KEY'
const CREDENTIAL_VALUE = 'test-credential-value'
const SETTINGS_NS = 'llm-deepseek-api-key'

const defaultDirectory = [{ provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: SETTINGS_NS, settingsPath: [] }]

const snapshotOf = (layers = {}) => createLaunchEnvironmentSnapshot([
  { source: 'process', values: layers.process ?? {} },
  { source: 'project-env', values: layers['project-env'] ?? layers.project ?? {} },
  { source: 'user-env', values: layers['user-env'] ?? layers.user ?? {} },
])

const gatewayEnv = () => ({
  user: { DEEPSEEK_BASE_URL: GATEWAY_BASE, [KEY_REF]: CREDENTIAL_VALUE },
})

const credentialAt = (source, extra = {}) => ({
  describe: async () => ({ configured: true, ...(source === undefined ? {} : { source }), ...extra }),
  resolve: async () => ({ value: CREDENTIAL_VALUE, ...(source === undefined ? {} : { source }), ...extra }),
})

const DS_HIT = { results: [{ title: 'D', url: 'https://d.example/', snippet: 'delta', summary: 'longer delta', content: '', site_name: 'D site', site_icon: 'https://d.example/icon.png', date: '2026-11-01T00:00:00+00:00' }] }
const KIMI_HIT = { search_results: [{ title: 'A', url: 'https://a.example/', snippet: 'alpha', date: '2026-10-01' }] }

const stubFetch = (t, answer = () => DS_HIT) => {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify(answer()), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  t.after(() => { globalThis.fetch = real })
  return calls
}

function harness({
  provider = 'deepseek-official',
  model = 'deepseek-chat',
  profile = { baseURL: OFFICIAL_BASE },
  directory = defaultDirectory,
  layers,
  snapshot,
  omitLaunchEnvironment = false,
  describe,
  resolve,
} = {}) {
  let registered
  const calls = { describe: [], resolve: [] }
  const launchEnvironment = omitLaunchEnvironment ? undefined : (snapshot ?? snapshotOf(layers))
  const ctx = {
    get: (name) => ({
      agents: { currentInitiator: () => ({ session: { id: 'sess-1', requestContext: () => ({ provider, model }) } }) },
      llm: { listConfigurableProviders: () => directory },
      settings: { describe: () => (profile === null || profile === undefined ? [] : [{ ns: SETTINGS_NS, value: profile }]) },
      launchEnvironment,
      credentials: {
        describe: async (ref) => { calls.describe.push(ref); return describe ? describe(ref) : { configured: true, source: 'file' } },
        resolve: async (ref) => { calls.resolve.push(ref); return resolve ? resolve(ref) : { value: CREDENTIAL_VALUE, source: 'file' } },
      },
    })[name],
    web: {
      registerSearchProvider: p => { registered = p },
      fetch: async () => { throw new Error('keyless fallback must not run') },
    },
  }
  apply(ctx, { fallback: false })
  return { ctx, provider: registered, calls }
}

async function assertBlocked(provider, fetches, label, reasonPattern = /DEEPSEEK_BASE_URL/) {
  await assert.rejects(() => provider.search({ query: 'test query' }), (error) => {
    assert.equal(error?.code, 'WEB_SEARCH_UNAVAILABLE', `${label}: native search must fail`)
    assert.match(error.message, reasonPattern, `${label}: the error names the blocking reason`)
    return true
  })
  assert.equal(fetches.length, 0, `${label}: no request may reach api.deepseek.com`)
}

test('web-search blocks env-layer DeepSeek keys behind a gateway URL even when the route resolves to the official endpoint', async (t) => {
  const fetches = stubFetch(t)
  const scenarios = [
    { label: 'Settings official', profile: { baseURL: OFFICIAL_BASE }, layers: gatewayEnv() },
    { label: 'process official', profile: null, layers: { process: { DEEPSEEK_BASE_URL: OFFICIAL_BASE }, ...gatewayEnv() } },
    { label: 'project-env official', profile: null, layers: { 'project-env': { DEEPSEEK_BASE_URL: OFFICIAL_BASE }, ...gatewayEnv() } },
  ]
  for (const scenario of scenarios) {
    for (const source of ['env', 'project-env', 'user-env', '', '   ', ' user-env ', 'USER-ENV', undefined]) {
      const { provider } = harness({ ...scenario, ...credentialAt(source) })
      await assertBlocked(provider, fetches, `${scenario.label} / source ${JSON.stringify(source)}`)
    }
  }
  assert.equal(fetches.length, 0)
})

test('web-search rejects non-writable credentials and fail-closed describe errors under a gateway env URL', async (t) => {
  const fetches = stubFetch(t)

  const readOnly = harness({ layers: gatewayEnv(), profile: { baseURL: OFFICIAL_BASE }, ...credentialAt('file', { writable: false }) })
  await assertBlocked(readOnly.provider, fetches, 'writable:false')

  const readOnlyDescribe = harness({
    layers: gatewayEnv(),
    profile: { baseURL: OFFICIAL_BASE },
    describe: async () => ({ configured: true, source: 'file', writable: false }),
    resolve: async () => ({ value: CREDENTIAL_VALUE, source: 'file' }),
  })
  await assertBlocked(readOnlyDescribe.provider, fetches, 'writable:false from describe only')

  const readOnlyBare = harness({
    layers: gatewayEnv(),
    profile: { baseURL: OFFICIAL_BASE },
    describe: async () => ({ configured: true, writable: false }),
    resolve: async () => ({ value: CREDENTIAL_VALUE, source: 'file' }),
  })
  await assertBlocked(readOnlyBare.provider, fetches, 'writable:false from describe without source')

  const readOnlyResolve = harness({
    layers: gatewayEnv(),
    profile: { baseURL: OFFICIAL_BASE },
    describe: async () => ({ configured: true, source: 'file', writable: true }),
    resolve: async () => ({ value: CREDENTIAL_VALUE, source: 'file', writable: false }),
  })
  await assertBlocked(readOnlyResolve.provider, fetches, 'writable:false from resolve only')

  const describeThrows = harness({
    layers: gatewayEnv(),
    profile: { baseURL: OFFICIAL_BASE },
    describe: async () => { throw new Error('credential store unavailable') },
    resolve: async () => ({ value: CREDENTIAL_VALUE, source: 'file' }),
  })
  await assertBlocked(describeThrows.provider, fetches, 'describe throws', /credential store unavailable/)

  // A resolve() source that disagrees with describe() is refused too.
  const mismatched = harness({
    layers: gatewayEnv(),
    profile: { baseURL: OFFICIAL_BASE },
    describe: async () => ({ configured: true, source: 'file' }),
    resolve: async () => ({ value: CREDENTIAL_VALUE, source: 'user-env' }),
  })
  await assertBlocked(mismatched.provider, fetches, 'describe file vs resolve user-env')

  assert.equal(fetches.length, 0)
})

test('web-search still allows persistent file/vault credentials behind a gateway env URL', async (t) => {
  const fetches = stubFetch(t)
  for (const pass of [{ source: 'file' }, { source: 'vault', writable: true }]) {
    const { provider } = harness({
      layers: gatewayEnv(),
      profile: { baseURL: OFFICIAL_BASE },
      ...credentialAt(pass.source, pass.writable === undefined ? {} : { writable: pass.writable }),
    })
    const result = await provider.search({ query: 'deepseek search' })
    assert.ok(result.sources.length > 0, `${pass.source} must search`)
    assert.equal(result.sources[0].url, 'https://d.example/')
  }
  assert.equal(fetches.length, 2)
  assert.equal(fetches[0].url, 'https://api.deepseek.com/v1/tools/search')
  assert.equal(fetches[0].init.headers.authorization, `Bearer ${CREDENTIAL_VALUE}`)
})

test('web-search keeps the injected launchEnvironment snapshot authoritative and falls back to process.env only when the slot is absent', async (t) => {
  const fetches = stubFetch(t)
  const savedBase = process.env.DEEPSEEK_BASE_URL
  const savedKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_BASE_URL = GATEWAY_BASE
  process.env.DEEPSEEK_API_KEY = CREDENTIAL_VALUE
  try {
    // Missing slot: treat the inherited process env as the process layer.
    const envKey = harness({ omitLaunchEnvironment: true, profile: { baseURL: OFFICIAL_BASE }, ...credentialAt('env') })
    await assertBlocked(envKey.provider, fetches, 'process.env fallback / env key')
    const bare = harness({ omitLaunchEnvironment: true, profile: null, ...credentialAt('env') })
    assert.equal(routeOf(bare.ctx).baseURL, GATEWAY_BASE)

    const fileKey = harness({ omitLaunchEnvironment: true, profile: { baseURL: OFFICIAL_BASE }, ...credentialAt('file') })
    assert.ok((await fileKey.provider.search({ query: 'q' })).sources.length > 0)

    // An injected snapshot wins: host process.env must not leak into the gate or the route.
    const snapshotWins = harness({ layers: { process: {} }, profile: { baseURL: OFFICIAL_BASE }, ...credentialAt('env') })
    assert.ok((await snapshotWins.provider.search({ query: 'q' })).sources.length > 0)
    const snapshotBase = harness({ layers: { process: {} }, profile: null, ...credentialAt('env') })
    assert.equal(routeOf(snapshotBase.ctx).baseURL, 'https://api.deepseek.com/anthropic')
  } finally {
    if (savedBase === undefined) delete process.env.DEEPSEEK_BASE_URL
    else process.env.DEEPSEEK_BASE_URL = savedBase
    if (savedKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = savedKey
  }
  assert.equal(fetches.length, 2)
})

test('web-search keeps pure official DeepSeek search working, including an env-sourced key', async (t) => {
  const fetches = stubFetch(t)
  const official = harness({
    layers: { process: { DEEPSEEK_BASE_URL: OFFICIAL_BASE } },
    profile: { baseURL: OFFICIAL_BASE },
    ...credentialAt('env'),
  })
  const result = await official.provider.search({ query: 'official' })
  assert.ok(result.sources.length > 0)
  assert.equal(fetches[0].url, 'https://api.deepseek.com/v1/tools/search')
  assert.equal(fetches[0].init.headers.authorization, `Bearer ${CREDENTIAL_VALUE}`)
})

test('a gateway DEEPSEEK_BASE_URL does not disable an unrelated search provider', async (t) => {
  const fetches = stubFetch(t, () => KIMI_HIT)
  const directory = [{ provider: 'moonshotai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'moonshotai'] }]
  const kimi = harness({
    provider: 'moonshotai',
    model: 'kimi-k3',
    profile: null,
    directory,
    layers: gatewayEnv(),
    ...credentialAt('env'),
  })
  const kimiResult = await kimi.provider.search({ query: 'kimi' })
  assert.equal(kimiResult.sources[0].url, 'https://a.example/')
  assert.equal(fetches.length, 1)
  assert.match(fetches[0].url, /^https:\/\/api\.moonshot\.ai\//)
})

test('web-search fails closed when the route switches to a gateway or its apiKeyEnv changes during resolve()', async (t) => {
  const fetches = stubFetch(t)

  const profile = { baseURL: OFFICIAL_BASE }
  let release
  const gate = new Promise(resolve => { release = resolve })
  let markStarted
  const started = new Promise(resolve => { markStarted = resolve })
  const { provider } = harness({
    layers: gatewayEnv(),
    profile,
    describe: async () => ({ configured: true, source: 'file' }),
    resolve: async () => { markStarted(); await gate; return { value: CREDENTIAL_VALUE, source: 'file' } },
  })
  const pending = provider.search({ query: 'switch to gateway' })
  await started
  profile.baseURL = GATEWAY_BASE
  release()
  await assert.rejects(() => pending, error => error?.code === 'WEB_SEARCH_UNAVAILABLE' && /route changed/i.test(error.message))
  assert.equal(fetches.length, 0)

  const profile2 = { baseURL: OFFICIAL_BASE, apiKeyEnv: KEY_REF }
  let release2
  const gate2 = new Promise(resolve => { release2 = resolve })
  let markStarted2
  const started2 = new Promise(resolve => { markStarted2 = resolve })
  const { provider: provider2 } = harness({
    layers: gatewayEnv(),
    profile: profile2,
    describe: async () => ({ configured: true, source: 'file' }),
    resolve: async () => { markStarted2(); await gate2; return { value: CREDENTIAL_VALUE, source: 'file' } },
  })
  const pending2 = provider2.search({ query: 'switch ref' })
  await started2
  profile2.apiKeyEnv = 'CORP_DEEPSEEK_KEY'
  release2()
  await assert.rejects(() => pending2, error => error?.code === 'WEB_SEARCH_UNAVAILABLE' && /route changed/i.test(error.message))
  assert.equal(fetches.length, 0)

  // The route can also change while the credential metadata lookup is pending.
  const profile3 = { baseURL: OFFICIAL_BASE }
  let release3
  const gate3 = new Promise(resolve => { release3 = resolve })
  let markStarted3
  const started3 = new Promise(resolve => { markStarted3 = resolve })
  const { provider: provider3 } = harness({
    layers: gatewayEnv(),
    profile: profile3,
    describe: async () => { markStarted3(); await gate3; return { configured: true, source: 'file' } },
    resolve: async () => ({ value: CREDENTIAL_VALUE, source: 'file' }),
  })
  const pending3 = provider3.search({ query: 'switch during describe' })
  await started3
  profile3.baseURL = GATEWAY_BASE
  release3()
  await assert.rejects(() => pending3, error => error?.code === 'WEB_SEARCH_UNAVAILABLE' && /route changed/i.test(error.message))
  assert.equal(fetches.length, 0)
})
