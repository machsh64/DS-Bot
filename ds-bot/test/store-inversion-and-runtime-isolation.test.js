import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createRuntime } from '../index.js'
import { cleanup } from './cleanup.js'
import { fakeContext as bootFakeContext } from './fake-ctx.js'
import * as mcpLazy from '../src/host/mcp-lazy.js'
import { createPrefixTracker, isSessionPrefixWarm } from '../src/host/cache-prefix.js'
import { install as installApi } from '../src/host/api/index.js'
import { createMcpHandler } from '../src/host/api/mcp.js'
import { createOpenAiHandler } from '../src/host/api/openai.js'
import { createApiRoutes, createBodyBudget, inFlightBodyBytesNow, readBodyBuffer } from '../src/host/api/routes.js'
import weixin from '../src/host/im/platforms/weixin.js'
import {
  cleanEnv,
  createSearchDirCache,
  findEngineExecutableForLaunch,
  findExecutable,
  isBundledExecutable,
  probeEnv,
  probeSignIn,
  refreshSearchDirs,
  resetSearchDirCache,
} from '../src/host/local-agents/discover.js'
import { convertOfficeToPdf, createOfficeConversionState } from '../src/host/workspace-panel.js'

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup(t, () => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fakeContext() {
  const disposers = []
  const listeners = new Map()
  return {
    on(event, fn) {
      let list = listeners.get(event)
      if (!list) {
        list = new Set()
        listeners.set(event, list)
      }
      list.add(fn)
      return () => list.delete(fn)
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return () => {
        const idx = disposers.indexOf(cleanup)
        if (idx >= 0) disposers.splice(idx, 1)
        if (typeof cleanup === 'function') cleanup()
      }
    },
    async dispose() {
      for (const fn of disposers.splice(0).reverse()) {
        await fn()
      }
      listeners.clear()
    },
    workspaceRegistry: {
      archiveSession: async () => {},
    },
  }
}

test('cache-prefix createPrefixTracker isolates concurrent runtimes and clears state on dispose', () => {
  const trackerA = createPrefixTracker()
  const trackerB = createPrefixTracker()
  const now = Date.now()
  const routeMessage = { source: { provider: 'openai', model: 'gpt-4o-dispose-test' } }

  // Populate sentBySession, retentionByRoute (via an expiry sample), and cacheReadsByRoute (via cacheReadTokens > 0) on trackerA.
  const msgs1 = [{ role: 'user', content: 'hello from A' }]
  const msgs2 = [...msgs1, { role: 'assistant', content: 'reply 1' }, { role: 'user', content: 'turn 2' }]
  const msgs3 = [...msgs2, { role: 'assistant', content: 'reply 2' }, { role: 'user', content: 'turn 3' }]
  trackerA.noteSentRequest('sess-shared', { provider: 'openai', model: 'gpt-4o-dispose-test', messages: msgs1 }, { now: now - 30 * 60 * 1000, atSeq: 1 })
  trackerA.noteSentRequest('sess-shared', { provider: 'openai', model: 'gpt-4o-dispose-test', messages: msgs2 }, { now: now - 15 * 60 * 1000, atSeq: 3 })
  trackerA.noteSentRequest('sess-shared', { provider: 'openai', model: 'gpt-4o-dispose-test', messages: msgs3 }, { now: now - 10 * 60 * 1000, atSeq: 5 })

  const events = [
    { type: 'system/message', time: now - 32 * 60 * 1000 },
    { type: 'step/start', time: now - 30 * 60 * 1000 },
    { type: 'assistant/message', time: now - 29 * 60 * 1000, data: { message: routeMessage, usage: { inputTokens: 12_000, cacheReadTokens: 0 } } },
    { type: 'step/start', time: now - 15 * 60 * 1000 },
    { type: 'assistant/message', time: now - 14 * 60 * 1000, data: { message: routeMessage, usage: { inputTokens: 12_000, cacheReadTokens: 0 } } },
    { type: 'step/start', time: now - 10 * 60 * 1000 },
    { type: 'assistant/message', time: now - 9 * 60 * 1000, data: { message: routeMessage, usage: { inputTokens: 12_000, cacheReadTokens: 4_000 } } },
  ]
  const sharedSession = {
    id: 'sess-shared',
    seq: events.length,
    eventAt: seq => events[seq],
  }
  trackerA.observeCacheRetention(sharedSession)

  // Also keep an unconsumed tombstone send and an unconsumed real send so pendingStone and pendingReal are both non-zero before dispose().
  const bytesBeforePending = trackerA.stats().bytes
  const manyMsgs = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `m${i}` }))
  trackerA.noteSentRequest('sess-pending-stone', { provider: 'openai', model: 'gpt-4o-dispose-test', messages: manyMsgs }, { now, maxBytes: bytesBeforePending + 600 })
  trackerA.noteSentRequest('sess-pending-real', { provider: 'openai', model: 'gpt-4o-dispose-test', messages: msgs1 }, { now })

  const statsABefore = trackerA.stats()
  const statsBBefore = trackerB.stats()
  assert.ok(statsABefore.sessions >= 2)
  assert.ok(statsABefore.pendingReal > 0, 'pendingReal must be non-zero before dispose()')
  assert.ok(statsABefore.pendingStone > 0, 'pendingStone must be non-zero before dispose()')
  assert.equal(statsABefore.retentionRoutes, 1)
  assert.equal(statsABefore.cacheReadRoutes, 1)
  assert.ok(statsABefore.sendSeq > 0)
  assert.ok(statsABefore.bytes > 0)
  assert.equal(statsBBefore.sessions, 0)
  assert.equal(statsBBefore.pendingReal, 0)
  assert.equal(statsBBefore.pendingStone, 0)
  assert.equal(statsBBefore.retentionRoutes, 0)
  assert.equal(statsBBefore.cacheReadRoutes, 0)

  trackerA.dispose()
  const statsAAfter = trackerA.stats()
  assert.equal(statsAAfter.sessions, 0)
  assert.equal(statsAAfter.pendingReal, 0)
  assert.equal(statsAAfter.pendingStone, 0)
  assert.equal(statsAAfter.retentionRoutes, 0)
  assert.equal(statsAAfter.cacheReadRoutes, 0)
  assert.equal(statsAAfter.sendSeq, 0)
  assert.equal(statsAAfter.bytes, 0)

  // Reusing the same tracker instance with the same session object reference after
  // dispose() must re-ingest historical retention evidence rather than skipping it
  // via a stale retentionScans WeakMap cursor.
  trackerA.noteSentRequest('sess-shared', { provider: 'openai', model: 'gpt-4o-dispose-test', messages: msgs1 }, { now: now - 30 * 60 * 1000, atSeq: 1 })
  trackerA.noteSentRequest('sess-shared', { provider: 'openai', model: 'gpt-4o-dispose-test', messages: msgs2 }, { now: now - 15 * 60 * 1000, atSeq: 3 })
  trackerA.noteSentRequest('sess-shared', { provider: 'openai', model: 'gpt-4o-dispose-test', messages: msgs3 }, { now: now - 10 * 60 * 1000, atSeq: 5 })
  trackerA.observeCacheRetention(sharedSession)
  const statsAReingest = trackerA.stats()
  assert.equal(statsAReingest.retentionRoutes, 1, 'retentionScans must reset on dispose() so the same session object is re-ingested')
  assert.equal(statsAReingest.cacheReadRoutes, 1, 'cacheReadRoutes must rebuild when re-ingesting the same session object after dispose()')
  trackerA.dispose()
  assert.equal(trackerA.stats().retentionRoutes, 0)
  assert.equal(trackerA.stats().cacheReadRoutes, 0)
})

test('api/routes.js body budget is scoped per runtime instance without cross-runtime interference', async (t) => {
  const budgetA = createBodyBudget()
  const budgetB = createBodyBudget()

  const baselineGlobal = inFlightBodyBytesNow()

  // Hold an in-flight streaming request in budgetA at 90 bytes against a 100-byte limit.
  let finishA
  const reqA = new Readable({ read() {} })
  reqA.headers = { 'content-length': '90' }
  const readA = readBodyBuffer(reqA, 1024, { budgetLimit: 100, budget: budgetA })
  reqA.push(Buffer.alloc(90, 65))

  assert.equal(inFlightBodyBytesNow(budgetA), 90)
  assert.equal(inFlightBodyBytesNow(budgetB), 0)
  assert.equal(inFlightBodyBytesNow(), baselineGlobal + 90)

  // A second request on budgetA exceeding 100 bytes MUST be rejected with 429.
  const reqA2 = Readable.from([Buffer.alloc(20, 66)])
  reqA2.headers = { 'content-length': '20' }
  await assert.rejects(
    readBodyBuffer(reqA2, 1024, { budgetLimit: 100, budget: budgetA }),
    err => err?.status === 429 && err?.code === 'api/payload-budget-exceeded',
  )

  // Meanwhile, budgetB is completely unaffected and accepts 90 bytes cleanly!
  const reqB = Readable.from([Buffer.alloc(90, 67)])
  reqB.headers = { 'content-length': '90' }
  const bufB = await readBodyBuffer(reqB, 1024, { budgetLimit: 100, budget: budgetB })
  assert.equal(bufB.length, 90)
  assert.equal(inFlightBodyBytesNow(budgetB), 0)

  // Finish reqA and verify both budgets and global counter settle back to baseline.
  reqA.push(null)
  finishA = await readA
  assert.equal(finishA.length, 90)
  assert.equal(inFlightBodyBytesNow(budgetA), 0)
  assert.equal(inFlightBodyBytesNow(), baselineGlobal)

  // createApiRoutes exposes distinct budgets per runtime instance and attaches a
  // non-enumerable bodyBudget on service so OpenAI/MCP handlers share the route
  // budget automatically even when callers omit bodyBudget.
  const home1 = tempDir(t, 'ds-bot-api-budget-1-')
  const home2 = tempDir(t, 'ds-bot-api-budget-2-')
  const routes1 = createApiRoutes({ home: home1, state: { bots: {}, rooms: {} } })
  cleanup(t, () => routes1.dispose())
  const routes2 = createApiRoutes({ home: home2, state: { bots: {}, rooms: {} } })
  cleanup(t, () => routes2.dispose())
  assert.notEqual(routes1.bodyBudget, routes2.bodyBudget)
  assert.equal(routes1.service.bodyBudget, routes1.bodyBudget)
  assert.equal(routes2.service.bodyBudget, routes2.bodyBudget)
  assert.equal(Object.keys(routes1.service).includes('bodyBudget'), false)
  assert.equal(routes1.inFlightBodyBytesNow(), 0)
  assert.equal(routes2.inFlightBodyBytesNow(), 0)

  const authStub = { getConfig: () => ({ openaiCompat: true }) }
  const principalStub = { hasScope: () => true }
  const openai1 = createOpenAiHandler({ auth: authStub, service: routes1.service })
  const mcp1 = createMcpHandler({ auth: authStub, service: routes1.service })
  const openai2 = createOpenAiHandler({ auth: authStub, service: routes2.service })

  const oaiReq1 = new Readable({ read() {} })
  oaiReq1.method = 'POST'
  oaiReq1.headers = { 'content-length': '64' }
  const oaiDone1 = openai1.handleOpenAi(
    oaiReq1,
    {},
    new URL('http://localhost/compat/openai/v1/chat/completions'),
    principalStub,
  ).catch(() => {})

  const mcpReq1 = new Readable({ read() {} })
  mcpReq1.method = 'POST'
  mcpReq1.headers = { 'content-length': '48' }
  const mcpDone1 = mcp1.handleMcp(
    mcpReq1,
    {},
    new URL('http://localhost/mcp'),
    principalStub,
  ).catch(() => {})

  const oaiReq2 = new Readable({ read() {} })
  oaiReq2.method = 'POST'
  oaiReq2.headers = { 'content-length': '32' }
  const oaiDone2 = openai2.handleOpenAi(
    oaiReq2,
    {},
    new URL('http://localhost/compat/openai/v1/chat/completions'),
    principalStub,
  ).catch(() => {})

  assert.equal(routes1.inFlightBodyBytesNow(), 64 + 48, 'OpenAI and MCP raw bodies must share routes1.bodyBudget when bodyBudget is omitted')
  assert.equal(routes2.inFlightBodyBytesNow(), 32, 'runtime 2 OpenAI raw body must account strictly against routes2.bodyBudget')

  oaiReq1.push(null)
  mcpReq1.push(null)
  oaiReq2.push(null)
  await Promise.all([oaiDone1, mcpDone1, oaiDone2])
  assert.equal(routes1.inFlightBodyBytesNow(), 0)
  assert.equal(routes2.inFlightBodyBytesNow(), 0)

  // api/index.js install(rt, { bodyBudget }) must forward deps.bodyBudget to
  // createApiRoutes (and transitively to MCP and OpenAI handlers) so multi-runtime
  // deployments can opt into a shared process-wide body budget.
  const sharedBudget = createBodyBudget()
  const makeGateway = async (prefix) => {
    const home = tempDir(t, prefix)
    const ctx = fakeContext()
    cleanup(t, () => ctx.dispose())
    let capturedHandler = null
    const fakeCreateServer = (handler) => {
      capturedHandler = handler
      const srv = new EventEmitter()
      srv.listen = () => { queueMicrotask(() => srv.emit('listening')) }
      srv.address = () => ({ address: '127.0.0.1', port: 17830 })
      srv.close = (cb) => { cb?.() }
      return srv
    }
    const rt = {
      ctx,
      home,
      readOnly: () => undefined,
      state: {
        bots: {},
        rooms: {},
      },
      load: async () => {},
      refresh: async () => {},
      save: () => {},
      warn: () => {},
      onSaved: () => () => {},
      onStoreSync: () => () => {},
    }
    installApi(rt, { createServer: fakeCreateServer, bodyBudget: sharedBudget })
    await rt.apiEndpoint('api-set', { enabled: true, host: '127.0.0.1', port: 17830, openaiCompat: true })
    const created = await rt.apiEndpoint('api-token-create', { name: 'budget-test', scopes: ['message', 'read'] })
    return { handler: capturedHandler, token: created.token }
  }
  const gw1 = await makeGateway('ds-bot-api-install-1-')
  const gw2 = await makeGateway('ds-bot-api-install-2-')
  const makeFakeRes = () => {
    let resolveDone
    const done = new Promise((r) => { resolveDone = r })
    return {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      body: '',
      done,
      once() {},
      writeHead(code) { this.statusCode = code; this.headersSent = true },
      end(chunk) { if (chunk) this.body += String(chunk); this.writableEnded = true; resolveDone() },
    }
  }
  const res1 = makeFakeRes()
  const gwReq1 = new Readable({ read() {} })
  gwReq1.method = 'POST'
  gwReq1.url = '/mcp'
  gwReq1.headers = { host: '127.0.0.1:17830', authorization: `Bearer ${gw1.token}`, 'content-length': '80' }
  gw1.handler(gwReq1, res1)

  const res2 = makeFakeRes()
  const gwReq2 = new Readable({ read() {} })
  gwReq2.method = 'POST'
  gwReq2.url = '/compat/openai/v1/chat/completions'
  gwReq2.headers = { host: '127.0.0.1:17830', authorization: `Bearer ${gw2.token}`, 'content-length': '40' }
  gw2.handler(gwReq2, res2)

  // Wait deterministically for async scrypt token verification to enter readJsonBody.
  const deadline = Date.now() + 3000
  while (inFlightBodyBytesNow(sharedBudget) < 120 && !res1.writableEnded && !res2.writableEnded && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(
    inFlightBodyBytesNow(sharedBudget),
    120,
    `api/index.js must forward deps.bodyBudget to createApiRoutes/MCP/OpenAI (res1=${res1.statusCode} ${res1.body}, res2=${res2.statusCode} ${res2.body})`,
  )

  gwReq1.push(null)
  gwReq2.push(null)
  await Promise.all([res1.done, res2.done])
  assert.equal(inFlightBodyBytesNow(sharedBudget), 0)
})

test('weixin.js QR login state is isolated per runtime via env.logins and clears on dispose', async () => {
  const loginsA = new Map()
  const loginsB = new Map()
  const mockFetch = async (url) => {
    if (String(url).includes('get_bot_qrcode')) {
      return new Response(JSON.stringify({ qrcode: 'qr-token-1', qrcode_img_content: 'qr-img-1' }), { status: 200 })
    }
    return new Response(JSON.stringify({ status: 'wait' }), { status: 200 })
  }

  const started = await weixin.loginStart({ fetch: mockFetch, config: {}, logins: loginsA })
  assert.equal(loginsA.size, 1)
  assert.equal(loginsB.size, 0)

  // Runtime B must NOT see Runtime A's loginId.
  const waitB = await weixin.loginWait(started.loginId, { fetch: mockFetch, config: {}, logins: loginsB })
  assert.deepEqual(waitB, { status: 'expired' })

  // Runtime A sees its own loginId as waiting.
  const waitA = await weixin.loginWait(started.loginId, { fetch: mockFetch, config: {}, logins: loginsA })
  assert.deepEqual(waitA, { status: 'waiting' })

  // Clearing Runtime A's login store (as im/index.js teardown does) invalidates it.
  loginsA.clear()
  const waitAfterClear = await weixin.loginWait(started.loginId, { fetch: mockFetch, config: {}, logins: loginsA })
  assert.deepEqual(waitAfterClear, { status: 'expired' })
})

test('workspace-panel.js scopes office conversion concurrency state per runtime without module-level counters', async () => {
  const src = readFileSync(new URL('../src/host/workspace-panel.js', import.meta.url), 'utf8')
  const allowedLazyProbeCaches = new Set([
    'cachedKoffi',
    'cachedDarwinProbe',
    'cachedWinProbe',
    'cachedWinOpener',
  ])
  const topLevelMutables = []
  for (const line of src.split('\n')) {
    const match = line.match(/^(?:export\s+)?(?:let|var)\s+([A-Za-z_$][\w$]*)\b/)
    if (match && !allowedLazyProbeCaches.has(match[1])) {
      topLevelMutables.push(match[1])
    }
  }
  assert.deepEqual(
    topLevelMutables,
    [],
    `workspace-panel.js must not declare module-level mutable runtime state (found: ${topLevelMutables.join(', ')})`,
  )

  // Omitting officeConversionState must throw rather than silently creating a
  // fresh per-call { active: 0 } counter that bypasses MAX_OFFICE_CONVERSIONS.
  await assert.rejects(
    convertOfficeToPdf('/virtual/missing-state.doc', '.doc', undefined, Buffer.from('x')),
    TypeError,
  )
  await assert.rejects(
    convertOfficeToPdf('/virtual/null-state.doc', '.doc', undefined, Buffer.from('x'), null),
    TypeError,
  )

  // Behavioral isolation with a controllable converter stub: exercises the real
  // active++ increment, MAX_OFFICE_CONVERSIONS (2) gate, and finally decrement.
  const deferred = () => {
    let resolve
    const promise = new Promise((r) => { resolve = r })
    return { promise, resolve }
  }
  const stateA = createOfficeConversionState()
  const stateB = createOfficeConversionState()
  const enteredA1 = deferred()
  const enteredA2 = deferred()
  const releaseA1 = deferred()
  const releaseA2 = deferred()
  const makeStubKit = (onRender) => async () => ({
    createConverter: async () => ({
      render: onRender,
      dispose: async () => {},
    }),
  })

  const convA1 = convertOfficeToPdf(
    '/virtual/a1.doc',
    '.doc',
    undefined,
    Buffer.from('doc-a1'),
    stateA,
    {
      loadKit: makeStubKit(async ({ outputPath }) => {
        enteredA1.resolve()
        await releaseA1.promise
        await writeFile(outputPath, Buffer.from('%PDF-1.4\na1'))
      }),
    },
  )
  const convA2 = convertOfficeToPdf(
    '/virtual/a2.doc',
    '.doc',
    undefined,
    Buffer.from('doc-a2'),
    stateA,
    {
      loadKit: makeStubKit(async ({ outputPath }) => {
        enteredA2.resolve()
        await releaseA2.promise
        await writeFile(outputPath, Buffer.from('%PDF-1.4\na2'))
      }),
    },
  )
  await Promise.all([enteredA1.promise, enteredA2.promise])
  assert.equal(stateA.active, 2, 'runtime A must track 2 active conversions')

  // A 3rd conversion on runtime A must be rejected immediately as busy.
  const resA3 = await convertOfficeToPdf('/virtual/a3.doc', '.doc', undefined, Buffer.from('doc-a3'), stateA)
  assert.equal(resA3.status, 'unavailable')
  assert.equal(resA3.reason, 'busy')

  // Meanwhile runtime B is unblocked, increments active to 1, succeeds, and decrements back to 0 in finally.
  let observedActiveB = 0
  const resB = await convertOfficeToPdf(
    '/virtual/b1.doc',
    '.doc',
    undefined,
    Buffer.from('doc-b1'),
    stateB,
    {
      loadKit: makeStubKit(async ({ outputPath }) => {
        observedActiveB = stateB.active
        await writeFile(outputPath, Buffer.from('%PDF-1.4\nb1'))
      }),
    },
  )
  assert.equal(observedActiveB, 1, 'runtime B must increment its own active counter during conversion')
  assert.equal(resB.status, 'ok')
  assert.equal(stateB.active, 0, 'runtime B active conversion count must settle back to 0 in finally')

  // Verify finally cleanup on conversion failure as well.
  await assert.rejects(
    convertOfficeToPdf('/virtual/b2.doc', '.doc', undefined, Buffer.from('doc-b2'), stateB, {
      loadKit: makeStubKit(async () => {
        assert.equal(stateB.active, 1)
        throw new Error('simulated render error')
      }),
    }),
    /simulated render error/,
  )
  assert.equal(stateB.active, 0, 'runtime B active count must return to 0 after failure')

  // Release runtime A conversions and verify stateA settles back to 0.
  releaseA1.resolve()
  releaseA2.resolve()
  const [resA1, resA2] = await Promise.all([convA1, convA2])
  assert.equal(resA1.status, 'ok')
  assert.equal(resA2.status, 'ok')
  assert.equal(stateA.active, 0, 'runtime A active conversion count must settle back to 0')

  // Concurrent burst during async loadKit() must reserve slots synchronously before
  // the first await so no more than MAX_OFFICE_CONVERSIONS (2) can enter conversion.
  const burstState = { active: 0 }
  const kitGate = deferred()
  let loadKitCalls = 0
  let peakBurstActive = 0
  const burstPromises = Array.from({ length: 6 }, (_, i) =>
    convertOfficeToPdf(`/virtual/burst-${i}.docx`, '.docx', undefined, Buffer.from(`doc-${i}`), burstState, {
      loadKit: async () => {
        loadKitCalls += 1
        peakBurstActive = Math.max(peakBurstActive, burstState.active)
        await kitGate.promise
        return {
          createConverter: async () => ({
            render: async ({ outputPath }) => {
              peakBurstActive = Math.max(peakBurstActive, burstState.active)
              await writeFile(outputPath, Buffer.from(`%PDF-1.4\nburst-${i}`))
            },
            dispose: async () => {},
          }),
        }
      },
    }),
  )
  assert.equal(burstState.active, 2, 'burst must synchronously cap active slots at MAX_OFFICE_CONVERSIONS (2)')
  assert.equal(loadKitCalls, 2, 'only 2 calls may reach loadKit while the other 4 fail fast as busy')
  kitGate.resolve()
  const burstResults = await Promise.all(burstPromises)
  assert.equal(burstResults.filter(r => r.status === 'ok').length, 2)
  assert.equal(burstResults.filter(r => r.status === 'unavailable' && r.reason === 'busy').length, 4)
  assert.equal(peakBurstActive, 2)
  assert.equal(burstState.active, 0)

  // loadKit rejection and invalid kit must release the reserved slot cleanly.
  const badKitRes1 = await convertOfficeToPdf('/virtual/bad1.docx', '.docx', undefined, Buffer.from('x'), burstState, {
    loadKit: async () => { throw new Error('missing libreoffice') },
  })
  assert.equal(badKitRes1.status, 'unavailable')
  assert.equal(badKitRes1.reason, 'unavailable')
  assert.equal(burstState.active, 0)
  const badKitRes2 = await convertOfficeToPdf('/virtual/bad2.docx', '.docx', undefined, Buffer.from('x'), burstState, {
    loadKit: async () => ({}),
  })
  assert.equal(badKitRes2.status, 'unavailable')
  assert.equal(badKitRes2.reason, 'unavailable')
  assert.equal(burstState.active, 0)

  // Slot must remain held until converter.dispose() settles (even if dispose rejects).
  const disposeState = { active: 0 }
  const disposeStarted = deferred()
  const releaseDispose = deferred()
  const convDispose = convertOfficeToPdf('/virtual/dispose.docx', '.docx', undefined, Buffer.from('d'), disposeState, {
    loadKit: async () => ({
      createConverter: async () => ({
        render: async ({ outputPath }) => {
          await writeFile(outputPath, Buffer.from('%PDF-1.4\ndispose'))
        },
        dispose: async () => {
          disposeStarted.resolve()
          await releaseDispose.promise
          throw new Error('dispose error ignored')
        },
      }),
    }),
  })
  await disposeStarted.promise
  assert.equal(disposeState.active, 1, 'slot must stay occupied while converter.dispose() is still pending')
  releaseDispose.resolve()
  const disposeRes = await convDispose
  assert.equal(disposeRes.status, 'ok')
  assert.equal(disposeState.active, 0, 'slot must be released after converter.dispose() settles')
})

test('local-agents/discover.js createSearchDirCache isolates search directory caches', async (t) => {
  const cacheA = createSearchDirCache()
  const cacheB = createSearchDirCache()

  // cleanEnv(), probeEnv(), and probeSignIn() (via probeEnvWithOverride) accept
  // an optional { cache } so isolated callers propagate injected searchDirs
  // rather than reading defaultSearchDirCache.
  const isolatedDir = tempDir(t, 'ds-bot-search-dir-')
  cacheA.found = { at: Date.now(), dirs: [isolatedDir], bundled: {} }
  const pathOf = env => env[Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'] ?? ''
  assert.equal(pathOf(cleanEnv({}, { cache: cacheA })).split(delimiter).includes(isolatedDir), true)
  assert.equal(pathOf(cleanEnv({}, { cache: cacheB })).split(delimiter).includes(isolatedDir), false)
  assert.equal(pathOf(probeEnv({}, { cache: cacheA })).split(delimiter).includes(isolatedDir), true)
  assert.equal(pathOf(probeEnv({}, { cache: cacheB })).split(delimiter).includes(isolatedDir), false)

  const seenWinCredPaths = []
  const fakeSpawnWinCred = (_file, _args, opts) => {
    seenWinCredPaths.push(pathOf(opts?.env ?? {}))
    const child = new EventEmitter()
    child.stdout = new Readable({ read() { this.push(null) } })
    child.stderr = new Readable({ read() { this.push(null) } })
    child.kill = () => {}
    queueMicrotask(() => child.emit('close', 0, null))
    return child
  }
  await probeSignIn('codex', { winCred: { target: 'nonexistent-target' } }, {
    platform: 'win32',
    env: {},
    cache: cacheA,
    spawnWinCred: fakeSpawnWinCred,
  })
  await probeSignIn('codex', { winCred: { target: 'nonexistent-target' } }, {
    platform: 'win32',
    env: {},
    cache: cacheB,
    spawnWinCred: fakeSpawnWinCred,
  })
  assert.equal(seenWinCredPaths.length, 2)
  assert.equal(seenWinCredPaths[0].split(delimiter).includes(isolatedDir), true, 'probeSignIn must forward cache to probeEnvWithOverride')
  assert.equal(seenWinCredPaths[1].split(delimiter).includes(isolatedDir), false, 'probeSignIn with empty cacheB must not see cacheA searchDirs')

  // findEngineExecutableForLaunch forwards { cache } to refresh when provided.
  const refreshOptsSeen = []
  await findEngineExecutableForLaunch(
    { command: 'codex' },
    () => undefined,
    {
      platform: 'win32',
      cache: cacheA,
      refresh: async (opts) => { refreshOptsSeen.push(opts) },
    },
  )
  assert.deepEqual(refreshOptsSeen, [{ force: true, cache: cacheA }])
  resetSearchDirCache(cacheA)

  await refreshSearchDirs({
    force: true,
    platform: 'win32',
    cache: cacheA,
    scanBundled: async () => ({ codex: 'C:\\Apps\\Codex\\codex.exe' }),
  })

  assert.equal(isBundledExecutable('codex', 'C:\\Apps\\Codex\\codex.exe', { cache: cacheA }), true)
  assert.equal(isBundledExecutable('codex', 'C:\\Apps\\Codex\\codex.exe', { cache: cacheB }), false)
  assert.equal(
    findExecutable('codex', {
      platform: 'win32',
      env: { PATH: '' },
      isFile: p => p === 'C:\\Apps\\Codex\\codex.exe',
      cache: cacheA,
    }),
    'C:\\Apps\\Codex\\codex.exe',
  )
  assert.equal(
    findExecutable('codex', {
      platform: 'win32',
      env: { PATH: '' },
      isFile: p => p === 'C:\\Apps\\Codex\\codex.exe',
      cache: cacheB,
    }),
    undefined,
  )

  resetSearchDirCache(cacheA)
  assert.equal(isBundledExecutable('codex', 'C:\\Apps\\Codex\\codex.exe', { cache: cacheA }), false)

  // Stale writeback race: resetting while a refresh is in-flight must prevent
  // the stale refresh from overwriting a newer refresh or renewing cache.found.at.
  let resolveOld
  const oldGate = new Promise((r) => { resolveOld = r })
  const staleRefresh = refreshSearchDirs({
    platform: 'win32',
    cache: cacheA,
    scanBundled: () => oldGate,
  })
  resetSearchDirCache(cacheA)
  await refreshSearchDirs({
    platform: 'win32',
    cache: cacheA,
    scanBundled: async () => ({ codex: 'C:\\New\\codex.exe' }),
  })
  resolveOld({ codex: 'C:\\Old\\codex.exe' })
  await staleRefresh
  assert.equal(isBundledExecutable('codex', 'C:\\New\\codex.exe', { cache: cacheA }), true)
  assert.equal(isBundledExecutable('codex', 'C:\\Old\\codex.exe', { cache: cacheA }), false)

  // Deferred Windows forced refresh must be cancelled if resetSearchDirCache()
  // runs while the initial scan is still in flight, and must not populate cache.found.
  resetSearchDirCache(cacheA)
  let resolveInitial
  const initialGate = new Promise((r) => { resolveInitial = r })
  const initialRefresh = refreshSearchDirs({
    platform: 'win32',
    cache: cacheA,
    scanBundled: () => initialGate,
  })
  let forcedScanCalls = 0
  const queuedForced = refreshSearchDirs({
    force: true,
    platform: 'win32',
    cache: cacheA,
    scanBundled: async () => {
      forcedScanCalls += 1
      return { codex: 'C:\\Forced\\codex.exe' }
    },
  })
  resetSearchDirCache(cacheA)
  resolveInitial({ codex: 'C:\\Stale\\codex.exe' })
  await Promise.all([initialRefresh, queuedForced])
  assert.equal(forcedScanCalls, 0, 'queued forced refresh must not run after resetSearchDirCache')
  assert.equal(cacheA.found.at, 0, 'stale refresh must not renew cache.found.at after reset')
  assert.equal(cacheA.looking, undefined)
  assert.equal(cacheA.lookingForced, false)
  assert.equal(isBundledExecutable('codex', 'C:\\Stale\\codex.exe', { cache: cacheA }), false)

  // A subsequent non-forced refresh must still scan (not skip due to stale TTL).
  let postResetScanCalls = 0
  await refreshSearchDirs({
    platform: 'win32',
    cache: cacheA,
    scanBundled: async () => {
      postResetScanCalls += 1
      return { codex: 'C:\\Fresh\\codex.exe' }
    },
  })
  assert.equal(postResetScanCalls, 1)
  assert.equal(isBundledExecutable('codex', 'C:\\Fresh\\codex.exe', { cache: cacheA }), true)
})

test('concurrent createRuntime() instances have isolated prefixTracker and clean teardown', async (t) => {
  const homeA = tempDir(t, 'ds-bot-rt-a-')
  const homeB = tempDir(t, 'ds-bot-rt-b-')
  const ctxA = bootFakeContext()
  const ctxB = bootFakeContext()
  cleanup(t, async () => {
    await ctxA.dispose()
    await ctxB.dispose()
  })

  const rtA = createRuntime(ctxA, { home: homeA })
  const rtB = createRuntime(ctxB, { home: homeB })

  assert.ok(rtA.prefixTracker, 'rtA must have a runtime-scoped prefixTracker')
  assert.ok(rtB.prefixTracker, 'rtB must have a runtime-scoped prefixTracker')
  assert.notEqual(rtA.prefixTracker, rtB.prefixTracker)

  rtA.prefixTracker.noteSentRequest('s-concurrent', {
    provider: 'openai',
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'isolated' }],
  })
  assert.equal(rtA.prefixTracker.stats().sessions, 1)
  assert.equal(rtB.prefixTracker.stats().sessions, 0)

  await ctxA.dispose()
  assert.equal(rtA.prefixTracker.stats().sessions, 0)
})

test('mcp-lazy.js uses rt.prefixTracker.isSessionPrefixWarm instead of module-level defaultPrefixTracker', () => {
  const trackerCold = createPrefixTracker()
  const trackerWarm = createPrefixTracker()
  const routeProvider = 'openai'
  const routeModel = 'mcp-lazy-prefix-isolation-model'
  const now = Date.now()
  const tenMin = 10 * 60 * 1000

  // Record 2 route expiries (RETENTION_MIN_EXPIRIES = 2) strictly on trackerCold.
  const probeSessionId = 'sess-mcp-lazy-probe'
  const routeMessage = { source: { provider: routeProvider, model: routeModel } }
  const probeEvents = [
    { type: 'system/message', time: now - 40 * 60 * 1000 },
    { type: 'step/start', time: now - 38 * 60 * 1000 },
    {
      type: 'assistant/message',
      time: now - 37 * 60 * 1000,
      data: {
        message: routeMessage,
        usage: { inputTokens: 12_000, cacheReadTokens: 0 },
      },
    },
    { type: 'step/start', time: now - 25 * 60 * 1000 },
    {
      type: 'assistant/message',
      time: now - 24 * 60 * 1000,
      data: {
        message: routeMessage,
        usage: { inputTokens: 12_000, cacheReadTokens: 0 },
      },
    },
    { type: 'step/start', time: now - 12 * 60 * 1000 },
    {
      type: 'assistant/message',
      time: now - 11 * 60 * 1000,
      data: {
        message: routeMessage,
        usage: { inputTokens: 12_000, cacheReadTokens: 0 },
      },
    },
  ]
  const msgs1 = [{ role: 'user', content: 'turn-1' }]
  const msgs2 = [...msgs1, { role: 'assistant', content: 'reply-1' }, { role: 'user', content: 'turn-2' }]
  const msgs3 = [...msgs2, { role: 'assistant', content: 'reply-2' }, { role: 'user', content: 'turn-3' }]
  trackerCold.noteSentRequest(probeSessionId, { provider: routeProvider, model: routeModel, messages: msgs1 }, { now: now - 38 * 60 * 1000, atSeq: 1 })
  trackerCold.noteSentRequest(probeSessionId, { provider: routeProvider, model: routeModel, messages: msgs2 }, { now: now - 25 * 60 * 1000, atSeq: 3 })
  trackerCold.noteSentRequest(probeSessionId, { provider: routeProvider, model: routeModel, messages: msgs3 }, { now: now - 12 * 60 * 1000, atSeq: 5 })
  trackerCold.observeCacheRetention({
    id: probeSessionId,
    seq: probeEvents.length,
    eventAt: seq => probeEvents[seq],
  })

  // Target session whose last turn was 15 minutes ago on the same route:
  // cold in trackerCold, but still warm in trackerWarm and module-level defaultPrefixTracker.
  const targetSession = {
    id: 'bot-a',
    seq: 2,
    surface: { nodes: [0, 1] },
    eventAt: (seq) => {
      if (seq === 0) return { type: 'system/message' }
      if (seq === 1) {
        return {
          type: 'assistant/message',
          time: now - tenMin - 5 * 60 * 1000,
          data: {
            message: routeMessage,
            usage: { inputTokens: 12_000, cacheReadTokens: 0 },
          },
        }
      }
      return undefined
    },
  }
  assert.equal(trackerCold.isSessionPrefixWarm(targetSession), false, 'trackerCold must mark route cold after observed expiries')
  assert.equal(trackerWarm.isSessionPrefixWarm(targetSession), true, 'trackerWarm must remain warm without route expiries')
  assert.equal(isSessionPrefixWarm(targetSession), true, 'defaultPrefixTracker must remain warm (untouched by trackerCold)')

  const makeLazyRt = (prefixTracker) => {
    const ctx = fakeContext()
    const rt = {
      ctx,
      teamTools: [],
      prefixTracker,
      isBotSession: id => id === 'bot-a',
      selfOf: () => 'bot-a',
      botOf: () => ({ id: 'bot-a' }),
    }
    mcpLazy.install(rt)
    return { rt, ctx }
  }

  const coreTool = { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } }
  const mcpTool = { name: 'mcp__github__ping', description: 'Ping', parameters: { type: 'object', properties: {} } }
  const metaPair = [
    { name: 'mcp_search', description: 'Search MCP', parameters: { type: 'object', properties: {} } },
    { name: 'mcp_call', description: 'Call MCP', parameters: { type: 'object', properties: {} } },
  ]
  const agent = { id: 'bot-a', session: targetSession }

  // Runtime with cold prefixTracker: must immediately retire 0-MCP grace on step 2 (Path 1 & Path 2).
  const { rt: rtCold, ctx: ctxCold } = makeLazyRt(trackerCold)
  const assembleCtx1Cold = { agent, scope: agent }
  const slot1Cold = rtCold.beginLazyMcpAssembly(assembleCtx1Cold)
  rtCold.filterLazyMcpDefinitions('bot-a', [coreTool, ...metaPair, mcpTool], slot1Cold)
  const folded1Cold = rtCold.foldLazyMcpAssembly(agent, 'bot-a', { tools: [coreTool, ...metaPair], sections: [] }, assembleCtx1Cold)
  assert.ok(folded1Cold.sections?.some(s => s.name === mcpLazy.LAZY_MCP_CATALOG_SECTION), 'step 1 must latch rtCold')

  const slot2Cold = rtCold.beginLazyMcpAssembly({ agent, scope: agent })
  const keptCold = rtCold.filterLazyMcpDefinitions('bot-a', [coreTool, ...metaPair], slot2Cold)
  assert.deepEqual(
    keptCold.map(tool => tool.name),
    ['read'],
    'cold rt.prefixTracker must retire 0-MCP grace immediately instead of reading warm defaultPrefixTracker',
  )

  // Path 2 (direct foldLazyMcpAssembly without claimed snapshot) also retires immediately on cold rt.prefixTracker.
  const latchedColdPath2 = rtCold.foldLazyMcpAssembly(agent, 'bot-a', { tools: [coreTool, mcpTool], sections: [] })
  assert.ok(latchedColdPath2.sections?.some(s => s.name === mcpLazy.LAZY_MCP_CATALOG_SECTION), 'Path 2 step 1 must latch rtCold')
  const foldedColdPath2 = rtCold.foldLazyMcpAssembly(agent, 'bot-a', { tools: [coreTool, ...metaPair], sections: [] })
  assert.deepEqual(
    foldedColdPath2.tools.map(tool => tool.name),
    ['read'],
    'Path 2 foldLazyMcpAssembly must also consult rt.prefixTracker and retire 0-MCP grace on cold wakeup',
  )

  // Runtime with warm prefixTracker: keeps 0-MCP grace active on step 2.
  const { rt: rtWarm, ctx: ctxWarm } = makeLazyRt(trackerWarm)
  const assembleCtx1Warm = { agent, scope: agent }
  const slot1Warm = rtWarm.beginLazyMcpAssembly(assembleCtx1Warm)
  rtWarm.filterLazyMcpDefinitions('bot-a', [coreTool, ...metaPair, mcpTool], slot1Warm)
  const folded1Warm = rtWarm.foldLazyMcpAssembly(agent, 'bot-a', { tools: [coreTool, ...metaPair], sections: [] }, assembleCtx1Warm)
  assert.ok(folded1Warm.sections?.some(s => s.name === mcpLazy.LAZY_MCP_CATALOG_SECTION), 'step 1 must latch rtWarm')

  const slot2Warm = rtWarm.beginLazyMcpAssembly({ agent, scope: agent })
  const keptWarm = rtWarm.filterLazyMcpDefinitions('bot-a', [coreTool, ...metaPair], slot2Warm)
  assert.deepEqual(
    keptWarm.map(tool => tool.name),
    ['read', 'mcp_search', 'mcp_call'],
    'warm rt.prefixTracker keeps 0-MCP grace active during transient disconnect',
  )

  ctxCold.dispose()
  ctxWarm.dispose()
  trackerCold.dispose()
  trackerWarm.dispose()
})
