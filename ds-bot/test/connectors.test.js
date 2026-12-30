import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, createRuntime } from '../index.js'
import { signIn } from '../src/host/connectors/index.js'
import { fakeContext } from './fake-ctx.js'

const fresh = () => `ghp_${randomBytes(16).toString('hex')}`
const answer = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body })

test('signIn asks GitHub who owns the token', async () => {
  const token = fresh()
  let seen
  const user = await signIn(token, { api: 'https://gh.test/', fetch: async (url, init) => { seen = { url, init }; return answer(200, { login: 'octo' }) } })
  assert.deepEqual(user, { login: 'octo' })
  assert.equal(seen.url, 'https://gh.test/user')
  assert.equal(seen.init.headers.Authorization, `Bearer ${token}`)
  await assert.rejects(signIn(token, { fetch: async () => answer(401, {}) }), /did not accept/)
  await assert.rejects(signIn(token, { fetch: async () => answer(500, {}) }), /GitHub answered 500/)
  await assert.rejects(signIn(token, { fetch: async () => { throw new Error(`boom ${token}`) } }), /^Error: Could not reach GitHub$/)
})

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

const teamHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-connectors-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  return home
}

// A loader that hands out a fake MCP client and records each mount.
function setup({ fail = false, github = { api: 'https://gh.test' } } = {}) {
  const home = teamHome()
  const mounts = []
  const plugin = { name: 'mcp-client', apply() {} }
  const loader = {
    import: async name => { assert.equal(name, '@deepseek-ai/dsh-mcp-client'); return { default: plugin } },
    unwrapExports: exports => exports.default,
  }
  const ctx = fakeContext({ services: { loader } })
  ctx.plugin = (given, config) => {
    assert.equal(given, plugin)
    const mount = { config, disposed: false }
    mounts.push(mount)
    return {
      await: async () => { if (typeof fail === 'function' ? await fail() : fail) throw new Error(`refused ${config.headers.Authorization}`) },
      dispose: () => { mount.disposed = true },
    }
  }
  capture(ctx)
  const rt = createRuntime(ctx, { home, github })
  return { ctx, home, mounts, rt }
}

function capture(ctx) {
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
}

// Calls the /api/bot route the way the client does.
async function call(ctx, endpoint, payload) {
  const response = await ctx.route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
  return response.json()
}

test('approved DS Bot bug reports honor GitHub access and post only to the fixed repository', async (t) => {
  const { ctx, home, rt } = setup({ github: {} })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const token = fresh()
  let status = 201
  const writes = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'https://api.github.com/user') return answer(200, { login: 'octo' })
    writes.push({ url, init })
    return answer(status, { number: 42 })
  })
  const draft = { title: 'Reload fails', body: 'Steps to reproduce' }
  await rt.load()
  assert.equal(await rt.publishDsBotIssue('m1', draft), undefined)
  await call(ctx, 'connector-connect', { id: 'github', token })
  const github = rt.state.connectors.github
  github.offFor = ['m1']
  assert.equal(await rt.publishDsBotIssue('m1', draft), undefined)
  github.offFor = []
  github.readOnly = true
  assert.equal(await rt.publishDsBotIssue('m1', draft), undefined)
  github.readOnly = false
  rt.connectorsInternals.statuses.set('github', { state: 'needs-sign-in' })
  assert.equal(await rt.publishDsBotIssue('m1', draft), undefined)
  rt.connectorsInternals.statuses.delete('github')
  assert.equal(writes.length, 0)

  assert.equal(await rt.publishDsBotIssue('m1', draft), 'https://github.com/Fei-Craft/DS-Bot/issues/42')
  assert.equal(writes.length, 1)
  assert.equal(writes[0].url, 'https://api.github.com/repos/Fei-Craft/DS-Bot/issues')
  assert.equal(writes[0].init.method, 'POST')
  assert.equal(writes[0].init.redirect, 'error')
  assert.equal(writes[0].init.headers.Authorization, `Bearer ${token}`)
  assert.deepEqual(JSON.parse(writes[0].init.body), { ...draft, labels: ['bug'] })
  status = 403
  assert.equal(await rt.publishDsBotIssue('m1', draft), undefined)
  assert.equal(writes.length, 2)
  status = 503
  await assert.rejects(rt.publishDsBotIssue('m1', draft), /Could not confirm/)
  assert.equal(writes.length, 3)
})

test('bug reports never send GitHub connector credentials with an endpoint override', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => answer(200, { login: 'octo' }))
  for (const github of [
    { api: 'https://gh.test' },
    { endpoints: { accessToken: 'https://gh.test/token' } },
    { url: 'https://gh.test/mcp' },
  ]) {
    const { ctx, home, rt } = setup({ github })
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    const connection = await call(ctx, 'connector-connect', { id: 'github', token: fresh() })
    assert.equal(connection.ok, true)
    const callsBeforePublish = fetch.mock.callCount()
    assert.equal(await rt.publishDsBotIssue('m1', { title: 'Reload fails', body: 'Steps to reproduce' }), undefined)
    assert.equal(fetch.mock.callCount(), callsBeforePublish)
  }
})

test('connecting saves the token, kept out of every Bot shell, and mounts GitHub MCP; disconnecting undoes both', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  globalThis.fetch = async () => answer(200, { login: 'octo' })
  const { ctx, home, mounts } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const token = fresh()

  const before = await call(ctx, 'state', {})
  assert.equal(before.value.connectors.connectors.find(r => r.id === 'github').state, 'off')

  const connected = await call(ctx, 'connector-connect', { id: 'github', token: ` ${token} ` })
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const gh = connected.value.connectors.find(r => r.id === 'github'); assert.equal(gh.state, 'ready'); assert.equal(gh.account, 'octo')
  assert.equal(mounts.length, 1)
  // The mount points at the local gateway; the token never reaches its config.
  assert.equal(mounts[0].config.transport, 'streamable-http')
  assert.equal(mounts[0].config.serverName, 'github')
  assert.match(mounts[0].config.url, /^http:\/\/127\.0\.0\.1:\d+\/c\/github$/)
  assert.ok(!JSON.stringify(mounts[0].config).includes(token))
  assert.match(mounts[0].config.headers.Authorization, /^Bearer /)
  assert.ok(!mounts[0].config.headers.Authorization.includes(token))
  const state = await call(ctx, 'state', {})
  assert.deepEqual(state.value.secrets.map(secret => [secret.name, secret.scope]), [['GITHUB_TOKEN', []]])
  assert.ok(!JSON.stringify(state).includes(token))
  assert.ok(!readFileSync(join(home, 'state.json'), 'utf8').includes(token))

  const off = await call(ctx, 'connector-disconnect', { id: 'github' })
  assert.equal(off.value.connectors.find(r => r.id === 'github').state, 'off')
  assert.equal(mounts[0].disposed, true)
  assert.deepEqual((await call(ctx, 'state', {})).value.secrets, [])
})

test('a token GitHub refuses is not saved', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  globalThis.fetch = async () => answer(401, {})
  const { ctx, home, mounts } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const result = await call(ctx, 'connector-connect', { id: 'github', token: fresh() })
  assert.equal(result.ok, false)
  assert.match(result.error.message, /did not accept/)
  assert.equal(mounts.length, 0)
  assert.deepEqual((await call(ctx, 'state', {})).value.secrets, [])
})

test('a failed MCP connection shows the error without the token, and Try again mounts again', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  globalThis.fetch = async () => answer(200, { login: 'octo' })
  const { ctx, home, mounts } = setup({ fail: true })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const token = fresh()
  const result = await call(ctx, 'connector-connect', { id: 'github', token })
  const github = result.value.connectors.find(r => r.id === 'github')
  assert.equal(github.state, 'error')
  assert.ok(!github.error.includes(token), github.error)
  // The mount authenticates to the gateway with a nonce, so no secret is in the error.
  assert.match(github.error, /refused/)
  await call(ctx, 'connector-retry', { id: 'github' })
  assert.equal(mounts.length, 2)
})

test('connecting one server leaves the ones already running alone', async (t) => {
  const { ctx, home, mounts } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await call(ctx, 'connector-add', { name: 'One', url: 'http://127.0.0.1:9/one' })
  await call(ctx, 'connector-add', { name: 'Two', url: 'http://127.0.0.1:9/two' })
  assert.deepEqual(mounts.map(mount => [mount.config.serverName, mount.disposed === true]), [['one', false], ['two', false]])
  await call(ctx, 'connector-retry', { id: 'two' })
  assert.deepEqual(mounts.map(mount => [mount.config.serverName, mount.disposed === true]), [['one', false], ['two', true], ['two', false]])
})

test('a sign-in whose token is refused at once asks to sign in again', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  globalThis.fetch = async (url) => {
    url = String(url?.url ?? url)
    if (url.endsWith('/device')) return answer(200, { device_code: 'DC', user_code: 'ABCD-1234', verification_uri: 'https://gh.test/login', interval: 0.02, expires_in: 600 })
    if (url.endsWith('/token')) return answer(200, { access_token: fresh() })
    return answer(200, { login: 'octo' })
  }
  let refused = 0
  const { ctx, home, rt } = setup({
    // What a 401 with a dead refresh token leaves behind.
    fail: () => { refused += 1; rt.connectorsInternals.statuses.set('github', { state: 'needs-sign-in', error: 'Sign in again', owner: 'refresh' }); return true },
    github: { clientId: 'client', api: 'https://gh.test', endpoints: { deviceCode: 'https://gh.test/device', accessToken: 'https://gh.test/token' } },
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await call(ctx, 'state', {})
  await call(ctx, 'connector-connect', { id: 'github' })
  for (let i = 0; i < 400 && refused === 0; i++) await new Promise(resolve => setTimeout(resolve, 5))
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(refused, 1)
  assert.equal((await rt.connectorsView()).connectors.find(row => row.id === 'github').state, 'needs-sign-in')
})

test('a device sign-in canceled before its code arrives stays canceled', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  const asked = Promise.withResolvers()
  const gate = Promise.withResolvers()
  globalThis.fetch = async () => {
    asked.resolve()
    await gate.promise
    return answer(200, { device_code: 'DC', user_code: 'ABCD-1234', verification_uri: 'https://gh.test/login', interval: 5, expires_in: 600 })
  }
  const { ctx, home, rt } = setup({ github: { clientId: 'client', api: 'https://gh.test', endpoints: { deviceCode: 'https://gh.test/device', accessToken: 'https://gh.test/token' } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await call(ctx, 'state', {})
  const connect = call(ctx, 'connector-connect', { id: 'github' })
  await asked.promise
  await call(ctx, 'connector-cancel', { id: 'github' })
  gate.resolve()
  await connect
  const row = (await rt.connectorsView()).connectors.find(entry => entry.id === 'github')
  assert.equal(row.state, 'off')
  assert.equal(row.pending, undefined)
})

test('a pasted token ends a device sign-in that was left waiting', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  let approved = false
  let polls = 0
  globalThis.fetch = async (url) => {
    url = String(url?.url ?? url)
    if (url.endsWith('/device')) return answer(200, { device_code: 'DC', user_code: 'ABCD-1234', verification_uri: 'https://gh.test/login', interval: 0.02, expires_in: 600 })
    if (url.endsWith('/token')) { polls += 1; return answer(200, approved ? { access_token: 'late-token' } : { error: 'authorization_pending' }) }
    return answer(200, { login: 'octo' })
  }
  const { ctx, home, rt } = setup({ github: { clientId: 'client', api: 'https://gh.test', endpoints: { deviceCode: 'https://gh.test/device', accessToken: 'https://gh.test/token' } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await call(ctx, 'state', {})
  const row = view => view.connectors.find(entry => entry.id === 'github')
  assert.equal(row((await call(ctx, 'connector-connect', { id: 'github' })).value).pending?.kind, 'device')
  const token = fresh()
  const connected = row((await call(ctx, 'connector-connect', { id: 'github', token })).value)
  assert.equal(connected.state, 'ready')
  assert.equal(connected.pending, undefined)
  approved = true
  const asked = polls
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.ok(polls <= asked + 1, 'the waiting sign-in stopped asking')
  assert.equal(rt.secretValue('GITHUB_TOKEN'), token, 'a late approval does not replace the pasted token')
  assert.equal(row(await rt.connectorsView()).state, 'ready')
})

test('a token that replaces a refused one is not ready before it has connected', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  globalThis.fetch = async () => answer(200, { login: 'octo' })
  const { ctx, home, rt, mounts } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await call(ctx, 'connector-connect', { id: 'github', token: fresh() })
  const { statuses } = rt.connectorsInternals
  statuses.set('github', { state: 'needs-sign-in', error: 'Sign in again', owner: 'refresh' })
  const seen = []
  const stateNow = async () => (await rt.connectorsView()).connectors.find(row => row.id === 'github').state
  const secretEndpoint = rt.secretEndpoint
  rt.secretEndpoint = async (...args) => { seen.push(await stateNow()); return secretEndpoint(...args) }
  await call(ctx, 'connector-connect', { id: 'github', token: fresh() })
  assert.ok(seen.length > 0)
  assert.ok(!seen.includes('ready'), `it said ${seen} while the new token was still being saved`)
  assert.equal(await stateNow(), 'ready')
  assert.equal(mounts.length, 2)
})

test('the same key sent again clears an old refusal of a running connector', async (t) => {
  const { ctx, home, rt, mounts } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const connect = async () => (await call(ctx, 'connector-connect', { id: 'amap', key: 'good-key' })).value.connectors.find(row => row.id === 'amap').state
  assert.equal(await connect(), 'ready')
  rt.connectorsInternals.statuses.set('amap', { state: 'needs-sign-in', error: 'Sign in again', owner: 'refresh' })
  const request = { id: 'r1', connectorId: 'amap', status: 'pending' }
  rt.state.connectorRequests = { m1: [request] }
  assert.equal(await connect(), 'ready')
  assert.equal(mounts.length, 1)
  assert.equal(request.status, 'connected', 'the Bot that asked for it hears about it')
})

test('Try again on a running connector is not ready before it has started over', async (t) => {
  const { ctx, home, rt, mounts } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await call(ctx, 'connector-connect', { id: 'amap', key: 'good-key' })
  const { statuses } = rt.connectorsInternals
  statuses.set('amap', { state: 'error', error: 'away', owner: 'refresh' })
  const stateNow = async () => (await rt.connectorsView()).connectors.find(row => row.id === 'amap').state
  const load = rt.loadSecrets
  const waiting = Promise.withResolvers()
  const gate = Promise.withResolvers()
  rt.loadSecrets = async (...args) => {
    if (statuses.get('amap')?.state !== 'error') { rt.loadSecrets = load; waiting.resolve(); await gate.promise }
    return load(...args)
  }
  const retry = call(ctx, 'connector-retry', { id: 'amap' })
  await waiting.promise
  assert.equal(await stateNow(), 'connecting')
  await call(ctx, 'connector-cancel', { id: 'amap' })
  assert.equal(await stateNow(), 'error', 'a cancel puts back what was wrong')
  gate.resolve()
  await retry
  assert.equal(await stateNow(), 'error')
  assert.equal(mounts.length, 1)
  await call(ctx, 'connector-retry', { id: 'amap' })
  assert.equal(await stateNow(), 'ready')
  assert.equal(mounts.length, 2)
})

test('a new key replaces one that was refused and connects at once', async (t) => {
  let down = true
  const { ctx, home, mounts } = setup({ fail: () => down })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const connect = async key => (await call(ctx, 'connector-connect', { id: 'amap', key })).value.connectors.find(row => row.id === 'amap').state
  assert.equal(await connect('wrong-key'), 'error')
  down = false
  assert.equal(await connect('right-key'), 'ready')
  assert.equal(mounts.length, 2)
})

test('the same key sent again after an outage connects', async (t) => {
  let down = true
  const { ctx, home } = setup({ fail: () => down })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const connect = async () => (await call(ctx, 'connector-connect', { id: 'amap', key: 'good-key' })).value.connectors.find(row => row.id === 'amap').state
  assert.equal(await connect(), 'error')
  down = false
  assert.equal(await connect(), 'ready')
})

test('a new key saved while the old one is still failing is used', async (t) => {
  const slow = Promise.withResolvers()
  const started = Promise.withResolvers()
  let first = true
  const { ctx, home } = setup({ fail: async () => {
    if (!first) return false
    first = false
    started.resolve()
    await slow.promise
    return true
  } })
  t.after(async () => { slow.resolve(); await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const old = call(ctx, 'connector-connect', { id: 'amap', key: 'old-key' })
  await started.promise
  const next = call(ctx, 'connector-connect', { id: 'amap', key: 'new-key' })
  setTimeout(slow.resolve, 60)
  await old
  assert.equal((await next).value.connectors.find(row => row.id === 'amap').state, 'ready')
})

test('a device sign-in reads as connecting from the approval until its tools are loaded', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  globalThis.fetch = async (url) => {
    url = String(url?.url ?? url)
    if (url.endsWith('/device')) return answer(200, { device_code: 'DC', user_code: 'ABCD-1234', verification_uri: 'https://gh.test/login', interval: 0.02, expires_in: 600 })
    if (url.endsWith('/token')) return answer(200, { access_token: fresh() })
    await new Promise(resolve => setTimeout(resolve, 40))
    return answer(200, { login: 'octo' })
  }
  const { ctx, home, rt, mounts } = setup({ github: { clientId: 'client', api: 'https://gh.test', endpoints: { deviceCode: 'https://gh.test/device', accessToken: 'https://gh.test/token' } } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await call(ctx, 'state', {})
  const seen = []
  const stateNow = async () => (await rt.connectorsView()).connectors.find(row => row.id === 'github').state
  await call(ctx, 'connector-connect', { id: 'github' })
  for (let i = 0; i < 2000 && seen.at(-1) !== 'ready'; i++) {
    seen.push(await stateNow())
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  assert.deepEqual([...new Set(seen)], ['connecting', 'ready'])
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepEqual(mounts.map(mount => mount.disposed), [false], 'one sign-in starts the server once')
})

test('retrying the mailbox never starts an MCP server', async (t) => {
  const { ctx, home, mounts, rt } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await call(ctx, 'state', {})
  rt.state.connectors = { ...rt.state.connectors, mail: { offFor: [] } }
  await call(ctx, 'connector-retry', { id: 'mail' })
  assert.deepEqual(mounts, [])
})

test('deleting GITHUB_TOKEN on the Secrets page unmounts GitHub', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  globalThis.fetch = async () => answer(200, { login: 'octo' })
  const { ctx, home, mounts } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await call(ctx, 'connector-connect', { id: 'github', token: fresh() })
  await call(ctx, 'secret-delete', { name: 'GITHUB_TOKEN' })
  const state = await call(ctx, 'state', {})
  assert.equal(mounts[0].disposed, true)
  assert.equal(state.value.connectors.connectors.find(r => r.id === 'github').state, 'off')
})

test('github: false hides only the GitHub connector', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  capture(ctx)
  apply(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const rows = (await call(ctx, 'state', {})).value.connectors.connectors
  assert.equal(rows.find(row => row.id === 'github'), undefined)
  assert.ok(rows.length > 0)
})

test('a GitHub address without https refuses to send the token', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  let asked = false
  globalThis.fetch = async () => { asked = true; return answer(200, { login: 'octo' }) }
  const { ctx, home, mounts } = setup({ github: { url: 'http://mcp.test/', api: 'https://gh.test' } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const refused = await call(ctx, 'connector-connect', { id: 'github', token: fresh() })
  assert.equal(refused.ok, false)
  assert.match(refused.error.message, /https/)
  assert.equal(asked, false)
  assert.equal(mounts.length, 0)
})

test('connectors startup load failure warns without unhandledRejection and registers teardown drain', async (t) => {
  const { install: installConnectors } = await import('../src/host/connectors/index.js')
  const leaks = []
  const onRejection = (error) => { leaks.push(error) }
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))

  const home = teamHome()
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const warnings = []
  const drains = []
  const ctx = fakeContext()
  const rt = {
    ctx,
    config: {},
    home,
    state: { bots: {}, rooms: {}, connectors: {}, connectorRequests: {} },
    load: async () => { throw new Error('disk load failed') },
    loadSecrets: async () => {},
    secretValue: () => undefined,
    redactSecrets: value => value,
    readOnly: () => undefined,
    warn: (...args) => warnings.push(args.join(' ')),
    teamTools: [],
    registerShutdownDrain: (fn) => {
      drains.push(fn)
      return () => {
        const idx = drains.indexOf(fn)
        if (idx !== -1) drains.splice(idx, 1)
      }
    },
  }
  installConnectors(rt)
  await new Promise(resolve => setTimeout(resolve, 30))

  assert.deepEqual(leaks, [], 'startup load failure must not leak unhandledRejection')
  assert.ok(warnings.some(line => line.includes('connectors startup failed') && line.includes('disk load failed')), JSON.stringify(warnings))
  assert.equal(drains.length, 1, 'connectors registers its shutdown drain with store')

  await ctx.dispose()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(drains.length, 0, 'connectors unregisters its shutdown drain after teardown settles')
})

test('connectors shutdown during in-flight startup load or reconcile never leaks a live HTTP gateway listener', async (t) => {
  const { install: installConnectors } = await import('../src/host/connectors/index.js')
  const home = teamHome()
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  // 1) Dispose while startup rt.load() is still pending, then let rt.load() resolve:
  //    sync()/reconcile()/gateway() must NOT bind a gateway or mount after stop.
  const loadGate = Promise.withResolvers()
  const mounts1 = []
  const plugin = { name: 'mcp-client', apply() {} }
  const loader1 = {
    import: async () => ({ default: plugin }),
    unwrapExports: exports => exports.default,
  }
  const ctx1 = fakeContext({ services: { loader: loader1 } })
  ctx1.plugin = (_given, config) => {
    const mount = { config, disposed: false }
    mounts1.push(mount)
    return { await: async () => {}, dispose: () => { mount.disposed = true } }
  }
  const rt1 = {
    ctx: ctx1,
    config: {},
    home,
    state: { bots: {}, rooms: {}, connectors: { github: { account: 'octo', connectedAt: 1 } }, connectorRequests: {} },
    load: () => loadGate.promise,
    loadSecrets: async () => {},
    secretValue: name => (name === 'GITHUB_TOKEN' ? fresh() : undefined),
    redactSecrets: value => value,
    readOnly: () => undefined,
    warn: () => {},
    teamTools: [],
  }
  installConnectors(rt1)
  await ctx1.dispose()
  loadGate.resolve()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(rt1.connectorsInternals.gateways.gw, null, 'stopped connectors must not create/bind a gateway when delayed rt.load resolves')
  assert.equal(mounts1.length, 0, 'stopped connectors must not mount MCP plugins after dispose')
  await rt1.connectorsInternals.sync(true)
  assert.equal(rt1.connectorsInternals.gateways.gw, null, 'post-shutdown sync() must remain a no-op')

  // 2) Dispose while reconcile() is mid-flight (inside resolveExternalForBot, right before mountOne -> gateway()):
  //    stopConnectors() must await queue unwind and leave zero bound gateways or live mounts.
  const secretGate = Promise.withResolvers()
  const enteredResolve = Promise.withResolvers()
  const mounts2 = []
  const ctx2 = fakeContext({ services: { loader: loader1 } })
  ctx2.plugin = (_given, config) => {
    const mount = { config, disposed: false }
    mounts2.push(mount)
    return { await: async () => {}, dispose: () => { mount.disposed = true } }
  }
  const rt2 = {
    ctx: ctx2,
    config: {},
    home,
    state: { bots: {}, rooms: {}, connectors: { github: { account: 'octo', connectedAt: 1 } }, connectorRequests: {} },
    load: async () => {},
    loadSecrets: async () => {},
    resolveExternalForBot: async () => {
      enteredResolve.resolve()
      await secretGate.promise
    },
    secretValue: name => (name === 'GITHUB_TOKEN' ? fresh() : undefined),
    redactSecrets: value => value,
    readOnly: () => undefined,
    warn: () => {},
    teamTools: [],
  }
  installConnectors(rt2)
  await enteredResolve.promise
  const disposing = ctx2.dispose()
  secretGate.resolve()
  await disposing
  assert.equal(rt2.connectorsInternals.gateways.gw, null, 'no HTTP gateway remains bound after shutdown during mid-flight reconcile')
  assert.equal(rt2.connectorsInternals.mounts.size, 0, 'no mounts remain after shutdown during mid-flight reconcile')
  assert.equal(mounts2.filter(m => !m.disposed).length, 0, 'every started mount is disposed')

  // 3) Dispose right after gateway().listen() bound a real loopback HTTP port while loadMcpPlugin()
  //    is still awaiting: verify the real TCP socket is closed and refuses connections after dispose.
  const importGate = Promise.withResolvers()
  const enteredImport = Promise.withResolvers()
  const mounts3 = []
  const loader3 = {
    import: async () => {
      enteredImport.resolve()
      await importGate.promise
      return { default: plugin }
    },
    unwrapExports: exports => exports.default,
  }
  const ctx3 = fakeContext({ services: { loader: loader3 } })
  ctx3.plugin = (_given, config) => {
    const mount = { config, disposed: false }
    mounts3.push(mount)
    return { await: async () => {}, dispose: () => { mount.disposed = true } }
  }
  const rt3 = {
    ctx: ctx3,
    config: {},
    home,
    state: { bots: {}, rooms: {}, connectors: { github: { account: 'octo', connectedAt: 1 } }, connectorRequests: {} },
    load: async () => {},
    loadSecrets: async () => {},
    secretValue: name => (name === 'GITHUB_TOKEN' ? fresh() : undefined),
    redactSecrets: value => value,
    readOnly: () => undefined,
    warn: () => {},
    teamTools: [],
  }
  installConnectors(rt3)
  await enteredImport.promise
  assert.ok(rt3.connectorsInternals.gateways.gw, 'gateway bound before loadMcpPlugin settled')
  const boundUrl = rt3.connectorsInternals.gateways.gw.urlFor('github')
  const disposing3 = ctx3.dispose()
  importGate.resolve()
  await disposing3
  assert.equal(rt3.connectorsInternals.gateways.gw, null, 'gateway reference cleared after dispose')
  assert.equal(mounts3.length, 0, 'late loadMcpPlugin resolution after stop does not mount plugin')
  await assert.rejects(fetch(boundUrl), 'bound gateway HTTP listener must be closed and refuse connections')

  // 4) Rejected teardown steps (mount fiber dispose / gateway close) must log via rt.warn
  //    while still settling cleanly without throwing unhandled rejections.
  const warnings = []
  const ctx4 = fakeContext({ services: { loader: loader1 } })
  ctx4.plugin = () => ({
    await: async () => {},
    dispose: () => Promise.reject(new Error('boom-mount-dispose')),
  })
  const rt4 = {
    ctx: ctx4,
    config: {},
    home,
    state: { bots: {}, rooms: {}, connectors: { github: { account: 'octo', connectedAt: 1 } }, connectorRequests: {} },
    load: async () => {},
    loadSecrets: async () => {},
    secretValue: name => (name === 'GITHUB_TOKEN' ? fresh() : undefined),
    redactSecrets: value => value,
    readOnly: () => undefined,
    warn: (...args) => { warnings.push(args.join(' ')) },
    teamTools: [],
  }
  installConnectors(rt4)
  await rt4.connectorsInternals.sync(true)
  assert.equal(rt4.connectorsInternals.mounts.size, 1, 'github connector mounted before teardown failure test')
  const origClose = rt4.connectorsInternals.gateways.gw.close
  rt4.connectorsInternals.gateways.gw.close = async () => {
    await origClose()
    throw new Error('boom-gateway-close')
  }
  await assert.doesNotReject(() => ctx4.dispose())
  assert.ok(warnings.some(line => line.includes('connectors teardown failed') && line.includes('boom-mount-dispose')), 'mount fiber dispose rejection must be logged via rt.warn')
  assert.ok(warnings.some(line => line.includes('connectors teardown failed') && line.includes('boom-gateway-close')), 'gateway close rejection must be logged via rt.warn')
})
