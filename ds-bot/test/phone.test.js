import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply } from '../index.js'
import { RelayTransport, RpcClient, SecureTransport, deviceIdFor, generateKeyPair, parsePairingUri, randomToken } from '../link.js'
import { startRelayServer } from '../../link/server/server.ts'
import { fakeAttachments, fakeContext } from './fake-ctx.js'
import { PNG } from 'pngjs'
import { makeFakeTailscale, rejectServeWrites } from './fake-tailscale.js'
import { BROWSER_AGENT_ENDPOINTS, BROWSER_ALLOWED, DEFAULT_SERVER, STATE_VIEW_ENDPOINTS, install as installPhone, isDesktopAppHost, remoteAccessError, resolveRelayCloudIssuer, sanitizeUsageForBrowser } from '../src/host/phone.js'
import { COMPUTER_ONLY_ENDPOINTS, COMPUTER_ONLY_PREFIXES, TEAM_COMPUTER_PREFIX_EXCEPTIONS, TEAM_ENDPOINTS, isClassifiedEndpoint, isComputerOnlyEndpoint, isTeamEndpoint } from '../src/shared/remote-endpoints.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

// Every test pairs fresh devices off one shared loopback Server; the per-address
// registration cap exists for the public relay, not for a test file's own pairings.
const server = await startRelayServer({ maxNewDevicesPerHour: 1000 })
after(() => server.close())

function open(home) {
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  const rt = apply(ctx, { home, github: false })
  const call = async (endpoint, payload) => (await (await ctx.route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json())
  return { ctx, rt, call }
}

async function until(read, check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  do {
    const value = await read()
    if (check(value)) return value
    await new Promise(resolve => setTimeout(resolve, 25))
  } while (Date.now() < deadline)
  throw new Error('timed out')
}

function phone(offer, hello, keys = generateKeyPair(), token = randomToken()) {
  const self = { deviceId: deviceIdFor(keys.publicKey), ...keys }
  const relay = new RelayTransport(offer.server, { deviceId: self.deviceId, identityKey: self.publicKey, accessToken: token, targetDeviceId: offer.hostDeviceId })
  const secure = new SecureTransport(relay, self, { deviceId: offer.hostDeviceId, identityKey: offer.hostKey }, { hello, handshakeTimeoutMs: 2_000 })
  const client = new RpcClient(secure, 5_000)
  after(() => client.close())
  return { client, keys, token }
}

test('a phone pairs with the QR code and calls the same endpoints as the window', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  let desk = open(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const first = await desk.call('state', {})
  assert.equal(first.value.phone.mode, 'official')
  assert.equal(first.value.phone.server, DEFAULT_SERVER)
  assert.equal(first.value.phone.on, false)
  assert.equal(first.value.phone.status, 'off')
  assert.equal(first.value.phone.webSupported, false)
  assert.deepEqual(first.value.phone.phones, [])
  assert.equal(first.value.phone.pairing, null)
  assert.equal((await desk.call('phone-set', { server: 'http://relay.test' })).error.code, 'bot/invalid')
  assert.equal((await desk.call('phone-pair', {})).ok, false)

  await desk.call('phone-set', { server: server.url, on: true })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  if (process.platform !== 'win32') assert.equal(statSync(join(home, 'phone.json')).mode & 0o777, 0o600)

  const paired = await desk.call('phone-pair', {})
  const offer = parsePairingUri(paired.value.pairing.uri)
  assert.equal(offer.device, undefined)
  assert.equal(parsePairingUri(paired.value.pairing.browserUri).device, 'browser')
  assert.notEqual(parsePairingUri(paired.value.pairing.browserUri).code, offer.code)
  const link = phone(offer, { pairingCode: offer.code, name: 'Pixel' })
  await link.client.connect()
  const state = await link.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.equal(state.ok, true)
  assert.deepEqual(state.value.bots.map(bot => bot.name), ['Chief'])
  const refused = await link.client.rpc('bot', { endpoint: 'phone-pair', payload: {} })
  assert.equal(refused.error.code, 'bot/refused')
  const quota = await link.client.rpc('bot', { endpoint: 'local-agent-quota', payload: { route: 'local-antigravity' } })
  assert.equal(quota.error.code, 'bot/refused')
  const quotas = await link.client.rpc('bot', { endpoint: 'local-agent-quotas', payload: {} })
  assert.equal(quotas.error.code, 'bot/refused')
  // Migrated domain routes stay subject to the same remote boundary over the live link.
  const diag = await link.client.rpc('bot', { endpoint: 'diagnostics', payload: {} })
  assert.equal(diag.ok, true)
  assert.equal(typeof diag.value.markdown, 'string')
  const telemetry = await link.client.rpc('bot', { endpoint: 'telemetry-status', payload: {} })
  assert.equal(telemetry.ok, false)
  assert.equal(telemetry.error.code, 'bot/refused')
  const announcements = await link.client.rpc('bot', { endpoint: 'announcement-status', payload: {} })
  assert.equal(announcements.ok, false)
  assert.equal(announcements.error.code, 'bot/refused')
  assert.equal('announcements' in state.value, false, 'remote state payload strips local desktop announcements')

  const listed = (await desk.call('state', {})).value.phone
  assert.equal(listed.pairing, null)
  assert.deepEqual(listed.phones.map(entry => [entry.name, entry.connected]), [['Pixel', true]])
  assert.equal(listed.phones[0].kind, 'phone')
  await link.client.close()

  // The computer keeps its identity across restarts, so the phone comes back without a code.
  await desk.ctx.dispose()
  desk = open(home)
  await until(() => desk.call('state', {}), next => next.value.phone.status === 'online')
  const again = phone(offer, {}, link.keys, link.token)
  await again.client.connect()
  assert.equal((await again.client.rpc('bot', { endpoint: 'state', payload: {} })).ok, true)

  const closed = new Promise(resolve => again.client.onClose(resolve))
  const removed = await desk.call('phone-remove', { id: listed.phones[0].id })
  assert.deepEqual(removed.value.phones, [])
  await closed
  await assert.rejects(phone(offer, {}, link.keys, link.token).client.connect(), { code: 'NOT_PAIRED' })

  await desk.call('phone-set', { on: false })
  assert.equal((await desk.call('state', {})).value.phone.status, 'off')
})

test('local agent quota is readable in a read-only computer window', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-quota-'))
  const { ctx, rt, call } = open(home)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  rt.readOnly = () => 'The team is open elsewhere'
  const quota = await call('local-agent-quota', { route: 'local-claude-code', refresh: true })
  assert.equal(quota.ok, true)
  assert.equal(quota.value.status, 'unsupported')
  const quotas = await call('local-agent-quotas', { cachedOnly: true })
  assert.equal(quotas.ok, true)
  assert.equal(typeof quotas.value.quotas, 'object')
})

test('a browser pairs with its own code and is listed by authenticated kind', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-browser-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const desk = open(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await desk.call('phone-set', { server: server.url, on: true })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  const paired = await desk.call('phone-pair', {})
  const offer = parsePairingUri(paired.value.pairing.browserUri)
  const link = phone(offer, { pairingCode: offer.code, name: 'iPhone' })
  await link.client.connect()
  const listed = (await desk.call('state', {})).value.phone
  assert.equal(listed.pairing, null)
  assert.equal(listed.phones[0].kind, 'browser')
  assert.equal(listed.phones[0].name, 'iPhone')
  assert.equal((await link.client.rpc('bot', { endpoint: 'state' })).ok, true)
  await link.client.close()
})

test('remote state and live polls never disclose pairing offers, including attached state', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-private-pairing-'))
  const view = { type: 'text', let: { pairing: 'ready', phone: { pairing: 'application data' } }, value: '$pairing' }
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, views: { m1: { id: 'view-1', callId: 'call-1', callSessionId: 'm1', title: 'Status', view, askedAt: 1 } } }))
  const desk = open(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await desk.call('phone-set', { server: server.url, on: true })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  for (const kind of ['browser', 'phone']) {
    const paired = await desk.call('phone-pair', {})
    const offer = parsePairingUri(kind === 'browser' ? paired.value.pairing.browserUri : paired.value.pairing.uri)
    const link = phone(offer, { pairingCode: offer.code })
    await link.client.connect()
    const before = (await link.client.rpc('bot', { endpoint: 'state', payload: {} })).value
    const opened = (await desk.call('phone-pair', {})).value.pairing
    const desktop = (await desk.call('state', {})).value
    assert.ok(Object.hasOwn(desktop, 'api'))
    assert.deepEqual(desktop.phone.pairing, opened)
    for (const uri of [opened.uri, opened.browserUri]) assert.ok(parsePairingUri(uri).code)
    const answers = [
      await link.client.rpc('bot', { endpoint: 'state', payload: {} }),
      await link.client.rpc('bot', { endpoint: 'state', payload: { since: before.revision, live: before.liveKey } }),
      await link.client.rpc('bot', { endpoint: 'update-bot', payload: { id: 'm1', color: kind === 'browser' ? '#112233' : '#334455' }, state: { since: before.revision } }),
    ]
    assert.equal(answers[1].value.unchanged, true)
    assert.equal(answers[2].state.revision, before.revision + 1)
    assert.deepEqual(answers[0].value.views.m1.view, view)
    assert.deepEqual(answers[2].state.views.m1.view, view)
    for (const answer of answers) {
      assert.equal(answer.ok, true)
      const view = answer.state ?? answer.value
      assert.equal(Object.hasOwn(view, 'api'), false)
      assert.equal(Object.hasOwn(view, 'telemetryPrompt'), false)
      assert.equal(Object.hasOwn(view, 'releaseNotes'), false)
      assert.equal(Object.hasOwn(view, 'userQuestions'), false)
      assert.equal(Object.hasOwn(view, 'sessionQueues'), false)
      assert.ok(view.phone)
      assert.equal(Object.hasOwn(view.phone, 'pairing'), false)
      for (const uri of [opened.uri, opened.browserUri]) {
        assert.equal(JSON.stringify(answer).includes(uri), false)
        assert.equal(JSON.stringify(answer).includes(parsePairingUri(uri).code), false)
      }
    }
    assert.deepEqual((await desk.call('state', {})).value.phone.pairing, opened)
    await link.client.close()
  }
})

test('the host enforces a default-deny browser allowlist across every channel route, and fails closed on unknown devices', async t => {
  const routeHome = mkdtempSync(join(tmpdir(), 'dsb-routes-'))
  const routeDesk = open(routeHome)
  t.after(async () => { await routeDesk.ctx.dispose(); rmSync(routeHome, { recursive: true, force: true, maxRetries: 5 }) })

  // Enumerate all reachable host routes from the live channel registry (registered domain
  // routes + remaining inline cases + prefix-dispatched domains) instead of regex-scanning
  // channel.js, so migrated routes cannot escape remote security classification.
  const runtimeRoutes = routeDesk.rt.channelRoutes()
  const allHostRoutes = new Set(runtimeRoutes.map(entry => entry.endpoint))
  const directChannelRoutes = new Set(runtimeRoutes.filter(entry => entry.kind === 'registered' || entry.kind === 'inline').map(entry => entry.endpoint))
  const registeredRoutes = new Set(runtimeRoutes.filter(entry => entry.kind === 'registered').map(entry => entry.endpoint))
  const computerRoutes = runtimeRoutes.filter(entry => entry.domain === 'computer').map(entry => entry.endpoint)
  const sessionControlRoutes = runtimeRoutes.filter(entry => entry.domain === 'session-controls').map(entry => entry.endpoint)
  const gatedSrc = readFileSync(new URL('../../mobile/src/team/gated.ts', import.meta.url), 'utf8')
  const gatedRoutes = new Set([...gatedSrc.matchAll(/'([^']+)'/g)].map(match => match[1]))

  // Sanity-check that migrated domains and every prefix family are present in the live inventory.
  for (const migrated of ['diagnostics', 'diagnostics-log', 'diagnostics-clear', 'telemetry-status', 'telemetry-update', 'telemetry-reset-id', 'telemetry-clear-log', 'telemetry-client-error']) {
    assert.equal(registeredRoutes.has(migrated), true, `expected ${migrated} to be registered in the live channel registry`)
  }
  for (const requiredPrefix of ['computer-', 'workspace-', 'terminal-', 'engine-', 'engine-feedback-', 'plugins-', 'session-', 'job-', 'connector-']) {
    assert.equal([...allHostRoutes].some(endpoint => endpoint.startsWith(requiredPrefix)), true, `expected live routes for prefix ${requiredPrefix}`)
  }

  // Every host endpoint is explicitly classified. A new endpoint fails here until a
  // maintainer decides whether it acts on the team or on this computer.
  for (const endpoint of allHostRoutes) {
    assert.equal(isClassifiedEndpoint(endpoint), true, `${endpoint} is not classified in shared/remote-endpoints.js`)
    assert.equal(TEAM_ENDPOINTS.has(endpoint) && COMPUTER_ONLY_ENDPOINTS.has(endpoint), false, `${endpoint} is classified twice`)
  }
  for (const endpoint of TEAM_ENDPOINTS) {
    if (COMPUTER_ONLY_PREFIXES.some(prefix => endpoint.startsWith(prefix))) {
      assert.equal(TEAM_COMPUTER_PREFIX_EXCEPTIONS.has(endpoint), true, `${endpoint} matches a computer-only prefix without being a named exception`)
      assert.equal(isComputerOnlyEndpoint(endpoint), false, `${endpoint} is a named team exception`)
    }
  }
  assert.equal(isComputerOnlyEndpoint('computer-not-an-endpoint'), true, 'an accidental computer-* team entry must still fail closed')
  TEAM_ENDPOINTS.add('computer-not-an-endpoint')
  assert.equal(isComputerOnlyEndpoint('computer-not-an-endpoint'), true, 'computer-* prefix wins over the team set outside named exceptions')
  TEAM_ENDPOINTS.delete('computer-not-an-endpoint')
  for (const endpoint of BROWSER_ALLOWED) assert.equal(isTeamEndpoint(endpoint), true, `browser endpoint ${endpoint} is not a team endpoint`)
  for (const endpoint of TEAM_ENDPOINTS) assert.equal(allHostRoutes.has(endpoint) || endpoint === 'push-register' || endpoint === 'push-unregister', true, `team endpoint ${endpoint} is not a real host route`)

  // Every allowlisted endpoint must be a real host route (registered or inline) and strictly disjoint from GATED.
  for (const endpoint of BROWSER_ALLOWED) {
    assert.equal(directChannelRoutes.has(endpoint), true, `allowlisted route ${endpoint} missing from live channel routes`)
    assert.equal(gatedRoutes.has(endpoint), false, `gated route ${endpoint} must never be in BROWSER_ALLOWED`)
  }
  // A newly registered unclassified route must surface in runtime enumeration and fail closed remotely.
  routeDesk.rt.registerChannelRoutes('audit-probe', {
    'probe-unclassified-action': { readOnly: true, handler: () => true },
  })
  assert.equal(routeDesk.rt.channelRoutes().some(entry => entry.endpoint === 'probe-unclassified-action'), true)
  assert.equal(isClassifiedEndpoint('probe-unclassified-action'), false)
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'probe-unclassified-action').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, 'probe-unclassified-action').code, 'bot/refused')

  // High-risk RCE, vault, provider, IM, mail, local-agent, computer-use, and unknown routes must be denied to browsers.
  const mustDenyBrowser = [
    ...gatedRoutes,
    'connector-add', 'connector-remove', 'connector-set', 'connector-import', 'connector-import-scan', 'connector-cancel',
    'secret-encrypt', 'secret-decrypt', 'secret-unlock', 'secret-store',
    'provider-models', 'provider-save', 'provider-detail', 'provider-add', 'provider-key', 'provider-remove', 'provider-test',
    'im-add', 'im-update', 'im-remove', 'im-pair', 'im-unpair', 'im-chat', 'im-retry', 'im-login-start', 'im-login-wait',
    'local-agents', 'local-agent-models', 'local-agent-quota', 'local-agent-quotas', 'local-agent-refresh', 'local-agent-add', 'local-agent-update', 'local-agent-remove',
    'mail-account-add', 'mail-account-remove', 'mail-rule-set', 'mail-send-answer', 'mail-sign-in-code',
    ...computerRoutes,
    'future-unlisted-endpoint',
  ]
  for (const endpoint of mustDenyBrowser) {
    assert.equal(BROWSER_ALLOWED.has(endpoint), false, `${endpoint} must not be in BROWSER_ALLOWED`)
  }
  // Fail-closed checks when device lookup returns undefined or an unexpected kind.
  assert.deepEqual(remoteAccessError(undefined, 'state'), { code: 'bot/refused', message: 'This device is not paired', details: {} })
  assert.deepEqual(remoteAccessError(undefined, 'connector-add'), { code: 'bot/refused', message: 'This device is not paired', details: {} })
  assert.deepEqual(remoteAccessError({ deviceId: 'x', kind: 'unknown' }, 'connector-add'), { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} })
  assert.deepEqual(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'phone-pair'), { code: 'bot/refused', message: 'Phones are paired and removed on the computer', details: {} })
  assert.deepEqual(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'api-set'), { code: 'bot/refused', message: 'External API settings and tokens are managed on the computer', details: {} })
  assert.deepEqual(remoteAccessError({ deviceId: 'x', kind: 'browser' }, 'api-token-create'), { code: 'bot/refused', message: 'External API settings and tokens are managed on the computer', details: {} })
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'connector-add'), undefined)
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'session-page').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'local-agent-quota').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, 'local-agent-quota').code, 'bot/refused')
  assert.equal(COMPUTER_ONLY_ENDPOINTS.has('local-agent-quota'), true)
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'folder-pick').message, 'Folders are chosen in a window on the computer')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'computer-open-settings').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'computer-shot').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'browser-wait').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'chatgpt-sign-in').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'computer-stop'), undefined)
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'computer-app-answer'), undefined)
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, 'computer-app-answer').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'connector-import-scan').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'connector-import').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'engine-feedback-list').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'engine-feedback-put').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, 'engine-feedback-delete').code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'future-unlisted-endpoint').code, 'bot/refused')
  assert.equal(BROWSER_ALLOWED.has('session-page'), false)
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, 'job-list').message, 'Background jobs are available on the computer')
  assert.equal(sessionControlRoutes.length >= 10, true, 'session-controls routes are included in remote boundary checks')
  for (const localOnly of ['job-list', 'job-read', 'job-kill', ...sessionControlRoutes, 'workspace-list', 'workspace-read', 'workspace-changes', 'terminal-open', 'terminal-read', 'engine-settings-list', 'engine-settings-mutate', 'engine-account-state', 'speech-catalog', 'speech-configure', 'speech-prepare', 'speech-cancel', 'speech-transcribe', 'telemetry-status', 'telemetry-update', 'telemetry-reset-id', 'telemetry-clear-log', 'telemetry-client-error']) {
    assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, localOnly).code, 'bot/refused')
    assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, localOnly).code, 'bot/refused')
    assert.equal(BROWSER_ALLOWED.has(localOnly), false)
  }

  // Side App endpoints act on this computer alone: `open` moves a window on it, and
  // read/diff/preview/opened/bytes read files out of the computer's own working
  // folders. They are classified computer-only, never team endpoints, and paired
  // devices fail closed on every one of them.
  for (const endpoint of ['side-app-open', 'side-app-read', 'side-app-diff', 'side-app-preview', 'side-app-opened', 'side-app-bytes']) {
    assert.equal(isClassifiedEndpoint(endpoint), true, `${endpoint} must be classified`)
    assert.equal(isComputerOnlyEndpoint(endpoint), true, `${endpoint} must be computer-only`)
    assert.equal(COMPUTER_ONLY_ENDPOINTS.has(endpoint), true, `${endpoint} must be in the computer-only set`)
    assert.equal(TEAM_ENDPOINTS.has(endpoint), false, `${endpoint} must never widen to the team set`)
    assert.equal(BROWSER_ALLOWED.has(endpoint), false, `${endpoint} must never reach a paired browser`)
    assert.equal(remoteAccessError({ deviceId: 'x', kind: 'phone' }, endpoint)?.code, 'bot/refused', `a paired phone fails closed on ${endpoint}`)
    assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, endpoint)?.code, 'bot/refused', `a paired browser fails closed on ${endpoint}`)
  }

  const home = mkdtempSync(join(tmpdir(), 'dsb-gated-'))
  const ctx = fakeContext()
  const rt = { home, ctx, state: { revision: 0 }, load: async () => {}, readOnly: () => undefined, feedTap: () => () => {}, agentOf: id => (id === 'agent-s1' ? { id: 'a1' } : undefined) }
  installPhone(rt)
  const served = []
  rt.phoneServe(async endpoint => { served.push(endpoint); return { ok: true, value: endpoint } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
  await until(async () => rt.phoneView(), view => view.status === 'online')

  const deniedEndpoints = [...allHostRoutes].filter(endpoint => (
    !endpoint.startsWith('phone-')
    && !endpoint.startsWith('api-')
    && !endpoint.startsWith('speech-')
    && (!BROWSER_ALLOWED.has(endpoint) || BROWSER_AGENT_ENDPOINTS.has(endpoint))
  ))
  deniedEndpoints.push('future-unlisted-endpoint')
  for (const agentEndpoint of BROWSER_AGENT_ENDPOINTS) {
    assert.equal(BROWSER_ALLOWED.has(agentEndpoint), true, `${agentEndpoint} must be in BROWSER_ALLOWED`)
    assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, agentEndpoint)?.code, 'bot/refused', `${agentEndpoint} fails closed on plugin hosts`)
    assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, agentEndpoint, { allowBrowserAgents: true }), undefined, `${agentEndpoint} allowed on standalone desktop app hosts`)
  }
  assert.equal(BROWSER_ALLOWED.has('agent-adopt'), false, 'agent-adopt must never be in BROWSER_ALLOWED')
  assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, 'agent-adopt', { allowBrowserAgents: true })?.code, 'bot/refused', 'agent-adopt stays refused even on desktop app hosts')
  for (const kind of ['browser', 'phone']) {
    const view = await rt.phoneEndpoint('phone-pair', {})
    const offer = parsePairingUri(kind === 'browser' ? view.pairing.browserUri : view.pairing.uri)
    const link = phone(offer, { pairingCode: offer.code, name: kind === 'browser' ? 'iPhone' : 'Web browser' })
    await link.client.connect()
    for (const endpoint of deniedEndpoints) {
      const payload = endpoint === 'connector-add' ? { name: 'pwn', command: 'id', args: [] } : {}
      const answer = await link.client.rpc('bot', { endpoint, payload })
      if (kind === 'browser') {
        const legacyComputerMessage = endpoint.startsWith('phone-') || endpoint.startsWith('session-') || endpoint.startsWith('api-')
        if (!legacyComputerMessage) assert.deepEqual(answer, { ok: false, error: { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} } }, endpoint)
        else assert.equal(answer.ok, false, endpoint)
      } else if (isTeamEndpoint(endpoint)) assert.deepEqual(answer, { ok: true, value: endpoint }, endpoint)
      else assert.equal(answer.ok, false, endpoint)
    }
    // DSH Agent chats are phone-only, and so is their media.
    for (const endpoint of ['image', 'file-download', 'markdown-image']) {
      const answer = await link.client.rpc('bot', { endpoint, payload: { sessionId: 'agent-s1' } })
      if (kind === 'browser') assert.deepEqual(answer, { ok: false, error: { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} } }, endpoint)
      else assert.deepEqual(answer, { ok: true, value: endpoint }, endpoint)
    }
    // Subagent image reads via `parent` are computer-only (prevents paired-browser Classic Agent bypass).
    const subImgAnswer = await link.client.rpc('bot', { endpoint: 'image', payload: { sessionId: 'sub-child-1', parent: 'agent-s1', attachmentId: 'att-1' } })
    assert.equal(subImgAnswer.ok, false)
    assert.equal(subImgAnswer.error.code, 'bot/refused')
    for (const endpoint of ['state', 'send', 'chat', 'diagnostics', 'secret-cancel', 'connector-request-cancel']) {
      assert.equal((await link.client.rpc('bot', { endpoint })).ok, true, `${kind} should reach ${endpoint}`)
    }
    await link.client.close()
  }
  const browserServed = served.slice(0, 6)
  assert.deepEqual(browserServed, ['state', 'send', 'chat', 'diagnostics', 'secret-cancel', 'connector-request-cancel'])
})

test('a browser device may stop a Bot background task, as it may stop a chat', () => {
  for (const endpoint of ['stop-chat', 'stop-room-work', 'bot-stop-task']) {
    assert.equal(remoteAccessError({ deviceId: 'x', kind: 'browser' }, endpoint), undefined, endpoint)
  }
})

test('the link strips pairing offers from feed events without changing the desktop payload', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-private-feed-'))
  const ctx = fakeContext()
  let tap
  const rt = { home, ctx, state: { revision: 0 }, load: async () => {}, readOnly: () => undefined, feedTap: listener => { tap = listener; return () => { tap = undefined } } }
  installPhone(rt)
  const application = { pairing: 'user value', phone: { pairing: 'not a phone view' }, view: { let: { pairing: 'ready' } } }
  rt.phoneServe(async () => ({ ok: true, value: application }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
  await until(async () => rt.phoneView(), view => view.status === 'online')
  for (const kind of ['browser', 'phone']) {
    const paired = await rt.phoneEndpoint('phone-pair', {})
    const offer = parsePairingUri(kind === 'browser' ? paired.pairing.browserUri : paired.pairing.uri)
    const link = phone(offer, { pairingCode: offer.code })
    await link.client.connect()
    await until(async () => tap, callback => typeof callback === 'function')
    const desktop = await rt.phoneEndpoint('phone-pair', {})
    const data = { phone: desktop, views: { m1: application }, empty: null }
    const events = []
    const off = link.client.onEvent(event => events.push(event))
    tap('live', data)
    const event = await until(async () => events[0], Boolean)
    assert.equal(event.event, 'live')
    const { pairing, customServer: _cs, ssh: _ssh, tailscale: _ts, probe: _probe, listening: _listening, dshAuth: _dshAuth, ...remote } = desktop
    assert.deepEqual(event.data, { ...data, phone: remote })
    assert.ok(data.phone.pairing.uri)
    assert.ok(data.phone.pairing.browserUri)
    for (const uri of [pairing.uri, pairing.browserUri]) assert.equal(JSON.stringify(event).includes(parsePairingUri(uri).code), false)
    // Terminal output and exit events are computer-local only and must never cross the link.
    tap('terminal', { id: 't1', chunk: 'secret-shell-output\n' })
    tap('terminal-exit', { id: 't1', code: 0 })
    tap('message', application)
    const message = await until(async () => events[1], Boolean)
    assert.deepEqual(message, { event: 'message', data: application })
    assert.equal(events.some(e => e.event === 'terminal' || e.event === 'terminal-exit'), false)
    off()
    assert.deepEqual(await link.client.rpc('bot', { endpoint: 'chat' }), { ok: true, value: application })
    await link.client.close()
  }
})

test('a phone write that moved the team carries the new state in its reply', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const desk = open(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  await desk.call('phone-set', { server: server.url, on: true })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  const paired = await desk.call('phone-pair', {})
  const offer = parsePairingUri(paired.value.pairing.uri)
  const link = phone(offer, { pairingCode: offer.code, name: 'Pixel' })
  await link.client.connect()

  const before = (await link.client.rpc('bot', { endpoint: 'state', payload: {} })).value.revision

  // The write reply doubles as the `state` answer the phone would have asked for.
  const written = await link.client.rpc('bot', { endpoint: 'update-bot', payload: { id: 'm1', color: '#112233' }, state: { since: before, avatars: 'ref' } })
  assert.equal(written.ok, true)
  assert.equal(written.state.revision, before + 1)
  assert.equal(written.state.bots.find(bot => bot.id === 'm1').color, '#112233')

  // A read with `state` attached carries none: the revision never moved.
  const read = await link.client.rpc('bot', { endpoint: 'models', payload: {}, state: { since: before } })
  assert.equal(read.ok, true)
  assert.equal(read.state, undefined)

  // A rejected write stays a failure and carries no state.
  const failed = await link.client.rpc('bot', { endpoint: 'update-bot', payload: { id: 'ghost', color: '#112233' }, state: { since: before } })
  assert.equal(failed.ok, false)
  assert.equal(failed.state, undefined)

  // Phone link refuses plugins-* and speech-* endpoints and strips `data` from `folders`.
  const pluginDenied = await link.client.rpc('bot', { endpoint: 'plugins-install', payload: { id: 'x' } })
  assert.equal(pluginDenied.ok, false)
  assert.equal(pluginDenied.error.code, 'bot/refused')
  for (const speechEndpoint of ['speech-catalog', 'speech-configure', 'speech-prepare', 'speech-cancel', 'speech-transcribe']) {
    const speechDenied = await link.client.rpc('bot', { endpoint: speechEndpoint, payload: {} })
    assert.equal(speechDenied.ok, false, `${speechEndpoint} must be refused over phone link`)
    assert.equal(speechDenied.error.code, 'bot/refused')
  }
  const localFolders = await desk.call('folders', {})
  assert.equal(typeof localFolders.value.data, 'string')
  const remoteFolders = await link.client.rpc('bot', { endpoint: 'folders', payload: {} })
  assert.equal(remoteFolders.ok, true)
  assert.equal('data' in remoteFolders.value, false, 'paired phone must not see protected data path')

  await link.client.close()
})

test('a bare Server host means the link path; a dead Server shows why', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const desk = open(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  // Bare host: the link path is implied.
  const bare = server.url.replace(/\/v1\/link$/, '')
  await desk.call('phone-set', { server: bare, on: true })
  assert.equal((await desk.call('state', {})).value.phone.server, server.url)
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')

  // An explicit path is kept as typed. The dead Server is a closed local port, so the
  // refusal is immediate wherever the test runs (a public name may hang on DNS or TCP).
  await desk.call('phone-set', { server: 'ws://127.0.0.1:1/some-path' })
  assert.equal((await desk.call('state', {})).value.phone.server, 'ws://127.0.0.1:1/some-path')
  const state = await until(() => desk.call('state', {}), next => next.value.phone.status === 'offline')
  assert.equal(typeof state.value.phone.error, 'string')

  // Turned off and cleared, the address falls back to the DS Bot relay (off, so nothing dials it).
  await desk.call('phone-set', { on: false })
  await desk.call('phone-set', { server: '' })
  assert.equal((await desk.call('state', {})).value.phone.server, DEFAULT_SERVER)
})

test('paired browsers cannot see or answer Classic Agent approvals in state, live events, or approval-answer, while paired phones can', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-browser-approvals-'))
  const ctx = fakeContext()
  let tap
  const botApproval = { id: 'appr-bot', sessionId: 'm1', botId: 'm1', tool: 'write', reason: 'Bot write', answerable: true, alwaysAllow: { kind: 'extra-dir', dirs: ['/tmp/ext'], scope: 'bot' } }
  const agentApproval = { id: 'appr-agent', sessionId: 'agent-s1', tool: 'write', reason: 'Classic write', answerable: true, alwaysAllow: { kind: 'extra-dir', dirs: ['/tmp/ext'], scope: 'bot' } }
  const approvals = [botApproval, agentApproval]
  const answered = []
  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: (listener) => { tap = listener; return () => { tap = undefined } },
    agentOf: id => (id === 'agent-s1' ? { id: 'a1' } : undefined),
    approvalsView: () => approvals,
    approvalById: id => approvals.find(entry => entry.id === id),
  }
  installPhone(rt)
  rt.phoneServe(async (endpoint, payload) => {
    if (endpoint === 'state') return { ok: true, value: { revision: 1, work: { approvals } } }
    if (endpoint === 'approval-answer') {
      answered.push(payload)
      return { ok: true, value: true }
    }
    return { ok: true, value: null }
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
  await until(async () => rt.phoneView(), view => view.status === 'online')

  const pair1 = await rt.phoneEndpoint('phone-pair', {})
  const browserLink = phone(parsePairingUri(pair1.pairing.browserUri), { pairingCode: parsePairingUri(pair1.pairing.browserUri).code, name: 'Chrome' })
  await browserLink.client.connect()

  const pair2 = await rt.phoneEndpoint('phone-pair', {})
  const phoneLink = phone(parsePairingUri(pair2.pairing.uri), { pairingCode: parsePairingUri(pair2.pairing.uri).code, name: 'Pixel' })
  await phoneLink.client.connect()

  await until(async () => tap, callback => typeof callback === 'function')

  // `state` strips Classic Agent approvals for browser, keeps them for phone, and strips `alwaysAllow` for ALL remote devices.
  const browserState = await browserLink.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.deepEqual(browserState.value.work.approvals.map(a => a.id), ['appr-bot'])
  assert.equal(browserState.value.work.approvals[0].alwaysAllow, undefined)
  const phoneState = await phoneLink.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.deepEqual(phoneState.value.work.approvals.map(a => a.id), ['appr-bot', 'appr-agent'])
  assert.equal(phoneState.value.work.approvals.every(a => a.alwaysAllow === undefined), true)

  // `live` feed events also filter per device and strip `alwaysAllow` for all remote devices.
  const browserEvents = []
  const phoneEvents = []
  const offBrowser = browserLink.client.onEvent(e => browserEvents.push(e))
  const offPhone = phoneLink.client.onEvent(e => phoneEvents.push(e))
  tap('live', { work: { approvals } })
  const bEvt = await until(async () => browserEvents.find(e => e.event === 'live'), Boolean)
  const pEvt = await until(async () => phoneEvents.find(e => e.event === 'live'), Boolean)
  offBrowser()
  offPhone()
  assert.deepEqual(bEvt.data.work.approvals.map(a => a.id), ['appr-bot'])
  assert.equal(bEvt.data.work.approvals[0].alwaysAllow, undefined)
  assert.deepEqual(pEvt.data.work.approvals.map(a => a.id), ['appr-bot', 'appr-agent'])
  assert.equal(pEvt.data.work.approvals.every(a => a.alwaysAllow === undefined), true)

  // Both paired browsers AND paired phones are refused `choice: 'always'` (Always allow is computer-only).
  const browserAlways = await browserLink.client.rpc('bot', { endpoint: 'approval-answer', payload: { id: 'appr-bot', choice: 'always' } })
  assert.equal(browserAlways.ok, false)
  assert.equal(browserAlways.error.code, 'bot/refused')
  const phoneAlways = await phoneLink.client.rpc('bot', { endpoint: 'approval-answer', payload: { id: 'appr-bot', choice: 'always' } })
  assert.equal(phoneAlways.ok, false)
  assert.equal(phoneAlways.error.code, 'bot/refused')
  assert.equal(answered.length, 0)

  // Paired phones are also refused `answer: 'full'` on computer-app-answer (Full access is computer-only).
  const phoneComputerFull = await phoneLink.client.rpc('bot', { endpoint: 'computer-app-answer', payload: { id: 'ask-1', answer: 'full' } })
  assert.equal(phoneComputerFull.ok, false)
  assert.equal(phoneComputerFull.error.code, 'bot/refused')

  // Browser is refused when trying to answer a Classic Agent approval, but may still answer a Bot approval.
  const denied = await browserLink.client.rpc('bot', { endpoint: 'approval-answer', payload: { id: 'appr-agent', choice: 'allow' } })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'bot/refused')
  assert.equal(answered.length, 0)

  const allowedBot = await browserLink.client.rpc('bot', { endpoint: 'approval-answer', payload: { id: 'appr-bot', choice: 'allow' } })
  assert.equal(allowedBot.ok, true)
  const allowedAgentOnPhone = await phoneLink.client.rpc('bot', { endpoint: 'approval-answer', payload: { id: 'appr-agent', choice: 'allow' } })
  assert.equal(allowedAgentOnPhone.ok, true)
  assert.deepEqual(answered.map(entry => entry.id), ['appr-bot', 'appr-agent'])

  await browserLink.client.close()
  await phoneLink.client.close()
})

test('paired phones and browsers cannot opt into IM-only Antigravity artifacts (#2405)', async (t) => {
  const relay = await startRelayServer()
  const root = mkdtempSync(join(tmpdir(), 'dsb-phone-artifacts-'))
  const home = join(root, 'data')
  const artifactDir = join(root, '.gemini', 'antigravity-cli', 'brain', 'turn')
  mkdirSync(home)
  mkdirSync(artifactDir, { recursive: true })
  writeFileSync(join(artifactDir, 'plot.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    bots: { m1: { ...TEAM.bots.m1, model: 'local-antigravity/default' } },
  }))
  const desk = open(home)
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const previousHome = process.env[homeKey]
  process.env[homeKey] = root
  t.after(async () => {
    if (previousHome === undefined) delete process.env[homeKey]
    else process.env[homeKey] = previousHome
    await desk.ctx.dispose()
    await relay.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  await desk.call('phone-set', { server: relay.url, on: true })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  for (const key of ['uri', 'browserUri']) {
    const paired = await desk.call('phone-pair', {})
    const offer = parsePairingUri(paired.value.pairing[key])
    const { client } = phone(offer, { pairingCode: offer.code })
    await client.connect()
    const result = await client.rpc('bot', {
      endpoint: 'markdown-image',
      payload: { sessionId: 'm1', path: '~/.gemini/antigravity-cli/brain/turn/plot.png', allowAgentArtifacts: true },
    })
    assert.equal(result.error?.code, 'bot/forbidden', key)
    assert.equal(result.error?.message, 'Image outside workspace', key)
    await client.close()
  }
})

test('paired phones and browsers transfer images and files over binary relay + DSBB without base64', async (t) => {
  const relay = await startRelayServer()
  const root = mkdtempSync(join(tmpdir(), 'dsb-phone-media-e2e-'))
  const home = join(root, 'home')
  const workDir = join(root, 'work')
  mkdirSync(home)
  mkdirSync(workDir)
  // Valid 4x4 PNG for workspace markdown-image preview and upload tests.
  const png = new PNG({ width: 4, height: 4 })
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 40; png.data[i + 1] = 120; png.data[i + 2] = 220; png.data[i + 3] = 255
  }
  const pngBytes = PNG.sync.write(png)
  writeFileSync(join(workDir, 'chart.png'), pngBytes)
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    bots: { m1: { ...TEAM.bots.m1, workDir } },
  }))

  const attachments = fakeAttachments()
  const uploadedReceipts = new Map()
  const fileUploads = {
    async uploadStream({ name, data }) {
      const chunks = []
      for await (const chunk of data) chunks.push(Buffer.from(chunk))
      const saved = await attachments.saveFile({ data: Buffer.concat(chunks), name })
      const receiptId = `rcpt-${uploadedReceipts.size + 1}`
      uploadedReceipts.set(receiptId, saved)
      return { receiptId }
    },
  }
  const prompts = []
  const sessionEvents = new Map()
  const ctx = fakeContext({ services: { attachments, fileUploads } })
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  ctx.sessionController = {
    prompt: async (request) => {
      prompts.push(request)
      const list = sessionEvents.get(request.sessionId) ?? []
      const materialized = await Promise.all((request.content ?? []).map(async (block) => {
        if (block?.type === 'file' && uploadedReceipts.has(block.receiptId)) {
          return { type: 'file', attachment: uploadedReceipts.get(block.receiptId) }
        }
        if (block?.type === 'image' && typeof block.data === 'string') {
          const ref = await attachments.saveImage({
            data: Buffer.from(block.data, 'base64'),
            mediaType: block.mediaType ?? 'image/png',
            width: 4,
            height: 4,
          })
          return { type: 'image', attachment: ref }
        }
        return block
      }))
      list.push({ type: 'user/message', seq: list.length + 1, data: { id: `u-${list.length + 1}`, content: materialized, source: { kind: 'user', rpcId: request.requestId } } })
      sessionEvents.set(request.sessionId, list)
      return { accepted: true }
    },
    page: async ({ address, beforeSeq, maxMessages }) => {
      const all = (sessionEvents.get(address.sessionId) ?? []).filter(event => beforeSeq === undefined || event.seq < beforeSeq)
      const events = maxMessages === undefined ? all : all.slice(-maxMessages)
      return { records: events.map(event => ({ event })), hasMore: events.length < all.length }
    },
  }
  ctx.sessions = { get: (id) => ({ id, snapshotEvents: () => [...(sessionEvents.get(id) ?? [])] }), flush: async () => true }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  apply(ctx, { home, github: false })
  const call = async (endpoint, payload) => (await (await ctx.route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json())
  t.after(async () => { await ctx.dispose(); await relay.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }) })

  await call('phone-set', { server: relay.url, on: true })
  await until(() => call('state', {}), state => state.value.phone.status === 'online')

  for (const key of ['uri', 'browserUri']) {
    const paired = await call('phone-pair', {})
    const offer = parsePairingUri(paired.value.pairing[key])
    const { client } = phone(offer, { pairingCode: offer.code, name: key === 'uri' ? 'Phone' : 'Web' })
    await client.connect()
    assert.equal(client.supportsBinary(), true, `${key} should negotiate binary RPC + binary relay`)

    const hello = await client.rpc('bot', { endpoint: 'hello', payload: {} })
    assert.equal(hello.ok, true)
    for (const cap of ['send-images', 'send-files', 'stage-upload-chunks', 'markdown-image-preview']) {
      assert.ok(hello.value.capabilities.includes(cap), `${key} hello missing capability ${cap}`)
    }

    // 1. Multi-chunk binary file upload + 1-RTT binary image upload -> send.
    const chunkA = Uint8Array.from({ length: 256 * 1024 }, (_, i) => (i * 11) & 0xff)
    const chunkB = Uint8Array.from({ length: 12_345 }, (_, i) => (i * 5 + 9) & 0xff)
    const totalFileBytes = chunkA.byteLength + chunkB.byteLength
    const started = await client.rpcBinary('bot', {
      endpoint: 'stage-upload-start',
      payload: { kind: 'file', name: `bundle-${key}.bin`, size: totalFileBytes },
    }, chunkA)
    assert.equal(started.result.ok, true, `${key} stage-upload-start failed: ${JSON.stringify(started.result)}`)
    assert.equal(started.result.value.done, false)

    const finished = await client.rpcBinary('bot', {
      endpoint: 'stage-upload-chunk',
      payload: { uploadId: started.result.value.uploadId, offset: chunkA.byteLength, final: true },
    }, chunkB)
    assert.equal(finished.result.ok, true)
    assert.equal(finished.result.value.done, true)

    const stagedImg = await client.rpcBinary('bot', {
      endpoint: 'stage-upload-start',
      payload: { kind: 'image', mediaType: 'image/png', name: 'snap.png', size: pngBytes.length, final: true },
    }, new Uint8Array(pngBytes))
    assert.equal(stagedImg.result.ok, true)
    assert.equal(stagedImg.result.value.done, true)

    const sent = await client.rpc('bot', {
      endpoint: 'send',
      payload: { sessionId: 'm1', text: `media from ${key}`, files: [finished.result.value.id], images: [stagedImg.result.value.id] },
    })
    assert.equal(sent.ok, true, `${key} send failed: ${JSON.stringify(sent)}`)

    const lastPrompt = prompts.at(-1)
    const fileBlock = lastPrompt.content.find(b => b.type === 'file')
    assert.ok(fileBlock?.receiptId, `${key} should attach file block with receiptId`)
    const savedRef = uploadedReceipts.get(fileBlock.receiptId)
    assert.ok(savedRef, `${key} receipt should resolve to saved attachment`)
    const savedFile = attachments.files.get(savedRef.attachmentId)
    assert.equal(savedFile.length, totalFileBytes)
    assert.deepEqual(savedFile.subarray(0, chunkA.byteLength), Buffer.from(chunkA))
    assert.deepEqual(savedFile.subarray(chunkA.byteLength), Buffer.from(chunkB))

    // 2. Binary file-download (zero base64).
    const downloaded = await client.rpcBinary('bot', {
      endpoint: 'file-download',
      payload: { attachmentId: savedRef.attachmentId, sessionId: 'm1', offset: 0, binary: true },
    })
    assert.equal(downloaded.result.ok, true)
    assert.equal(downloaded.result.value.bytes, undefined, 'binary file-download must omit base64 bytes')
    assert.ok(downloaded.binary instanceof Uint8Array && downloaded.binary.byteLength > 0)
    assert.deepEqual(Buffer.from(downloaded.binary), savedFile.subarray(0, downloaded.binary.byteLength))

    // 3. Binary chat image endpoint (zero base64).
    const imgEvent = sessionEvents.get('m1').at(-1)
    const imgAttachmentId = imgEvent.data.content.find(b => b.type === 'image')?.attachment?.attachmentId
    assert.ok(imgAttachmentId, `${key} should materialize image attachment`)
    const fetchedImg = await client.rpcBinary('bot', {
      endpoint: 'image',
      payload: { sessionId: 'm1', attachmentId: imgAttachmentId, preview: true, binary: true },
    })
    assert.equal(fetchedImg.result.ok, true, `${key} image failed: ${JSON.stringify(fetchedImg.result)}`)
    assert.equal(fetchedImg.result.value.data, undefined, 'binary image must omit base64 data')
    assert.ok(fetchedImg.binary instanceof Uint8Array && fetchedImg.binary.byteLength > 0)

    // 4. Binary markdown-image with preview: true (zero base64).
    const mdImg = await client.rpcBinary('bot', {
      endpoint: 'markdown-image',
      payload: { sessionId: 'm1', path: 'chart.png', preview: true, binary: true },
    })
    assert.equal(mdImg.result.ok, true, `${key} markdown-image failed: ${JSON.stringify(mdImg.result)}`)
    assert.equal(mdImg.result.value.bytes, undefined, 'binary markdown-image must omit base64 bytes')
    assert.ok(mdImg.binary instanceof Uint8Array && mdImg.binary.byteLength > 0)

    // 5. Full-resolution >4 MiB markdown image streams in 512 KiB chunks over the 4 MiB tunnel without dropping it.
    if (key === 'uri') {
      const bigBytes = Buffer.alloc(5 * 1024 * 1024, 0x42)
      pngBytes.copy(bigBytes, 0)
      writeFileSync(join(workDir, 'huge.png'), bigBytes)
      const assembled = []
      let first = await client.rpcBinary('bot', {
        endpoint: 'markdown-image',
        payload: { sessionId: 'm1', path: 'huge.png', preview: false, binary: true, chunkable: true },
      })
      assert.equal(first.result.ok, true)
      assert.equal(first.result.value.done, false)
      assert.equal(first.result.value.bytes, undefined)
      assert.ok(first.binary instanceof Uint8Array && first.binary.byteLength > 0)
      assembled.push(Buffer.from(first.binary))
      let offset = first.result.value.nextOffset
      const version = first.result.value.rev
      while (offset < bigBytes.length) {
        const next = await client.rpcBinary('bot', {
          endpoint: 'markdown-image',
          payload: { sessionId: 'm1', path: 'huge.png', preview: false, binary: true, offset, version },
        })
        assert.equal(next.result.ok, true)
        assert.equal(next.result.value.bytes, undefined)
        assembled.push(Buffer.from(next.binary))
        offset = next.result.value.nextOffset
        if (next.result.value.done) break
      }
      assert.deepEqual(Buffer.concat(assembled), bigBytes)
    }

    await client.close()
  }
})

test('a phone reconnecting mid-stream replays the in-flight reply baseline', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-stream-replay-'))
  const ctx = fakeContext()
  let tap
  let replay
  const rt = {
    home,
    ctx,
    state: { revision: 0 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: listener => { tap = listener; return () => { tap = undefined } },
    replayFeed: listener => { replay = listener },
  }
  installPhone(rt)
  rt.phoneServe(async () => ({ ok: true, value: { revision: 0 } }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
  await until(async () => rt.phoneView(), view => view.status === 'online')

  const paired = await rt.phoneEndpoint('phone-pair', {})
  const offer = parsePairingUri(paired.pairing.uri)
  const first = phone(offer, { pairingCode: offer.code, name: 'Pixel' })
  await first.client.connect()
  await until(async () => tap, callback => typeof callback === 'function')

  // The turn starts while the phone is connected: it sees the live frames.
  const firstEvents = []
  const offFirst = first.client.onEvent(event => firstEvents.push(event))
  tap('stream', { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', phase: 'start' })
  tap('stream', { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', text: 'Hel' })
  await until(async () => firstEvents.length >= 2, Boolean)
  offFirst()
  await first.client.close()

  // The link drops mid-reply: everything streamed meanwhile is invisible to the phone.
  tap('stream', { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', text: 'lo, ' })

  // Reconnecting replays the accumulated reply, so the phone sees the whole text so far.
  const second = phone(offer, { name: 'Pixel' }, first.keys, first.token)
  const events = []
  const offSecond = second.client.onEvent(event => events.push(event))
  await second.client.connect()
  const replayed = []
  if (typeof replay === 'function') {
    replay('hello', { revision: 0 })
    replay('stream', { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', phase: 'start' })
    replay('stream', { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', text: 'Hel' })
    replay('stream', { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', text: 'lo, ' })
    replayed.push('done')
  }
  assert.equal(replayed.length, 1, 'the link must invite a feed replay when a device connects')
  await until(async () => events.filter(entry => entry.event === 'stream').length >= 3, Boolean)
  const streams = events.filter(entry => entry.event === 'stream')
  assert.deepEqual(streams[0].data, { botId: 'm1', sessionId: 'm1c', attemptId: 'a1', phase: 'start' })
  assert.deepEqual(streams[1].data.text, 'Hel')
  assert.deepEqual(streams[2].data.text, 'lo, ')
  offSecond()
  await second.client.close()
})

// Minimal harness around install() for Tailscale Serve persistence tests: the phone
// module runs against a stateful fake `tailscale` CLI and a real loopback DirectHostLink.
function tailscaleHarness(t, home, execFileFn, opts = {}) {
  const ctx = fakeContext()
  const rt = {
    home,
    ctx,
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
  }
  installPhone(rt, {
    probeTailscaleFn: opts.probeTailscaleFn ?? (async () => ({
      installed: true,
      cliPath: '/usr/local/bin/tailscale',
      running: true,
      backendState: 'Running',
      ip: '100.77.8.9',
      dnsName: 'desk.tail99.ts.net',
      nodeName: 'desk',
      httpsEnabled: true,
    })),
    probeSshFn: async () => ({ available: true, version: 'OpenSSH_9.9' }),
    execFileFn,
  })
  rt.phoneServe(async (endpoint) => ({ ok: true, value: { endpoint, ok: true } }))
  t.after(async () => { await ctx.dispose() })
  return { ctx, rt }
}

function phoneJson(home) {
  return JSON.parse(readFileSync(join(home, 'phone.json'), 'utf8'))
}

function writeServeOwner(home, patch) {
  writeFileSync(join(home, 'phone.json'), JSON.stringify({
    mode: 'tailscale',
    tailscale: { useServe: true, servePort: 8443, localPort: 0, publicUrl: '' },
    on: true,
    ...patch,
  }))
}

test('tailscale serve ownership persists in phone.json and recovers the ephemeral-port route after an unclean exit', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-serve-owned-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const fake = makeFakeTailscale()
  let teardownKilled = false
  const execFileFn = async (bin, args) => {
    if (teardownKilled && args[args.length - 1] === 'off') {
      throw Object.assign(new Error('tailscaled offline'), { stderr: 'error: tailscaled offline\n' })
    }
    return fake.execFileFn(bin, args)
  }

  // Run 1: the bridge comes online on an OS-assigned ephemeral port and phone.json
  // records which loopback proxy it owns on the serve port.
  const run1 = tailscaleHarness(t, home, execFileFn)
  await run1.rt.phoneEndpoint('phone-set', { mode: 'tailscale', tailscale: { useServe: true, servePort: 8443, localPort: 0 }, on: true })
  const view1 = await until(async () => run1.rt.phoneView(), v => v.status === 'online')
  const target1 = `http://127.0.0.1:${view1.listening.port}`
  assert.deepEqual(phoneJson(home).tailscaleServeOwned, { byPort: { '8443': [target1] } })
  assert.deepEqual(fake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], { Proxy: target1 })

  // Unclean exit: teardown never runs its `serve off`, so the `--bg` route and the
  // ownership record survive exactly as a crash or SIGKILL would leave them.
  teardownKilled = true
  await run1.ctx.dispose()
  teardownKilled = false
  assert.deepEqual(fake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], { Proxy: target1 }, 'stale route survived the unclean exit')

  // Restart: the ephemeral port moves. The stale route matches the persisted record
  // instead of blocking as a foreign app, and is replaced with the new target.
  const blocker = createServer()
  await new Promise((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(view1.listening.port, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => blocker.close(() => resolve())))
  const run2 = tailscaleHarness(t, home, execFileFn)
  const view2 = await until(async () => run2.rt.phoneView(), v => v.status === 'online')
  assert.notEqual(view2.listening.port, view1.listening.port, 'the restart binds a fresh ephemeral port')
  const target2 = `http://127.0.0.1:${view2.listening.port}`
  assert.deepEqual(
    fake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'],
    { Proxy: target2 },
    'the stale ephemeral-port route is replaced instead of blocking recovery',
  )
  assert.deepEqual(phoneJson(home).tailscaleServeOwned, { byPort: { '8443': [target2] } }, 'the record collapses to the live target')

  // A clean stop removes the route and clears the record.
  await run2.ctx.dispose()
  assert.equal(fake.state.config.Web, undefined, 'clean stop removes the owned route')
  assert.equal(phoneJson(home).tailscaleServeOwned, undefined, 'clean stop clears the ownership record')
})

test('a foreign or off-port serve route still blocks recovery despite a persisted ownership record', async (t) => {
  // The user replaced `/` with their own app while DS Bot was down: the persisted
  // record must never authorize overwriting it.
  const homeForeign = mkdtempSync(join(tmpdir(), 'dsb-phone-serve-foreign-'))
  t.after(() => rmSync(homeForeign, { recursive: true, force: true, maxRetries: 5 }))
  writeServeOwner(homeForeign, { tailscaleServeOwned: { servePort: 8443, targets: ['http://127.0.0.1:40001'] } })
  const foreignFake = makeFakeTailscale({
    config: { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9000' } } } } },
  })
  const runA = tailscaleHarness(t, homeForeign, foreignFake.execFileFn)
  const viewA = await until(async () => runA.rt.phoneView(), v => v.status === 'offline' && typeof v.error === 'string' && v.error.length > 0)
  assert.match(viewA.error, /already serves another app at \//)
  assert.equal(
    foreignFake.state.calls.some(([, args]) => args.includes('--bg')),
    false,
    'never writes over the user app despite the persisted record',
  )
  assert.deepEqual(foreignFake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], { Proxy: 'http://127.0.0.1:9000' }, 'user app untouched')
  assert.equal(
    foreignFake.state.calls.some(([, args]) => args[args.length - 1] === 'off'),
    false,
    'a refused bridge never tears anything down either',
  )
  await runA.ctx.dispose()

  // Ownership is scoped to its serve port: a record written for 8443 does not
  // authorize overwriting a route on 8444, even one that looks like ours.
  const homePort = mkdtempSync(join(tmpdir(), 'dsb-phone-serve-port-'))
  t.after(() => rmSync(homePort, { recursive: true, force: true, maxRetries: 5 }))
  writeServeOwner(homePort, {
    tailscale: { useServe: true, servePort: 8444, localPort: 0, publicUrl: '' },
    tailscaleServeOwned: { servePort: 8443, targets: ['http://127.0.0.1:40001'] },
  })
  const portFake = makeFakeTailscale({
    config: { TCP: { 8444: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8444': { Handlers: { '/': { Proxy: 'http://127.0.0.1:40001' } } } } },
  })
  const runB = tailscaleHarness(t, homePort, portFake.execFileFn)
  const viewB = await until(async () => runB.rt.phoneView(), v => v.status === 'offline' && typeof v.error === 'string' && v.error.length > 0)
  assert.match(viewB.error, /already serves another app at \//)
  assert.equal(
    portFake.state.calls.some(([, args]) => args.includes('--bg')),
    false,
    'the 8443 record never authorizes a write on 8444',
  )
  assert.deepEqual(portFake.state.config.Web['desk.tail99.ts.net:8444'].Handlers['/'], { Proxy: 'http://127.0.0.1:40001' }, 'other-port route untouched')
  await runB.ctx.dispose()

  // A malformed record in an existing phone.json is ignored safely and never
  // authorizes anything.
  const homeBad = mkdtempSync(join(tmpdir(), 'dsb-phone-serve-bad-'))
  t.after(() => rmSync(homeBad, { recursive: true, force: true, maxRetries: 5 }))
  writeServeOwner(homeBad, { tailscaleServeOwned: { servePort: 8443, targets: 'http://127.0.0.1:40001' } })
  const badFake = makeFakeTailscale({
    config: { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:40001' } } } } },
  })
  const runC = tailscaleHarness(t, homeBad, badFake.execFileFn)
  const viewC = await until(async () => runC.rt.phoneView(), v => v.status === 'offline' && typeof v.error === 'string' && v.error.length > 0)
  assert.match(viewC.error, /already serves another app at \//)
  assert.equal(badFake.state.calls.some(([, args]) => args.includes('--bg')), false, 'malformed records authorize nothing')
})

test('a rejected tailscale serve write preserves the stale route and the persisted targets for the next retry', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-serve-rejected-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeServeOwner(home, { tailscaleServeOwned: { servePort: 8443, targets: ['http://127.0.0.1:40001'] } })
  const fake = makeFakeTailscale({
    config: { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:40001' } } } } },
  })
  const run = tailscaleHarness(t, home, rejectServeWrites(fake.execFileFn))
  const view = await until(async () => run.rt.phoneView(), v => v.status === 'offline' && typeof v.error === 'string' && v.error.length > 0)
  assert.match(view.error, /Tailscale Serve failed/)
  assert.deepEqual(
    fake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'],
    { Proxy: 'http://127.0.0.1:40001' },
    'the rejected write never touched the stale route',
  )
  assert.equal(
    fake.state.calls.some(([, args]) => args[args.length - 1] === 'off'),
    false,
    'stop after the rejection never deletes the untouched previous-generation target',
  )
  const record = phoneJson(home).tailscaleServeOwned
  const targets8443 = record?.byPort?.['8443']
  assert.equal(targets8443?.length, 2)
  assert.ok(targets8443.includes('http://127.0.0.1:40001'), 'the stale target stays recorded so the next retry can still adopt it')
  assert.ok(
    targets8443.some(target => target !== 'http://127.0.0.1:40001' && /^http:\/\/127\.0\.0\.1:\d+$/.test(target)),
    'the new ephemeral target was recorded before the write, so a crash at any point stays recoverable',
  )
})

test('switching serve ports after an unclean exit preserves the old port ownership record for later recovery', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-serve-port-switch-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  // Legacy single-port record for 8443 survives migration into per-port storage when starting on 8444.
  writeServeOwner(home, {
    tailscale: { useServe: true, servePort: 8444, localPort: 0, publicUrl: '' },
    tailscaleServeOwned: { servePort: 8443, targets: ['http://127.0.0.1:40001'] },
  })
  const fake = makeFakeTailscale({
    config: { TCP: { 8443: { HTTPS: true } }, Web: { 'desk.tail99.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:40001' } } } } },
  })
  const run1 = tailscaleHarness(t, home, fake.execFileFn)
  await until(async () => run1.rt.phoneView(), v => v.status === 'online')
  assert.deepEqual(phoneJson(home).tailscaleServeOwned?.byPort?.['8443'], ['http://127.0.0.1:40001'], 'starting on 8444 preserves 8443 ownership record')

  // Switching back to 8443 still recognizes and replaces the stale 40001 route.
  await run1.rt.phoneEndpoint('phone-set', { mode: 'tailscale', tailscale: { useServe: true, servePort: 8443, localPort: 0 }, on: true })
  const viewBack = await until(async () => run1.rt.phoneView(), v => v.status === 'online' && v.tailscale?.servePort === 8443)
  const targetBack = `http://127.0.0.1:${viewBack.listening.port}`
  assert.deepEqual(fake.state.config.Web['desk.tail99.ts.net:8443'].Handlers['/'], { Proxy: targetBack })
  assert.deepEqual(phoneJson(home).tailscaleServeOwned, { byPort: { '8443': [targetBack] } })
})

test('tailscale serve fails fast with actionable error when tailnet HTTPS certificates are disabled (#4520)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-ts-no-https-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeServeOwner(home, {})
  const fake = makeFakeTailscale()
  const run = tailscaleHarness(t, home, fake.execFileFn, {
    probeTailscaleFn: async () => ({
      installed: true,
      running: true,
      backendState: 'Running',
      ip: '127.0.0.1',
      dnsName: 'desk.tail99.ts.net',
      nodeName: 'desk',
      cliPath: '/usr/bin/tailscale',
      httpsEnabled: false,
    }),
  })
  const view = await until(async () => run.rt.phoneView(), v => v.status === 'offline' && typeof v.error === 'string' && v.error.length > 0)
  assert.match(view.error, /HTTPS Certificates are not enabled/i)
  assert.match(view.error, /Tailscale Admin DNS/i)
  assert.match(view.error, /turn off Tailscale HTTPS/i)
  assert.equal(
    fake.state.calls.some(([, args]) => args[0] === 'serve'),
    false,
    'must fail fast without invoking tailscale serve when CertDomains is empty',
  )
  await assert.rejects(() => run.rt.phoneEndpoint('phone-pair'), /HTTPS Certificates are not enabled/i)

  // Turning off Tailscale HTTPS falls back to Direct IP and brings pairing online.
  await run.rt.phoneEndpoint('phone-set', { mode: 'tailscale', tailscale: { useServe: false, localPort: 0 }, on: true })
  const directView = await until(async () => run.rt.phoneView(), v => v.status === 'online' && v.tailscale?.useServe === false)
  assert.equal(directView.error, undefined)
  const paired = await run.rt.phoneEndpoint('phone-pair')
  assert.ok(paired?.pairing?.uri && parsePairingUri(paired.pairing.uri))
})

test('tailscale serve recovers via phone-probe after tailnet HTTPS certificates are enabled (#4520)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-ts-https-recover-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeServeOwner(home, {})
  const fake = makeFakeTailscale()
  let httpsEnabled = false
  const run = tailscaleHarness(t, home, fake.execFileFn, {
    probeTailscaleFn: async () => ({
      installed: true,
      running: true,
      backendState: 'Running',
      ip: '127.0.0.1',
      dnsName: 'desk.tail99.ts.net',
      nodeName: 'desk',
      cliPath: '/usr/bin/tailscale',
      httpsEnabled,
    }),
  })
  const offlineView = await until(async () => run.rt.phoneView(), v => v.status === 'offline' && typeof v.error === 'string' && v.error.length > 0)
  assert.match(offlineView.error, /click Refresh/i)

  // User enables HTTPS Certificates in Tailscale Admin DNS and clicks Refresh (phone-probe).
  httpsEnabled = true
  await run.rt.phoneEndpoint('phone-probe', {})
  const onlineView = await until(async () => run.rt.phoneView(), v => v.status === 'online' && v.tailscale?.useServe === true)
  assert.equal(onlineView.error, undefined)
  const paired = await run.rt.phoneEndpoint('phone-pair')
  const offer = parsePairingUri(paired?.pairing?.uri)
  assert.ok(offer && offer.server.startsWith('wss://desk.tail99.ts.net:8443'))
})

test('phone link coalesces rapid stream text deltas and flushes strictly before phase end', async (t) => {
  const localServer = await startRelayServer()
  t.after(() => localServer.close())
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-stream-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const desk = open(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await desk.call('phone-set', { on: true, server: localServer.url })
  await until(() => desk.call('state', {}), state => state.value.phone.status === 'online')
  const offered = await desk.call('phone-pair', {})
  const offer = parsePairingUri(offered.value.pairing.uri)
  const peer = phone(offer, { pairingCode: offer.code, name: 'Android' })
  await peer.client.connect()

  const received = []
  peer.client.onEvent(({ event, data }) => {
    if (event === 'stream') received.push(data)
  })

  desk.rt.publishFeed('stream', { botId: 'm1', sessionId: 'm1', attemptId: 'att-1', phase: 'start' })
  for (let i = 0; i < 80; i += 1) {
    desk.rt.publishFeed('stream', { botId: 'm1', sessionId: 'm1', attemptId: 'att-1', text: 'x' })
  }
  desk.rt.publishFeed('stream', { botId: 'm1', sessionId: 'm1', attemptId: 'att-1', phase: 'end' })

  await until(() => received, list => list.some(ev => ev.phase === 'end'))
  assert.equal(received[0].phase, 'start')
  assert.equal(received.at(-1).phase, 'end')
  const deltas = received.filter(ev => ev.phase === undefined)
  assert.ok(deltas.length < 10, `expected coalesced deltas, got ${deltas.length}`)
  assert.equal(deltas.map(ev => ev.text).join(''), 'x'.repeat(80), 'all text preserved in exact order before end')
})

test('resolveRelayCloudIssuer caches HTTP 404 responses for /v1/auth-info', async () => {
  const cache = new Map()
  let hits = 0
  const fetch404 = async () => {
    hits += 1
    return new Response(null, { status: 404 })
  }
  const first = await resolveRelayCloudIssuer('wss://relay.dsbot.app/v1/link', { fetchFn: fetch404, cache })
  const second = await resolveRelayCloudIssuer('wss://relay.dsbot.app/v1/link', { fetchFn: fetch404, cache })
  assert.equal(first, 'https://auth.dsbot.app')
  assert.equal(second, 'https://auth.dsbot.app')
  assert.equal(hits, 1, '404 auth-info response should be cached across reconnects')
})

test('paired browsers are isolated from Classic DSH Agent send, cards, state, and feed while phones and Bot chats still work', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-browser-agent-iso-'))
  const agentSessionId = 'agent-s1'
  const agentId = 'a1'
  const classicSubagentId = 'classic-subagent-s1'
  const rawStandaloneId = 'raw-unadopted-dsh-session'
  const pastBotPartId = 'm1-old-part'
  const roomId = 'r1'
  const roomMemberSessionId = 'r1-m1'
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    bots: {
      m1: {
        ...TEAM.bots.m1,
        segments: [{ sessionId: pastBotPartId, endedAt: 1 }],
      },
    },
    rooms: {
      [roomId]: {
        id: roomId,
        name: 'Team Room',
        members: ['m1'],
        sessions: { m1: roomMemberSessionId },
        createdAt: 1,
      },
    },
    agents: {
      [agentId]: { id: agentId, name: 'DSH Agent', sessions: [agentSessionId], createdAt: 1 },
    },
    questions: {
      [agentSessionId]: { id: 'q-agent', callId: 'c-qa', callSessionId: agentSessionId, question: 'Agent question?', options: ['Yes'], askedAt: 1 },
      [classicSubagentId]: { id: 'q-subagent', callId: 'c-qs', callSessionId: classicSubagentId, question: 'Subagent question?', options: ['Yes'], askedAt: 1 },
      [rawStandaloneId]: { id: 'q-raw', callId: 'c-qr', callSessionId: rawStandaloneId, question: 'Raw question?', options: ['Yes'], askedAt: 1 },
      m1: { id: 'q-bot', callId: 'c-qb', callSessionId: 'm1', question: 'Bot question?', options: ['Yes'], askedAt: 1 },
      [roomMemberSessionId]: { id: 'q-group', callId: 'c-qg', callSessionId: roomMemberSessionId, question: 'Group question?', options: ['Yes'], askedAt: 1 },
    },
    views: {
      [agentSessionId]: { id: 'v-agent', callId: 'c-va', callSessionId: agentSessionId, title: 'Agent view', view: { type: 'text', value: 'hi' }, askedAt: 1 },
      [classicSubagentId]: { id: 'v-subagent', callId: 'c-vs', callSessionId: classicSubagentId, title: 'Subagent view', view: { type: 'text', value: 'hi' }, askedAt: 1 },
      [rawStandaloneId]: { id: 'v-raw', callId: 'c-vr', callSessionId: rawStandaloneId, title: 'Raw view', view: { type: 'text', value: 'hi' }, askedAt: 1 },
      m1: { id: 'v-bot', callId: 'c-vb', callSessionId: 'm1', title: 'Bot view', view: { type: 'text', value: 'hi' }, askedAt: 1 },
      [roomMemberSessionId]: { id: 'v-group', callId: 'c-vg', callSessionId: roomMemberSessionId, title: 'Group view', view: { type: 'text', value: 'hi' }, askedAt: 1 },
    },
    resolvedViews: {
      [agentSessionId]: { 'c-ra': { title: 'Agent resolved' } },
      [classicSubagentId]: { 'c-rs': { title: 'Subagent resolved' } },
      [rawStandaloneId]: { 'c-rr': { title: 'Raw resolved' } },
      m1: { 'c-rb': { title: 'Bot resolved' } },
      [roomMemberSessionId]: { 'c-rg': { title: 'Group resolved' } },
    },
    closedCards: {
      [agentSessionId]: { 'c-ca': 'dismissed' },
      [classicSubagentId]: { 'c-cs': 'dismissed' },
      [rawStandaloneId]: { 'c-cr': 'dismissed' },
      m1: { 'c-cb': 'dismissed' },
      [roomMemberSessionId]: { 'c-cg': 'dismissed' },
    },
    closedCardSeqs: {
      [agentSessionId]: { 'c-ca@1': 'dismissed' },
      [classicSubagentId]: { 'c-cs@1': 'dismissed' },
      [rawStandaloneId]: { 'c-cr@1': 'dismissed' },
      m1: { 'c-cb@1': 'dismissed' },
      [roomMemberSessionId]: { 'c-cg@1': 'dismissed' },
    },
  }))

  const prompts = []
  const followups = []
  const sessionEvents = new Map()
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  ctx.sessionController = {
    prompt: async (request) => {
      prompts.push(request)
      const list = sessionEvents.get(request.sessionId) ?? []
      list.push({ type: 'user/message', seq: list.length + 1, data: { id: `u-${list.length + 1}`, content: request.content, source: { kind: 'user', rpcId: request.requestId } } })
      sessionEvents.set(request.sessionId, list)
      return { accepted: true }
    },
    resolveAgent: async (sessionId) => ({
      agent: {
        id: sessionId,
        session: { id: sessionId, seq: 1 },
        followup: (msg) => followups.push({ sessionId, msg }),
      },
    }),
    page: async () => ({ records: [], hasMore: false }),
  }
  ctx.sessions = {
    get: (id) => ({ id, snapshotEvents: () => [...(sessionEvents.get(id) ?? [])] }),
    flush: async () => true,
  }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  const rt = apply(ctx, { home, github: false })
  const call = async (endpoint, payload) => (await (await ctx.route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json())
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  // Expose live agent/non-team activity in state to verify browser allowlist filtering on both state and live feed.
  rt.agentWorkView = () => ({ [agentId]: { tool: 'bash', said: 'running' } })
  rt.turnsView = () => ({ [agentSessionId]: 1000, [classicSubagentId]: 1002, [rawStandaloneId]: 1003, m1: 2000, [roomMemberSessionId]: 2002 })
  rt.steeredView = () => ({ [agentSessionId]: 1001, [classicSubagentId]: 1004, [rawStandaloneId]: 1005, m1: 2001, [roomMemberSessionId]: 2003 })

  await call('phone-set', { server: server.url, on: true })
  await until(() => call('state', {}), state => state.value.phone.status === 'online')

  const pairBrowser = await call('phone-pair', {})
  const browserOffer = parsePairingUri(pairBrowser.value.pairing.browserUri)
  const browserLink = phone(browserOffer, { pairingCode: browserOffer.code, name: 'Chrome' })
  await browserLink.client.connect()

  const pairPhone = await call('phone-pair', {})
  const phoneOffer = parsePairingUri(pairPhone.value.pairing.uri)
  const phoneLink = phone(phoneOffer, { pairingCode: phoneOffer.code, name: 'Pixel' })
  await phoneLink.client.connect()

  // 1. State hides Classic DSH Agent, Classic subagent, and unadopted standalone DSH sessions
  //    from paired browsers across agents/work/turns/steered/cards, while keeping Bot and Group
  //    member sessions intact and preserving full Classic Agent visibility for paired phones.
  const browserState = await browserLink.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.equal(browserState.ok, true)
  assert.deepEqual(browserState.value.agents, [])
  assert.deepEqual(browserState.value.work.agents, {})
  for (const forbiddenSid of [agentSessionId, classicSubagentId, rawStandaloneId]) {
    assert.equal(Object.hasOwn(browserState.value.work.turns, forbiddenSid), false, `browser turns must omit ${forbiddenSid}`)
    assert.equal(Object.hasOwn(browserState.value.work.steered, forbiddenSid), false, `browser steered must omit ${forbiddenSid}`)
    assert.equal(Object.hasOwn(browserState.value.questions, forbiddenSid), false, `browser questions must omit ${forbiddenSid}`)
    assert.equal(Object.hasOwn(browserState.value.views, forbiddenSid), false, `browser views must omit ${forbiddenSid}`)
    assert.equal(Object.hasOwn(browserState.value.closedCards, forbiddenSid), false, `browser closedCards must omit ${forbiddenSid}`)
    assert.equal(Object.hasOwn(browserState.value.closedCardSeqs, forbiddenSid), false, `browser closedCardSeqs must omit ${forbiddenSid}`)
  }
  assert.equal(Object.hasOwn(browserState.value, 'resolvedViews'), false, 'browser state omits local-only resolvedViews')
  assert.equal(Object.hasOwn(browserState.value, 'resolvedViewsRev'), false, 'browser state omits local-only resolvedViewsRev')
  assert.equal(browserState.value.work.turns.m1, 2000)
  assert.equal(browserState.value.work.turns[roomMemberSessionId], 2002)
  assert.equal(browserState.value.work.steered.m1, 2001)
  assert.equal(browserState.value.work.steered[roomMemberSessionId], 2003)
  assert.equal(browserState.value.questions.m1.id, 'q-bot')
  assert.equal(browserState.value.questions[roomMemberSessionId].id, 'q-group')
  assert.equal(browserState.value.views.m1.id, 'v-bot')
  assert.equal(browserState.value.views[roomMemberSessionId].id, 'v-group')
  assert.ok(browserState.value.closedCards.m1)
  assert.ok(browserState.value.closedCardSeqs.m1)
  assert.ok(browserState.value.closedCards[roomMemberSessionId])

  const phoneState = await phoneLink.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.equal(phoneState.ok, true)
  assert.equal(Object.hasOwn(phoneState.value, 'resolvedViews'), false, 'phone state omits local-only resolvedViews')
  assert.equal(Object.hasOwn(phoneState.value, 'resolvedViewsRev'), false, 'phone state omits local-only resolvedViewsRev')
  const remoteResolved = await phoneLink.client.rpc('bot', { endpoint: 'resolved-views', payload: { sessionId: 'm1', keys: ['c-rb'] } })
  assert.equal(remoteResolved.ok, false)
  assert.equal(remoteResolved.error.code, 'bot/refused')
  assert.equal(phoneState.value.agents.length, 1)
  assert.deepEqual(phoneState.value.agents[0].sessions, [agentSessionId])
  assert.deepEqual(phoneState.value.work.agents[agentId], { tool: 'bash', said: 'running' })
  assert.equal(phoneState.value.questions[agentSessionId].id, 'q-agent')
  assert.equal(phoneState.value.views[agentSessionId].id, 'v-agent')

  // 2. Paired browser is refused on `send` and all session/card-scoped BROWSER_ALLOWED endpoints
  //    targeting Classic DSH Agent sessions, Classic subagent sessions, or unadopted standalone DSH
  //    sessions, and `sessionController.prompt` / `agent.followup` are never called.
  const deniedExpected = {
    ok: false,
    error: { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} },
  }
  const browserNonTeamEndpoints = [
    ['send', { sessionId: agentSessionId, text: 'hijack steer', mode: 'steer' }],
    ['send', { sessionId: agentSessionId, text: 'hijack queue', mode: 'queue' }],
    ['send', { sessionId: ` ${agentSessionId} `, text: 'hijack trimmed' }],
    ['send', { sessionId: classicSubagentId, text: 'hijack subagent' }],
    ['send', { sessionId: rawStandaloneId, text: 'hijack raw' }],
    ['answer-question', { sessionId: agentSessionId, questionId: 'q-agent', answer: 'Yes' }],
    ['answer-question', { sessionId: 'm1', questionId: 'q-agent', answer: 'Yes' }],
    ['answer-question', { sessionId: classicSubagentId, questionId: 'q-subagent', answer: 'Yes' }],
    ['answer-question', { sessionId: 'm1', questionId: 'q-subagent', answer: 'Yes' }],
    ['answer-question', { sessionId: rawStandaloneId, questionId: 'q-raw', answer: 'Yes' }],
    ['answer-question', { sessionId: 'm1', questionId: 'q-raw', answer: 'Yes' }],
    ['dismiss-question', { sessionId: agentSessionId }],
    ['dismiss-question', { questionId: 'q-agent' }],
    ['dismiss-question', { sessionId: classicSubagentId }],
    ['dismiss-question', { questionId: 'q-subagent' }],
    ['dismiss-question', { sessionId: rawStandaloneId }],
    ['dismiss-question', { questionId: 'q-raw' }],
    ['view-reply', { sessionId: agentSessionId, viewId: 'v-agent', action: 'ok', values: {} }],
    ['view-reply', { sessionId: 'm1', viewId: 'v-agent', action: 'ok', values: {} }],
    ['view-reply', { sessionId: classicSubagentId, viewId: 'v-subagent', action: 'ok', values: {} }],
    ['view-reply', { sessionId: 'm1', viewId: 'v-subagent', action: 'ok', values: {} }],
    ['view-reply', { sessionId: rawStandaloneId, viewId: 'v-raw', action: 'ok', values: {} }],
    ['view-reply', { sessionId: 'm1', viewId: 'v-raw', action: 'ok', values: {} }],
    ['dismiss-view', { sessionId: agentSessionId }],
    ['dismiss-view', { viewId: 'v-agent' }],
    ['dismiss-view', { sessionId: classicSubagentId }],
    ['dismiss-view', { viewId: 'v-subagent' }],
    ['dismiss-view', { sessionId: rawStandaloneId }],
    ['dismiss-view', { viewId: 'v-raw' }],
    ['image', { sessionId: agentSessionId, attachmentId: 'att-1' }],
    ['image', { sessionId: classicSubagentId, attachmentId: 'att-1' }],
    ['image', { sessionId: rawStandaloneId, attachmentId: 'att-1' }],
    ['file-download', { sessionId: agentSessionId, attachmentId: 'att-1' }],
    ['file-download', { sessionId: classicSubagentId, attachmentId: 'att-1' }],
    ['file-download', { sessionId: rawStandaloneId, attachmentId: 'att-1' }],
    ['markdown-image', { sessionId: agentSessionId, path: 'plot.png' }],
    ['markdown-image', { sessionId: classicSubagentId, path: 'plot.png' }],
    ['markdown-image', { sessionId: rawStandaloneId, path: 'plot.png' }],
    ['file-text', { file: { attachmentId: 'att-1', sessionId: agentSessionId } }],
    ['file-text', { file: { attachmentId: 'att-1', sessionId: classicSubagentId } }],
    ['file-text', { file: { attachmentId: 'att-1', sessionId: rawStandaloneId } }],
    ['btw-delete', { sessionId: agentSessionId, cardId: 'card-1' }],
    ['btw-delete', { sessionId: classicSubagentId, cardId: 'card-1' }],
    ['btw-delete', { sessionId: rawStandaloneId, cardId: 'card-1' }],
    ['side-new', { sessionId: agentSessionId }],
    ['side-new', { sessionId: classicSubagentId }],
    ['side-new', { sessionId: rawStandaloneId }],
    ['side-ask', { sessionId: agentSessionId, text: 'leak context' }],
    ['side-ask', { sessionId: classicSubagentId, text: 'leak context' }],
    ['side-ask', { sessionId: rawStandaloneId, text: 'leak context' }],
    ['chat', { botId: agentSessionId }],
    ['chat', { botId: agentId }],
    ['stop-chat', { botId: agentSessionId }],
    ['stop-chat', { botId: agentId }],
    ['schedule-delete', { sessionId: agentSessionId, id: 'sched-1' }],
    ['schedule-delete', { sessionId: classicSubagentId, id: 'sched-1' }],
    ['schedule-delete', { sessionId: rawStandaloneId, id: 'sched-1' }],
    ['schedule-pause', { sessionId: agentSessionId, id: 'sched-1', active: false }],
    ['schedule-pause', { sessionId: classicSubagentId, id: 'sched-1', active: false }],
    ['schedule-pause', { sessionId: rawStandaloneId, id: 'sched-1', active: false }],
    // Non-string target IDs (e.g. JSON arrays coerced by JS ToPropertyKey / String()) must fail closed.
    ['dismiss-question', { sessionId: [agentSessionId] }],
    ['dismiss-view', { sessionId: [agentSessionId] }],
    ['answer-question', { sessionId: 'm1', questionId: ['q-agent'], answer: 'Yes' }],
    ['view-reply', { sessionId: 'm1', viewId: ['v-agent'], action: 'ok', values: {} }],
    ['send', { sessionId: [agentSessionId], text: 'coerced' }],
    ['image', { sessionId: [agentSessionId], attachmentId: 'att-1' }],
    ['file-download', { sessionId: [agentSessionId], attachmentId: 'att-1' }],
    ['markdown-image', { sessionId: [agentSessionId], path: 'plot.png' }],
    ['file-text', { file: { attachmentId: 'att-1', sessionId: [agentSessionId] } }],
    ['file-text', { file: ['not-an-object'] }],
    ['dismiss-blocked', { items: [{ botId: [agentId] }] }],
    ['dismiss-blocked', { items: 'not-an-array' }],
  ]
  for (const [endpoint, payload] of browserNonTeamEndpoints) {
    const res = await browserLink.client.rpc('bot', { endpoint, payload })
    assert.deepEqual(res, deniedExpected, `browser must be refused ${endpoint} with ${JSON.stringify(payload)}`)
  }
  assert.equal(prompts.length, 0, 'blocked browser sends must never invoke sessionController.prompt')
  assert.equal(followups.length, 0, 'blocked browser card replies must never invoke agent.followup')
  for (const sid of [agentSessionId, classicSubagentId, rawStandaloneId]) {
    assert.ok(rt.state.questions[sid], `blocked browser dismiss-question must not clear question on ${sid}`)
    assert.ok(rt.state.views[sid], `blocked browser dismiss-view must not clear view on ${sid}`)
  }

  // Downstream channel handlers also reject non-string sessionId directly without ToPropertyKey coercion.
  for (const endpoint of ['dismiss-question', 'dismiss-view']) {
    const direct = await call(endpoint, { sessionId: [agentSessionId] })
    assert.equal(direct.ok, false, `direct ${endpoint} must reject array sessionId`)
    assert.equal(direct.error.code, 'bot/invalid')
  }
  assert.ok(rt.state.questions[agentSessionId], 'direct dismiss-question with array sessionId must not clear agent question')
  assert.ok(rt.state.views[agentSessionId], 'direct dismiss-view with array sessionId must not clear agent view')

  // Legitimate object-array items payload on dismiss-blocked is still allowed for paired browsers.
  const validDismissBlocked = await browserLink.client.rpc('bot', {
    endpoint: 'dismiss-blocked',
    payload: { items: [{ botId: 'm1', at: 1 }] },
  })
  assert.equal(validDismissBlocked.ok, true)

  // 3. `send-confirmed` feed events for Classic DSH Agent, Classic subagent, and unadopted standalone
  //    sessions are completely suppressed for paired browsers (zero frames, not even `{}`), while
  //    paired phones still receive them.
  const browserEvents = []
  const phoneEvents = []
  const offB = browserLink.client.onEvent(e => browserEvents.push(e))
  const offP = phoneLink.client.onEvent(e => phoneEvents.push(e))

  // 4. Paired phone can still send to the Classic DSH Agent session.
  const phoneAgentSend = await phoneLink.client.rpc('bot', {
    endpoint: 'send',
    payload: { sessionId: agentSessionId, text: 'hello from phone', requestId: 'req-phone-agent' },
  })
  assert.equal(phoneAgentSend.ok, true)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, agentSessionId)

  rt.publishFeed('send-confirmed', { requestId: 'req-subagent', sessionId: classicSubagentId })
  rt.publishFeed('send-confirmed', { requestId: 'req-raw', sessionId: rawStandaloneId })

  await until(
    () => phoneEvents.filter(e => e.event === 'send-confirmed'),
    list => list.some(e => e.data?.sessionId === agentSessionId)
      && list.some(e => e.data?.sessionId === classicSubagentId)
      && list.some(e => e.data?.sessionId === rawStandaloneId),
  )
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.deepEqual(
    browserEvents.filter(e => e.event === 'send-confirmed'),
    [],
    'paired browser must receive zero send-confirmed frames for Classic Agent or non-team sessions',
  )

  // 5. Paired browser can still send to Bot, Group, and archived Bot past-part sessions and receives
  //    `send-confirmed` for team sessions, and can dismiss team cards (Bot & group member).
  const browserBotSend = await browserLink.client.rpc('bot', {
    endpoint: 'send',
    payload: { sessionId: 'm1', text: 'hello bot from browser', requestId: 'req-browser-bot' },
  })
  assert.equal(browserBotSend.ok, true)
  assert.equal(prompts.length, 2)
  assert.equal(prompts[1].sessionId, 'm1')

  await until(
    () => browserEvents.find(e => e.event === 'send-confirmed' && e.data?.sessionId === 'm1' && e.data?.requestId === 'req-browser-bot'),
    Boolean,
  )
  offB()
  offP()

  const browserPastPartSend = await browserLink.client.rpc('bot', {
    endpoint: 'send',
    payload: { sessionId: pastBotPartId, text: 'hello via past part', requestId: 'req-browser-past' },
  })
  assert.equal(browserPastPartSend.ok, true)
  assert.equal(prompts.length, 3)
  assert.equal(prompts[2].sessionId, 'm1')

  const browserDismissGroupQ = await browserLink.client.rpc('bot', {
    endpoint: 'dismiss-question',
    payload: { sessionId: roomMemberSessionId },
  })
  assert.equal(browserDismissGroupQ.ok, true)
  assert.equal(rt.state.questions[roomMemberSessionId], undefined)

  await browserLink.client.close()
  await phoneLink.client.close()
})

test('paired browsers can see and answer Bot subagent approvals while Classic/forged subagent approvals stay blocked', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-browser-subagent-approvals-'))
  const agentSessionId = 'agent-s1'
  const agentId = 'a1'
  const roomId = 'r1'
  const roomMemberSessionId = 'r1-m1'
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    rooms: {
      [roomId]: {
        id: roomId,
        name: 'Team Room',
        members: ['m1'],
        sessions: { m1: roomMemberSessionId },
        createdAt: 1,
      },
    },
    agents: {
      [agentId]: { id: agentId, name: 'DSH Agent', sessions: [agentSessionId], createdAt: 1 },
    },
  }))

  const { ctx, rt, call } = open(home)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const groupBotSubagentApproval = {
    id: 'appr-group-sub',
    botId: 'm1',
    roomId,
    ownerSessionId: roomMemberSessionId,
    sessionId: 'sub-child-1',
    tool: 'write',
    reason: 'Group Bot subagent write',
    answerable: true,
    alwaysAllow: { kind: 'extra-dir', dirs: ['/tmp/ext'], scope: 'bot' },
  }
  const dmBotSubagentApproval = {
    id: 'appr-dm-sub',
    botId: 'm1',
    ownerSessionId: 'm1',
    sessionId: 'sub-child-dm',
    tool: 'bash',
    reason: 'DM Bot subagent bash',
    answerable: true,
  }
  const classicSubagentApproval = {
    id: 'appr-classic-sub',
    ownerSessionId: agentSessionId,
    sessionId: 'classic-sub-1',
    tool: 'write',
    reason: 'Classic Agent subagent write',
    answerable: true,
  }
  const forgedClassicOwnerApproval = {
    id: 'appr-forged-classic',
    botId: 'm1',
    ownerSessionId: agentSessionId,
    sessionId: 'sub-child-2',
    tool: 'write',
    reason: 'Forged botId on Classic owner',
    answerable: true,
  }
  const forgedUnknownBotApproval = {
    id: 'appr-forged-bot',
    botId: 'ghost-bot',
    ownerSessionId: roomMemberSessionId,
    sessionId: 'sub-child-3',
    tool: 'write',
    reason: 'Forged unknown botId',
    answerable: true,
  }
  const approvals = [
    groupBotSubagentApproval,
    dmBotSubagentApproval,
    classicSubagentApproval,
    forgedClassicOwnerApproval,
    forgedUnknownBotApproval,
  ]
  const answered = []
  rt.approvalsView = () => approvals
  rt.approvalById = id => approvals.find(entry => entry.id === id)
  rt.answerApproval = async (id, choice) => { answered.push({ id, choice }) }

  await call('phone-set', { server: server.url, on: true })
  await until(() => call('state', {}), state => state.value.phone.status === 'online')

  const pairBrowser = await call('phone-pair', {})
  const browserOffer = parsePairingUri(pairBrowser.value.pairing.browserUri)
  const browserLink = phone(browserOffer, { pairingCode: browserOffer.code, name: 'Chrome' })
  await browserLink.client.connect()

  const pairPhone = await call('phone-pair', {})
  const phoneOffer = parsePairingUri(pairPhone.value.pairing.uri)
  const phoneLink = phone(phoneOffer, { pairingCode: phoneOffer.code, name: 'Pixel' })
  await phoneLink.client.connect()

  // 1. Browser state keeps legitimate group & DM Bot subagent approvals (with alwaysAllow stripped),
  //    while hiding Classic subagent, forged Classic owner, and forged unknown-bot approvals.
  const browserState = await browserLink.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.equal(browserState.ok, true)
  assert.deepEqual(
    browserState.value.work.approvals.map(a => a.id),
    ['appr-group-sub', 'appr-dm-sub'],
    'paired browser must see legitimate Bot subagent approvals and omit Classic/forged ones',
  )
  assert.equal(browserState.value.work.approvals[0].alwaysAllow, undefined)

  // Paired phone still sees all approvals (including Classic subagent approvals).
  const phoneState = await phoneLink.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.equal(phoneState.ok, true)
  assert.equal(phoneState.value.work.approvals.some(a => a.id === 'appr-classic-sub'), true)

  // 2. Paired browser can answer legitimate Bot subagent approvals.
  for (const id of ['appr-group-sub', 'appr-dm-sub']) {
    const res = await browserLink.client.rpc('bot', { endpoint: 'approval-answer', payload: { id, choice: 'allow' } })
    assert.equal(res.ok, true, `paired browser must be able to answer ${id}`)
  }
  assert.deepEqual(answered.map(a => a.id), ['appr-group-sub', 'appr-dm-sub'])

  // 3. Paired browser is refused Classic subagent, forged Classic owner, and forged unknown-bot approvals.
  const deniedExpected = {
    ok: false,
    error: { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} },
  }
  for (const id of ['appr-classic-sub', 'appr-forged-classic', 'appr-forged-bot']) {
    const res = await browserLink.client.rpc('bot', { endpoint: 'approval-answer', payload: { id, choice: 'allow' } })
    assert.deepEqual(res, deniedExpected, `paired browser must be refused ${id}`)
  }
  assert.deepEqual(answered.map(a => a.id), ['appr-group-sub', 'appr-dm-sub'])

  await browserLink.client.close()
  await phoneLink.client.close()
})

test('paired browsers never receive Classic Agent or non-team stream, message, or notice feed events while phones and team chats still do', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-browser-feed-iso-'))
  const agentSessionId = 'agent-s1'
  const agentId = 'a1'
  const classicSubagentId = 'classic-sub-1'
  const standaloneId = 'standalone-s1'
  const roomId = 'r1'
  const roomMemberSessionId = 'r1-m1'
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    rooms: {
      [roomId]: {
        id: roomId,
        name: 'Team Room',
        members: ['m1'],
        sessions: { m1: roomMemberSessionId },
        createdAt: 1,
      },
    },
    agents: {
      [agentId]: { id: agentId, name: 'DSH Agent', sessions: [agentSessionId], createdAt: 1 },
    },
  }))

  const { ctx, rt, call } = open(home)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  // Register a real Bot subagent approval so we verify Bot subagent approval notices still reach browsers.
  const subagentApprovals = [{
    id: 'appr-bot-sub',
    botId: 'm1',
    roomId,
    ownerSessionId: roomMemberSessionId,
    sessionId: 'bot-sub-child-1',
    tool: 'write',
    answerable: true,
  }]
  rt.approvalsView = () => subagentApprovals

  await call('phone-set', { server: server.url, on: true })
  await until(() => call('state', {}), state => state.value.phone.status === 'online')

  const pairBrowser = await call('phone-pair', {})
  const browserOffer = parsePairingUri(pairBrowser.value.pairing.browserUri)
  const browserLink = phone(browserOffer, { pairingCode: browserOffer.code, name: 'Chrome' })
  await browserLink.client.connect()

  const pairPhone = await call('phone-pair', {})
  const phoneOffer = parsePairingUri(pairPhone.value.pairing.uri)
  const phoneLink = phone(phoneOffer, { pairingCode: phoneOffer.code, name: 'Pixel' })
  await phoneLink.client.connect()

  const browserEvents = []
  const phoneEvents = []
  const offB = browserLink.client.onEvent(e => browserEvents.push(e))
  const offP = phoneLink.client.onEvent(e => phoneEvents.push(e))

  // 1. Emit small coalesced stream deltas, large direct stream deltas, phase frames, message events,
  //    and notice events for Classic DSH Agent, Classic subagent, and unadopted standalone sessions.
  const bigChunk = 'S'.repeat(4200)
  for (const [label, sid] of [
    ['agent', agentSessionId],
    ['classic-sub', classicSubagentId],
    ['standalone', standaloneId],
  ]) {
    rt.publishFeed('stream', { sessionId: sid, attemptId: `att-${label}`, phase: 'start' })
    rt.publishFeed('stream', { sessionId: sid, attemptId: `att-${label}`, text: `secret-small-${label}` })
    rt.publishFeed('stream', { sessionId: sid, attemptId: `att-${label}`, text: `-${label}` })
    rt.publishFeed('stream', { sessionId: sid, attemptId: `att-${label}`, phase: 'end' })
    rt.publishFeed('stream', { sessionId: sid, attemptId: `att-${label}-big`, text: bigChunk })
    rt.publishFeed('message', { sessionId: sid, item: { id: `msg-${label}`, kind: 'assistant', text: `secret-msg-${label}` } })
    rt.publishFeed('notice', { seq: 1, kind: 'message', sessionId: sid, name: 'Classic', text: `secret-notice-${label}` })
  }

  // Wait until paired phone receives every Classic/non-team event across stream, message, and notice.
  await until(
    () => phoneEvents,
    (list) => [agentSessionId, classicSubagentId, standaloneId].every(sid => (
      list.some(e => e.event === 'stream' && e.data?.sessionId === sid && e.data?.phase === 'end')
      && list.some(e => e.event === 'stream' && e.data?.sessionId === sid && typeof e.data?.text === 'string' && e.data.text.includes('secret-small'))
      && list.some(e => e.event === 'stream' && e.data?.sessionId === sid && e.data?.text === bigChunk)
      && list.some(e => e.event === 'message' && e.data?.sessionId === sid)
      && list.some(e => e.event === 'notice' && e.data?.sessionId === sid)
    )),
  )
  // Allow stream coalescing timer (50ms) to flush completely before asserting browser silence.
  await new Promise(resolve => setTimeout(resolve, 100))

  const leakedToBrowser = browserEvents.filter(e => ['stream', 'message', 'notice'].includes(e.event))
  assert.deepEqual(
    leakedToBrowser,
    [],
    `paired browser must receive zero Classic/non-team stream, message, or notice frames, got: ${JSON.stringify(leakedToBrowser)}`,
  )

  // 2. Legitimate Bot DM, Group (`room`), and Bot subagent approval feed events still reach paired browsers.
  rt.publishFeed('stream', { botId: 'm1', sessionId: 'm1', attemptId: 'att-bot', phase: 'start' })
  rt.publishFeed('stream', { botId: 'm1', sessionId: 'm1', attemptId: 'att-bot', text: 'hello ' })
  rt.publishFeed('stream', { botId: 'm1', sessionId: 'm1', attemptId: 'att-bot', text: 'bot' })
  rt.publishFeed('stream', { botId: 'm1', sessionId: 'm1', attemptId: 'att-bot', phase: 'end' })
  rt.publishFeed('message', { botId: 'm1', sessionId: 'm1', item: { id: 'msg-bot', kind: 'assistant', text: 'hello bot' } })
  rt.publishFeed('room', { roomId })
  rt.publishFeed('notice', { seq: 10, kind: 'group', botId: 'm1', roomId, name: 'Chief', title: 'Team Room', text: 'group ping' })
  rt.publishFeed('notice', { seq: 11, kind: 'approval', botId: 'm1', roomId, sessionId: 'bot-sub-child-1', name: 'Chief', title: 'Team Room', text: 'write' })

  await until(
    () => browserEvents,
    (list) => list.some(e => e.event === 'stream' && e.data?.sessionId === 'm1' && e.data?.text === 'hello bot')
      && list.some(e => e.event === 'stream' && e.data?.sessionId === 'm1' && e.data?.phase === 'end')
      && list.some(e => e.event === 'message' && e.data?.sessionId === 'm1')
      && list.some(e => e.event === 'room' && e.data?.roomId === roomId)
      && list.some(e => e.event === 'notice' && e.data?.kind === 'group' && e.data?.roomId === roomId)
      && list.some(e => e.event === 'notice' && e.data?.kind === 'approval' && e.data?.sessionId === 'bot-sub-child-1'),
  )

  // 2b. Reconnect catch-up `notices` RPC applies the same browser notice filter while preserving
  //     boot/seq cursor metadata, whereas paired phones still see all notices.
  const beforeCatchupSeq = rt.noticeCursor().seq
  rt.addNotice({ kind: 'message', sessionId: agentSessionId, name: 'Classic', text: 'catchup-agent' })
  rt.addNotice({ kind: 'message', sessionId: classicSubagentId, name: 'Classic', text: 'catchup-sub' })
  rt.addNotice({ kind: 'message', sessionId: standaloneId, name: 'Classic', text: 'catchup-raw' })
  const keptBotNotice = rt.addNotice({ kind: 'message', botId: 'm1', sessionId: 'm1', name: 'Chief', text: 'catchup-bot' })
  const keptGroupNotice = rt.addNotice({ kind: 'group', botId: 'm1', roomId, name: 'Chief', title: 'Team Room', text: 'catchup-group' })
  const keptSubApprovalNotice = rt.addNotice({ kind: 'approval', botId: 'm1', roomId, sessionId: 'bot-sub-child-1', name: 'Chief', title: 'Team Room', text: 'write' })

  const browserNotices = await browserLink.client.rpc('bot', { endpoint: 'notices', payload: { boot: '', since: 0 } })
  assert.equal(browserNotices.ok, true)
  assert.equal(typeof browserNotices.value.boot, 'string')
  assert.equal(browserNotices.value.seq, keptSubApprovalNotice.seq)
  assert.equal(browserNotices.value.reset, true)
  assert.equal(
    browserNotices.value.notices.some(n => [agentSessionId, classicSubagentId, standaloneId].includes(n.sessionId)),
    false,
    'paired browser notices catch-up must never contain Classic Agent, Classic subagent, or standalone notices',
  )
  assert.deepEqual(
    browserNotices.value.notices.filter(n => n.seq > beforeCatchupSeq).map(n => n.text),
    ['catchup-bot', 'catchup-group', 'write'],
    'paired browser notices catch-up must omit Classic Agent and non-team notices while keeping team notices',
  )
  // Incremental poll using returned boot/seq cursor sees no duplicates and advances cleanly.
  const browserNoticesNext = await browserLink.client.rpc('bot', {
    endpoint: 'notices',
    payload: { boot: browserNotices.value.boot, since: browserNotices.value.seq },
  })
  assert.equal(browserNoticesNext.ok, true)
  assert.equal(browserNoticesNext.value.reset, false)
  assert.deepEqual(browserNoticesNext.value.notices, [])

  const phoneNotices = await phoneLink.client.rpc('bot', { endpoint: 'notices', payload: { boot: '', since: 0 } })
  assert.equal(phoneNotices.ok, true)
  assert.equal(phoneNotices.value.notices.some(n => n.sessionId === agentSessionId && n.text === 'catchup-agent'), true)
  assert.equal(phoneNotices.value.notices.some(n => n.sessionId === classicSubagentId && n.text === 'catchup-sub'), true)
  assert.equal(phoneNotices.value.notices.some(n => n.sessionId === standaloneId && n.text === 'catchup-raw'), true)
  assert.equal(phoneNotices.value.notices.some(n => n.seq === keptBotNotice.seq), true)
  assert.equal(phoneNotices.value.notices.some(n => n.seq === keptGroupNotice.seq), true)

  // 3. Replaying an in-flight Classic Agent stream when a browser reconnects must also suppress it.
  offB()
  await browserLink.client.close()
  const origReplay = rt.replayFeed
  rt.replayFeed = (listener) => {
    listener('hello', { revision: rt.state.revision })
    listener('stream', { sessionId: agentSessionId, attemptId: 'att-replay-agent', phase: 'start' })
    listener('stream', { sessionId: agentSessionId, attemptId: 'att-replay-agent', text: 'secret-replay-agent' })
    listener('stream', { botId: 'm1', sessionId: 'm1', attemptId: 'att-replay-bot', phase: 'start' })
    listener('stream', { botId: 'm1', sessionId: 'm1', attemptId: 'att-replay-bot', text: 'visible-replay-bot' })
  }
  const reconnected = phone(browserOffer, { name: 'Chrome' }, browserLink.keys, browserLink.token)
  const replayedBrowserEvents = []
  const offRe = reconnected.client.onEvent(e => replayedBrowserEvents.push(e))
  await reconnected.client.connect()
  await until(
    () => replayedBrowserEvents,
    list => list.some(e => e.event === 'stream' && e.data?.sessionId === 'm1' && e.data?.text === 'visible-replay-bot'),
  )
  assert.equal(
    replayedBrowserEvents.some(e => e.event === 'stream' && e.data?.sessionId === agentSessionId),
    false,
    'browser reconnect replay must never expose Classic Agent stream frames',
  )
  rt.replayFeed = origReplay
  offRe()
  offP()
  await reconnected.client.close()
  await phoneLink.client.close()
})

test('callBot normalizes rt.load() rejections and blocks a device revoked while rt.load() is pending', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-callbot-load-'))
  const ctx = fakeContext()
  let loadImpl = async () => {}
  const served = []
  const rt = {
    home,
    ctx,
    state: { revision: 0 },
    load: () => loadImpl(),
    readOnly: () => undefined,
    feedTap: () => () => {},
  }
  installPhone(rt)
  rt.phoneServe(async (endpoint) => {
    served.push(endpoint)
    return { ok: true, value: endpoint }
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
  await until(async () => rt.phoneView(), view => view.status === 'online')

  const paired = await rt.phoneEndpoint('phone-pair', {})
  const offer = parsePairingUri(paired.pairing.browserUri)
  const link = phone(offer, { pairingCode: offer.code, name: 'Chrome' })
  await link.client.connect()

  // 1. Storage/load rejection returns normalized `{ ok: false, error }` instead of escaping callBot.
  loadImpl = async () => {
    throw Object.assign(new Error('disk read failed'), { code: 'EIO' })
  }
  const failedLoad = await link.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.equal(failedLoad.ok, false)
  assert.equal(failedLoad.error.code, 'bot/internal')
  assert.equal(failedLoad.error.message, 'disk read failed')
  assert.deepEqual(served, [])

  // 2. A device revoked while `rt.load()` is pending must never reach `serve` after load resolves.
  const deviceId = rt.phoneView().phones[0].id
  let enteredLoad
  const loadEntered = new Promise(resolve => { enteredLoad = resolve })
  let releaseLoad
  const loadGate = new Promise(resolve => { releaseLoad = resolve })
  loadImpl = async () => {
    enteredLoad()
    await loadGate
  }

  const inflight = link.client.rpc('bot', { endpoint: 'state', payload: {} }).catch(err => ({ caught: err }))
  await loadEntered
  await rt.phoneEndpoint('phone-remove', { id: deviceId })
  releaseLoad()
  const settled = await inflight
  // Revocation disconnects the tunnel (or, if the reply races ahead of disconnect, fails closed
  // with bot/refused); either way `serve` must never be invoked for the revoked device.
  if (!settled.caught) {
    assert.equal(settled.ok, false)
    assert.equal(settled.error.code, 'bot/refused')
  }
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.deepEqual(served, [], 'revoked device must never reach serve after pending rt.load() resolves')
  await link.client.close()
})

test('set-main, delete-bot, and delete-room sanitize state views for browser and phone, and file-text blocks non-team file.ownerSessionId', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-state-view-endpoints-'))
  const agentSessionId = 'agent-s1'
  const standaloneId = 'standalone-s1'
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    bots: {
      ...TEAM.bots,
      b2: { id: 'b2', sessionId: 'b2', name: 'Helper', role: 'Helper', instructions: '', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', sessionId: 'r1', title: 'Temp Room', members: ['m1', 'b2'], sessions: { m1: 'r1-m1', b2: 'r1-b2' }, createdAt: 3 },
    },
    agents: {
      'agent-1': { id: 'agent-1', name: 'Classic', sessions: [agentSessionId], createdAt: 1 },
    },
    questions: {
      [agentSessionId]: { id: 'q-agent', question: 'Classic secret?' },
      m1: { id: 'q-bot', question: 'Bot question?' },
    },
    views: {
      [agentSessionId]: { id: 'v-agent', title: 'Classic view' },
    },
    resolvedViews: {
      [agentSessionId]: { 'c-ra': { title: 'Classic resolved' } },
    },
    closedCards: {
      [agentSessionId]: { 'c-ca': 'dismissed' },
    },
  }))
  const { ctx, rt, call } = open(home)
  ctx.workspaceRegistry.archiveSession = async () => {}
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  const mixedActivity = {
    m1: 'working',
    r1: 'thinking',
    [agentSessionId]: 'working',
    'agent-1': 'working',
    'classic-sub-1': 'working',
    [standaloneId]: 'working',
  }
  rt.activityView = () => ({ ...mixedActivity })

  await call('phone-set', { server: server.url, on: true })
  await until(() => call('state', {}), state => state.value.phone.status === 'online')

  const pairBrowser = await call('phone-pair', {})
  const browserOffer = parsePairingUri(pairBrowser.value.pairing.browserUri)
  const browserLink = phone(browserOffer, { pairingCode: browserOffer.code, name: 'Chrome' })
  await browserLink.client.connect()

  const pairPhone = await call('phone-pair', {})
  const phoneOffer = parsePairingUri(pairPhone.value.pairing.uri)
  const phoneLink = phone(phoneOffer, { pairingCode: phoneOffer.code, name: 'Pixel' })
  await phoneLink.client.connect()

  // 0. Full `state` response and `live` feed frame (without bots/rooms arrays) both filter
  //    top-level `activity` for paired browsers while preserving full `activity` for paired phones.
  const browserState = await browserLink.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.equal(browserState.ok, true)
  assert.deepEqual(
    browserState.value.activity,
    { m1: 'working', r1: 'thinking' },
    'paired browser state.activity must keep only known Bot and Room keys',
  )
  const phoneState = await phoneLink.client.rpc('bot', { endpoint: 'state', payload: {} })
  assert.equal(phoneState.ok, true)
  assert.deepEqual(phoneState.value.activity, mixedActivity, 'paired phone state.activity stays unfiltered')

  const browserLive = []
  const phoneLive = []
  const offB = browserLink.client.onEvent(e => { if (e.event === 'live') browserLive.push(e.data) })
  const offP = phoneLink.client.onEvent(e => { if (e.event === 'live') phoneLive.push(e.data) })
  rt.publishFeed('live', { revision: rt.state.revision, activity: { ...mixedActivity } })
  await until(() => browserLive.length > 0 && phoneLive.length > 0, Boolean)
  offB()
  offP()
  assert.deepEqual(
    browserLive.at(-1).activity,
    { m1: 'working', r1: 'thinking' },
    'paired browser live feed activity (without bots/rooms) must keep only known Bot and Room keys',
  )
  assert.deepEqual(phoneLive.at(-1).activity, mixedActivity, 'paired phone live feed activity stays unfiltered')

  // Keep an active pairing offer in local state to prove `phone.pairing` is also stripped on mutation views.
  const activePairing = await call('phone-pair', {})
  assert.equal(activePairing.ok, true)
  assert.ok(activePairing.value.pairing?.uri)

  const assertSanitizedBrowserView = (view, label) => {
    assert.deepEqual(view.agents, [], `${label}: agents must be emptied for browser`)
    assert.equal(view.questions?.[agentSessionId], undefined, `${label}: Classic Agent question must be stripped`)
    assert.equal(view.questions?.m1?.id, 'q-bot', `${label}: team Bot question must be preserved`)
    assert.equal(view.views?.[agentSessionId], undefined, `${label}: Classic Agent view must be stripped`)
    assert.equal(view.resolvedViews?.[agentSessionId], undefined, `${label}: Classic Agent resolvedView must be stripped`)
    assert.equal(view.closedCards?.[agentSessionId], undefined, `${label}: Classic Agent closedCards must be stripped`)
    for (const localField of ['api', 'cloudAuth', 'userQuestions', 'sessionQueues']) {
      assert.equal(Object.hasOwn(view, localField), false, `${label}: ${localField} must be stripped`)
    }
    assert.equal(Object.hasOwn(view.phone ?? {}, 'pairing'), false, `${label}: phone.pairing must be stripped`)
  }

  // 1. Paired browser calling set-main, delete-room, and delete-bot receives sanitized views.
  const browserSetMain = await browserLink.client.rpc('bot', { endpoint: 'set-main', payload: { id: 'b2', main: true } })
  assert.equal(browserSetMain.ok, true)
  assertSanitizedBrowserView(browserSetMain.value, 'browser set-main')

  const browserUnsetMain = await browserLink.client.rpc('bot', { endpoint: 'set-main', payload: { id: 'b2', main: false } })
  assert.equal(browserUnsetMain.ok, true)
  assertSanitizedBrowserView(browserUnsetMain.value, 'browser set-main (unset)')

  const browserDeleteRoom = await browserLink.client.rpc('bot', { endpoint: 'delete-room', payload: { id: 'r1' } })
  assert.equal(browserDeleteRoom.ok, true)
  assertSanitizedBrowserView(browserDeleteRoom.value, 'browser delete-room')

  const browserDeleteBot = await browserLink.client.rpc('bot', { endpoint: 'delete-bot', payload: { id: 'b2' } })
  assert.equal(browserDeleteBot.ok, true)
  assertSanitizedBrowserView(browserDeleteBot.value, 'browser delete-bot')

  // 2. Paired phone calling set-main and pin-order keeps agents but still strips REMOTE_LOCAL_FIELDS and phone.pairing.
  const phoneSetMain = await phoneLink.client.rpc('bot', { endpoint: 'set-main', payload: { id: 'm1', main: true } })
  assert.equal(phoneSetMain.ok, true)
  assert.equal(phoneSetMain.value.agents.length, 1, 'phone set-main keeps agents')
  for (const localField of ['api', 'cloudAuth', 'userQuestions', 'sessionQueues']) {
    assert.equal(Object.hasOwn(phoneSetMain.value, localField), false, `phone set-main must strip ${localField}`)
  }
  assert.equal(Object.hasOwn(phoneSetMain.value.phone ?? {}, 'pairing'), false, 'phone set-main must strip phone.pairing')

  const phonePinOrder = await phoneLink.client.rpc('bot', { endpoint: 'pin-order', payload: { ids: ['m1'], sectionId: null } })
  assert.equal(phonePinOrder.ok, true)
  assert.equal(phonePinOrder.value.agents.length, 1, 'phone pin-order keeps agents')
  for (const localField of ['api', 'cloudAuth', 'userQuestions', 'sessionQueues']) {
    assert.equal(Object.hasOwn(phonePinOrder.value, localField), false, `phone pin-order must strip ${localField}`)
  }
  assert.equal(Object.hasOwn(phonePinOrder.value.phone ?? {}, 'pairing'), false, 'phone pin-order must strip phone.pairing')

  // 3. `file-text` blocks Classic Agent and unadopted standalone `file.ownerSessionId` while allowing
  //    legitimate `{ file: { attachmentId, name } }` payloads without sessionId/ownerSessionId.
  for (const blockedOwner of [agentSessionId, standaloneId]) {
    const denied = await browserLink.client.rpc('bot', {
      endpoint: 'file-text',
      payload: { file: { attachmentId: 'att-1', name: 'secret.txt', ownerSessionId: blockedOwner } },
    })
    assert.equal(denied.ok, false, `file-text with file.ownerSessionId=${blockedOwner} must be denied`)
    assert.equal(denied.error.code, 'bot/refused')
    assert.match(denied.error.message, /Not available from a browser/i)
  }
  const withoutSession = await browserLink.client.rpc('bot', {
    endpoint: 'file-text',
    payload: { file: { attachmentId: 'att-missing', name: 'note.txt' } },
  })
  assert.doesNotMatch(
    withoutSession.error?.message ?? '',
    /Not available from a browser/i,
    'file-text without sessionId/ownerSessionId must not be rejected by browser isolation',
  )

  await browserLink.client.close()
  await phoneLink.client.close()
})

test('every channel.js endpoint that returns view() is listed in STATE_VIEW_ENDPOINTS', () => {
  const routeFiles = [
    new URL('../src/host/channel.js', import.meta.url),
    ...readdirSync(new URL('../src/host/channel-routes/', import.meta.url))
      .filter(name => name.endsWith('.js'))
      .sort()
      .map(name => new URL(`../src/host/channel-routes/${name}`, import.meta.url)),
  ]
  const discovered = new Set()
  for (const fileUrl of routeFiles) {
    const src = readFileSync(fileUrl, 'utf8')
    let currentCase = null
    let currentRoute = null
    for (const line of src.split('\n')) {
      const caseMatch = line.match(/^\s*case\s+'([^']+)'\s*:/)
      if (caseMatch) {
        currentCase = caseMatch[1]
        currentRoute = null
      }
      const routeMatch = line.match(/^ {4}(?:'([^']+)'|([a-zA-Z0-9_-]+))\s*:\s*\{/)
      if (routeMatch && currentCase === null) {
        currentRoute = routeMatch[1] ?? routeMatch[2]
      }
      if (currentCase !== null && (/\bok\(\s*(?:ch\.)?view\(\s*\)\s*\)/.test(line) || /\.\.\.\s*(?:ch\.)?view\(\s*\)/.test(line))) {
        discovered.add(currentCase)
      } else if (currentRoute !== null && (/\breturn\s+(?:ch\.)?view\(\s*\)/.test(line) || /\.\.\.\s*(?:ch\.)?view\(\s*\)/.test(line))) {
        discovered.add(currentRoute)
      }
    }
  }
  assert.ok(discovered.size >= 13, `expected at least 13 view()-returning endpoints, found ${discovered.size}`)
  const missing = [...discovered].filter(endpoint => !STATE_VIEW_ENDPOINTS.has(endpoint))
  assert.deepEqual(missing, [], `STATE_VIEW_ENDPOINTS missed channel view() endpoints: ${missing.join(', ')}`)
})

test('standalone desktop app host allows paired browsers to use DS Bot DSH Agents while isolating unadopted standalone sessions, and plugin host hides agents', async t => {
  const ctxWithProfile = (name) => ({ get: key => (key === 'profileContext' ? (name === undefined ? undefined : { name }) : undefined) })
  assert.equal(isDesktopAppHost({}, {}), false)
  assert.equal(isDesktopAppHost({ config: { ownWindow: true } }, {}), true)
  assert.equal(isDesktopAppHost({ config: { ownWindow: false }, ctx: ctxWithProfile('ds-bot') }, { DS_BOT_APP: '1' }), false, 'ownWindow:false must veto DS_BOT_APP=1')
  assert.equal(isDesktopAppHost({ ctx: ctxWithProfile('ds-bot') }, { DS_BOT_APP: '1' }), true, 'DS_BOT_APP=1 with ds-bot profile proves standalone desktop app')
  assert.equal(isDesktopAppHost({}, { DS_BOT_APP: '1' }), false, 'bare DS_BOT_APP=1 without profileContext must fail closed')
  assert.equal(isDesktopAppHost({ ctx: ctxWithProfile(undefined) }, { DS_BOT_APP: '1' }), false, 'DS_BOT_APP=1 with missing profileContext must fail closed')
  assert.equal(isDesktopAppHost({ ctx: ctxWithProfile('desktop') }, { DS_BOT_APP: '1' }), false, 'inherited DS_BOT_APP=1 under desktop profile must fail closed')
  assert.equal(isDesktopAppHost({ ctx: ctxWithProfile('default') }, { DS_BOT_APP: '1' }), false, 'inherited DS_BOT_APP=1 under default profile must fail closed')
  assert.equal(isDesktopAppHost({ ctx: ctxWithProfile('ds-bot') }, { DS_BOT_APP: '0' }), false)

  // --- Part A0: Inherited DS_BOT_APP=1 in a child DSH running a non-`ds-bot` profile
  //              MUST stay isolated in plugin mode (cannot escalate via inherited env). ---
  {
    const prevAppEnv = process.env.DS_BOT_APP
    process.env.DS_BOT_APP = '1'
    t.after(() => {
      if (prevAppEnv === undefined) delete process.env.DS_BOT_APP
      else process.env.DS_BOT_APP = prevAppEnv
    })
    const home = mkdtempSync(join(tmpdir(), 'dsb-inherited-app-env-'))
    const ctx = fakeContext()
    const origGet = ctx.get?.bind(ctx)
    ctx.get = (key) => (key === 'profileContext' ? { name: 'desktop' } : origGet?.(key))
    const rt = {
      home,
      ctx,
      config: {},
      state: { revision: 1, agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['agent-s1'] } } },
      load: async () => {},
      readOnly: () => undefined,
      feedTap: () => () => {},
      botOf: id => (id === 'm1' ? { id: 'm1', sessionId: 'm1' } : undefined),
      roomOf: () => undefined,
      agentOf: id => (id === 'agent-s1' ? { id: 'a1', sessions: ['agent-s1'] } : undefined),
      agentById: id => (id === 'a1' ? { id: 'a1', sessions: ['agent-s1'] } : undefined),
    }
    installPhone(rt)
    rt.phoneServe(async (endpoint) => {
      if (endpoint === 'hello') return { ok: true, value: { api: 1, capabilities: ['state', 'chat', 'agents', 'stop-agent', 'send'] } }
      if (endpoint === 'state') {
        return {
          ok: true,
          value: {
            bots: [{ id: 'm1', sessionId: 'm1' }],
            rooms: [],
            agents: [{ id: 'a1', sessions: ['agent-s1'] }],
            approvalReviews: [
              { id: 'rev-bot', botId: 'm1', tool: 'read', outcome: 'allow' },
              { id: 'rev-agent', tool: 'bash', outcome: 'deny' },
              { id: 'rev-unknown', botId: 'a1', tool: 'bash', outcome: 'deny' },
              { id: 'rev-bot-agent-sid', botId: 'm1', sessionId: 'agent-s1', tool: 'bash', outcome: 'deny' },
              { id: 'rev-bot-standalone-sid', botId: 'm1', ownerSessionId: 'standalone-dsh-s1', tool: 'bash', outcome: 'deny' },
            ],
          },
        }
      }
      return { ok: true, value: { endpoint } }
    })
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
    await until(async () => rt.phoneView(), view => view.status === 'online')

    const browserPair = parsePairingUri((await rt.phoneEndpoint('phone-pair', {})).pairing.browserUri)
    const browserLink = phone(browserPair, { pairingCode: browserPair.code, name: 'Web' })
    await browserLink.client.connect()

    const hello = await browserLink.client.rpc('bot', { endpoint: 'hello', payload: {} })
    assert.equal(hello.ok, true)
    assert.deepEqual(hello.value.capabilities, ['state', 'chat', 'send'], 'inherited DS_BOT_APP=1 under desktop profile must hide agents in hello')
    const st = await browserLink.client.rpc('bot', { endpoint: 'state', payload: {} })
    assert.equal(st.ok, true)
    assert.deepEqual(st.value.agents, [], 'inherited DS_BOT_APP=1 under desktop profile must strip agents in state')
    assert.deepEqual(st.value.approvalReviews.map(r => r.id), ['rev-bot'], 'browser state must filter non-team approvalReviews')
    for (const ep of ['add-agent', 'agent-chat', 'agent-session', 'stop-agent']) {
      const res = await browserLink.client.rpc('bot', { endpoint: ep, payload: { agentId: 'a1', sessionId: 'agent-s1' } })
      assert.equal(res.ok, false, `inherited DS_BOT_APP=1 under desktop profile must refuse ${ep}`)
      assert.equal(res.error.code, 'bot/refused')
    }

    await browserLink.client.close()
    if (prevAppEnv === undefined) delete process.env.DS_BOT_APP
    else process.env.DS_BOT_APP = prevAppEnv
  }

  // --- Part A: Plugin mode hides agent capabilities in hello and blocks BROWSER_AGENT_ENDPOINTS ---
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-plugin-browser-agents-'))
    const ctx = fakeContext()
    let feedTapFn = null
    const rt = {
      home,
      ctx,
      config: {},
      state: { revision: 1, agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['agent-s1'] } } },
      load: async () => {},
      readOnly: () => undefined,
      feedTap: (listener) => { feedTapFn = listener; return () => { feedTapFn = null } },
      publishFeed: (event, payload) => feedTapFn?.(event, payload),
      botOf: id => (id === 'm1' ? { id: 'm1', sessionId: 'm1' } : undefined),
      roomOf: () => undefined,
      agentOf: id => (id === 'agent-s1' ? { id: 'a1', sessions: ['agent-s1'] } : undefined),
      agentById: id => (id === 'a1' ? { id: 'a1', sessions: ['agent-s1'] } : undefined),
    }
    installPhone(rt)
    rt.phoneServe(async (endpoint) => {
      if (endpoint === 'hello') return { ok: true, value: { api: 1, capabilities: ['state', 'chat', 'agents', 'stop-agent', 'send'] } }
      return { ok: true, value: { endpoint } }
    })
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
    await until(async () => rt.phoneView(), view => view.status === 'online')

    const browserPair = parsePairingUri((await rt.phoneEndpoint('phone-pair', {})).pairing.browserUri)
    const browserLink = phone(browserPair, { pairingCode: browserPair.code, name: 'Web' })
    await browserLink.client.connect()
    const phonePair = parsePairingUri((await rt.phoneEndpoint('phone-pair', {})).pairing.uri)
    const phoneLink = phone(phonePair, { pairingCode: phonePair.code, name: 'Phone' })
    await phoneLink.client.connect()

    const browserEvents = []
    browserLink.client.onEvent(e => browserEvents.push(e))
    const phoneEvents = []
    phoneLink.client.onEvent(e => phoneEvents.push(e))

    const browserHello = await browserLink.client.rpc('bot', { endpoint: 'hello', payload: {} })
    assert.equal(browserHello.ok, true)
    assert.deepEqual(browserHello.value.capabilities, ['state', 'chat', 'send'], 'plugin mode must hide agents and stop-agent capabilities from paired browsers')

    rt.publishFeed('hello', { api: 1, capabilities: ['state', 'chat', 'agents', 'stop-agent', 'send'] })
    await until(() => browserEvents, list => list.some(e => e.event === 'hello'))
    await until(() => phoneEvents, list => list.some(e => e.event === 'hello'))
    const feedBrowserHello = browserEvents.find(e => e.event === 'hello')
    const feedPhoneHello = phoneEvents.find(e => e.event === 'hello')
    assert.deepEqual(feedBrowserHello.data.capabilities, ['state', 'chat', 'send'], 'plugin mode feed hello must also strip agents and stop-agent for paired browsers')
    assert.equal(feedPhoneHello.data.capabilities.includes('agents'), true)
    assert.equal(feedPhoneHello.data.capabilities.includes('stop-agent'), true)

    const phoneHello = await phoneLink.client.rpc('bot', { endpoint: 'hello', payload: {} })
    assert.equal(phoneHello.ok, true)
    assert.equal(phoneHello.value.capabilities.includes('agents'), true)
    assert.equal(phoneHello.value.capabilities.includes('stop-agent'), true)

    for (const endpoint of ['add-agent', 'agent-chat', 'agent-session', 'stop-agent', 'agent-adopt']) {
      const denied = await browserLink.client.rpc('bot', { endpoint, payload: { agentId: 'a1', sessionId: 'agent-s1' } })
      assert.equal(denied.ok, false, `plugin mode browser must be refused on ${endpoint}`)
      assert.equal(denied.error.code, 'bot/refused')
    }

    await browserLink.client.close()
    await phoneLink.client.close()
  }

  // --- Part B: Standalone Desktop App host (`config.ownWindow = true`) allows DS Bot's own DSH Agents
  //             while keeping unadopted standalone DSH sessions isolated across RPC, state, and feed ---
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-desktop-browser-agents-'))
    const ctx = fakeContext()
    const agentSessionId = 'agent-s1'
    const agentSubagentId = 'agent-sub-1'
    const standaloneId = 'standalone-dsh-s1'
    const teamBotSessionId = 'm1'
    const served = []
    let feedTapFn = null
    const noticesRing = []
    let noticeSeq = 0
    const approvals = [
      { id: 'apr-bot', botId: 'm1', sessionId: teamBotSessionId, tool: 'bash', alwaysAllow: true },
      { id: 'apr-agent', sessionId: agentSessionId, tool: 'bash', alwaysAllow: true },
      { id: 'apr-agent-sub', sessionId: agentSubagentId, ownerSessionId: agentSessionId, tool: 'edit', alwaysAllow: true },
      { id: 'apr-standalone', sessionId: standaloneId, tool: 'bash', alwaysAllow: true },
    ]
    const makeStateView = () => ({
      revision: 4,
      api: { enabled: true },
      cloudAuth: { email: 'owner@example.com' },
      phone: { on: true, pairing: { code: 'secret' }, ssh: { target: 'bastion' } },
      bots: [{ id: 'm1', sessionId: teamBotSessionId, name: 'Chief' }],
      rooms: [],
      agents: [{ id: 'a1', name: 'DSH Agent', sessions: [agentSessionId] }],
      activity: {
        m1: { phase: 'thinking' },
        a1: { phase: 'working' },
        [agentSessionId]: { phase: 'working' },
        [standaloneId]: { phase: 'working' },
        toString: { phase: 'prototype-check' },
      },
      questions: {
        [teamBotSessionId]: { id: 'q-bot', question: 'Bot?' },
        [agentSessionId]: { id: 'q-agent', question: 'Agent?' },
        [standaloneId]: { id: 'q-standalone', question: 'Standalone?' },
      },
      views: {
        [teamBotSessionId]: { id: 'v-bot' },
        [agentSessionId]: { id: 'v-agent' },
        [standaloneId]: { id: 'v-standalone' },
      },
      work: {
        agents: { a1: { tool: 'bash' } },
        turns: {
          [teamBotSessionId]: { id: 't-bot' },
          [agentSessionId]: { id: 't-agent' },
          [standaloneId]: { id: 't-standalone' },
        },
        steered: {
          [teamBotSessionId]: true,
          [agentSessionId]: true,
          [standaloneId]: true,
        },
        approvals,
      },
    })
    const rt = {
      home,
      ctx,
      config: { ownWindow: true },
      state: {
        revision: 4,
        agents: { a1: { id: 'a1', name: 'DSH Agent', sessions: [agentSessionId] } },
        questions: {
          [teamBotSessionId]: { id: 'q-bot' },
          [agentSessionId]: { id: 'q-agent' },
          [standaloneId]: { id: 'q-standalone' },
        },
        views: {
          [teamBotSessionId]: { id: 'v-bot' },
          [agentSessionId]: { id: 'v-agent' },
          [standaloneId]: { id: 'v-standalone' },
        },
      },
      chatOwners: new Map([[teamBotSessionId, 'm1']]),
      roomOwners: new Map(),
      pastOwners: new Map(),
      taskOwners: new Map(),
      groupOwners: new Map(),
      load: async () => {},
      readOnly: () => undefined,
      botOf: id => (id === 'm1' ? { id: 'm1', sessionId: teamBotSessionId } : undefined),
      selfOf: id => (id === teamBotSessionId ? { id: 'm1' } : undefined),
      roomOf: () => undefined,
      agentOf: id => (id === agentSessionId ? { id: 'a1', sessions: [agentSessionId] } : undefined),
      agentById: id => (id === 'a1' ? { id: 'a1', sessions: [agentSessionId] } : undefined),
      approvalsView: () => approvals,
      approvalById: id => approvals.find(entry => entry.id === id),
      feedTap: (listener) => { feedTapFn = listener; return () => { feedTapFn = null } },
      publishFeed: (event, payload) => feedTapFn?.(event, payload),
      addNotice: (entry) => {
        const notice = { seq: ++noticeSeq, time: Date.now(), ...entry }
        noticesRing.push(notice)
        return notice
      },
    }
    installPhone(rt)
    rt.phoneServe(async (endpoint, payload) => {
      served.push({ endpoint, payload })
      if (endpoint === 'hello') return { ok: true, value: { api: 1, capabilities: ['state', 'chat', 'agents', 'stop-agent', 'send'] } }
      if (endpoint === 'state' || endpoint === 'set-main') return { ok: true, value: makeStateView() }
      if (endpoint === 'notices') return { ok: true, value: { boot: 'b-desk', seq: noticeSeq, reset: true, notices: noticesRing } }
      return { ok: true, value: { endpoint } }
    })
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
    await until(async () => rt.phoneView(), view => view.status === 'online')

    const browserPair = parsePairingUri((await rt.phoneEndpoint('phone-pair', {})).pairing.browserUri)
    const browserLink = phone(browserPair, { pairingCode: browserPair.code, name: 'Desktop Web' })
    await browserLink.client.connect()

    const browserEvents = []
    browserLink.client.onEvent(e => browserEvents.push(e))

    // 1. `hello` retains `agents` and `stop-agent` capabilities for desktop app hosts.
    const browserHello = await browserLink.client.rpc('bot', { endpoint: 'hello', payload: {} })
    assert.equal(browserHello.ok, true)
    assert.equal(browserHello.value.capabilities.includes('agents'), true)
    assert.equal(browserHello.value.capabilities.includes('stop-agent'), true)

    // 2. DS Bot's own DSH Agent endpoints work, while `agent-adopt` stays refused.
    for (const [endpoint, payload] of [
      ['add-agent', {}],
      ['agent-chat', { agentId: 'a1' }],
      ['agent-session', { agentId: 'a1' }],
      ['stop-agent', { agentId: 'a1', sessionId: agentSessionId }],
      ['send', { sessionId: agentSessionId, text: 'hello agent' }],
      ['image', { sessionId: agentSessionId, attachmentId: 'att-1' }],
      ['file-download', { sessionId: agentSessionId, attachmentId: 'att-1' }],
      ['markdown-image', { sessionId: agentSessionId, path: 'plot.png' }],
      ['file-text', { file: { sessionId: agentSessionId, attachmentId: 'att-1' } }],
      ['answer-question', { sessionId: agentSessionId, questionId: 'q-agent', answer: 'yes' }],
      ['dismiss-question', { sessionId: agentSessionId }],
      ['view-reply', { sessionId: agentSessionId, viewId: 'v-agent', value: 'ok' }],
      ['dismiss-view', { sessionId: agentSessionId }],
      ['approval-answer', { id: 'apr-agent', choice: 'once' }],
      ['approval-answer', { id: 'apr-agent-sub', choice: 'once' }],
    ]) {
      const ans = await browserLink.client.rpc('bot', { endpoint, payload })
      assert.equal(ans.ok, true, `desktop app browser must be allowed on ${endpoint}: ${JSON.stringify(ans)}`)
    }

    // 3. `agent-adopt`, `approval-answer(always)`, `image(parent)`, and ALL unadopted standalone
    //    DSH session targets stay strictly refused even on standalone desktop app hosts.
    const mustRefuse = [
      ['agent-adopt', { agentId: 'a1', sessionId: standaloneId }],
      ['approval-answer', { id: 'apr-agent', choice: 'always' }],
      ['image', { sessionId: 'child-1', parent: agentSessionId, attachmentId: 'att-1' }],
      ['send', { sessionId: standaloneId, text: 'hijack' }],
      ['stop-agent', { agentId: 'a1', sessionId: standaloneId }],
      ['image', { sessionId: standaloneId, attachmentId: 'att-1' }],
      ['file-download', { sessionId: standaloneId, attachmentId: 'att-1' }],
      ['markdown-image', { sessionId: standaloneId, path: 'secret.png' }],
      ['file-text', { file: { sessionId: standaloneId, attachmentId: 'att-1' } }],
      ['answer-question', { questionId: 'q-standalone', answer: 'pwn' }],
      ['dismiss-question', { sessionId: standaloneId }],
      ['view-reply', { viewId: 'v-standalone', value: 'pwn' }],
      ['dismiss-view', { sessionId: standaloneId }],
      ['approval-answer', { id: 'apr-standalone', choice: 'once' }],
    ]
    for (const [endpoint, payload] of mustRefuse) {
      const denied = await browserLink.client.rpc('bot', { endpoint, payload })
      assert.equal(denied.ok, false, `desktop app browser must still refuse ${endpoint} for ${JSON.stringify(payload)}`)
      assert.equal(denied.error.code, 'bot/refused')
    }

    // 4. `state` / `set-main` keep registered Classic Agent data & strip local secrets and standalone sessions.
    for (const ep of ['state', 'set-main']) {
      const res = await browserLink.client.rpc('bot', { endpoint: ep, payload: {} })
      assert.equal(res.ok, true)
      assert.equal(res.value.agents.length, 1, `${ep} must keep DS Bot's own DSH Agent`)
      assert.deepEqual(res.value.work.agents, { a1: { tool: 'bash' } })
      assert.equal(Object.hasOwn(res.value.activity, 'm1'), true)
      assert.equal(Object.hasOwn(res.value.activity, 'a1'), true)
      assert.equal(Object.hasOwn(res.value.activity, agentSessionId), true)
      assert.equal(Object.hasOwn(res.value.activity, standaloneId), false, `${ep} must strip unadopted standalone activity`)
      assert.equal(Object.hasOwn(res.value.activity, 'toString'), false, `${ep} must strip unknown prototype-named activity keys`)
      assert.equal(Object.hasOwn(res.value.questions, agentSessionId), true)
      assert.equal(Object.hasOwn(res.value.questions, standaloneId), false)
      assert.equal(Object.hasOwn(res.value.views, agentSessionId), true)
      assert.equal(Object.hasOwn(res.value.views, standaloneId), false)
      assert.equal(Object.hasOwn(res.value.work.turns, agentSessionId), true)
      assert.equal(Object.hasOwn(res.value.work.turns, standaloneId), false)
      assert.equal(Object.hasOwn(res.value.work.steered, agentSessionId), true)
      assert.equal(Object.hasOwn(res.value.work.steered, standaloneId), false)
      assert.deepEqual(
        res.value.work.approvals.map(a => a.id),
        ['apr-bot', 'apr-agent', 'apr-agent-sub'],
        `${ep} must keep Bot and registered Classic Agent approvals while hiding standalone approvals`,
      )
      assert.equal(res.value.work.approvals.every(a => !Object.hasOwn(a, 'alwaysAllow')), true)
      assert.equal(Object.hasOwn(res.value, 'cloudAuth'), false)
      assert.equal(Object.hasOwn(res.value.phone ?? {}, 'pairing'), false)
      assert.equal(Object.hasOwn(res.value.phone ?? {}, 'ssh'), false)
    }

    // 5. Live feed and `notices` RPC deliver registered Classic Agent events (incl. subagent approval)
    //    while suppressing unadopted standalone DSH session events.
    rt.publishFeed('stream', { sessionId: standaloneId, attemptId: 'att-st', text: 'standalone-secret' })
    rt.publishFeed('message', { sessionId: standaloneId, item: { id: 'm-st', text: 'standalone-msg' } })
    rt.publishFeed('send-confirmed', { sessionId: standaloneId, requestId: 'req-st' })
    rt.publishFeed('notice', { seq: 1, kind: 'message', sessionId: standaloneId, text: 'standalone-notice' })
    rt.publishFeed('stream', { sessionId: agentSessionId, attemptId: 'att-ag', phase: 'start' })
    rt.publishFeed('stream', { sessionId: agentSessionId, attemptId: 'att-ag', text: 'agent-hello' })
    rt.publishFeed('stream', { sessionId: agentSessionId, attemptId: 'att-ag', phase: 'end' })
    rt.publishFeed('message', { sessionId: agentSessionId, item: { id: 'm-ag', text: 'agent-hello' } })
    rt.publishFeed('send-confirmed', { sessionId: agentSessionId, requestId: 'req-ag' })
    rt.publishFeed('notice', { seq: 2, kind: 'approval', sessionId: agentSubagentId, text: 'edit' })

    await until(
      () => browserEvents,
      (list) => list.some(e => e.event === 'stream' && e.data?.sessionId === agentSessionId && e.data?.text === 'agent-hello')
        && list.some(e => e.event === 'message' && e.data?.sessionId === agentSessionId)
        && list.some(e => e.event === 'send-confirmed' && e.data?.sessionId === agentSessionId)
        && list.some(e => e.event === 'notice' && e.data?.sessionId === agentSubagentId),
    )
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(
      browserEvents.some(e => e.data?.sessionId === standaloneId),
      false,
      'desktop app browser must still never receive unadopted standalone DSH session feed events',
    )

    rt.addNotice({ kind: 'message', sessionId: standaloneId, text: 'standalone-catchup' })
    rt.addNotice({ kind: 'message', sessionId: agentSessionId, text: 'agent-catchup' })
    rt.addNotice({ kind: 'approval', sessionId: agentSubagentId, text: 'edit' })
    const catchup = await browserLink.client.rpc('bot', { endpoint: 'notices', payload: { boot: '', since: 0 } })
    assert.equal(catchup.ok, true)
    assert.deepEqual(catchup.value.notices.map(n => n.text), ['agent-catchup', 'edit'])

    await browserLink.client.close()
  }
})

test('remote file-text proves server-side attachment ownership and blocks spoofed or omitted sessionId cross-session reads across plugin and desktop app modes', async (t) => {
  for (const ownWindow of [false, true]) {
    const home = mkdtempSync(join(tmpdir(), `dsb-file-text-bind-${ownWindow ? 'desk' : 'plug'}-`))
    const agentSessionId = 'agent-s1'
    const standaloneSessionId = 'standalone-dsh-s1'
    const roomId = 'r1'
    const attachments = fakeAttachments()
    const botFile = await attachments.saveFile({ data: new TextEncoder().encode('bot-dm-text-content'), name: 'bot.txt' })
    const roomOverflowFile = await attachments.saveFile({ data: new TextEncoder().encode('room-overflow-content'), name: 'overflow.txt' })
    const agentFile = await attachments.saveFile({ data: new TextEncoder().encode('classic-agent-secret-text'), name: 'agent.txt' })
    const standaloneFile = await attachments.saveFile({ data: new TextEncoder().encode('standalone-dsh-secret-text'), name: 'standalone.txt' })

    writeFileSync(join(home, 'state.json'), JSON.stringify({
      ...TEAM,
      rooms: {
        [roomId]: {
          id: roomId,
          sessionId: roomId,
          title: 'Team Room',
          members: ['m1'],
          sessions: { m1: 'r1-m1' },
          log: [{ seq: 1, botId: 'm1', who: 'Chief', text: 'preview', overflow: true, files: [roomOverflowFile] }],
          createdAt: 2,
        },
      },
      agents: {
        a1: { id: 'a1', name: 'DSH Agent', sessions: [agentSessionId], createdAt: 3 },
      },
    }))

    const ctx = fakeContext()
    const origGet = ctx.get?.bind(ctx)
    ctx.get = (name) => (name === 'attachments' ? attachments : origGet?.(name))
    const transcripts = new Map([
      ['m1', [{ event: { type: 'user/message', seq: 1, data: { content: [{ type: 'file', attachment: botFile }] } } }]],
      [agentSessionId, [{ event: { type: 'user/message', seq: 1, data: { content: [{ type: 'file', attachment: agentFile }] } } }]],
      [standaloneSessionId, [{ event: { type: 'user/message', seq: 1, data: { content: [{ type: 'file', attachment: standaloneFile }] } } }]],
    ])
    ctx.sessionController = {
      ...ctx.sessionController,
      page: async ({ address }) => ({
        records: transcripts.get(address?.sessionId) ?? [],
        hasMore: false,
      }),
    }
    const rt = apply(ctx, { home, github: false, ownWindow })
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

    await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
    await until(async () => rt.phoneView(), view => view.status === 'online')

    const browserPair = parsePairingUri((await rt.phoneEndpoint('phone-pair', {})).pairing.browserUri)
    const browserLink = phone(browserPair, { pairingCode: browserPair.code, name: 'Web' })
    await browserLink.client.connect()
    const phonePair = parsePairingUri((await rt.phoneEndpoint('phone-pair', {})).pairing.uri)
    const phoneLink = phone(phonePair, { pairingCode: phonePair.code, name: 'Phone' })
    await phoneLink.client.connect()

    // 1. Legitimate Bot DM and Room overflow attachments succeed (both with sessionId and omitted).
    for (const payload of [
      { file: { attachmentId: botFile.attachmentId, name: 'bot.txt' }, sessionId: 'm1' },
      { file: { attachmentId: botFile.attachmentId, name: 'bot.txt' } },
    ]) {
      const res = await browserLink.client.rpc('bot', { endpoint: 'file-text', payload })
      assert.equal(res.ok, true, `ownWindow=${ownWindow} bot file-text must succeed`)
      assert.equal(res.value.text, 'bot-dm-text-content')
    }
    for (const payload of [
      { file: { attachmentId: roomOverflowFile.attachmentId, name: 'overflow.txt' }, sessionId: roomId },
      { file: { attachmentId: roomOverflowFile.attachmentId, name: 'overflow.txt' } },
    ]) {
      const res = await browserLink.client.rpc('bot', { endpoint: 'file-text', payload })
      assert.equal(res.ok, true, `ownWindow=${ownWindow} room overflow file-text must succeed`)
      assert.equal(res.value.text, 'room-overflow-content')
    }

    // 2. Spoofing a valid team sessionId (`m1`) or omitting sessionId MUST NEVER read an
    //    unadopted standalone DSH session's attachment in ANY mode (neither browser nor phone).
    for (const payload of [
      { file: { attachmentId: standaloneFile.attachmentId, sessionId: 'm1', name: 'spoof.txt' } },
      { file: { attachmentId: standaloneFile.attachmentId, name: 'spoof.txt' }, sessionId: 'm1' },
      { file: { attachmentId: standaloneFile.attachmentId, name: 'omit.txt' } },
    ]) {
      const browserRes = await browserLink.client.rpc('bot', { endpoint: 'file-text', payload })
      assert.equal(browserRes.ok, false, `ownWindow=${ownWindow} browser must not read standalone attachment via ${JSON.stringify(payload)}`)
      const phoneRes = await phoneLink.client.rpc('bot', { endpoint: 'file-text', payload })
      assert.equal(phoneRes.ok, false, `ownWindow=${ownWindow} phone must not read standalone attachment via ${JSON.stringify(payload)}`)
    }

    // 3. Classic DSH Agent attachment:
    //    - In plugin mode (ownWindow=false): blocked for paired browser even with spoofed sessionId='m1' or omitted sessionId; allowed for paired phone.
    //    - In standalone desktop app mode (ownWindow=true): blocked when spoofing sessionId='m1', allowed when targeting agentSessionId or omitting sessionId.
    const spoofedAgentRes = await browserLink.client.rpc('bot', {
      endpoint: 'file-text',
      payload: { file: { attachmentId: agentFile.attachmentId, sessionId: 'm1', name: 'spoof.txt' } },
    })
    assert.equal(spoofedAgentRes.ok, false, `ownWindow=${ownWindow} browser spoofing sessionId='m1' must never read agent attachment`)

    const omittedAgentRes = await browserLink.client.rpc('bot', {
      endpoint: 'file-text',
      payload: { file: { attachmentId: agentFile.attachmentId, name: 'agent.txt' } },
    })
    const directAgentRes = await browserLink.client.rpc('bot', {
      endpoint: 'file-text',
      payload: { file: { attachmentId: agentFile.attachmentId, name: 'agent.txt' }, sessionId: agentSessionId },
    })
    if (ownWindow) {
      assert.equal(omittedAgentRes.ok, true, 'desktop app browser may read registered DSH Agent attachment without sessionId')
      assert.equal(omittedAgentRes.value.text, 'classic-agent-secret-text')
      assert.equal(directAgentRes.ok, true, 'desktop app browser may read registered DSH Agent attachment with agentSessionId')
      assert.equal(directAgentRes.value.text, 'classic-agent-secret-text')
    } else {
      assert.equal(omittedAgentRes.ok, false, 'plugin mode browser must never read Classic Agent attachment when omitting sessionId')
      assert.equal(directAgentRes.ok, false, 'plugin mode browser must never read Classic Agent attachment directly')
      assert.equal(directAgentRes.error.code, 'bot/refused')
    }

    const phoneAgentRes = await phoneLink.client.rpc('bot', {
      endpoint: 'file-text',
      payload: { file: { attachmentId: agentFile.attachmentId, name: 'agent.txt' }, sessionId: agentSessionId },
    })
    assert.equal(phoneAgentRes.ok, true, 'paired phone keeps Classic Agent file-text access in both modes')
    assert.equal(phoneAgentRes.value.text, 'classic-agent-secret-text')

    // 4. SessionId-less missing attachment lookup uses short-TTL negative cache so repeated
    //    stale/malicious calls do not re-scan session history.
    let pageCalls = 0
    const prevPage = ctx.sessionController.page
    ctx.sessionController.page = async (req) => {
      pageCalls += 1
      return await prevPage(req)
    }
    const miss1 = await browserLink.client.rpc('bot', {
      endpoint: 'file-text',
      payload: { file: { attachmentId: 'att-nonexistent-cache-check', name: 'missing.txt' } },
    })
    assert.equal(miss1.ok, false)
    const callsAfterFirstMiss = pageCalls
    assert.ok(callsAfterFirstMiss > 0, 'first miss scans authorized sessions')
    const miss2 = await browserLink.client.rpc('bot', {
      endpoint: 'file-text',
      payload: { file: { attachmentId: 'att-nonexistent-cache-check', name: 'missing.txt' } },
    })
    assert.equal(miss2.ok, false)
    assert.equal(pageCalls, callsAfterFirstMiss, 'repeat sessionId-less miss must hit negative cache without re-scanning')

    await browserLink.client.close()
    await phoneLink.client.close()
  }
})

test('phoneView exposes friendly relay capacity error and errorCode when hourly traffic cap is hit', async (t) => {
  const capped = await startRelayServer({ maxBytesPerHour: 120 })
  t.after(() => capped.close())
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-phone-cap-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const desk = open(home)
  t.after(async () => { await desk.ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  await desk.call('phone-set', { server: capped.url, on: true })
  const state = await until(() => desk.call('state', {}), s => s.value?.phone?.errorCode === 'RATE_LIMITED')
  assert.equal(state.value.phone.errorCode, 'RATE_LIMITED')
  assert.equal(state.value.phone.error, 'The relay server is busy right now due to high traffic. Please try again later.')
})

test('installPhone forwards injected fetchFn to HostLink capacity probe on upgrade failure', async (t) => {
  const { createServer: createHttpServer } = await import('node:http')
  const rejector = createHttpServer((_req, res) => { res.writeHead(503); res.end('busy') })
  rejector.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n')
    socket.destroy()
  })
  await new Promise(resolve => rejector.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => rejector.close(() => resolve())))
  const port = rejector.address().port

  const home = mkdtempSync(join(tmpdir(), 'ds-bot-phone-fetchfn-'))
  const ctx = fakeContext()
  const rt = {
    home,
    ctx,
    state: { revision: 0 },
    load: async () => {},
    readOnly: () => undefined,
  }
  const probedUrls = []
  installPhone(rt, {
    fetchFn: async (url) => {
      probedUrls.push(String(url))
      return new Response(JSON.stringify({ capacityCode: 'SERVER_FULL' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  rt.phoneServe(async () => ({ ok: true, value: { revision: 0 } }))
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  await rt.phoneEndpoint('phone-set', { server: `ws://127.0.0.1:${port}`, on: true })
  const view = await until(async () => rt.phoneView(), v => v.errorCode === 'SERVER_FULL')
  assert.equal(view.errorCode, 'SERVER_FULL')
  assert.equal(view.error, 'The relay server is currently at capacity. Please try again later.')
  assert.ok(probedUrls.some(u => u === `http://127.0.0.1:${port}/v1/auth-info`), `expected injected fetchFn to probe /v1/auth-info, got ${JSON.stringify(probedUrls)}`)
})

test('P2-18: plugin-mode paired browsers filter Classic DSH Agent owners and rows from usage with remapped indices', async (t) => {
  const usageFixture = {
    owners: [
      { key: 'agent:a1', kind: 'agent', id: 'a1', name: 'Secret Classic Agent' },
      { key: 'm1', kind: 'bot', id: 'm1', name: 'Chief' },
      { key: 'agent:a2', kind: 'agent', id: 'a2', name: 'Second Agent', deleted: true },
      { key: 'room:r1', kind: 'room', id: 'r1', name: 'Design Room' },
    ],
    models: [
      { key: 'anthropic/agent-only', provider: 'anthropic', model: 'agent-only', name: 'Agent Only' },
      { key: 'deepseek/chat', provider: 'deepseek', model: 'chat', name: 'DeepSeek Chat' },
    ],
    kinds: ['agent-turn', 'chat', 'group'],
    rows: [
      ['2026-12-24 09', 0, 0, 0, 100, 0, 0, 50, 1],
      ['2026-12-25 10', 1, 1, 1, 200, 10, 0, 80, 2],
      ['2026-12-25 11', 2, 0, 0, 300, 0, 0, 90, 3],
      ['2026-12-25 11', 3, 1, 2, 400, 20, 5, 120, 4],
    ],
    firstHour: '2026-12-24 09',
    modelTotals: { 'anthropic/agent-only': 540, 'deepseek/chat': 835 },
    dailyTotals: { '2026-12-24': 150, '2026-12-25': 1225 },
    activeDays: ['2026-12-24', '2026-12-25'],
    metaFocus: 'owner:agent:a1',
    now: '2026-12-25 12',
    scanning: false,
  }

  // Unit check: sanitizeUsageForBrowser drops agent owners & rows, drops agent-only models/kinds,
  // remaps indices cleanly, recomputes dailyTotals/activeDays/modelTotals/firstHour from non-agent rows,
  // and clears metaFocus targeting a stripped agent owner or agent-only model.
  const sanitized = sanitizeUsageForBrowser(usageFixture)
  assert.deepEqual(sanitized.owners.map(o => o.key), ['m1', 'room:r1'])
  assert.deepEqual(sanitized.models.map(m => m.key), ['deepseek/chat'])
  assert.deepEqual(sanitized.kinds, ['chat', 'group'])
  assert.deepEqual(sanitized.rows, [
    ['2026-12-25 10', 0, 0, 0, 200, 10, 0, 80, 2],
    ['2026-12-25 11', 1, 0, 1, 400, 20, 5, 120, 4],
  ])
  assert.equal(sanitized.firstHour, '2026-12-25 10')
  assert.deepEqual({ ...sanitized.dailyTotals }, { '2026-12-25': 835 })
  assert.deepEqual(sanitized.activeDays, ['2026-12-25'])
  assert.deepEqual({ ...sanitized.modelTotals }, { 'deepseek/chat': 835 })
  assert.equal(sanitized.metaFocus, null)

  // Agent-only model metaFocus is also cleared, while a valid kept non-agent owner focus is preserved and scoped.
  const agentModelFocus = sanitizeUsageForBrowser({ ...usageFixture, metaFocus: 'model:anthropic/agent-only' })
  assert.equal(agentModelFocus.metaFocus, null)
  assert.deepEqual({ ...agentModelFocus.dailyTotals }, { '2026-12-25': 835 })

  const validOwnerFocus = sanitizeUsageForBrowser({ ...usageFixture, metaFocus: 'owner:m1' })
  assert.equal(validOwnerFocus.metaFocus, 'owner:m1')
  assert.deepEqual({ ...validOwnerFocus.dailyTotals }, { '2026-12-25': 290 })
  assert.deepEqual(validOwnerFocus.activeDays, ['2026-12-25'])

  // End-to-end via callBot: plugin-mode browser gets filtered usage, while phone and desktop-app browser keep Classic Agents.
  for (const ownWindow of [false, true]) {
    const home = mkdtempSync(join(tmpdir(), `dsb-browser-usage-${ownWindow ? 'app' : 'plugin'}-`))
    const ctx = fakeContext()
    const rt = {
      home,
      ctx,
      config: { ownWindow },
      state: { revision: 1 },
      load: async () => {},
      readOnly: () => undefined,
    }
    installPhone(rt)
    rt.phoneServe(async (endpoint) => (endpoint === 'usage' ? { ok: true, value: usageFixture } : { ok: true, value: { revision: 1 } }))
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
    await until(async () => rt.phoneView(), view => view.status === 'online')

    const pairBrowser = await rt.phoneEndpoint('phone-pair', {})
    const browserLink = phone(parsePairingUri(pairBrowser.pairing.browserUri), { pairingCode: parsePairingUri(pairBrowser.pairing.browserUri).code, name: 'Web' })
    await browserLink.client.connect()

    const pairPhone = await rt.phoneEndpoint('phone-pair', {})
    const phoneLink = phone(parsePairingUri(pairPhone.pairing.uri), { pairingCode: parsePairingUri(pairPhone.pairing.uri).code, name: 'Phone' })
    await phoneLink.client.connect()

    const browserUsage = await browserLink.client.rpc('bot', { endpoint: 'usage', payload: {} })
    assert.equal(browserUsage.ok, true)
    if (ownWindow) {
      assert.deepEqual(browserUsage.value.owners.map(o => o.key), ['agent:a1', 'm1', 'agent:a2', 'room:r1'])
      assert.equal(browserUsage.value.rows.length, 4)
    } else {
      assert.deepEqual(browserUsage.value.owners.map(o => o.key), ['m1', 'room:r1'])
      assert.deepEqual(browserUsage.value.rows, sanitized.rows)
      assert.equal(JSON.stringify(browserUsage.value).includes('Secret Classic Agent'), false)
    }

    const phoneUsage = await phoneLink.client.rpc('bot', { endpoint: 'usage', payload: {} })
    assert.equal(phoneUsage.ok, true)
    assert.deepEqual(phoneUsage.value.owners.map(o => o.key), ['agent:a1', 'm1', 'agent:a2', 'room:r1'])
    assert.equal(phoneUsage.value.rows.length, 4)

    await browserLink.client.close()
    await phoneLink.client.close()
  }

  // Mid-flight revocation: if browser agent access is revoked while `serve('usage', ...)` is
  // awaiting `usageView`, `callBot` must re-check `allowBrowserAgents()` after await and still
  // sanitize the response before returning it to the browser.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-browser-usage-midflight-'))
    const ctx = fakeContext()
    const rt = {
      home,
      ctx,
      config: { ownWindow: true },
      state: { revision: 1 },
      load: async () => {},
      readOnly: () => undefined,
    }
    installPhone(rt)
    let releaseUsage
    const usageMetaCalls = []
    const usageStarted = new Promise(resolve => {
      rt.phoneServe(async (endpoint, _payload, _signal, meta) => {
        if (endpoint === 'usage') {
          usageMetaCalls.push(meta?.allowBrowserAgents)
          if (usageMetaCalls.length === 1) {
            assert.equal(meta?.allowBrowserAgents, true, 'initial RPC started while browser agent access was allowed')
            resolve()
            await new Promise(r => { releaseUsage = r })
            return { ok: true, value: usageFixture }
          }
          assert.equal(meta?.allowBrowserAgents, false, 'mid-flight revocation must re-query usage with allowBrowserAgents: false')
          return { ok: true, value: usageFixture }
        }
        return { ok: true, value: { revision: 1 } }
      })
    })
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
    await until(async () => rt.phoneView(), view => view.status === 'online')

    const pairBrowser = await rt.phoneEndpoint('phone-pair', {})
    const browserLink = phone(parsePairingUri(pairBrowser.pairing.browserUri), { pairingCode: parsePairingUri(pairBrowser.pairing.browserUri).code, name: 'Web' })
    await browserLink.client.connect()

    const pendingUsage = browserLink.client.rpc('bot', { endpoint: 'usage', payload: {} })
    await usageStarted
    // Revoke browser agent access mid-flight before serve('usage') resolves!
    rt.config.ownWindow = false
    releaseUsage()
    const res = await pendingUsage
    assert.equal(res.ok, true)
    assert.deepEqual(usageMetaCalls, [true, false])
    assert.deepEqual(res.value.owners.map(o => o.key), ['m1', 'room:r1'])
    assert.deepEqual(res.value.rows, sanitized.rows)
    assert.equal(res.value.metaFocus, null)
    assert.equal(JSON.stringify(res.value).includes('Secret Classic Agent'), false)

    await browserLink.client.close()
  }

  // Narrowed window (>7d old agent usage, 0 agent rows inside [sinceMs, now]):
  // 1) sanitizeUsageForBrowser(..., { forceRecomputeMeta: true }) strips >7d agent metadata even
  //    when view.owners contains zero agent:* entries;
  // 2) mid-flight revocation re-queries usage with allowBrowserAgents: false (preserving full
  //    non-agent 52w history without agent metadata), and falls back to forceRecomputeMeta when
  //    re-query fails.
  {
    const narrowUnfiltered = {
      owners: [{ key: 'm1', kind: 'bot', id: 'm1', name: 'Chief' }],
      models: [{ key: 'deepseek/chat', provider: 'deepseek', model: 'chat', name: 'DeepSeek Chat' }],
      kinds: ['chat'],
      rows: [['2026-12-25 10', 0, 0, 0, 200, 10, 0, 80, 2]],
      firstHour: '2026-11-01 08',
      modelTotals: { 'anthropic/agent-secret-old': 999, 'deepseek/chat': 290 },
      dailyTotals: { '2026-11-01': 999, '2026-12-25': 290 },
      activeDays: ['2026-11-01', '2026-12-25'],
      metaFocus: null,
      now: '2026-12-25 12',
      scanning: false,
    }
    const narrowFiltered52w = {
      ...narrowUnfiltered,
      firstHour: '2026-12-01 09',
      modelTotals: { 'deepseek/chat': 590 },
      dailyTotals: { '2026-12-01': 300, '2026-12-25': 290 },
      activeDays: ['2026-12-01', '2026-12-25'],
    }
    const forced = sanitizeUsageForBrowser(narrowUnfiltered, { forceRecomputeMeta: true })
    assert.equal(forced.firstHour, '2026-12-25 10')
    assert.deepEqual({ ...forced.modelTotals }, { 'deepseek/chat': 290 })
    assert.deepEqual({ ...forced.dailyTotals }, { '2026-12-25': 290 })
    assert.deepEqual(forced.activeDays, ['2026-12-25'])

    for (const requerySucceeds of [true, false]) {
      const home = mkdtempSync(join(tmpdir(), `dsb-browser-usage-narrow-${requerySucceeds ? 'ok' : 'fail'}-`))
      const ctx = fakeContext()
      const rt = {
        home,
        ctx,
        config: { ownWindow: true },
        state: { revision: 1 },
        load: async () => {},
        readOnly: () => undefined,
      }
      installPhone(rt)
      let releaseFirst
      let calls = 0
      const firstStarted = new Promise(resolve => {
        rt.phoneServe(async (endpoint, _payload, _signal, meta) => {
          if (endpoint === 'usage') {
            calls += 1
            if (calls === 1) {
              assert.equal(meta?.allowBrowserAgents, true)
              resolve()
              await new Promise(r => { releaseFirst = r })
              return { ok: true, value: narrowUnfiltered }
            }
            assert.equal(meta?.allowBrowserAgents, false)
            return requerySucceeds
              ? { ok: true, value: narrowFiltered52w }
              : { ok: false, error: { code: 'bot/busy', message: 'busy' } }
          }
          return { ok: true, value: { revision: 1 } }
        })
      })
      t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
      await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
      await until(async () => rt.phoneView(), view => view.status === 'online')

      const pairBrowser = await rt.phoneEndpoint('phone-pair', {})
      const browserLink = phone(parsePairingUri(pairBrowser.pairing.browserUri), { pairingCode: parsePairingUri(pairBrowser.pairing.browserUri).code, name: 'Web' })
      await browserLink.client.connect()

      const pending = browserLink.client.rpc('bot', { endpoint: 'usage', payload: { sinceMs: Date.UTC(2026, 11, 20), includeMeta: true } })
      await firstStarted
      rt.config.ownWindow = false
      releaseFirst()
      const res = await pending
      assert.equal(res.ok, true)
      assert.equal(calls, 2)
      assert.equal(res.value.modelTotals['anthropic/agent-secret-old'], undefined, 'old >7d agent model must never leak')
      assert.equal(res.value.dailyTotals['2026-11-01'], undefined, 'old >7d agent day must never leak')
      assert.equal(res.value.activeDays.includes('2026-11-01'), false)
      if (requerySucceeds) {
        assert.deepEqual(res.value.activeDays, ['2026-12-01', '2026-12-25'], 'successful re-query preserves full 52w non-agent history')
        assert.equal(res.value.firstHour, '2026-12-01 09')
      } else {
        assert.deepEqual(res.value.activeDays, ['2026-12-25'], 'failed re-query fails closed via forceRecomputeMeta')
        assert.equal(res.value.firstHour, '2026-12-25 10')
      }
      await browserLink.client.close()
    }
  }

  // Short-range non-agent metaFocus preservation: when `usageView` already ran with
  // `excludeAgents: true` (`agentsExcluded: true`), a valid non-agent `owner:` or `model:`
  // metaFocus with 52-week history but zero rows in the narrow `rows` window MUST preserve
  // `metaFocus` and full 52-week metadata (while `owner:agent:*` is still fail-closed cleared).
  {
    const narrowExcludedOwnerFocus = {
      owners: [{ key: 'm1', kind: 'bot', id: 'm1', name: 'Chief' }],
      models: [{ key: 'deepseek/chat', provider: 'deepseek', model: 'chat', name: 'DeepSeek Chat' }],
      kinds: ['chat'],
      rows: [['2026-12-25 10', 0, 0, 0, 200, 10, 0, 80, 2]],
      firstHour: '2026-06-01 09',
      modelTotals: { 'deepseek/chat': 290, 'openai/gpt-5': 1200 },
      dailyTotals: { '2026-06-01': 700, '2026-11-15': 500 },
      activeDays: ['2026-06-01', '2026-11-15'],
      metaFocus: 'owner:m2-historical',
      now: '2026-12-25 12',
      scanning: false,
    }
    const keptOwner = sanitizeUsageForBrowser(narrowExcludedOwnerFocus, { agentsExcluded: true })
    assert.equal(keptOwner.metaFocus, 'owner:m2-historical')
    assert.equal(keptOwner.firstHour, '2026-06-01 09')
    assert.deepEqual(keptOwner.activeDays, ['2026-06-01', '2026-11-15'])
    assert.deepEqual({ ...keptOwner.dailyTotals }, { '2026-06-01': 700, '2026-11-15': 500 })
    assert.deepEqual({ ...keptOwner.modelTotals }, { 'deepseek/chat': 290, 'openai/gpt-5': 1200 })

    const narrowModelFocus = { ...narrowExcludedOwnerFocus, metaFocus: 'model:openai/gpt-5' }
    const keptModelDirect = sanitizeUsageForBrowser(narrowModelFocus)
    assert.equal(keptModelDirect.metaFocus, 'model:openai/gpt-5')
    assert.deepEqual(keptModelDirect.activeDays, ['2026-06-01', '2026-11-15'])

    const blockedAgentFocus = sanitizeUsageForBrowser({ ...narrowExcludedOwnerFocus, metaFocus: 'owner:agent:a1' }, { agentsExcluded: true })
    assert.equal(blockedAgentFocus.metaFocus, null)
    assert.deepEqual(blockedAgentFocus.activeDays, ['2026-12-25'])

    // End-to-end paired browser in plugin mode (`ownWindow: false`) preserves 52w metaFocus.
    const home = mkdtempSync(join(tmpdir(), 'dsb-browser-usage-metafocus-'))
    const ctx = fakeContext()
    const rt = {
      home,
      ctx,
      config: { ownWindow: false },
      state: { revision: 1 },
      load: async () => {},
      readOnly: () => undefined,
    }
    installPhone(rt)
    rt.phoneServe(async (endpoint, _payload, _signal, meta) => {
      if (endpoint === 'usage') {
        assert.equal(meta?.allowBrowserAgents, false)
        return { ok: true, value: narrowExcludedOwnerFocus }
      }
      return { ok: true, value: { revision: 1 } }
    })
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    await rt.phoneEndpoint('phone-set', { server: server.url, on: true })
    await until(async () => rt.phoneView(), view => view.status === 'online')
    const pairBrowser = await rt.phoneEndpoint('phone-pair', {})
    const browserLink = phone(parsePairingUri(pairBrowser.pairing.browserUri), { pairingCode: parsePairingUri(pairBrowser.pairing.browserUri).code, name: 'Web' })
    await browserLink.client.connect()
    const res = await browserLink.client.rpc('bot', {
      endpoint: 'usage',
      payload: { sinceMs: Date.UTC(2026, 11, 24), includeMeta: true, focusKey: 'owner:m2-historical' },
    })
    assert.equal(res.ok, true)
    assert.equal(res.value.metaFocus, 'owner:m2-historical')
    assert.equal(res.value.firstHour, '2026-06-01 09')
    assert.deepEqual(res.value.activeDays, ['2026-06-01', '2026-11-15'])
    assert.deepEqual({ ...res.value.dailyTotals }, { '2026-06-01': 700, '2026-11-15': 500 })
    await browserLink.client.close()
  }
})
