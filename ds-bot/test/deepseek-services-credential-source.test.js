import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { install } from '../src/host/deepseek-services.js'

// A gateway base URL in any launch-environment layer (process env, project .env or the
// user .env) means an env-sourced DEEPSEEK_API_KEY is that gateway's key, never an
// official API key. The snapshot is the real DSH layered one because `get()` only
// exposes the winning layer while the credential provider can still fall back to a
// lower layer.
const OFFICIAL_BASE = 'https://api.deepseek.com'
const GATEWAY_BASE = 'https://gateway.corp.example/v1'
const KEY_REF = 'DEEPSEEK_API_KEY'
const CREDENTIAL_VALUE = 'test-credential-value'

const OFFICIAL_SETTINGS = 'llm-deepseek-api-key'
const defaultDirectory = [{ provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: OFFICIAL_SETTINGS, settingsPath: [] }]

const snapshotOf = (layers = {}) => createLaunchEnvironmentSnapshot([
  { source: 'process', values: layers.process ?? {} },
  { source: 'project-env', values: layers['project-env'] ?? layers.project ?? {} },
  { source: 'user-env', values: layers['user-env'] ?? layers.user ?? {} },
])

const gatewayEnv = () => ({
  user: { DEEPSEEK_BASE_URL: GATEWAY_BASE, [KEY_REF]: CREDENTIAL_VALUE },
})

// A credential described/returned with the given effective source layer. `undefined`
// means the provider omitted the field (fail-closed under a gateway env URL).
const credentialAt = (source, extra = {}) => ({
  describe: async () => ({ configured: true, ...(source === undefined ? {} : { source }), ...extra }),
  resolve: async () => ({ value: CREDENTIAL_VALUE, ...(source === undefined ? {} : { source }), ...extra }),
})

const wav = (dataBytes = 4) => {
  const bytes = new Uint8Array(44 + dataBytes)
  const view = new DataView(bytes.buffer)
  bytes.set([82, 73, 70, 70]) // RIFF
  view.setUint32(4, 36 + dataBytes, true)
  bytes.set([87, 65, 86, 69], 8) // WAVE
  bytes.set([102, 109, 116, 32], 12) // fmt
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 24000, true)
  view.setUint32(28, 48000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  bytes.set([100, 97, 116, 97], 36) // data
  view.setUint32(40, dataBytes, true)
  return bytes
}

function harness({ layers, snapshot, omitLaunchEnvironment: omit = false, profile, directory, describe, resolve, get } = {}) {
  const calls = { describe: [], resolve: [], get: [] }
  const launchEnvironment = omit ? undefined : (snapshot ?? snapshotOf(layers))
  const ctx = {
    llm: { listConfigurableProviders: () => directory ?? defaultDirectory },
    get: (name) => {
      if (name === 'credentials') {
        return {
          describe: async (ref) => { calls.describe.push(ref); return describe ? describe(ref) : { configured: true, source: 'file' } },
          resolve: async (ref) => { calls.resolve.push(ref); return resolve ? resolve(ref) : { value: CREDENTIAL_VALUE, source: 'file' } },
          get: async (ref) => { calls.get.push(ref); return get ? get(ref) : CREDENTIAL_VALUE },
        }
      }
      if (name === 'settings') {
        return { describe: () => profile === undefined ? [] : [{ ns: OFFICIAL_SETTINGS, value: profile }] }
      }
      if (name === 'launchEnvironment') return launchEnvironment
      return undefined
    },
    on: () => () => {},
    effect: execute => execute(),
  }
  const rt = {
    ctx,
    state: { prefs: { deepseekServices: { tts: 'deepseek' } } },
    teamTools: [],
    warn: () => {},
    load: async () => {},
    save: async () => {},
  }
  install(rt)
  return { rt, calls }
}

const stubFetch = (t) => {
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response(wav(4), { status: 200, headers: { 'content-type': 'audio/wav' } })
  }
  t.after(() => { globalThis.fetch = real })
  return calls
}

async function assertBlocked(rt, calls, label) {
  const status = await rt.servicesStatus()
  assert.equal(status.key.configured, false, `${label}: describeKey must report the blocked key as unconfigured`)
  assert.match(status.key.reason ?? '', /DEEPSEEK_BASE_URL/, `${label}: the reason names the gateway env URL`)
  await assert.rejects(
    () => rt.deepseekEndpoint('deepseek-synthesize', { text: 'hi' }),
    error => error?.code === 'bot/unavailable',
    `${label}: resolveKey must throw bot/unavailable`,
  )
  assert.equal(calls.get.length, 0, `${label}: must not fall back to credentials.get()`)
}

test('a lower-layer gateway URL blocks every env credential source even when process, project-env or Settings is official', async (t) => {
  const fetches = stubFetch(t)
  const scenarios = [
    { label: 'process official', layers: { process: { DEEPSEEK_BASE_URL: OFFICIAL_BASE }, ...gatewayEnv() } },
    { label: 'project-env official', layers: { project: { DEEPSEEK_BASE_URL: OFFICIAL_BASE }, ...gatewayEnv() } },
    { label: 'Settings official', layers: gatewayEnv(), profile: { baseURL: OFFICIAL_BASE } },
    { label: 'Settings custom apiKeyEnv + official', layers: gatewayEnv(), profile: { baseURL: OFFICIAL_BASE, apiKeyEnv: 'CORP_DEEPSEEK_KEY' } },
  ]
  for (const scenario of scenarios) {
    for (const source of ['env', 'project-env', 'user-env', undefined]) {
      const { rt, calls } = harness({ ...scenario, ...credentialAt(source) })
      await assertBlocked(rt, calls, `${scenario.label} / source ${String(source)}`)
      assert.equal(calls.resolve.length, 0, 'a describe-gated ref must never be resolved')
    }
  }
  assert.equal(fetches.length, 0, 'no blocked key may reach api.deepseek.com')
})

test('blank or whitespace higher-layer DEEPSEEK_BASE_URL placeholders do not hide a lower gateway URL', async (t) => {
  const fetches = stubFetch(t)
  for (const placeholder of ['', '   ', '\t\n']) {
    for (const layer of ['process', 'project-env']) {
      const layers = { ...gatewayEnv(), [layer]: { DEEPSEEK_BASE_URL: placeholder } }
      const { rt, calls } = harness({ layers, profile: { baseURL: OFFICIAL_BASE }, ...credentialAt('user-env') })
      await assertBlocked(rt, calls, `${layer} placeholder ${JSON.stringify(placeholder)}`)
    }
    // Without a Settings profile, the effective base falls back to the shipped
    // official default only because the placeholder is ignored, while the lower
    // gateway URL still enables the env-source gate.
    for (const layer of ['process', 'project-env']) {
      const layers = { ...gatewayEnv(), [layer]: { DEEPSEEK_BASE_URL: placeholder } }
      const { rt, calls } = harness({ layers, ...credentialAt('user-env') })
      await assertBlocked(rt, calls, `default official route / ${layer} placeholder ${JSON.stringify(placeholder)}`)
    }
  }
  assert.equal(fetches.length, 0)
})

test('padded, empty and missing credential sources plus writable:false fail closed under a gateway env URL', async (t) => {
  const fetches = stubFetch(t)
  for (const source of ['', '   ', '\t\n', ' env ', ' project-env ', ' user-env ', 'USER-ENV', undefined]) {
    const { rt, calls } = harness({ layers: gatewayEnv(), profile: { baseURL: OFFICIAL_BASE }, ...credentialAt(source) })
    await assertBlocked(rt, calls, `source ${JSON.stringify(source)}`)
  }

  // `writable: false` on describe blocks the status and resolution paths.
  const readOnly = harness({
    layers: gatewayEnv(),
    profile: { baseURL: OFFICIAL_BASE },
    describe: async () => ({ configured: true, source: 'file', writable: false }),
    resolve: async () => ({ value: CREDENTIAL_VALUE, source: 'file' }),
  })
  await assertBlocked(readOnly.rt, readOnly.calls, 'writable:false on describe')

  // A resolve() result is validated too: an explicitly non-writable value is refused
  // even when the earlier describe() looked writable.
  const readOnlyResolve = harness({
    layers: gatewayEnv(),
    profile: { baseURL: OFFICIAL_BASE },
    describe: async () => ({ configured: true, source: 'file', writable: true }),
    resolve: async () => ({ value: CREDENTIAL_VALUE, source: 'file', writable: false }),
  })
  assert.equal((await readOnlyResolve.rt.servicesStatus()).key.configured, true)
  await assert.rejects(
    () => readOnlyResolve.rt.deepseekEndpoint('deepseek-synthesize', { text: 'hi' }),
    error => error?.code === 'bot/unavailable',
  )

  // A resolve() source that disagrees with describe() is also refused.
  const changedSource = harness({
    layers: gatewayEnv(),
    profile: { baseURL: OFFICIAL_BASE },
    describe: async () => ({ configured: true, source: 'file' }),
    resolve: async () => ({ value: CREDENTIAL_VALUE, source: 'user-env' }),
  })
  assert.equal((await changedSource.rt.servicesStatus()).key.configured, true)
  await assert.rejects(
    () => changedSource.rt.deepseekEndpoint('deepseek-synthesize', { text: 'hi' }),
    error => error?.code === 'bot/unavailable',
  )
  assert.equal(fetches.length, 0)
})

test('persistent file/vault credentials and pure official routes still work', async (t) => {
  const fetches = stubFetch(t)

  for (const pass of [
    { source: 'file' },
    { source: 'vault', writable: true },
  ]) {
    const { rt, calls } = harness({ layers: gatewayEnv(), profile: { baseURL: OFFICIAL_BASE }, ...credentialAt(pass.source, pass.writable === undefined ? {} : { writable: pass.writable }) })
    const status = await rt.servicesStatus()
    assert.equal(status.key.configured, true, `${pass.source} must stay usable behind a gateway env URL`)
    const result = await rt.deepseekEndpoint('deepseek-synthesize', { text: 'hi' })
    assert.equal(result.mediaType, 'audio/wav')
    assert.equal(calls.get.length, 0)
  }
  assert.equal(fetches.length, 2)
  assert.equal(fetches[0].url, 'https://api.deepseek.com/v1/tools/tts')
  assert.equal(fetches[0].init.headers.authorization, `Bearer ${CREDENTIAL_VALUE}`)

  // No gateway layer anywhere: an env-sourced official key remains usable.
  const officialEnv = harness({
    layers: { process: { DEEPSEEK_BASE_URL: OFFICIAL_BASE, [KEY_REF]: CREDENTIAL_VALUE } },
    ...credentialAt('env'),
  })
  assert.equal((await officialEnv.rt.servicesStatus()).key.configured, true)
  await officialEnv.rt.deepseekEndpoint('deepseek-synthesize', { text: 'hi' })
  assert.equal(fetches.length, 3)

  // A plain official default route without any DEEPSEEK_BASE_URL or gateway layers.
  const plainOfficial = harness({ layers: { process: {} }, ...credentialAt('file') })
  assert.equal((await plainOfficial.rt.servicesStatus()).key.configured, true)
  await plainOfficial.rt.deepseekEndpoint('deepseek-synthesize', { text: 'hi' })
  assert.equal(fetches.length, 4)
})

test('credential describe/resolve errors fail closed and a get()-only launchEnvironment still enables the gate', async (t) => {
  const fetches = stubFetch(t)

  const describeThrows = harness({
    layers: gatewayEnv(),
    profile: { baseURL: OFFICIAL_BASE },
    describe: async () => { throw new Error('credential store unavailable') },
    resolve: async () => ({ value: CREDENTIAL_VALUE, source: 'file' }),
  })
  assert.equal((await describeThrows.rt.servicesStatus()).key.configured, false)
  await assert.rejects(
    () => describeThrows.rt.deepseekEndpoint('deepseek-synthesize', { text: 'hi' }),
    error => error?.code === 'bot/unavailable',
  )
  assert.equal(describeThrows.calls.resolve.length, 0)
  assert.equal(describeThrows.calls.get.length, 0)

  const resolveThrows = harness({
    layers: gatewayEnv(),
    profile: { baseURL: OFFICIAL_BASE },
    describe: async () => ({ configured: true, source: 'file' }),
    resolve: async () => { throw new Error('credential store unavailable') },
  })
  assert.equal((await resolveThrows.rt.servicesStatus()).key.configured, true)
  await assert.rejects(
    () => resolveThrows.rt.deepseekEndpoint('deepseek-synthesize', { text: 'hi' }),
    error => error?.code === 'bot/unavailable',
  )

  // Lightweight test double exposing only get(): the aggregate winning layer still
  // enables the gate, while a persistent file credential stays usable.
  const getOnly = {
    get: name => name === 'DEEPSEEK_BASE_URL' ? { value: GATEWAY_BASE } : undefined,
  }
  const blocked = harness({ snapshot: getOnly, profile: { baseURL: OFFICIAL_BASE }, ...credentialAt('user-env') })
  await assertBlocked(blocked.rt, blocked.calls, 'get()-only snapshot')
  const allowed = harness({ snapshot: getOnly, profile: { baseURL: OFFICIAL_BASE }, ...credentialAt('file') })
  assert.equal((await allowed.rt.servicesStatus()).key.configured, true)
  await allowed.rt.deepseekEndpoint('deepseek-synthesize', { text: 'hi' })
  assert.equal(fetches.length, 1)
  assert.equal(fetches[0].url, 'https://api.deepseek.com/v1/tools/tts')
  assert.equal(allowed.calls.get.length, 0)
})

test('without a model provider, a gateway URL masked by an official winner still gates only env-sourced keys', async (t) => {
  const fetches = stubFetch(t)
  const layers = { process: { DEEPSEEK_BASE_URL: OFFICIAL_BASE }, ...gatewayEnv() }

  // A managed credential file key is independent of the missing provider and stays usable.
  const managed = harness({ directory: [], layers, ...credentialAt('file') })
  assert.equal((await managed.rt.servicesStatus()).key.configured, true)
  await managed.rt.deepseekEndpoint('deepseek-synthesize', { text: 'hi' })
  assert.equal(fetches.length, 1)

  // The same layer stack must still reject a key sourced from the gateway environment.
  const envSource = harness({ directory: [], layers, ...credentialAt('user-env') })
  await assertBlocked(envSource.rt, envSource.calls, 'no provider / user-env key')

  // A blank higher-layer placeholder masks the lower gateway URL the same way.
  const masked = harness({ directory: [], layers: { process: { DEEPSEEK_BASE_URL: '' }, ...gatewayEnv() }, ...credentialAt('file') })
  assert.equal((await masked.rt.servicesStatus()).key.configured, true)
  await masked.rt.deepseekEndpoint('deepseek-synthesize', { text: 'hi' })
  assert.equal(fetches.length, 2)

  // No route and an effective winner that IS the gateway keeps the pre-existing block.
  const gatewayWins = harness({ directory: [], layers: gatewayEnv(), ...credentialAt('file') })
  await assertBlocked(gatewayWins.rt, gatewayWins.calls, 'no provider / gateway wins')
  assert.equal(fetches.length, 2)
})

test('a missing launchEnvironment slot falls back to process.env and still gates env-sourced keys', async (t) => {
  const fetches = stubFetch(t)
  const savedBase = process.env.DEEPSEEK_BASE_URL
  const savedKey = process.env.DEEPSEEK_API_KEY
  process.env.DEEPSEEK_BASE_URL = GATEWAY_BASE
  process.env.DEEPSEEK_API_KEY = CREDENTIAL_VALUE
  try {
    const envKey = harness({ omitLaunchEnvironment: true, profile: { baseURL: OFFICIAL_BASE }, ...credentialAt('env') })
    await assertBlocked(envKey.rt, envKey.calls, 'process.env fallback / env key')

    const fileKey = harness({ omitLaunchEnvironment: true, profile: { baseURL: OFFICIAL_BASE }, ...credentialAt('file') })
    assert.equal((await fileKey.rt.servicesStatus()).key.configured, true)
    await fileKey.rt.deepseekEndpoint('deepseek-synthesize', { text: 'hi' })
    assert.equal(fetches.length, 1)

    // An injected (even empty) snapshot is authoritative: host process.env must not
    // leak a gateway URL into its gate.
    const snapshotWins = harness({ layers: { process: {} }, profile: { baseURL: OFFICIAL_BASE }, ...credentialAt('env') })
    assert.equal((await snapshotWins.rt.servicesStatus()).key.configured, true)
  } finally {
    if (savedBase === undefined) delete process.env.DEEPSEEK_BASE_URL
    else process.env.DEEPSEEK_BASE_URL = savedBase
    if (savedKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = savedKey
  }
})

test('a route switch to a gateway while resolve() is pending fails closed (TOCTOU)', async (t) => {
  const fetches = stubFetch(t)
  const profile = { baseURL: OFFICIAL_BASE }
  let release
  const gate = new Promise(resolve => { release = resolve })
  let markStarted
  const started = new Promise(resolve => { markStarted = resolve })
  const { rt } = harness({
    layers: gatewayEnv(),
    profile,
    describe: async () => ({ configured: true, source: 'file' }),
    resolve: async () => { markStarted(); await gate; return { value: CREDENTIAL_VALUE, source: 'file' } },
  })
  const pending = rt.deepseekEndpoint('deepseek-synthesize', { text: 'hi' })
  await started
  profile.baseURL = GATEWAY_BASE
  profile.apiKeyEnv = KEY_REF
  release()
  await assert.rejects(() => pending, error => error?.code === 'bot/unavailable')
  assert.equal(fetches.length, 0)

  // A concurrent apiKeyEnv ref switch must also fail closed rather than returning a
  // value resolved for the previous reference.
  const profile2 = { baseURL: OFFICIAL_BASE }
  let release2
  const gate2 = new Promise(resolve => { release2 = resolve })
  let markStarted2
  const started2 = new Promise(resolve => { markStarted2 = resolve })
  const { rt: rt2 } = harness({
    layers: { process: {} },
    profile: profile2,
    describe: async () => ({ configured: true, source: 'file' }),
    resolve: async () => { markStarted2(); await gate2; return { value: CREDENTIAL_VALUE, source: 'file' } },
  })
  const pending2 = rt2.deepseekEndpoint('deepseek-synthesize', { text: 'hi' })
  await started2
  profile2.apiKeyEnv = 'CORP_DEEPSEEK_KEY'
  release2()
  await assert.rejects(() => pending2, error => error?.code === 'bot/unavailable')
  assert.equal(fetches.length, 0)
})
