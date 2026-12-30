// An added MCP server that signs in with OAuth. The catalog path is covered in
// connectors-engine.test.js; this file is only about the flag a user sets when
// adding a server, and about the rows that have no flag.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const { createRuntime } = await import('../index.js')
const { fakeContext } = await import('./fake-ctx.js')
const oauth = await import('../src/host/connectors/oauth.js')

const TEAM = {
  version: 1, mainBotIds: ['m1'], revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
}
const teamHome = (extra = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-custom-oauth-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, ...extra }))
  return home
}
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const AS = {
  issuer: 'https://as.test',
  authorization_endpoint: 'https://as.test/auth',
  token_endpoint: 'https://as.test/token',
  registration_endpoint: 'https://as.test/register',
  client_id_metadata_document_supported: true,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
}
// Registers clients too: another test file running at the same time may hold the fixed
// callback port, and without it the client metadata document cannot be used.
const isSignInPage = url => url.includes('oauth-authorization-server') || url === AS.registration_endpoint
const signInPage = (url, init) => url === AS.registration_endpoint ? json({ client_id: 'registered', ...JSON.parse(init.body) }, 201) : json(AS)

test('an added server signs in with OAuth, and the ones added before do not change', async (t) => {
  const home = teamHome({ connectors: { legacy: { custom: { name: 'Legacy', url: 'https://legacy.test/mcp', headers: { 'X-Team': 'one' } } } } })
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const rowOf = async (id) => (await rt.connectorsView()).connectors.find(entry => entry.id === id)

  // A row added before the flag keeps its fixed header, mounts, and never signs in.
  await rt.connectorEndpoint('connector-add', { name: 'Fixed', url: 'https://fixed.test/mcp', headers: { Authorization: 'Bearer K' } })
  for (const id of ['legacy', 'fixed']) {
    assert.equal((await rowOf(id)).auth.kind, 'custom', `${id} stays a fixed-header server`)
    assert.deepEqual(rt.connectorsInternals.upstreamOf(id).headers, id === 'legacy' ? { 'X-Team': 'one' } : { Authorization: 'Bearer K' })
  }
  assert.equal((await rt.connectorEndpoint('connector-set', { id: 'fixed', readOnly: true })).connectors.find(entry => entry.id === 'fixed').readOnly, true)

  // With the flag the row is an OAuth connector carrying the address, and Connect
  // reaches discovery instead of refusing with "does not sign in".
  const view = await rt.connectorEndpoint('connector-add', { name: 'Simular Box', url: 'https://mcp.box.simular.ai/mcp', oauth: true })
  const id = view.connectors.find(row => row.name === 'Simular Box').id
  assert.equal(view.connectors.find(row => row.id === id).auth.kind, 'oauth')
  assert.equal(rt.state.connectors[id].custom.oauth, true)
  const seen = []
  const real = globalThis.fetch
  const local = url => String(url?.url ?? url).startsWith('http://127.0.0.1:')
  globalThis.fetch = async (url, init) => {
    if (local(url)) return real(url, init)
    url = String(url?.url ?? url)
    seen.push(url)
    if (isSignInPage(url)) return signInPage(url, init)
    if (url === 'https://as.test/token') return json({ access_token: 'AT-SIMULAR', refresh_token: 'RT-SIMULAR', token_type: 'Bearer', expires_in: 3600 })
    return new Response('', { status: 401 })
  }
  t.after(() => { globalThis.fetch = real })
  await rt.connectorEndpoint('connector-connect', { id })
  const status = rt.connectorsInternals.statuses.get(id)
  assert.equal(status?.state, 'connecting', JSON.stringify(status))
  assert.ok(seen.includes('https://mcp.box.simular.ai/mcp'), 'discovery probes the address the user typed')
  const pending = rt.connectorsInternals.pendings.get(id)
  assert.equal(pending.kind, 'browser')
  assert.equal(new URL(pending.row.url).searchParams.get('client_id'), pending.fixed ? oauth.CIMD_CLIENT_ID : 'registered')
  // The prospective pin stays on the pending attempt in memory until sign-in completes,
  // so cancelling never writes unverified OAuth state to disk.
  assert.equal(rt.state.connectors[id].oauth, undefined, 'pin is not persisted before authorization completes')
  assert.equal(pending.pendingOauth.resource, 'https://mcp.box.simular.ai/mcp')
  assert.equal(pending.pendingOauth.issuer, AS.issuer)
  assert.equal(pending.pendingOauth.tokenEndpointOrigin, 'https://as.test')
  assert.equal((await rowOf(id)).readOnly, undefined, 'no read-only switch before the first token')
  await rt.connectorEndpoint('connector-cancel', { id })
  assert.equal(rt.state.connectors[id].oauth, undefined, 'cancelled sign-in leaves no persisted pin behind')

  // Completing the callback commits the tokens and the pin atomically.
  await rt.connectorEndpoint('connector-connect', { id })
  const active = rt.connectorsInternals.pendings.get(id)
  await rt.connectorEndpoint('connector-sign-in-code', { id, input: `${active.redirectUri}?code=CODE-1&state=${active.expectedState}` })
  assert.equal(rt.secretValue(`CONNECTOR_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_TOKEN`), 'AT-SIMULAR')
  assert.equal(rt.state.connectors[id].oauth.resource, 'https://mcp.box.simular.ai/mcp')
  assert.equal(rt.state.connectors[id].oauth.issuer, AS.issuer)
  assert.equal(rt.state.connectors[id].oauth.tokenEndpointOrigin, 'https://as.test')

  // Where there is no address to sign in to, the user sets a fixed header instead.
  await assert.rejects(rt.connectorEndpoint('connector-add', { name: 'Spawn', command: 'npx -y mcp', oauth: true }), /OAuth sign-in needs an address/)
  assert.equal(rt.state.connectors.spawn, undefined)
})

// A sign-in token is the connector's own credential, so it replaces an Authorization
// header the user typed. Other headers they typed stay as they are.
test('the sign-in token wins over a header the user typed', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  await rt.loadSecrets()
  const view = await rt.connectorEndpoint('connector-add', {
    name: 'Simular Box',
    url: 'https://mcp.box.simular.ai/mcp',
    oauth: true,
    headers: { Authorization: 'Bearer MINE', 'X-Team': 'one' },
  })
  // "Box" alone would be the catalog entry; the added row is the custom one.
  const id = view.connectors.find(row => row.custom === true && row.name === 'Simular Box').id
  await rt.secretEndpoint('secret-set', { name: `CONNECTOR_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_TOKEN`, value: 'AT-FROM-SIGN-IN', scope: [] })
  await rt.loadSecrets()
  const headers = rt.connectorsInternals.upstreamOf(id).headers
  assert.equal(headers.Authorization, 'Bearer AT-FROM-SIGN-IN', 'the token replaces the typed Authorization')
  assert.equal(headers['X-Team'], 'one', 'other typed headers stay')
})

// Header names are case-insensitive, so a typed `authorization` (any casing) is
// the same header the sign-in token writes. Leaving it in place would put two
// Authorization headers on the wire.
for (const typed of ['Authorization', 'authorization', 'AUTHORIZATION', 'AuThOrIzAtIoN']) {
  test(`the sign-in token replaces a "${typed}" header whatever its casing`, async (t) => {
    const home = teamHome()
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home, github: false })
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
    await rt.load()
    await rt.loadSecrets()
    const name = `Cased ${typed}`
    const view = await rt.connectorEndpoint('connector-add', {
      name,
      url: 'https://mcp.box.simular.ai/mcp',
      oauth: true,
      headers: { [typed]: 'Bearer MINE', 'X-Team': 'one' },
    })
    const id = view.connectors.find(row => row.custom === true && row.name === name).id
    await rt.secretEndpoint('secret-set', { name: `CONNECTOR_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_TOKEN`, value: 'AT-FROM-SIGN-IN', scope: [] })
    await rt.loadSecrets()
    const headers = rt.connectorsInternals.upstreamOf(id).headers
    const authKeys = Object.keys(headers).filter(key => key.toLowerCase() === 'authorization')
    assert.deepEqual(authKeys, ['Authorization'], 'exactly one auth header, and it is the canonical spelling')
    assert.equal(headers.Authorization, 'Bearer AT-FROM-SIGN-IN', 'the token wins over the typed header')
    assert.equal(headers['X-Team'], 'one', 'other typed headers stay as they were')
  })
}

test('an address added with oauth auto signs in only when its server asks for it', async (t) => {
  const asked = []
  const real = globalThis.fetch
  const local = url => String(url?.url ?? url).startsWith('http://127.0.0.1:')
  globalThis.fetch = async (url, init) => {
    if (local(url)) return real(url, init)
    url = String(url?.url ?? url)
    if (url.startsWith('https://down.test')) throw new Error('unreachable')
    if (url.startsWith('https://open.test')) {
      asked.push([init.method, new Headers(init.headers).get('mcp-session-id')])
      return new Response('{}', { status: 200, headers: { 'mcp-session-id': 'probe-1' } })
    }
    // Refuses the request but names no sign-in: it wants a header of its own.
    if (url.startsWith('https://header.test')) return new Response('', { status: url.endsWith('/mcp') ? 401 : 404 })
    if (isSignInPage(url)) return signInPage(url, init)
    const scheme = { 'https://basic.test': 'Basic realm="Bearer wall"', 'https://quoted.test': 'Basic realm="a \\" b, Bearer"', 'https://both.test': 'Basic realm="x", Bearer' }[new URL(url).origin]
    return new Response('', { status: 401, headers: scheme ? { 'www-authenticate': scheme } : {} })
  }
  t.after(() => { globalThis.fetch = real })
  assert.equal(await oauth.wantsSignIn('https://signs.test/mcp'), true)
  assert.equal(await oauth.wantsSignIn('https://basic.test/mcp'), false, 'a password is not a browser sign-in')
  assert.equal(await oauth.wantsSignIn('https://quoted.test/mcp'), false, 'Bearer inside a quoted text is no scheme')
  assert.equal(await oauth.wantsSignIn('https://both.test/mcp'), true)
  assert.equal(await oauth.wantsSignIn('https://open.test/mcp'), false)
  assert.deepEqual(asked, [['POST', null], ['DELETE', 'probe-1']], 'the session the question opened is ended')
  assert.equal(await oauth.wantsSignIn('https://header.test/mcp'), false)
  assert.equal(await oauth.wantsSignIn('https://down.test/mcp'), false)
  assert.equal(await oauth.wantsSignIn('http://127.0.0.1:3845/mcp'), false, 'a loopback server is never probed')

  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const kindOf = async (name, url) => {
    const view = await rt.connectorEndpoint('connector-add', { name, url, oauth: 'auto' })
    const row = view.connectors.find(entry => entry.id === view.created)
    assert.equal(row.name, name, 'the answer says which row is new')
    return row.auth.kind
  }
  assert.equal(await kindOf('Signs', 'https://signs.test/mcp'), 'oauth')
  assert.equal(await kindOf('Open', 'https://open.test/mcp'), 'custom')
})

test('a sign-in that could not be found when the server was added is found by Try again', async (t) => {
  const real = globalThis.fetch
  let away = true
  globalThis.fetch = async (url, init) => {
    url = String(url?.url ?? url)
    if (url.startsWith('http://127.0.0.1:')) return real(url, init)
    if (away) throw new Error('unreachable')
    if (url.includes('oauth-protected-resource')) return url.includes('strict.test') ? json({ resource: 'https://strict.test/mcp', authorization_servers: ['https://as.test'] }) : new Response('', { status: 404 })
    if (isSignInPage(url)) return signInPage(url, init)
    // One server refuses only a well-formed request, the others are not about signing in.
    if (url.includes('strict.test')) return new Response('', { status: JSON.parse(init.body).method === 'initialize' ? 403 : 400 })
    if (url.includes('plain.test')) return new Response('', { status: 400 })
    if (url.includes('trouble.test')) return new Response('', { status: 503, headers: { 'www-authenticate': 'Bearer' } })
    return new Response('', { status: 403, headers: url.includes('closed.test') ? {} : { 'www-authenticate': 'Bearer' } })
  }
  t.after(() => { globalThis.fetch = real })
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const added = await rt.connectorEndpoint('connector-add', { name: 'Later', url: 'https://later.test/mcp', oauth: 'auto' })
  const rowIn = view => view.connectors.find(row => row.id === added.created)
  assert.equal(rowIn(added).auth.kind, 'custom')
  away = false
  assert.equal(await oauth.wantsSignIn('https://later.test/mcp'), true, 'a 403 that asks for a token')
  assert.equal(await oauth.wantsSignIn('https://closed.test/mcp'), false, 'a bare 403 does not ask for a sign-in')
  assert.equal(await oauth.wantsSignIn('https://strict.test/mcp'), true)
  assert.equal(await oauth.wantsSignIn('https://strict.test:443/mcp'), true, 'the same address, spelled out')
  assert.equal(await oauth.wantsSignIn('https://strict.test/other'), false, 'a sign-in for something else')
  assert.equal(await oauth.wantsSignIn('https://plain.test/mcp'), false, 'a bad request alone is no sign-in')
  assert.equal(await oauth.wantsSignIn('https://trouble.test/mcp'), false, 'an outage must not turn a server into one that signs in')
  const row = rowIn(await rt.connectorEndpoint('connector-retry', { id: added.created }))
  assert.equal(row.auth.kind, 'oauth')
  assert.equal(row.pending.kind, 'browser')
  await rt.connectorEndpoint('connector-cancel', { id: added.created })
})

for (const [what, during, left] of [
  ['canceled', 'connector-cancel', 'custom'],
  ['removed', 'connector-disconnect', undefined],
]) test(`Try again on a server ${what} meanwhile starts no sign-in`, async (t) => {
  const real = globalThis.fetch
  let away = true
  const asked = Promise.withResolvers()
  const gate = Promise.withResolvers()
  globalThis.fetch = async (url, init) => {
    url = String(url?.url ?? url)
    if (url.startsWith('http://127.0.0.1:')) return real(url, init)
    if (away) throw new Error('unreachable')
    asked.resolve()
    await gate.promise
    return isSignInPage(url) ? signInPage(url, init) : new Response('', { status: 401 })
  }
  t.after(() => { globalThis.fetch = real })
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const { created: id } = await rt.connectorEndpoint('connector-add', { name: 'Gone', url: 'https://gone.test/mcp', oauth: 'auto' })
  away = false
  const retry = rt.connectorEndpoint('connector-retry', { id })
  await asked.promise
  const other = rt.connectorEndpoint(during, { id })
  gate.resolve()
  await Promise.all([retry, other])
  const row = (await rt.connectorsView()).connectors.find(entry => entry.id === id)
  assert.equal(row?.auth.kind, left)
  assert.equal(row?.pending, undefined)
})

test('Try again on a removed server leaves the one added under its name alone', async (t) => {
  const real = globalThis.fetch
  let away = true
  const asked = Promise.withResolvers()
  const gate = Promise.withResolvers()
  globalThis.fetch = async (url, init) => {
    url = String(url?.url ?? url)
    if (url.startsWith('http://127.0.0.1:')) return real(url, init)
    if (away) throw new Error('unreachable')
    if (url.includes('old.test')) { asked.resolve(); await gate.promise; return new Response('', { status: 404 }) }
    return isSignInPage(url) ? signInPage(url, init) : new Response('', { status: 401 })
  }
  t.after(() => { globalThis.fetch = real })
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const { created: id } = await rt.connectorEndpoint('connector-add', { name: 'Same', url: 'https://old.test/mcp', oauth: 'auto' })
  away = false
  const retry = rt.connectorEndpoint('connector-retry', { id })
  await asked.promise
  await rt.connectorEndpoint('connector-disconnect', { id })
  const again = await rt.connectorEndpoint('connector-add', { name: 'Same', url: 'https://new.test/mcp', oauth: true })
  assert.equal(again.created, id)
  await rt.connectorEndpoint('connector-connect', { id })
  gate.resolve()
  await retry
  const row = (await rt.connectorsView()).connectors.find(entry => entry.id === id)
  assert.equal(row.state, 'connecting')
  assert.equal(row.pending.kind, 'browser')
  await rt.connectorEndpoint('connector-cancel', { id })
})

test('a sign-in started during Try again is not replaced by it', async (t) => {
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    url = String(url?.url ?? url)
    if (url.startsWith('http://127.0.0.1:')) return real(url, init)
    return isSignInPage(url) ? signInPage(url, init) : new Response('', { status: 401 })
  }
  t.after(() => { globalThis.fetch = real })
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const { created: id } = await rt.connectorEndpoint('connector-add', { name: 'Busy', url: 'https://busy.test/mcp', oauth: true })
  await rt.secretEndpoint('secret-set', { name: `CONNECTOR_${id.toUpperCase()}_TOKEN`, value: 'AT-OLD', scope: [] })
  rt.connectorsInternals.statuses.set(id, { state: 'error', error: 'away', owner: 'mount' })
  const load = rt.loadSecrets
  const waiting = Promise.withResolvers()
  const gate = Promise.withResolvers()
  // Try again has replaced the old error by the time it asks for the credential.
  rt.loadSecrets = async (...args) => {
    if (rt.connectorsInternals.statuses.get(id)?.state === 'connecting') { rt.loadSecrets = load; waiting.resolve(); await gate.promise }
    return load(...args)
  }
  const retry = rt.connectorEndpoint('connector-retry', { id })
  await waiting.promise
  await rt.connectorEndpoint('connector-connect', { id })
  gate.resolve()
  await retry
  const row = (await rt.connectorsView()).connectors.find(entry => entry.id === id)
  assert.equal(row.state, 'connecting')
  assert.equal(row.pending.kind, 'browser')
  assert.equal(rt.connectorsInternals.statuses.get(id).owner, 'sign-in')
  await rt.connectorEndpoint('connector-retry', { id })
  assert.equal(rt.connectorsInternals.statuses.get(id).owner, 'sign-in', 'nor by one that comes later')
  await rt.connectorEndpoint('connector-cancel', { id })
})

test('an open window hears about a connector change at once', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()
  const heard = []
  t.mock.method(rt, 'notifyLive', (...domains) => { heard.push(...domains) })
  rt.connectorsInternals.statuses.set('github', { state: 'connecting', owner: 'mount' })
  rt.connectorsInternals.statuses.delete('github')
  assert.deepEqual(heard, ['connectors', 'connectors'])
})

test('a server that does not start says what to do, not what the protocol said', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  const { plainReason } = rt.connectorsInternals
  const failed = detail => new Error(`mcp-client(x): initial connection or tool synchronization failed: ${detail}`)
  const amap = { name: 'Amap', auth: { kind: 'key' } }
  const added = { name: 'Mine', auth: { kind: 'custom' }, custom: { url: 'https://mine.test/mcp' } }
  assert.equal(plainReason(amap, failed('Version negotiation probe failed: [\n  {\n    "code": "invalid_union"')), 'Amap did not accept the connection. Check the key and try again.')
  assert.equal(plainReason(amap, failed('Version negotiation failed: the server answered the probe with HTTP 502')), 'Could not reach Amap. Check your network and try again.')
  assert.equal(plainReason(added, failed('Error POSTing to endpoint: <!doctype html><html lang="en">')), 'No MCP server answered at this address. Check it and try again.')
  assert.equal(plainReason(amap, new TypeError('fetch failed', { cause: new Error('Client network socket disconnected before secure TLS connection was established') })), 'Could not reach Amap. Check your network and try again.')
  assert.equal(plainReason(added, failed('the server answered with HTTP 403')), 'Mine did not accept the connection. Check that your account or key has access.')
  assert.equal(plainReason(added, failed('the server answered with HTTP 429')), 'Mine is getting too many requests. Try again in a moment.')
  assert.equal(plainReason(added, failed('tool names collide')), 'tool names collide')
  assert.equal(plainReason(amap, failed('tool names collide')), 'tool names collide', 'nothing says the key is wrong')
  assert.equal(plainReason(amap, failed('the server answered with HTTP 401')), 'Amap did not accept the connection. Check the key and try again.')
  assert.equal(plainReason(added, new Error('This DSH cannot load connectors')), 'This DSH cannot load connectors')
})
