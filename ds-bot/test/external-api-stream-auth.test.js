import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { createApiAuth } from '../src/host/api/auth.js'
import { createMcpHandler } from '../src/host/api/mcp.js'
import { assertPrincipalCurrent, createApiRoutes } from '../src/host/api/routes.js'
import { createOpenAiHandler } from '../src/host/api/openai.js'
import { createRunCoordinator } from '../src/host/api/runs.js'
import { createSseEnder, createSseLeaseManager } from '../src/host/api/sse-leases.js'

// Counts live token-change subscriptions so a test can prove every closed
// stream unsubscribed exactly once (zero listener leaks, zero double-removes).
function wrapTokenChangeCounter(auth) {
  let live = 0
  const original = auth.onTokenChange.bind(auth)
  return {
    live: () => live,
    install() {
      auth.onTokenChange = (listener) => {
        live += 1
        const off = original(listener)
        let active = true
        return () => {
          if (!active) return
          active = false
          live -= 1
          off()
        }
      }
    },
  }
}

function activeFiresAndIntervals() {
  const timers = process.getActiveResourcesInfo?.() ?? []
  return {
    intervals: timers.filter(name => name === 'Interval'),
    timeouts: timers.filter(name => name === 'Timeout'),
  }
}

const harnessCleanups = new WeakMap()

async function openStream(t, transport, { rt, auth, runs, clients, sseLeases, principal, stallEnd = false }) {
  const routes = createApiRoutes(rt, { auth, runs, sseClients: clients, sseLeases })
  const req = transport === 'openai'
    ? new Readable({ autoDestroy: false, read() { this.push(JSON.stringify({ model: 'dsbot/bot/b1', stream: true, messages: [{ role: 'user', content: 'Go' }] })); this.push(null) } })
    : new EventEmitter()
  req.method = transport === 'openai' ? 'POST' : 'GET'
  req.headers = {}
  let output = ''
  // Real http responses are EventEmitters: modeling that here lets tests prove
  // late socket 'error' events never surface as unhandled crashes. end() flushes
  // and emits 'finish' asynchronously like a healthy socket, so teardown grace
  // timers are cancelled the way production sockets cancel them; tests that need
  // a stalled socket pass { stallEnd: true } to suppress the 'finish'/'close'.
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writableLength: 0,
    destroyed: false,
    writeHead() {},
    write(value) { output += value },
    end() {
      this.writableEnded = true
      if (stallEnd) return
      queueMicrotask(() => {
        this.emit('finish')
        this.emit('close')
      })
    },
    destroy() { this.destroyed = true },
  })
  const cleanup = async () => {
    req.emit('close')
    await routes.dispose()
  }
  const cleanups = harnessCleanups.get(rt)
  if (cleanups) cleanups.push(cleanup)
  else t.after(cleanup)
  if (transport === 'openai') {
    const handler = createOpenAiHandler({
      auth,
      runs,
      sseClients: clients,
      sseLeases,
      service: {
        sendToBot: async (_p, _id, _body, { acquireStreamLease } = {}) => {
          if (typeof acquireStreamLease === 'function') acquireStreamLease()
          return { run: runs.run }
        },
      },
    })
    await handler.handleOpenAi(req, res, new URL('http://localhost/compat/openai/v1/chat/completions'), principal, {})
  } else {
    await routes.handleV1(req, res, new URL(transport === 'events' ? 'http://localhost/v1/events/stream' : 'http://localhost/v1/runs/run_test/events'), principal, {})
  }
  return { req, res, output: () => output }
}

function streamHarness(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-stream-auth-'))
  const cleanups = []
  let auth
  // Node's t.after hooks run FIFO: tear down streams/routes in LIFO order and
  // await auth.dispose() (auditQueue/usageQueue/fs.watch) before removing `home`.
  t.after(async () => {
    let firstError
    try {
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        try {
          await cleanups[i]()
        } catch (error) {
          firstError ??= error
        }
      }
      try {
        await auth?.dispose()
      } catch (error) {
        firstError ??= error
      }
      if (firstError !== undefined) throw firstError
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
  const rt = { home, ctx: {}, state: {}, botOf: id => ({ id }) }
  harnessCleanups.set(rt, cleanups)
  auth = createApiAuth(rt)
  auth.updateConfig({ openaiCompat: true })
  const counter = wrapTokenChangeCounter(auth)
  counter.install()
  const run = { runId: 'run_test', target: { kind: 'bot', id: 'b1' }, status: 'running', output: { text: '' } }
  let listener
  const runs = {
    run,
    getRunForPrincipal: () => ({ ok: true, run }),
    subscribeRun: (_id, cb) => { listener = cb; return () => { listener = undefined } },
  }
  return {
    home,
    rt,
    auth,
    counter,
    runs,
    clients: new Set(),
    sseLeases: createSseLeaseManager(),
    emitRun: entry => listener?.(entry),
    onCleanup: fn => cleanups.push(fn),
  }
}

for (const transport of ['events', 'run', 'openai']) {
  for (const change of ['paused', 'revoked', 'scopes']) {
    test(`${transport} streams close instantly on token ${change} push, faster than any 1 Hz poll`, async t => {
      const { rt, auth, counter, runs, clients, sseLeases, emitRun } = streamHarness(t)
      const created = auth.createToken({ name: 'Streaming', scopes: ['read', 'message'], targetScope: 'all_public' })
      const checked = await auth.authenticate({
        headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
        socket: { remoteAddress: 'local' },
      })
      assert.equal(checked.ok, true)
      const principal = checked.token
      const baseline = activeFiresAndIntervals()
      const stream = await openStream(t, transport, { rt, auth, runs, clients, sseLeases, principal })
      assert.equal(stream.res.writableEnded, false)
      assert.equal(clients.size, 1)
      assert.equal(counter.live(), 1, 'one push subscription per stream, no polling')

      const opened = activeFiresAndIntervals()
      // The only per-stream interval is the SSE keepalive; the old 1 Hz auth
      // poll is gone, and no per-stream timeout exists for a non-expiring token.
      assert.ok(opened.intervals.length - baseline.intervals.length <= 1, 'at most the keepalive interval')
      assert.equal(opened.timeouts.length - baseline.timeouts.length, 0, 'no polling or expiry timeout per stream')

      const startedAt = performance.now()
      if (change === 'revoked') auth.revokeToken(created.meta.keyId)
      else auth.updateToken(created.meta.keyId, change === 'paused' ? { paused: true } : { scopes: ['read'] })
      assert.equal(principal.isCurrent(), false)
      // Push-on-revoke is synchronous: the stream must already be closed in the
      // same microtask turn, orders of magnitude faster than the old 1 s poll.
      assert.equal(stream.res.writableEnded, true, 'stream closes instantly on revoke push')
      assert.ok(performance.now() - startedAt < 1_000)
      assert.equal(clients.size, 0)
      // The revocation listener deliberately survives end() until the response
      // really finishes flushing (a terminal frame buffered behind a pipelined
      // predecessor must still be retractable); the harness socket flushes
      // finish/close on a microtask, after which the listener is detached.
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(counter.live(), 0, 'revoke teardown unsubscribed the token listener once the response finished')

      // After close, no further frames may leak into the dead stream.
      emitRun({ event: 'delta', data: { text: 'MUST_NOT_LEAK' } })
      rt.apiEmitGlobal('notice', { text: 'MUST_NOT_LEAK' })
      assert.equal(stream.output().includes('MUST_NOT_LEAK'), false)
      const after = activeFiresAndIntervals()
      assert.equal(after.intervals.length - baseline.intervals.length, 0, 'keepalive timer is cleaned up')
    })
  }

  test(`${transport} stream close by the client unsubscribes without leaks`, async t => {
    const { rt, auth, counter, runs, clients, sseLeases } = streamHarness(t)
    const created = auth.createToken({ name: 'Streaming', scopes: ['read', 'message'], targetScope: 'all_public' })
    const checked = await auth.authenticate({
      headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
      socket: { remoteAddress: 'local' },
    })
    assert.equal(checked.ok, true)
    const stream = await openStream(t, transport, { rt, auth, runs, clients, sseLeases, principal: checked.token })
    assert.equal(counter.live(), 1)
    // A client disconnect closes the response object itself on a real socket;
    // the request's own close is not a disconnect signal for POST transports
    // because a consumed body ends the request stream on healthy connections.
    stream.res.emit('close')
    assert.equal(counter.live(), 0, 'client close unsubscribes the token listener')
    assert.equal(clients.size, 0)
    // A later revoke must not touch the dead stream nor throw on stale listeners.
    auth.revokeToken(created.meta.keyId)
    assert.equal(counter.live(), 0)
    assert.equal(clients.size, 0)
  })
}

test('streams close themselves when the token expires, without any polling timer', async t => {
  const { rt, auth, counter, runs, clients, sseLeases } = streamHarness(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const expiresAt = Date.now() + 1_000
  const created = auth.createToken({ name: 'Expiring', scopes: ['read', 'message'], targetScope: 'all_public', expiresAt })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal: checked.token })
  assert.equal(stream.res.writableEnded, false)
  // No 1 Hz auth poll exists: advancing just below expiry keeps the stream open.
  t.mock.timers.tick(999)
  assert.equal(stream.res.writableEnded, false, 'stream survives until the expiry instant')
  // A single-shot timer armed at the expiry time fires exactly there.
  t.mock.timers.tick(1)
  assert.equal(stream.res.writableEnded, true, 'stream closes at expiry time')
  assert.equal(clients.size, 0)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(counter.live(), 0)
  // Further time passing must not error on stale timers or listeners.
  t.mock.timers.tick(10_000)
  assert.equal(counter.live(), 0)
})

test('a token change unrelated to the stream token closes nothing', async t => {
  const { rt, auth, counter, runs, clients, sseLeases } = streamHarness(t)
  const first = auth.createToken({ name: 'First', scopes: ['read', 'message'], targetScope: 'all_public' })
  const second = auth.createToken({ name: 'Second', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${first.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal: checked.token })
  assert.equal(stream.res.writableEnded, false)
  // The push fires for every token change; the stream survives because its own
  // principal is still current.
  auth.revokeToken(second.meta.keyId)
  assert.equal(stream.res.writableEnded, false, 'unrelated revoke does not close the stream')
  assert.equal(counter.live(), 1)
  auth.revokeToken(first.meta.keyId)
  assert.equal(stream.res.writableEnded, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(counter.live(), 0)
})

test('expiresAt beyond the 32-bit setTimeout clamp keeps the stream open and still closes at expiry', async t => {
  const { rt, auth, runs, clients, sseLeases } = streamHarness(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  // 40 days out: longer than the 2_147_483_647 ms (~24.8 days) 32-bit setTimeout
  // clamp, so the stream must be re-armed, not closed early nor overflow-fired.
  const expiresAt = Date.now() + 40 * 24 * 60 * 60 * 1_000
  const created = auth.createToken({ name: 'FarFuture', scopes: ['read', 'message'], targetScope: 'all_public', expiresAt })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal: checked.token })
  assert.equal(stream.res.writableEnded, false)
  // The first clamp-length timer fires and re-arms instead of closing.
  t.mock.timers.tick(2_147_483_647)
  assert.equal(stream.res.writableEnded, false, 'stream stays open past the 32-bit clamp')
  assert.equal(clients.size, 1)
  // Advancing to the real expiry closes the stream exactly there.
  t.mock.timers.tick(40 * 24 * 60 * 60 * 1_000 - 2_147_483_647)
  assert.equal(stream.res.writableEnded, true, 'stream closes at the real far-future expiry')
  assert.equal(clients.size, 0)
})

test('a late error event on the response after stream close never crashes', async t => {
  const { rt, auth, counter, runs, clients, sseLeases } = streamHarness(t)
  const created = auth.createToken({ name: 'LateError', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal: checked.token })
  assert.equal(counter.live(), 1)
  auth.revokeToken(created.meta.keyId)
  assert.equal(stream.res.writableEnded, true)
  assert.equal(clients.size, 0)
  await new Promise(resolve => setImmediate(resolve))
  // EPIPE/ECONNRESET arriving after teardown is routine on half-closed sockets:
  // the absorbed error must neither throw nor resurrect listeners.
  stream.res.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
  stream.res.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
  assert.equal(counter.live(), 0)
  assert.equal(clients.size, 0)
})

test('SSE backpressure beyond the 2 MiB high-water mark tears the stream down', async t => {
  const { rt, auth, counter, runs, clients, sseLeases } = streamHarness(t)
  const created = auth.createToken({ name: 'SlowSocket', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal: checked.token })
  assert.equal(clients.size, 1)
  // A stalled consumer leaves megabytes of unsent bytes buffered: the next write
  // must close the stream and destroy the socket instead of growing memory.
  stream.res.writableLength = 2 * 1024 * 1024 + 1
  rt.apiEmitGlobal('notice.info', { botId: 'b1', text: 'backpressure probe' })
  assert.equal(stream.res.destroyed, true, 'socket is destroyed once buffered bytes exceed the cap')
  assert.equal(clients.size, 0, 'stream is removed from the shared client set')
  assert.equal(counter.live(), 0, 'token listener is unsubscribed')
})

test('a revoked stream whose stalled socket never closes is destroyed after the grace window', async t => {
  const { rt, auth, counter, runs, clients, sseLeases } = streamHarness(t)
  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.now() })
  const created = auth.createToken({ name: 'RevokedStall', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  // stallEnd: end() never flushes and the socket never emits 'finish'/'close',
  // exactly what a frozen client connection looks like.
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal: checked.token, stallEnd: true })
  assert.equal(clients.size, 1)
  auth.revokeToken(created.meta.keyId)
  assert.equal(stream.res.writableEnded, true, 'end() was attempted synchronously on revoke')
  assert.equal(stream.res.destroyed, false, 'healthy sockets still get the grace window')
  t.mock.timers.tick(1_499)
  assert.equal(stream.res.destroyed, false)
  t.mock.timers.tick(1)
  assert.equal(stream.res.destroyed, true, 'fallback timer destroys the stalled socket')
  assert.equal(clients.size, 0)
  assert.equal(counter.live(), 0)
})

test('a revoked stream on a healthy socket never triggers the destroy fallback', async t => {
  const { rt, auth, counter, runs, clients, sseLeases } = streamHarness(t)
  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.now() })
  const created = auth.createToken({ name: 'RevokedHealthy', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal: checked.token })
  auth.revokeToken(created.meta.keyId)
  assert.equal(stream.res.writableEnded, true)
  // The harness socket flushes end() and emits 'finish'/'close' on a microtask.
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(5_000)
  assert.equal(stream.res.destroyed, false, 'no destroy once the socket closed inside the grace window')
  assert.equal(clients.size, 0)
  assert.equal(counter.live(), 0)
})

test('openai streaming transport applies the same backpressure and destroy-grace guards', async t => {
  const { rt, auth, counter, runs, clients, sseLeases, emitRun } = streamHarness(t)
  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.now() })
  const created = auth.createToken({ name: 'OpenAiGuards', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)

  // Backpressure: a delta write into a backed-up socket destroys it.
  const slow = await openStream(t, 'openai', { rt, auth, runs, clients, sseLeases, principal: checked.token })
  assert.equal(clients.size, 1)
  slow.res.writableLength = 2 * 1024 * 1024 + 1
  emitRun({ event: 'delta', data: { text: 'backed up' } })
  assert.equal(slow.res.destroyed, true, 'openai stream is destroyed once buffered bytes exceed the cap')
  assert.equal(clients.size, 0)

  // Revoke on a stalled socket: destroy fallback fires after the grace window.
  const stalled = await openStream(t, 'openai', { rt, auth, runs, clients, sseLeases, principal: checked.token, stallEnd: true })
  assert.equal(clients.size, 1)
  auth.revokeToken(created.meta.keyId)
  assert.equal(stalled.res.writableEnded, true)
  assert.equal(stalled.res.destroyed, false)
  t.mock.timers.tick(1_499)
  assert.equal(stalled.res.destroyed, false)
  t.mock.timers.tick(1)
  assert.equal(stalled.res.destroyed, true, 'openai transport destroys the stalled socket after the grace window')
  assert.equal(clients.size, 0)
  assert.equal(counter.live(), 0)
})

function longWaitHarness(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-long-wait-'))
  const bots = { b1: { id: 'b1', name: 'Chief', private: false } }
  const sessionListeners = new Set()
  const rt = {
    home,
    ctx: {
      on: (event, fn) => {
        if (event === 'session/event') sessionListeners.add(fn)
        return () => sessionListeners.delete(fn)
      },
    },
    state: { bots, rooms: {}, questions: {}, views: {}, secretRequests: {} },
    live: new Map(),
    chatOwners: new Map(),
    roomOwners: new Map(),
    groupOwners: new Map(),
    botOf: id => bots[id],
    roomOf: () => undefined,
    chatOf: id => id,
    isMain: () => false,
    own: () => false,
    sendUser: async () => {},
  }
  const auth = createApiAuth(rt)
  auth.updateConfig({ openaiCompat: true })
  const counter = wrapTokenChangeCounter(auth)
  counter.install()
  const runs = createRunCoordinator(rt, auth)
  runs.attachListeners()
  const sseLeases = createSseLeaseManager()
  const routes = createApiRoutes(rt, { auth, runs, sseClients: new Set(), sseLeases })
  const openai = createOpenAiHandler({ auth, service: routes.service, runs, sseClients: new Set(), sseLeases })
  const mcp = createMcpHandler({ auth, service: routes.service })
  t.after(async () => {
    runs.dispose()
    await routes.dispose()
    await auth.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  return { home, rt, bots, auth, counter, runs, routes, openai, mcp, sessionListeners }
}

test('in-flight waitForRun aborts immediately on token revoke, scope shrink, privacy flip, or client disconnect', async t => {
  const { bots, auth, counter, runs, routes, openai, mcp, sessionListeners } = longWaitHarness(t)
  const waitForSubscription = () => t.waitFor(
    () => assert.equal(counter.live(), 1, 'waitForRun subscribed to onTokenChange'),
    { interval: 5, timeout: 5_000 },
  )

  // 1. REST sendToBot(wait: 30) interrupted immediately by token revocation.
  const tok1 = auth.createToken({ name: 'RestWait', scopes: ['read', 'message'], targetScope: 'all_public' })
  const p1 = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok1.token}` }, socket: { remoteAddress: 'local' } })).token
  const restWait = routes.service.sendToBot(p1, 'b1', { text: 'long task', wait: 30 })
  await waitForSubscription()
  const restStart = performance.now()
  auth.revokeToken(tok1.meta.keyId)
  await assert.rejects(() => restWait, error => error.status === 401 && error.code === 'api/unauthorized')
  assert.ok(performance.now() - restStart < 2_000, 'revocation wakes waitForRun immediately instead of waiting 30s')
  assert.equal(counter.live(), 0, 'waitForRun cleaned up onTokenChange listener')

  // 2. OpenAI stream:false (180s default wait) interrupted immediately by scope shrinkage.
  const tok2 = auth.createToken({ name: 'OpenAiWait', scopes: ['read', 'message'], targetScope: 'all_public' })
  const p2 = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok2.token}` }, socket: { remoteAddress: 'local' } })).token
  const oaiReq = Readable.from([Buffer.from(JSON.stringify({ model: 'dsbot/bot/b1', stream: false, messages: [{ role: 'user', content: 'slow reply' }] }))])
  oaiReq.method = 'POST'
  oaiReq.headers = { 'content-type': 'application/json' }
  let oaiBody = ''
  const oaiRes = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    writeHead() {},
    write(v) { oaiBody += v },
    end(v) { if (v) oaiBody += v; this.writableEnded = true },
  })
  const oaiWait = openai.handleOpenAi(oaiReq, oaiRes, new URL('http://localhost/compat/openai/v1/chat/completions'), p2, {})
  await waitForSubscription()
  auth.updateToken(tok2.meta.keyId, { scopes: ['read'] })
  await assert.rejects(() => oaiWait, error => error.status === 403 && error.code === 'api/token-changed')
  assert.equal(oaiBody, '', 'no run output returned to revoked/shrunk OpenAI caller')
  assert.equal(counter.live(), 0)

  // 3. MCP dsbot_send_to_bot(waitSeconds: 30) interrupted immediately by revocation.
  const tok3 = auth.createToken({ name: 'McpWait', scopes: ['read', 'message'], targetScope: 'all_public' })
  const p3 = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok3.token}` }, socket: { remoteAddress: 'local' } })).token
  const mcpReq = Readable.from([Buffer.from(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'dsbot_send_to_bot', arguments: { bot: 'b1', text: 'slow mcp', waitSeconds: 30 } },
  }))])
  mcpReq.method = 'POST'
  mcpReq.headers = { 'content-type': 'application/json' }
  let mcpBody = ''
  const mcpRes = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    writeHead() {},
    write(v) { mcpBody += v },
    end(v) { if (v) mcpBody += v; this.writableEnded = true },
  })
  const mcpWait = mcp.handleMcp(mcpReq, mcpRes, new URL('http://localhost/mcp'), p3, {})
  await waitForSubscription()
  auth.revokeToken(tok3.meta.keyId)
  await mcpWait
  const mcpJson = JSON.parse(mcpBody)
  assert.equal(mcpJson.result.isError, true, 'MCP wait returns tool error on mid-wait revocation')
  assert.ok(mcpJson.result.content[0].text.includes('api/unauthorized'))
  assert.equal(counter.live(), 0)

  // 4. Client disconnect (AbortSignal) wakes waitForRun and cleans up listeners.
  const tok4 = auth.createToken({ name: 'ClientAbort', scopes: ['read', 'message'], targetScope: 'all_public' })
  const p4 = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok4.token}` }, socket: { remoteAddress: 'local' } })).token
  const ac = new AbortController()
  const abortedWait = routes.service.sendToBot(p4, 'b1', { text: 'abort me', wait: 30 }, { signal: ac.signal })
  await waitForSubscription()
  ac.abort()
  await assert.rejects(() => abortedWait, error => error.code === 'api/client-closed')
  assert.equal(counter.live(), 0, 'aborting client cleans up token listener')

  // 5. Bot turning private mid-wait prevents returning completed run output.
  const tok5 = auth.createToken({ name: 'PrivacyFlipWait', scopes: ['read', 'message'], targetScope: 'all_public' })
  const p5 = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok5.token}` }, socket: { remoteAddress: 'local' } })).token
  const started = await runs.startBotRun({ principal: p5, bot: bots.b1, text: 'secret later', mode: 'chat' })
  const privWait = runs.waitForRun(started.run.runId, 5, { principal: p5 })
  await waitForSubscription()
  bots.b1.private = true
  // Complete the run via session events.
  const session = { id: 'b1' }
  const reqId = `api:${p5.keyId}:${started.run.runId}`
  for (const fn of sessionListeners) {
    fn(session, { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } })
    fn(session, { type: 'user/message', seq: 2, time: Date.now(), data: { content: [], source: { kind: 'user', rpcId: reqId } } })
    fn(session, { type: 'assistant/message', seq: 3, time: Date.now(), data: { message: { content: [{ type: 'text', text: 'PRIVATE_SECRET' }] } } })
    fn(session, { type: 'turn/end', seq: 4, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
  }
  await assert.rejects(() => privWait, error => error.status === 404 && error.code === 'bot/not-found')
  assert.equal(counter.live(), 0)
})

test('external cross-process edit to api-tokens.json closes idle SSE stream automatically', async t => {
  const { home, rt, auth, counter, runs, clients, sseLeases } = streamHarness(t)
  const created = auth.createToken({ name: 'ExternalEdit', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal: checked.token })
  assert.equal(stream.res.writableEnded, false)
  assert.equal(clients.size, 1)

  // Simulate another process revoking the token directly on disk without calling auth.revokeToken().
  const tokensPath = join(home, 'api-tokens.json')
  const entries = JSON.parse(readFileSync(tokensPath, 'utf8'))
  entries[0].revoked = true
  writeFileSync(tokensPath, JSON.stringify(entries, null, 2))

  const deadline = Date.now() + 3_000
  while (!stream.res.writableEnded && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(stream.res.writableEnded, true, 'fs.watch reload closes idle SSE stream on external api-tokens.json edit')
  assert.equal(clients.size, 0)
  assert.equal(counter.live(), 0)
  await auth.dispose()
})

test('healthy HTTP SSE client receives >2 MiB Last-Event-ID replay without backpressure disconnect', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-sse-replay-'))
  const rt = { home, ctx: {}, state: { revision: 1 }, botOf: id => ({ id }) }
  const auth = createApiAuth(rt)
  const created = auth.createToken({ name: 'ReplayClient', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const principal = checked.token

  // Prepare a run replay >2.5 MiB ending in run.completed as well.
  const payload = 'X'.repeat(64 * 1024)
  const runEvents = Array.from({ length: 42 }, (_, i) => ({
    id: `rev_${i + 1}`,
    event: i === 41 ? 'run.completed' : 'delta',
    data: i === 41 ? { runId: 'run_big', status: 'completed', output: { text: 'DONE' } } : { text: payload, index: i + 1 },
  }))
  const run = { runId: 'run_big', target: { kind: 'bot', id: 'b1' }, status: 'running', output: { text: '' } }
  const runs = {
    getRunForPrincipal: () => ({ ok: true, run }),
    subscribeRun: (_id, cb, { lastEventId } = {}) => {
      const start = lastEventId ? runEvents.findIndex(e => e.id === lastEventId) + 1 : 0
      for (let i = start; i < runEvents.length; i += 1) cb(runEvents[i])
      return () => {}
    },
  }
  const sseClients = new Set()
  const routes = createApiRoutes(rt, { auth, runs, sseClients })

  // Seed >2.6 MiB into globalBuffer (42 events x 64 KiB each).
  for (let i = 1; i <= 42; i += 1) {
    rt.apiEmitGlobal('run.delta', { botId: 'b1', seq: i, text: payload })
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    void routes.handleV1(req, res, url, principal, {})
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  t.after(async () => {
    for (const client of Array.from(sseClients)) client.close()
    await new Promise(resolve => server.close(resolve))
    await routes.dispose()
    await auth.dispose()
    rmSync(home, { recursive: true, force: true })
  })

  // 1. Global /v1/events/stream with Last-Event-ID: ev_1 (>2.5 MiB replay + live event emitted during replay).
  const globalIds = await new Promise((resolve, reject) => {
    const req = httpRequest(`http://127.0.0.1:${port}/v1/events/stream`, {
      headers: { 'Last-Event-ID': 'ev_1' },
    }, (res) => {
      assert.equal(res.statusCode, 200)
      let buf = ''
      const ids = []
      let emittedLive = false
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        buf += chunk
        if (!emittedLive) {
          emittedLive = true
          // Emit a live event while replay is in progress to verify strict ordering.
          rt.apiEmitGlobal('run.delta', { botId: 'b1', seq: 43, text: 'LIVE_TAIL' })
        }
        let sep
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, sep)
          buf = buf.slice(sep + 2)
          const idLine = frame.split('\n').find(line => line.startsWith('id: '))
          if (idLine) ids.push(idLine.slice(4))
        }
        if (ids.includes('ev_43')) {
          req.destroy()
          resolve(ids)
        }
      })
      res.on('end', () => resolve(ids))
      res.on('error', reject)
    })
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err)
    })
    req.end()
  })
  const expectedGlobal = Array.from({ length: 42 }, (_, i) => `ev_${i + 2}`)
  assert.deepEqual(globalIds, expectedGlobal, 'all >2 MiB global replay frames plus live tail arrive in exact order')

  // 2. Run /v1/runs/run_big/events with Last-Event-ID: rev_1 (>2.5 MiB replay ending in run.completed).
  const runIds = await new Promise((resolve, reject) => {
    const req = httpRequest(`http://127.0.0.1:${port}/v1/runs/run_big/events`, {
      headers: { 'Last-Event-ID': 'rev_1' },
    }, (res) => {
      assert.equal(res.statusCode, 200)
      let buf = ''
      const ids = []
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        buf += chunk
        let sep
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, sep)
          buf = buf.slice(sep + 2)
          const idLine = frame.split('\n').find(line => line.startsWith('id: '))
          if (idLine) ids.push(idLine.slice(4))
        }
      })
      res.on('end', () => resolve(ids))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
  const expectedRun = Array.from({ length: 41 }, (_, i) => `rev_${i + 2}`)
  assert.deepEqual(runIds, expectedRun, 'all >2 MiB run replay frames through run.completed arrive in order')
})

test('stalled SSE client that never drains during replay is destroyed after drain timeout', async t => {
  const { rt, auth, counter, runs, clients, sseLeases, onCleanup } = streamHarness(t)
  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.now() })
  const created = auth.createToken({ name: 'StalledReplay', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)

  const routes = createApiRoutes(rt, { auth, runs, sseClients: clients, sseLeases })
  onCleanup(() => routes.dispose())
  for (let i = 1; i <= 5; i += 1) {
    rt.apiEmitGlobal('notice.info', { botId: 'b1', text: 'B'.repeat(16 * 1024) })
  }

  const req = new EventEmitter()
  req.method = 'GET'
  req.headers = { 'last-event-id': 'ev_1' }
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writableLength: 0,
    destroyed: false,
    writeHead() {},
    write() { return false }, // simulate perpetually full socket buffer (never emits 'drain')
    end() { this.writableEnded = true },
    destroy() { this.destroyed = true },
  })
  await routes.handleV1(req, res, new URL('http://localhost/v1/events/stream'), checked.token, {})
  assert.equal(res.destroyed, false, 'waits for drain before destroying')
  assert.equal(clients.size, 1)
  t.mock.timers.tick(14_999)
  assert.equal(res.destroyed, false)
  t.mock.timers.tick(1)
  assert.equal(res.destroyed, true, 'stalled replay consumer is destroyed once drain timeout expires')
  assert.equal(clients.size, 0)
  assert.equal(counter.live(), 0)
})

test('SSE re-checks Bot/group access and privacy before writing queued replay and live frames across all transports', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-sse-privacy-'))
  const bots = {
    b1: { id: 'b1', name: 'Alpha', private: false },
    b2: { id: 'b2', name: 'Beta', private: false },
  }
  const rooms = {
    r1: { id: 'r1', name: 'Ops', members: ['b1', 'b2'] },
  }
  const rt = {
    home,
    ctx: {},
    state: { revision: 1, bots, rooms },
    botOf: id => bots[id],
    roomOf: id => rooms[id],
  }
  const auth = createApiAuth(rt)
  auth.updateConfig({ openaiCompat: true })
  const counter = wrapTokenChangeCounter(auth)
  counter.install()
  const created = auth.createToken({ name: 'PublicOnly', scopes: ['read', 'message'], targetScope: 'all_public' })
  const principal = (await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })).token
  const clients = new Set()

  let runListener = null
  const botRun = { runId: 'run_bot', target: { kind: 'bot', id: 'b1' }, status: 'running', output: { text: '' } }
  const groupRun = { runId: 'run_grp', target: { kind: 'group', id: 'r1' }, status: 'running', output: { text: '' } }
  const runsById = { run_bot: botRun, run_grp: groupRun }
  let replayEvents = []
  const runs = {
    getRunForPrincipal: (id) => {
      const r = runsById[id]
      if (!r) return { ok: false, status: 404, code: 'run/not-found', message: 'Not found' }
      const access = r.target.kind === 'bot' ? principal.assertBotAccess(r.target.id) : principal.assertRoomAccess(r.target.id)
      return access.ok ? { ok: true, run: r } : access
    },
    subscribeRun: (_id, cb) => {
      for (const item of replayEvents) cb(item)
      runListener = cb
      return () => { runListener = null }
    },
  }
  const sseLeases = createSseLeaseManager()
  const routes = createApiRoutes(rt, { auth, runs, sseClients: clients, sseLeases })
  const openai = createOpenAiHandler({
    auth,
    runs,
    sseClients: clients,
    sseLeases,
    service: {
      sendToBot: async (_p, _id, _body, { acquireStreamLease } = {}) => {
        if (typeof acquireStreamLease === 'function') acquireStreamLease()
        return { run: botRun }
      },
    },
  })
  t.after(async () => {
    for (const c of Array.from(clients)) c.close()
    await routes.dispose()
    await auth.dispose()
    rmSync(home, { recursive: true, force: true })
  })

  // 1. Global SSE Last-Event-ID replay paused on drain: b1 turns private before
  // drain resumes; queued b1 frames MUST be dropped while b2 frames still flush.
  rt.apiEmitGlobal('notice.info', { botId: 'b1', text: 'ANCHOR' })
  rt.apiEmitGlobal('notice.info', { botId: 'b1', text: 'QUEUED_PRIVATE_B1_1' })
  rt.apiEmitGlobal('notice.info', { botId: 'b2', text: 'QUEUED_PUBLIC_B2' })
  rt.apiEmitGlobal('notice.info', { botId: 'b1', text: 'QUEUED_PRIVATE_B1_2' })

  const makePausedRes = () => {
    let out = ''
    let paused = true
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false,
      writableLength: 0,
      destroyed: false,
      writeHead() {},
      write(chunk) {
        out += chunk
        return !paused
      },
      end() {
        this.writableEnded = true
        // Model the healthy-socket flush the way production sockets do: finish
        // and close arrive asynchronously after end(), which is also when the
        // stream's revocation window closes for good.
        queueMicrotask(() => {
          this.emit('finish')
          this.emit('close')
        })
      },
      destroy() { this.destroyed = true },
      resumeDrain() {
        paused = false
        this.emit('drain')
      },
      output: () => out,
    })
    return res
  }

  const gReq = Object.assign(new EventEmitter(), { method: 'GET', headers: { 'last-event-id': 'ev_1' } })
  const gRes = makePausedRes()
  await routes.handleV1(gReq, gRes, new URL('http://localhost/v1/events/stream'), principal, {})
  // hello was written and paused the pacer; ev_2..ev_4 are still queued.
  assert.equal(gRes.output().includes('QUEUED_PRIVATE_B1_1'), false)
  bots.b1.private = true
  gRes.resumeDrain()
  assert.equal(gRes.output().includes('QUEUED_PRIVATE_B1_1'), false, 'queued b1 replay frame dropped after privacy flip')
  assert.equal(gRes.output().includes('QUEUED_PRIVATE_B1_2'), false, 'second queued b1 replay frame dropped after privacy flip')
  assert.equal(gRes.output().includes('QUEUED_PUBLIC_B2'), true, 'unrelated public bot b2 replay frame still delivered')
  rt.apiEmitGlobal('notice.info', { botId: 'b1', text: 'LIVE_PRIVATE_B1' })
  assert.equal(gRes.output().includes('LIVE_PRIVATE_B1'), false, 'live b1 event never leaks')
  gReq.emit('close')

  // 2. Filtered global SSE (?botId=b1) terminates stream when b1 turns private mid-drain.
  bots.b1.private = false
  const fReq = Object.assign(new EventEmitter(), { method: 'GET', headers: { 'last-event-id': 'ev_1' } })
  const fRes = makePausedRes()
  await routes.handleV1(fReq, fRes, new URL('http://localhost/v1/events/stream?botId=b1'), principal, {})
  bots.b1.private = true
  fRes.resumeDrain()
  assert.equal(fRes.writableEnded, true, 'filtered global stream terminates immediately when target bot turns private')
  assert.equal(fRes.output().includes('QUEUED_PRIVATE_B1_1'), false)
  assert.equal(clients.size, 0)

  // 3. Run SSE (/v1/runs/:id/events): terminates on both queued replay drain AND live events when b1 turns private.
  bots.b1.private = false
  replayEvents = [
    { id: 'r1', event: 'delta', data: { text: 'PUBLIC_BEFORE_FLIP' } },
    { id: 'r2', event: 'delta', data: { text: 'QUEUED_RUN_SECRET' } },
  ]
  const rReq = Object.assign(new EventEmitter(), { method: 'GET', headers: {} })
  const rRes = makePausedRes()
  await routes.handleV1(rReq, rRes, new URL('http://localhost/v1/runs/run_bot/events'), principal, {})
  assert.equal(rRes.output().includes('PUBLIC_BEFORE_FLIP'), true)
  assert.equal(rRes.output().includes('QUEUED_RUN_SECRET'), false)
  bots.b1.private = true
  rRes.resumeDrain()
  assert.equal(rRes.writableEnded, true, 'run SSE terminates on drain when target bot became private')
  assert.equal(rRes.output().includes('QUEUED_RUN_SECRET'), false, 'queued run replay frame never leaks after privacy flip')
  runListener?.({ id: 'r3', event: 'delta', data: { text: 'LIVE_RUN_SECRET' } })
  assert.equal(rRes.output().includes('LIVE_RUN_SECRET'), false)
  assert.equal(clients.size, 0)

  // 4. Run SSE for a group terminates on live event when group access is lost.
  replayEvents = []
  const grReq = Object.assign(new EventEmitter(), { method: 'GET', headers: {} })
  const grRes = Object.assign(makePausedRes(), { write(chunk) { this._out = (this._out ?? '') + chunk; return true }, output() { return this._out ?? '' } })
  await routes.handleV1(grReq, grRes, new URL('http://localhost/v1/runs/run_grp/events'), principal, {})
  runListener?.({ id: 'g1', event: 'group.message', data: { message: { name: 'Beta', text: 'OK_GROUP' } } })
  assert.equal(grRes.output().includes('OK_GROUP'), true)
  delete rooms.r1
  runListener?.({ id: 'g2', event: 'group.message', data: { message: { name: 'Beta', text: 'FORBIDDEN_GROUP' } } })
  assert.equal(grRes.writableEnded, true, 'group run SSE terminates when group access is lost')
  assert.equal(grRes.output().includes('FORBIDDEN_GROUP'), false)
  assert.equal(clients.size, 0)

  // 5. OpenAI SSE: terminates on queued replay drain AND live events when b1 turns private.
  bots.b1.private = false
  replayEvents = [
    { id: 'o1', event: 'delta', data: { text: 'OAI_PUBLIC_PART' } },
    { id: 'o2', event: 'delta', data: { text: 'OAI_QUEUED_PRIVATE_LEAK' } },
  ]
  const oReq = new Readable({
    autoDestroy: false,
    read() {
      this.push(JSON.stringify({ model: 'dsbot/bot/b1', stream: true, messages: [{ role: 'user', content: 'Hi' }] }))
      this.push(null)
    },
  })
  oReq.method = 'POST'
  oReq.headers = {}
  const oRes = makePausedRes()
  await openai.handleOpenAi(oReq, oRes, new URL('http://localhost/compat/openai/v1/chat/completions'), principal, {})
  assert.equal(oRes.output().includes('OAI_QUEUED_PRIVATE_LEAK'), false)
  bots.b1.private = true
  oRes.resumeDrain()
  assert.equal(oRes.writableEnded, true, 'OpenAI SSE terminates on drain when target bot became private')
  assert.equal(oRes.output().includes('OAI_QUEUED_PRIVATE_LEAK'), false, 'queued OpenAI replay chunk never leaks after privacy flip')
  runListener?.({ id: 'o3', event: 'delta', data: { text: 'OAI_LIVE_PRIVATE_LEAK' } })
  assert.equal(oRes.output().includes('OAI_LIVE_PRIVATE_LEAK'), false)
  assert.equal(clients.size, 0)
  // Every torn-down stream flushed its finish/close, which is what detaches
  // the token listener now that revocation survives end() by design.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(counter.live(), 0)
})

test('cross-process api-tokens.json edit between auth and waitForRun/openSse registration is caught immediately', async t => {
  const { home, bots, auth, counter, runs, routes } = longWaitHarness(t)
  const tok1 = auth.createToken({ name: 'WaitCatchUp', scopes: ['read', 'message'], targetScope: 'all_public' })
  const p1 = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok1.token}` }, socket: { remoteAddress: 'local' } })).token
  const started = await runs.startBotRun({ principal: p1, bot: bots.b1, text: 'wait gap', mode: 'chat' })

  // No onTokenChange listener is registered yet, so fs.watch is inactive.
  assert.equal(counter.live(), 0)
  // Another process revokes tok1 directly on disk BEFORE waitForRun subscribes.
  const tokensPath = join(home, 'api-tokens.json')
  const entries = JSON.parse(readFileSync(tokensPath, 'utf8'))
  entries.find(e => e.keyId === tok1.meta.keyId).revoked = true
  writeFileSync(tokensPath, JSON.stringify(entries, null, 2))

  const startMs = performance.now()
  await assert.rejects(
    () => runs.waitForRun(started.run.runId, 30, { principal: p1 }),
    error => error.status === 401 && error.code === 'api/unauthorized',
  )
  assert.ok(performance.now() - startMs < 2_000, 'waitForRun catches external disk revoke immediately on entry')
  assert.equal(counter.live(), 0)

  // Same gap for SSE: external edit between authenticate() and openSse() registration.
  const tok2 = auth.createToken({ name: 'SseCatchUp', scopes: ['read', 'message'], targetScope: 'all_public' })
  const p2 = (await auth.authenticate({ headers: { host: 'localhost', authorization: `Bearer ${tok2.token}` }, socket: { remoteAddress: 'local' } })).token
  assert.equal(counter.live(), 0)
  const entries2 = JSON.parse(readFileSync(tokensPath, 'utf8'))
  entries2.find(e => e.keyId === tok2.meta.keyId).scopes = ['read']
  writeFileSync(tokensPath, JSON.stringify(entries2, null, 2))

  const req = Object.assign(new EventEmitter(), { method: 'GET', headers: {} })
  let out = ''
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writableLength: 0,
    destroyed: false,
    writeHead() {},
    write(v) { out += v },
    end() {
      this.writableEnded = true
      queueMicrotask(() => {
        this.emit('finish')
        this.emit('close')
      })
    },
    destroy() { this.destroyed = true },
  })
  await routes.handleV1(req, res, new URL('http://localhost/v1/events/stream'), p2, {})
  assert.equal(res.writableEnded, true, 'SSE catches external disk scope change immediately on registration')
  assert.equal(out.includes('event: hello'), false, 'no hello frame sent to externally changed token')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(counter.live(), 0, 'no listener leak when closing on registration catch-up')
})

test('principal.isCurrent() and currentError() perform zero statSync and zero JSON.stringify calls while tokenWatcher is active', async t => {
  const { rt, auth, runs, clients, sseLeases } = streamHarness(t)
  const created = auth.createToken({ name: 'FastPath', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const principal = checked.token
  await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal })

  const statSpy = t.mock.method(fs, 'statSync')
  const stringifySpy = t.mock.method(JSON, 'stringify')
  for (let i = 0; i < 100; i += 1) {
    assert.equal(principal.isCurrent(), true)
    assert.equal(principal.currentError(), null)
  }
  assert.equal(statSpy.mock.callCount(), 0, 'no statSync calls while tokenWatcher is active')
  assert.equal(stringifySpy.mock.callCount(), 0, 'no JSON.stringify calls while tokenWatcher is active')
})

test('currentError() falls back to syncTokensIfChangedSync when fs.watch fails or closes', async t => {
  // 1. fs.watch throws on startup (tokenWatcher stays null).
  {
    const { home, auth } = streamHarness(t)
    const watchMock = t.mock.method(fs, 'watch', () => {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    })
    const created = auth.createToken({ name: 'WatchThrows', scopes: ['read', 'message'], targetScope: 'all_public' })
    const principal = (await auth.authenticate({
      headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
      socket: { remoteAddress: 'local' },
    })).token
    const off = auth.onTokenChange(() => {})
    t.after(off)
    assert.equal(watchMock.mock.callCount(), 1)

    const tokensPath = join(home, 'api-tokens.json')
    const entries = JSON.parse(readFileSync(tokensPath, 'utf8'))
    entries[0].revoked = true
    writeFileSync(tokensPath, JSON.stringify(entries, null, 2))

    const err = principal.currentError()
    assert.deepEqual(err, { status: 401, code: 'api/unauthorized', message: 'API token was revoked' })
    watchMock.mock.restore()
  }

  // 2. Active watcher emits 'close' later (tokenWatcher becomes null).
  {
    const { home, auth } = streamHarness(t)
    const fakeWatcher = Object.assign(new EventEmitter(), {
      close() { this.emit('close') },
      unref() {},
    })
    const watchMock = t.mock.method(fs, 'watch', () => fakeWatcher)
    const created = auth.createToken({ name: 'WatchCloses', scopes: ['read', 'message'], targetScope: 'all_public' })
    const principal = (await auth.authenticate({
      headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
      socket: { remoteAddress: 'local' },
    })).token
    const off = auth.onTokenChange(() => {})
    t.after(off)
    assert.equal(watchMock.mock.callCount(), 1)

    fakeWatcher.emit('close')
    const tokensPath = join(home, 'api-tokens.json')
    const entries = JSON.parse(readFileSync(tokensPath, 'utf8'))
    entries[0].paused = true
    writeFileSync(tokensPath, JSON.stringify(entries, null, 2))

    const err = principal.currentError()
    assert.deepEqual(err, { status: 403, code: 'api/token-paused', message: 'This API token is paused' })
  }
})

test('TTL fallback performs a single statSync after 5s and rejects post-TTL chunk synchronously when fs.watch misses an edit', async t => {
  const { home, rt, auth, counter, runs, clients, sseLeases } = streamHarness(t)
  // Install a silent watcher that never delivers fs.watch events.
  const fakeWatcher = Object.assign(new EventEmitter(), {
    close() { this.emit('close') },
    unref() {},
  })
  t.mock.method(fs, 'watch', () => fakeWatcher)

  let now = Date.now()
  t.mock.method(Date, 'now', () => now)

  const created = auth.createToken({ name: 'MissedWatch', scopes: ['read', 'message'], targetScope: 'all_public' })
  const principal = (await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })).token
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal })
  assert.equal(stream.res.writableEnded, false)

  // Externally revoke the token on disk while the silent watcher emits nothing.
  const tokensPath = join(home, 'api-tokens.json')
  const entries = JSON.parse(readFileSync(tokensPath, 'utf8'))
  entries[0].revoked = true
  writeFileSync(tokensPath, JSON.stringify(entries, null, 2))

  const statSpy = t.mock.method(fs, 'statSync')
  // Within the TTL window, isCurrent() stays purely in-memory with zero statSync.
  now += 4_999
  assert.equal(principal.isCurrent(), true)
  assert.equal(statSpy.mock.callCount(), 0)
  assert.equal(stream.res.writableEnded, false)

  // Once the 5s TTL elapses, isCurrent() performs a single synchronous statSync
  // check, catches the missed edit BEFORE flushing the post-TTL chunk, and
  // closes the invalidated stream immediately.
  now += 1
  assert.equal(principal.isCurrent(), false, 'post-TTL check rejects revoked token synchronously before chunk write')
  assert.equal(statSpy.mock.callCount(), 1, 'TTL fallback runs a single statSync once per 5s window')
  assert.equal(stream.res.writableEnded, true, 'TTL fallback closes the invalidated stream synchronously')
  assert.equal(clients.size, 0)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(counter.live(), 0)
})

test('assertPrincipalCurrent and assertRunAuthorized invoke currentError once with { force: true } and fall back to isCurrent with { force: true } when absent', async t => {
  // 1. assertPrincipalCurrent with currentError present
  let errCalls = 0
  let errOpts
  let curCalls = 0
  assertPrincipalCurrent({
    currentError: (opts) => { errCalls += 1; errOpts = opts; return null },
    isCurrent: () => { curCalls += 1; return true },
  })
  assert.equal(errCalls, 1)
  assert.deepEqual(errOpts, { force: true }, 'assertPrincipalCurrent passes { force: true } to currentError')
  assert.equal(curCalls, 0)

  // 2. assertPrincipalCurrent falls back to isCurrent when currentError is absent
  let fallbackCalls = 0
  let fallbackOpts
  assert.throws(
    () => assertPrincipalCurrent({ isCurrent: (opts) => { fallbackCalls += 1; fallbackOpts = opts; return false } }),
    error => error.status === 403 && error.code === 'api/token-changed',
  )
  assert.equal(fallbackCalls, 1)
  assert.deepEqual(fallbackOpts, { force: true }, 'assertPrincipalCurrent passes { force: true } to fallback isCurrent')

  // 3. assertRunAuthorized (via waitForRun) with currentError present vs absent
  const { bots, auth, runs } = longWaitHarness(t)
  const tok = auth.createToken({ name: 'SingleCheck', scopes: ['read', 'message'], targetScope: 'all_public' })
  const realPrincipal = (await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${tok.token}` },
    socket: { remoteAddress: 'local' },
  })).token
  const started = await runs.startBotRun({ principal: realPrincipal, bot: bots.b1, text: 'check once', mode: 'chat' })

  let runErrCalls = 0
  let runErrOpts
  let runCurCalls = 0
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    () => runs.waitForRun(started.run.runId, 1, {
      principal: {
        ...realPrincipal,
        currentError: (opts) => { runErrCalls += 1; runErrOpts = opts; return null },
        isCurrent: () => { runCurCalls += 1; return true },
      },
      signal: ac.signal,
    }),
    error => error.code === 'api/client-closed',
  )
  assert.equal(runErrCalls, 1, 'assertRunAuthorized calls currentError once')
  assert.deepEqual(runErrOpts, { force: true }, 'assertRunAuthorized passes { force: true } to currentError')
  assert.equal(runCurCalls, 0, 'assertRunAuthorized does not call isCurrent when currentError exists')

  let runFallbackCalls = 0
  let runFallbackOpts
  const { currentError: _omitted, ...principalWithoutCurrentError } = realPrincipal
  await assert.rejects(
    () => runs.waitForRun(started.run.runId, 1, {
      principal: {
        ...principalWithoutCurrentError,
        isCurrent: (opts) => { runFallbackCalls += 1; runFallbackOpts = opts; return false },
      },
    }),
    error => error.status === 403 && error.code === 'api/token-changed',
  )
  assert.equal(runFallbackCalls, 1, 'assertRunAuthorized falls back to isCurrent when currentError is absent')
  assert.deepEqual(runFallbackOpts, { force: true }, 'assertRunAuthorized passes { force: true } to fallback isCurrent')
})

test('one-shot auth boundaries force sync check even when another SSE stream holds an active tokenWatcher', async t => {
  const { home, rt, auth, runs, clients, sseLeases } = streamHarness(t)
  // Silent watcher so fs.watch never delivers cross-process edits.
  const fakeWatcher = Object.assign(new EventEmitter(), {
    close() { this.emit('close') },
    unref() {},
  })
  t.mock.method(fs, 'watch', () => fakeWatcher)

  const tokA = auth.createToken({ name: 'StreamA', scopes: ['read', 'message'], targetScope: 'all_public' })
  const tokB = auth.createToken({ name: 'StreamB', scopes: ['read', 'message'], targetScope: 'all_public' })
  const principalA = (await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${tokA.token}` },
    socket: { remoteAddress: 'local' },
  })).token
  const principalB = (await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${tokB.token}` },
    socket: { remoteAddress: 'local' },
  })).token

  // Client A keeps an active SSE stream so tokenWatcher is non-null.
  const streamA = await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal: principalA })
  assert.equal(streamA.res.writableEnded, false)

  // Another process revokes token B on disk right after principalB authenticated.
  const tokensPath = join(home, 'api-tokens.json')
  const entries = JSON.parse(readFileSync(tokensPath, 'utf8'))
  const entryB = entries.find(e => e.keyId === tokB.meta.keyId)
  entryB.revoked = true
  writeFileSync(tokensPath, JSON.stringify(entries, null, 2))

  // 1. assertPrincipalCurrent immediately rejects token B despite active watcher.
  assert.throws(
    () => assertPrincipalCurrent(principalB),
    error => error.status === 401 && error.code === 'api/unauthorized',
  )

  // 2. Opening a second SSE stream with a freshly revoked token closes before hello.
  const tokC = auth.createToken({ name: 'StreamC', scopes: ['read', 'message'], targetScope: 'all_public' })
  const principalC = (await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${tokC.token}` },
    socket: { remoteAddress: 'local' },
  })).token
  const entries2 = JSON.parse(readFileSync(tokensPath, 'utf8'))
  const entryC = entries2.find(e => e.keyId === tokC.meta.keyId)
  entryC.revoked = true
  writeFileSync(tokensPath, JSON.stringify(entries2, null, 2))

  const streamC = await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal: principalC })
  assert.equal(streamC.res.writableEnded, true, 'revoked token stream closes immediately before emitting hello')
  assert.equal(streamC.output().includes('event: hello'), false, 'revoked token stream never emits hello or replay frames')
})

test('failed or closed tokenWatcher retries creation after WATCHER_RETRY_MS while streams remain open', async t => {
  const { auth } = streamHarness(t)

  let now = Date.now()
  t.mock.method(Date, 'now', () => now)

  let attempts = 0
  const recoveredWatcher = Object.assign(new EventEmitter(), {
    close() { this.emit('close') },
    unref() {},
  })
  const watchMock = t.mock.method(fs, 'watch', () => {
    attempts += 1
    if (attempts === 1) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    return recoveredWatcher
  })

  const created = auth.createToken({ name: 'WatcherRetry', scopes: ['read', 'message'], targetScope: 'all_public' })
  const principal = (await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })).token
  const off = auth.onTokenChange(() => {})
  t.after(off)
  assert.equal(watchMock.mock.callCount(), 1)

  // Before retry interval elapses, falls back to statSync without recreating watcher.
  const statSpy = t.mock.method(fs, 'statSync')
  now += 4_999
  assert.equal(principal.isCurrent(), true)
  assert.equal(watchMock.mock.callCount(), 1)
  assert.equal(statSpy.mock.callCount(), 1)

  // Once WATCHER_RETRY_MS elapses, next sync recreates watcher and subsequent checks use zero statSync.
  now += 1
  assert.equal(principal.isCurrent(), true)
  assert.equal(watchMock.mock.callCount(), 2)
  const statsAfterRecover = statSpy.mock.callCount()
  for (let i = 0; i < 10; i += 1) {
    assert.equal(principal.isCurrent(), true)
  }
  assert.equal(statSpy.mock.callCount(), statsAfterRecover, 'recovered watcher restores zero-statSync hot path')
})

test('rejected updateToken does not partially mutate in-memory entry or desync cached fingerprint', async t => {
  const { auth } = streamHarness(t)
  const created = auth.createToken({ name: 'Atomic', scopes: ['read', 'message'], targetScope: 'all_public' })
  const principal = (await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })).token

  // Patch modifies name + scopes before failing validation on maxConcurrentRuns = 0.
  assert.throws(
    () => auth.updateToken(created.meta.keyId, { name: 'Mutated', scopes: ['read'], maxConcurrentRuns: 0 }),
    error => error.code === 'bot/invalid',
  )

  // In-memory entry and indexed fingerprint must remain unchanged.
  const listed = auth.listTokens().find(item => item.keyId === created.meta.keyId)
  assert.equal(listed.name, 'Atomic')
  assert.deepEqual(listed.scopes, ['read', 'message'])
  assert.equal(principal.currentError(), null)

  // A subsequent valid scope narrowing must immediately invalidate existing principal.
  auth.updateToken(created.meta.keyId, { scopes: ['read'] })
  assert.deepEqual(principal.currentError(), {
    status: 403,
    code: 'api/token-changed',
    message: 'Token authorization changed',
  })
})

test('principalByKeyId forces sync check under an active silent tokenWatcher', async t => {
  const { home, rt, auth, runs, clients, sseLeases } = streamHarness(t)
  const fakeWatcher = Object.assign(new EventEmitter(), {
    close() { this.emit('close') },
    unref() {},
  })
  t.mock.method(fs, 'watch', () => fakeWatcher)

  const tokA = auth.createToken({ name: 'WatcherHolder', scopes: ['read'], targetScope: 'all_public' })
  const tokB = auth.createToken({ name: 'DeferredTarget', scopes: ['read', 'message'], targetScope: 'all_public' })
  const principalA = (await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${tokA.token}` },
    socket: { remoteAddress: 'local' },
  })).token

  // Keep tokenWatcher active via an unrelated SSE stream.
  const streamA = await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal: principalA })
  assert.equal(streamA.res.writableEnded, false)

  const tokensPath = join(home, 'api-tokens.json')

  // 1. Cross-process scope narrowing is immediately reflected by principalByKeyId.
  const narrowed = JSON.parse(readFileSync(tokensPath, 'utf8'))
  narrowed.find(e => e.keyId === tokB.meta.keyId).scopes = ['read']
  writeFileSync(tokensPath, JSON.stringify(narrowed, null, 2))
  const narrowedPrincipal = auth.principalByKeyId(tokB.meta.keyId)
  assert.ok(narrowedPrincipal)
  assert.equal(narrowedPrincipal.hasScope('read'), true)
  assert.equal(narrowedPrincipal.hasScope('message'), false)

  // 2. Cross-process pause causes principalByKeyId to return null.
  const paused = JSON.parse(readFileSync(tokensPath, 'utf8'))
  paused.find(e => e.keyId === tokB.meta.keyId).paused = true
  writeFileSync(tokensPath, JSON.stringify(paused, null, 2))
  assert.equal(auth.principalByKeyId(tokB.meta.keyId), null)

  // 3. Cross-process revocation causes principalByKeyId to return null.
  const revoked = JSON.parse(readFileSync(tokensPath, 'utf8'))
  const entryB = revoked.find(e => e.keyId === tokB.meta.keyId)
  entryB.paused = false
  entryB.revoked = true
  writeFileSync(tokensPath, JSON.stringify(revoked, null, 2))
  assert.equal(auth.principalByKeyId(tokB.meta.keyId), null)
})

test('createToken, updateToken, and revokeToken roll back in-memory state and index when saveTokens and reloadTokens fail', async t => {
  const { home, auth } = streamHarness(t)
  const tokensPath = join(home, 'api-tokens.json')

  const created = auth.createToken({ name: 'Original', scopes: ['read', 'message'], targetScope: 'all_public' })
  const principal = (await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })).token

  // Fail both renameSync (saveTokens) and subsequent readFileSync (catch-block reloadTokens).
  let failReads = false
  const origReadFileSync = fs.readFileSync
  const readMock = t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (failReads && target === tokensPath) {
      throw Object.assign(new Error('locked'), { code: 'EPERM' })
    }
    return origReadFileSync.call(fs, target, ...args)
  })
  const renameMock = t.mock.method(fs, 'renameSync', () => {
    failReads = true
    throw Object.assign(new Error('no space'), { code: 'ENOSPC' })
  })

  // 1. createToken write failure leaves no ghost entry.
  assert.throws(
    () => auth.createToken({ name: 'Ghost', scopes: ['read'], targetScope: 'all_public' }),
    error => error.code === 'ENOSPC',
  )
  failReads = false
  assert.equal(auth.listTokens().length, 1)

  // 2. updateToken write + reload double-failure preserves original entry and fingerprint.
  assert.throws(
    () => auth.updateToken(created.meta.keyId, { name: 'Unpersisted', scopes: ['read'] }),
    error => error.code === 'ENOSPC',
  )
  // Even while reads remain locked, in-memory principal and lookup reflect the untouched original entry.
  assert.equal(principal.currentError(), null)
  const afterFailedUpdate = auth.principalByKeyId(created.meta.keyId)
  assert.ok(afterFailedUpdate)
  assert.equal(afterFailedUpdate.hasScope('message'), true)
  failReads = false

  // 3. revokeToken write + reload double-failure preserves active token in memory and index.
  assert.throws(
    () => auth.revokeToken(created.meta.keyId),
    error => error.code === 'ENOSPC',
  )
  assert.equal(principal.currentError({ force: true }), null)
  assert.ok(auth.principalByKeyId(created.meta.keyId))

  // Restore disk I/O and verify subsequent real update still invalidates the existing principal.
  failReads = false
  renameMock.mock.restore()
  readMock.mock.restore()
  auth.updateToken(created.meta.keyId, { scopes: ['read'] })
  assert.deepEqual(principal.currentError(), {
    status: 403,
    code: 'api/token-changed',
    message: 'Token authorization changed',
  })
})

test('indexTokenEntry preserves first-match duplicate keyId precedence matching rebuildTokenIndex', async t => {
  const { home, auth } = streamHarness(t)

  const created = auth.createToken({ name: 'First', scopes: ['read', 'message'], targetScope: 'all_public' })
  const tokensPath = join(home, 'api-tokens.json')
  const entries = JSON.parse(readFileSync(tokensPath, 'utf8'))
  const duplicate = { ...entries[0], name: 'Second', revoked: false }
  entries[0].revoked = true
  entries.push(duplicate)
  writeFileSync(tokensPath, JSON.stringify(entries, null, 2))

  // Force reload so rebuildTokenIndex() indexes entries[0] (revoked).
  auth.listTokens({ includeRevoked: true })
  assert.equal(auth.principalByKeyId(created.meta.keyId), null)

  // updateToken selects entries[1] (first non-revoked), but indexTokenEntry must not
  // overwrite entries[0] in tokensByKeyId.
  auth.updateToken(created.meta.keyId, { name: 'SecondUpdated' })
  assert.equal(auth.principalByKeyId(created.meta.keyId), null)
})

test('watcher transient read failure schedules bounded retry and closes stream once lock clears', async t => {
  const { home, rt, auth, counter, runs, clients, sseLeases } = streamHarness(t)

  let watchCallback = null
  const fakeWatcher = Object.assign(new EventEmitter(), {
    close() { this.emit('close') },
    unref() {},
  })
  t.mock.method(fs, 'watch', (_dir, _opts, cb) => {
    watchCallback = cb
    return fakeWatcher
  })

  const created = auth.createToken({ name: 'TransientLock', scopes: ['read', 'message'], targetScope: 'all_public' })
  const principal = (await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })).token
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, sseLeases, principal })
  assert.equal(stream.res.writableEnded, false)
  assert.equal(typeof watchCallback, 'function')

  // Externally revoke the token on disk, then simulate 2 transient EPERM locks
  // on async reads before succeeding on the 3rd attempt.
  const tokensPath = join(home, 'api-tokens.json')
  const entries = JSON.parse(readFileSync(tokensPath, 'utf8'))
  entries[0].revoked = true
  writeFileSync(tokensPath, JSON.stringify(entries, null, 2))

  let asyncTokenReads = 0
  const origReadFile = fs.promises.readFile
  t.mock.method(fs.promises, 'readFile', async (target, ...args) => {
    if (target === tokensPath) {
      asyncTokenReads += 1
      if (asyncTokenReads <= 2) {
        throw Object.assign(new Error('transient lock'), { code: 'EPERM' })
      }
    }
    return origReadFile.call(fs.promises, target, ...args)
  })

  // Deliver a single fs.watch event; bounded retries must recover without
  // needing another watcher event or waiting for the 5s TTL.
  watchCallback('change', 'api-tokens.json')

  const deadline = performance.now() + 2_500
  while (!stream.res.writableEnded && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(asyncTokenReads, 3, 'watcher retried transient read failure until it succeeded')
  assert.equal(stream.res.writableEnded, true, 'stream closed once retried async reload succeeded')
  assert.equal(clients.size, 0)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(counter.live(), 0)
})

test('silent-watcher waitForRun and createSseEnder socket attach immediately reject cross-process revoked tokens', async t => {
  // 1. waitForRun under an active silent watcher rejects a token revoked right
  //    after reloadTokensAsync() resolves and before assertRunAuthorized() runs.
  {
    const { home, bots, auth, runs } = longWaitHarness(t)
    const fakeWatcher = Object.assign(new EventEmitter(), {
      close() { this.emit('close') },
      unref() {},
    })
    t.mock.method(fs, 'watch', () => fakeWatcher)

    const tokA = auth.createToken({ name: 'WatcherHolder', scopes: ['read'], targetScope: 'all_public' })
    const tokB = auth.createToken({ name: 'WaitTarget', scopes: ['read', 'message'], targetScope: 'all_public' })
    const principalB = (await auth.authenticate({
      headers: { host: 'localhost', authorization: `Bearer ${tokB.token}` },
      socket: { remoteAddress: 'local' },
    })).token
    const started = await runs.startBotRun({ principal: principalB, bot: bots.b1, text: 'wait revoked', mode: 'chat' })

    // Keep tokenWatcher active via an unrelated listener.
    const off = auth.onTokenChange(() => {})
    t.after(off)
    assert.ok(tokA.meta.keyId)

    // Revoke token B on disk right after reloadTokensAsync() resolves so only
    // assertRunAuthorized()'s { force: true } check can catch it.
    const tokensPath = join(home, 'api-tokens.json')
    const origReloadAsync = auth.reloadTokensAsync
    auth.reloadTokensAsync = async (...args) => {
      const result = await origReloadAsync(...args)
      const entries = JSON.parse(readFileSync(tokensPath, 'utf8'))
      entries.find(e => e.keyId === tokB.meta.keyId).revoked = true
      writeFileSync(tokensPath, JSON.stringify(entries, null, 2))
      return result
    }

    await assert.rejects(
      () => runs.waitForRun(started.run.runId, 1, { principal: principalB }),
      error => error.status === 401 && error.code === 'api/unauthorized',
    )
  }

  // 2. createSseEnder onSocketAttach under an active silent watcher destroys a
  //    pipelined response and socket before queued bytes flush.
  {
    const { home, auth } = streamHarness(t)
    const fakeWatcher = Object.assign(new EventEmitter(), {
      close() { this.emit('close') },
      unref() {},
    })
    t.mock.method(fs, 'watch', () => fakeWatcher)

    const tokB = auth.createToken({ name: 'PipelinedTarget', scopes: ['read'], targetScope: 'all_public' })
    const principalB = (await auth.authenticate({
      headers: { host: 'localhost', authorization: `Bearer ${tokB.token}` },
      socket: { remoteAddress: 'local' },
    })).token

    // Keep tokenWatcher active via an unrelated listener.
    const off = auth.onTokenChange(() => {})
    t.after(off)

    const fakeSocket = { destroyed: false, destroy() { this.destroyed = true } }
    const req = { socket: fakeSocket }
    const res = Object.assign(new EventEmitter(), {
      socket: null,
      writableEnded: false,
      writableFinished: false,
      destroyed: false,
      closed: false,
      destroy() { this.destroyed = true },
    })
    let released = false
    const lease = {
      release() { released = true },
      onRelease() {},
    }
    const ender = createSseEnder({
      res,
      req,
      lease,
      isCurrent: opts => principalB.isCurrent(opts),
    })
    t.after(() => ender.cancel())
    assert.equal(ender.isPreFlush(), true)

    // Cross-process revoke on disk while silent watcher emits nothing.
    const tokensPath = join(home, 'api-tokens.json')
    const entries = JSON.parse(readFileSync(tokensPath, 'utf8'))
    entries.find(e => e.keyId === tokB.meta.keyId).revoked = true
    writeFileSync(tokensPath, JSON.stringify(entries, null, 2))

    // Simulate ServerResponse.assignSocket() firing 'socket' synchronously
    // right before _flush().
    res.socket = fakeSocket
    res.emit('socket', fakeSocket)
    assert.equal(res.destroyed, true, 'onSocketAttach destroys pipelined response when token is revoked cross-process')
    assert.equal(fakeSocket.destroyed, true, 'onSocketAttach destroys shared socket before queued bytes flush')
    assert.equal(released, true, 'onSocketAttach releases SSE lease')
  }
})
