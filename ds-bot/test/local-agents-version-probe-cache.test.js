import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { AccountManager } from '../src/host/local-agents/accounts.js'
import { ENGINES, grokSocketIsolationAvailable } from '../src/host/local-agents/engines.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { fakeContext } from './fake-ctx.js'
function writeCommandShim(root, name, script) {
  if (process.platform === 'win32') {
    const cmd = join(root, `${name}.cmd`)
    writeFileSync(cmd, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`)
    return cmd
  }
  const shim = join(root, name)
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  chmodSync(shim, 0o755)
  return shim
}
async function waitFor(check, label, timeoutMs = 3000) {
  const start = Date.now()
  for (;;) {
    if (await check()) return
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
function recordedArgs(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}
async function waitForArgCount(file, count, timeoutMs = 3000) {
  await waitFor(() => recordedArgs(file).length >= count, `${count} recorded login argument lines`, timeoutMs)
  return recordedArgs(file).at(-1)
}
function installHarness(t, { route, version, profiles = [], probeSignIn = async () => null, now = Date.now }) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-version-probe-cache-'))
  const argsFile = join(root, 'argv.jsonl')
  const fakeScript = join(root, 'fake-cli.mjs')
  writeFileSync(fakeScript, `
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)) + '\\n')
process.exit(process.argv.includes('logout') ? 0 : 1)
`)
  const command = ENGINES[route].command
  const shim = writeCommandShim(root, command, fakeScript)
  const saved = { ...ENGINES }
  for (const name of Object.keys(ENGINES)) delete ENGINES[name]
  ENGINES[route] = { ...saved[route] }
  let nextVersion = version
  let probeHook
  const versionProbes = []
  const owner = new Context()
  const llm = new LlmRuntime(owner)
  const ctx = fakeContext({ services: { llm } })
  const rt = {
    ctx,
    home: root,
    state: {
      bots: {},
      localAgents: { custom: [], profiles: profiles.map(profile => ({ ...profile })), retiredProfiles: [], sessions: {} },
    },
    save: async () => {},
    catalog: async () => [],
    teamFolder: () => root,
    warn: () => {},
  }
  installLocalAgents(rt, {
    probeSignIn,
    probeVersion: (path) => {
      versionProbes.push(path)
      return probeHook === undefined ? Promise.resolve({ ok: true, version: nextVersion }) : probeHook(path)
    },
    findExecutable: name => (name === command ? shim : undefined),
    refreshSearchDirs: async () => {},
    now,
  })
  t.after(async () => {
    try {
      await ctx.dispose()
      await owner.fiber.dispose()
    } finally {
      for (const name of Object.keys(ENGINES)) delete ENGINES[name]
      Object.assign(ENGINES, saved)
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })
  return {
    rt,
    shim,
    argsFile,
    versionProbes,
    baseVersion: () => llm.registration(route).adapter.deps.versionForBase(route),
    ensureBaseVersion: (options) => llm.registration(route).adapter.deps.ensureVersionForBase(route, options),
    setProbeHook(hook) { probeHook = hook },
    argCount: () => recordedArgs(argsFile).length,
    loginFailed: async (loginRoute) => ['failed', 'cancelled', 'complete'].includes((await rt.localAgentsEndpoint('local-agent-login-status', { route: loginRoute })).state),
  }
}
function withDeadline(promise, ms, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) }),
  ]).finally(() => clearTimeout(timer))
}
test('a forced version refresh keeps the confirmed Grok version available until the live probe settles', async (t) => {
  const h = installHarness(t, { route: 'local-grok-cli', version: 'grok 1.0.99', profiles: [{ id: 'work', baseRoute: 'local-grok-cli', name: 'Work' }] })
  await h.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(h.baseVersion(), 'grok 1.0.99')
  assert.equal(h.versionProbes.length, 1)
  let release
  h.setProbeHook(() => new Promise((resolve) => { release = resolve }))
  const refresh = h.rt.localAgentsEndpoint('local-agent-refresh', {})
  try {
    await waitFor(() => release !== undefined, 'in-flight forced version probe')
    assert.equal(h.baseVersion(), 'grok 1.0.99', 'the confirmed version must survive the pending refresh probe')
    assert.equal(grokSocketIsolationAvailable(h.baseVersion()), true, 'named Grok isolation stays usable while the probe is pending')
    const accounts = await withDeadline(
      h.rt.localAgentsEndpoint('local-agent-accounts', {}),
      1200,
      'local-agent-accounts blocked on the in-flight forced version probe',
    )
    const work = accounts.accounts.find(account => account.route === 'local-grok-cli@work')
    assert.equal(work?.version, 'grok 1.0.99')
    assert.equal(work?.capabilities?.namedAccounts, true, 'the named Grok account must not be reported unsupported during the probe')
    release({ ok: true, version: 'grok 1.0.100' })
    release = undefined
    const refreshed = await refresh
    assert.equal(refreshed.detected.find(entry => entry.route === 'local-grok-cli')?.version, 'grok 1.0.100')
    assert.equal(h.baseVersion(), 'grok 1.0.100', 'a successful live probe replaces the confirmed cache')
  } finally {
    if (release !== undefined) release({ ok: false })
    await refresh.catch(() => {})
  }
})
test('a failed forced version probe preserves Grok 1.0.99 through the failure TTL; a confirmed downgrade replaces it and blocks login', async (t) => {
  const h = installHarness(t, {
    route: 'local-grok-cli',
    version: 'grok 1.0.99',
    profiles: [{ id: 'work', baseRoute: 'local-grok-cli', name: 'Work' }],
  })
  await h.rt.localAgentsEndpoint('local-agents', {})
  const initialProbes = h.versionProbes.length
  h.setProbeHook(async () => ({ ok: false, timedOut: true }))
  const failed = await h.rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.equal(h.versionProbes.length, initialProbes + 1)
  assert.equal(failed.detected.find(entry => entry.route === 'local-grok-cli')?.version, 'grok 1.0.99')
  assert.equal(h.baseVersion(), 'grok 1.0.99', 'a timeout must not erase the last confirmed version')
  const stillWorking = await h.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(stillWorking.detected.find(entry => entry.route === 'local-grok-cli')?.version, 'grok 1.0.99')
  assert.equal(h.versionProbes.length, initialProbes + 1, 'no retry is started while the failure TTL is active')
  assert.equal(grokSocketIsolationAvailable(h.baseVersion()), true)
  const accounts = await h.rt.localAgentsEndpoint('local-agent-accounts', {})
  const work = accounts.accounts.find(account => account.route === 'local-grok-cli@work')
  assert.equal(work?.version, 'grok 1.0.99')
  assert.equal(work?.capabilities?.namedAccounts, true)
  h.setProbeHook(async () => ({ ok: true, version: 'grok 1.0.90' }))
  const downgraded = await h.rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.equal(downgraded.detected.find(entry => entry.route === 'local-grok-cli')?.version, 'grok 1.0.90')
  assert.equal(h.baseVersion(), 'grok 1.0.90', 'a confirmed downgrade replaces the cache')
  assert.equal(grokSocketIsolationAvailable(h.baseVersion()), false)
  const accountsAfter = await h.rt.localAgentsEndpoint('local-agent-accounts', {})
  const unsupported = accountsAfter.accounts.find(account => account.route === 'local-grok-cli@work')
  assert.equal(unsupported?.capabilities?.namedAccounts, false)
  await assert.rejects(
    h.rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-grok-cli@work' }),
    /needs Grok 1\.0\.97 or newer/,
  )
})
test('named Grok login fails closed when the live probe is inconclusive or downgraded, while keeping the shared cache on transient failures', async (t) => {
  const h = installHarness(t, {
    route: 'local-grok-cli',
    version: 'grok 1.0.99',
    profiles: [{ id: 'work', baseRoute: 'local-grok-cli', name: 'Work' }],
  })
  await h.rt.localAgentsEndpoint('local-agents', {})
  const probesBeforeLogin = h.versionProbes.length
  h.setProbeHook(async () => ({ ok: false, timedOut: true }))
  await assert.rejects(
    h.rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-grok-cli@work' }),
    /needs Grok 1\.0\.97 or newer/,
  )
  assert.equal(h.versionProbes.length, probesBeforeLogin + 1, 'named Grok login always confirms the live version')
  assert.equal(h.baseVersion(), 'grok 1.0.99', 'an inconclusive login probe keeps the confirmed cache for ordinary consumers')
  assert.equal(h.argCount(), 0, 'an inconclusive probe must fail closed and never spawn --leader-socket')
  h.setProbeHook(async () => ({ ok: true, version: 'grok 1.0.90' }))
  const probesBeforeDowngrade = h.versionProbes.length
  await assert.rejects(
    h.rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-grok-cli@work' }),
    /needs Grok 1\.0\.97 or newer/,
  )
  assert.equal(h.versionProbes.length, probesBeforeDowngrade + 1, 'a same-path downgrade is confirmed before login')
  assert.equal(h.baseVersion(), 'grok 1.0.90', 'the confirmed downgrade replaces the capable cache')
  assert.equal(h.argCount(), 0, 'a downgraded CLI must not spawn a leader-socket login')
  h.setProbeHook(async () => ({ ok: true, version: 'grok 1.0.99' }))
  await h.rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-grok-cli@work' })
  assert.equal(h.baseVersion(), 'grok 1.0.99')
  const confirmedArgs = await waitForArgCount(h.argsFile, 1)
  assert.ok(confirmedArgs.includes('--leader-socket'))
  await waitFor(() => h.loginFailed('local-grok-cli@work'), 'fake upgraded login to settle')
})
test('replacing the executable on disk at the same path invalidates accountViewOf and cached Grok version immediately', async (t) => {
  const h = installHarness(t, {
    route: 'local-grok-cli',
    version: 'grok 1.0.99',
    profiles: [{ id: 'work', baseRoute: 'local-grok-cli', name: 'Work' }],
  })
  await h.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(h.baseVersion(), 'grok 1.0.99')
  assert.equal(grokSocketIsolationAvailable(h.baseVersion()), true)
  h.setProbeHook(async () => ({ ok: false, timedOut: true }))
  writeFileSync(h.shim, `${readFileSync(h.shim, 'utf8')}\n# binary replaced in place\n`)
  // Call local-agent-accounts directly FIRST (without pre-calling baseVersion) so accountViewOf itself must invalidate.
  const accounts = await h.rt.localAgentsEndpoint('local-agent-accounts', {})
  const work = accounts.accounts.find(account => account.route === 'local-grok-cli@work')
  assert.equal(work?.version, null, 'accountViewOf must not report the pre-replacement cached version')
  assert.equal(work?.capabilities?.namedAccounts, false, 'a replaced executable must fail closed until re-confirmed')
  assert.equal(h.baseVersion(), undefined, 'an in-place executable change must invalidate the cached version')
  assert.equal(grokSocketIsolationAvailable(h.baseVersion()), false)
})
test('forced refresh probeSignIns falls back to unified Antigravity credentials on version probe failure and does not serve mismatched cache on legacy checks', async (t) => {
  const checks = []
  let nowMs = 1_000_000
  const h = installHarness(t, {
    route: 'local-antigravity',
    version: 'agy 1.5.20',
    now: () => nowMs,
    probeSignIn: async (_path, check) => {
      checks.push(JSON.stringify(check))
      return JSON.stringify(check).includes('antigravity-unified')
    },
  })
  const initial = await h.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(initial.detected.find(entry => entry.route === 'local-antigravity')?.signedIn, false)
  assert.equal(checks.at(-1)?.includes('antigravity-unified'), false, 'initial legacy version omits unified credentials')
  h.setProbeHook(async () => ({ ok: false, timedOut: true }))
  const refreshed = await h.rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.equal(checks.at(-1)?.includes('antigravity-unified'), true, 'a failed forced version probe must not revive stale legacy version during sign-in probing')
  assert.equal(refreshed.detected.find(entry => entry.route === 'local-antigravity')?.signedIn, true, 'unified sign-in result commits cleanly despite retained legacy version')
  // Before VERSION_FAIL_TTL_MS expires, a non-forced check builds the legacy credential chain and must NOT reuse the unified-mode signedIn cache.
  nowMs += 5_000
  const duringTtl = await h.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(checks.at(-1)?.includes('antigravity-unified'), false, 'non-forced check under retained legacy version must re-probe legacy credentials instead of serving unified cache')
  assert.equal(duringTtl.detected.find(entry => entry.route === 'local-antigravity')?.signedIn, false)
  nowMs += 31_000
  h.setProbeHook(async () => ({ ok: true, version: 'agy 1.5.20' }))
  const reconfirmed = await h.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(checks.at(-1)?.includes('antigravity-unified'), false, 'confirming legacy again keeps legacy sign-in state consistent')
  assert.equal(reconfirmed.detected.find(entry => entry.route === 'local-antigravity')?.signedIn, false)
})
test('non-fresh ensureVersionForBase retries after the failure TTL expires', async (t) => {
  let nowMs = 2_000_000
  const h = installHarness(t, {
    route: 'local-grok-cli',
    version: 'grok 1.0.99',
    now: () => nowMs,
  })
  await h.rt.localAgentsEndpoint('local-agents', {})
  const afterInitial = h.versionProbes.length
  h.setProbeHook(async () => ({ ok: false, timedOut: true }))
  await h.rt.localAgentsEndpoint('local-agent-refresh', {})
  assert.equal(h.versionProbes.length, afterInitial + 1)
  assert.equal(await h.ensureBaseVersion({ fresh: false }), 'grok 1.0.99')
  assert.equal(h.versionProbes.length, afterInitial + 1, 'before TTL expiry, non-fresh callers use the cached version without re-probing')
  nowMs += 31_000
  h.setProbeHook(async () => ({ ok: true, version: 'grok 1.0.101' }))
  assert.equal(await h.ensureBaseVersion({ fresh: false }), 'grok 1.0.101', 'after TTL expiry, non-fresh callers retry and pick up the newly confirmed version')
  assert.equal(h.versionProbes.length, afterInitial + 2)
})
test('Antigravity profile login skips the fresh probe; global login still consumes a failed live result as unknown', async (t) => {
  const h = installHarness(t, {
    route: 'local-antigravity',
    version: 'agy 1.5.32',
    profiles: [{ id: 'work', baseRoute: 'local-antigravity', name: 'Work' }],
  })
  await h.rt.localAgentsEndpoint('local-agents', {})
  const probesBeforeProfile = h.versionProbes.length
  await h.rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-antigravity@work' })
  assert.equal(h.versionProbes.length, probesBeforeProfile, 'an Antigravity profile login must not force a version probe')
  assert.equal(h.baseVersion(), 'agy 1.5.32')
  const profileArgs = await waitForArgCount(h.argsFile, 1)
  assert.equal(profileArgs[0], 'acp')
  assert.ok(profileArgs.includes('--gemini-dir'))
  assert.ok(profileArgs.includes('--login'))
  await waitFor(() => h.loginFailed('local-antigravity@work'), 'fake profile login to settle')
  h.setProbeHook(async () => ({ ok: false, timedOut: true }))
  const probesBeforeGlobal = h.versionProbes.length
  await h.rt.localAgentsEndpoint('local-agent-login-begin', { route: 'local-antigravity' })
  assert.equal(h.versionProbes.length, probesBeforeGlobal + 1, 'global Antigravity login requires a live probe')
  assert.equal(h.baseVersion(), 'agy 1.5.32', 'the shared confirmed version survives the failed live probe')
  const globalArgs = await waitForArgCount(h.argsFile, 2)
  assert.deepEqual(globalArgs, ['acp', '--login'], 'the failed live probe must fail closed to legacy login even with an old unified cache')
  await waitFor(() => h.loginFailed('local-antigravity'), 'fake global login to settle')
})
test('forced readLoginStatus keeps a failed Antigravity probe unknown while standalone versionForBase still applies when ensureVersionForBase is omitted', async (t) => {
  const checks = [], calls = []
  const manager = new AccountManager({
    specForRoute: () => ENGINES['local-antigravity'],
    executableForBase: () => '/bench/bin/agy',
    ensureVersionForBase: async (base, options) => { calls.push({ base, options }); return undefined },
    versionForBase: () => 'agy 1.5.20',
    probeSignIn: async (_executable, check) => { checks.push(check); return false },
  })
  t.after(() => manager.dispose())
  const view = await manager.readLoginStatus('local-antigravity', { force: true })
  assert.equal(view.state, 'signed-out')
  assert.equal(calls[0]?.options?.fresh, true)
  assert.match(JSON.stringify(checks[0]), /antigravity-unified/, 'a failed fresh probe must not fall back to the stale legacy cache')

  const standaloneChecks = []
  const standalone = new AccountManager({
    specForRoute: () => ENGINES['local-antigravity'],
    executableForBase: () => '/bench/bin/agy',
    versionForBase: () => 'agy 1.5.20',
    probeSignIn: async (_executable, check) => { standaloneChecks.push(check); return false },
  })
  t.after(() => standalone.dispose())
  const legacyView = await standalone.readLoginStatus('local-antigravity', { force: true })
  assert.equal(legacyView.state, 'signed-out')
  assert.doesNotMatch(JSON.stringify(standaloneChecks[0]), /antigravity-unified/, 'without ensureVersionForBase, readLoginStatus falls back to versionForBase')
})
test('base-route logout seeding preserves signedInCheckFingerprint so immediate inventory polls reuse the seeded TTL cache', async (t) => {
  let signInCalls = 0
  const h = installHarness(t, {
    route: 'local-grok-cli',
    version: 'grok 1.0.99',
    probeSignIn: async () => {
      signInCalls += 1
      return null
    },
  })
  await h.rt.localAgentsEndpoint('local-agents', {})
  await h.rt.localAgentsEndpoint('local-agent-logout', { route: 'local-grok-cli' })
  const callsAfterLogout = signInCalls
  const afterLogout = await h.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(afterLogout.detected.find(entry => entry.route === 'local-grok-cli')?.signedIn, false, 'seeded signed-out state must survive immediate local-agents poll even when probeSignIn returns null')
  assert.equal(signInCalls, callsAfterLogout, 'seeded base-route state must hit the TTL cache without re-spawning probeSignIn')
})
test('replacing a previously failing unversioned binary clears VERSION_FAIL_TTL_MS immediately', async (t) => {
  let nowMs = 3_000_000
  const h = installHarness(t, {
    route: 'local-grok-cli',
    version: 'grok 1.0.99',
    now: () => nowMs,
  })
  h.setProbeHook(async () => ({ ok: false, timedOut: true }))
  await h.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(h.baseVersion(), undefined)
  const afterFail = h.versionProbes.length
  nowMs += 5_000
  h.setProbeHook(async () => ({ ok: true, version: 'grok 1.0.99' }))
  writeFileSync(h.shim, `${readFileSync(h.shim, 'utf8')}\n# repaired binary\n`)
  const repaired = await h.rt.localAgentsEndpoint('local-agents', {})
  assert.equal(h.versionProbes.length, afterFail + 1, 'replacing a previously failing binary must clear the failure backoff immediately')
  assert.equal(repaired.detected.find(entry => entry.route === 'local-grok-cli')?.version, 'grok 1.0.99')
})
