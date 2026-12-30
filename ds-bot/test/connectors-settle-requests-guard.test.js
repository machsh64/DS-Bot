import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const freshToken = () => `ghp_${randomBytes(16).toString('hex')}`
const okJson = body => ({ status: 200, ok: true, json: async () => body })

const baseTeam = (extra = {}) => ({
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  ...extra,
})

function makePendingRequest(overrides = {}) {
  return {
    id: 'req-gh-1',
    callId: 'call-1',
    rootCallId: 'root-1',
    sessionId: 'm1',
    connectorId: 'github',
    name: 'GitHub',
    purpose: 'Inspect pull requests',
    status: 'pending',
    askedAt: 1000,
    ...overrides,
  }
}

function createHarness({ home, extraState = {}, failMount = false } = {}) {
  const dir = home ?? mkdtempSync(join(tmpdir(), 'dsb-connectors-settle-'))
  if (!home) writeFileSync(join(dir, 'state.json'), JSON.stringify(baseTeam(extraState)))
  const mounts = []
  const plugin = { name: 'mcp-client', apply() {} }
  const loader = {
    import: async name => {
      assert.equal(name, '@deepseek-ai/dsh-mcp-client')
      return { default: plugin }
    },
    unwrapExports: exports => exports.default,
  }
  const ctx = fakeContext({ services: { loader } })
  ctx.plugin = (given, config) => {
    assert.equal(given, plugin)
    const mount = { config, disposed: false }
    mounts.push(mount)
    return {
      await: async () => {
        if (typeof failMount === 'function' ? await failMount() : failMount) {
          throw new Error('mount failed')
        }
      },
      dispose: () => { mount.disposed = true },
    }
  }
  const warnings = []
  const rt = createRuntime(ctx, { home: dir, github: { api: 'https://gh.test' } })
  const origWarn = rt.warn
  rt.warn = (...args) => {
    warnings.push(args.map(String).join(' '))
    return origWarn?.(...args)
  }
  const deliveries = []
  rt.deliver = async (note) => {
    deliveries.push(note)
  }
  return { ctx, home: dir, mounts, rt, deliveries, warnings }
}

const flushAsync = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise(resolve => setImmediate(resolve))
  }
  await new Promise(resolve => setTimeout(resolve, 25))
}

async function seedGithubToken(rt, token) {
  await rt.load()
  await rt.secretEndpoint('secret-set', {
    name: 'GITHUB_TOKEN',
    value: token,
    purpose: 'GitHub connector',
    scope: [],
  })
}

test('mountOne settleRequests rolls back pending request and emits zero unhandledRejection on ELOCKLOST save failure', async (t) => {
  const unhandled = []
  const onUnhandled = (reason) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const { ctx, home, mounts, rt, deliveries, warnings } = createHarness()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await seedGithubToken(rt, freshToken())
  await rt.connectorsInternals.sync(true)
  const mountsBefore = mounts.length
  const req = makePendingRequest()
  rt.state.connectorRequests = { m1: [req] }

  const saveCalls = []
  const origSave = rt.save
  rt.save = async (opts) => {
    saveCalls.push(opts)
    const rollback = opts?.stage?.()
    assert.equal(req.status, 'connected', 'stage() should apply connected status before persisting')
    const err = Object.assign(new Error('lock lost during save'), { code: 'ELOCKLOST' })
    rollback?.()
    throw err
  }
  t.after(() => { rt.save = origSave })

  await rt.connectorsInternals.sync(true)
  await flushAsync()

  assert.equal(mounts.length, mountsBefore + 1, 'github MCP connector should have mounted')
  assert.equal(saveCalls.length, 1, 'settleRequests should attempt transactional save')
  assert.equal(saveCalls[0]?.required, true, 'settleRequests must pass required: true')
  assert.equal(typeof saveCalls[0]?.stage, 'function')
  assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled.map(String).join('; ')}`)
  assert.equal(req.status, 'pending', 'failed save must roll back status to pending')
  assert.equal(Object.hasOwn(req, 'settledAt'), false, 'failed save must remove settledAt')
  assert.equal(deliveries.length, 0, 'failed save must not wake Bot via rt.deliver')
  assert.ok(warnings.some(line => line.includes('settle requests failed')), 'non-stopped failure should be logged via rt.warn')
  assert.equal(rt.connectorsInternals.mounts.get('github')?.connecting, false, 'save failure in settle must not unmount healthy connector')
})

test('startWithCredential settleRequests handles save failure without unhandledRejection, dirty state, or Bot wake', async (t) => {
  const unhandled = []
  const onUnhandled = (reason) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  t.mock.method(globalThis, 'fetch', async () => okJson({ login: 'octo' }))

  const { ctx, home, mounts, rt, deliveries } = createHarness()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const token = freshToken()
  await rt.load()
  await rt.connectorEndpoint('connector-connect', { id: 'github', token })
  assert.equal(mounts.length, 1)

  const req = makePendingRequest({ id: 'req-gh-2' })
  rt.state.connectorRequests = { m1: [req] }

  const origSave = rt.save
  let interceptedSettle = 0
  rt.save = async (opts) => {
    if (opts?.required === true && typeof opts?.stage === 'function') {
      interceptedSettle += 1
      opts.stage()
      assert.equal(req.status, 'connected')
      throw Object.assign(new Error('lock lost on re-connect settle'), { code: 'ELOCKLOST' })
    }
    return origSave(opts)
  }
  t.after(() => { rt.save = origSave })

  // Re-submitting the same token while GitHub is already mounted and ready hits startWithCredential's fast settle path.
  await rt.connectorEndpoint('connector-connect', { id: 'github', token })
  await flushAsync()

  assert.equal(mounts.length, 1, 'connector should stay mounted without remounting')
  assert.equal(interceptedSettle, 1, 'startWithCredential should invoke transactional settleRequests')
  assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled.map(String).join('; ')}`)
  assert.equal(req.status, 'pending', 'saveTransactional catch must roll back request.status to pending')
  assert.equal(Object.hasOwn(req, 'settledAt'), false, 'saveTransactional catch must clear settledAt')
  assert.equal(deliveries.length, 0, 'failed settle must never call rt.deliver')
})

test('read-only secondary host mounts connector without mutating pending requests or waking Bots', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-connectors-ro-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(baseTeam()))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const primary = createHarness({ home })
  await seedGithubToken(primary.rt, freshToken())
  await primary.rt.connectorsInternals.sync(true)
  primary.rt.state.connectorRequests = { m1: [makePendingRequest({ id: 'req-ro-1' })] }
  await primary.rt.save({ required: true })
  await primary.ctx.dispose()

  // Simulate another live dsh process holding state.lock so the secondary runtime runs read-only.
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner' }))

  const secondary = createHarness({ home })
  t.after(async () => { await secondary.ctx.dispose() })
  await secondary.rt.load()
  await secondary.rt.loadSecrets()
  assert.match(secondary.rt.readOnly() ?? '', /another dsh/, 'secondary runtime must be read-only while another host holds lock')

  const req = secondary.rt.state.connectorRequests?.m1?.[0]
  assert.equal(req?.status, 'pending')

  let saveCalls = 0
  const origSave = secondary.rt.save
  secondary.rt.save = async (opts) => {
    saveCalls += 1
    return origSave(opts)
  }

  const mountsBefore = secondary.mounts.length
  await secondary.rt.connectorsInternals.sync(true)
  await flushAsync()
  await secondary.rt.connectorSettleRequests('github')
  await flushAsync()

  assert.equal(secondary.mounts.length, mountsBefore + 1, 'read-only secondary still mounts connector tools')
  assert.equal(saveCalls, 0, 'read-only secondary must not attempt to save settled requests')
  assert.equal(req.status, 'pending', 'read-only secondary must leave request pending')
  assert.equal(Object.hasOwn(req, 'settledAt'), false)
  assert.equal(secondary.deliveries.length, 0, 'read-only secondary must never wake Bot via rt.deliver')
})

test('stopped host skips rt.deliver when shutdown happens before settle or mid-save', async (t) => {
  const { ctx, home, rt, deliveries } = createHarness()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  const req = makePendingRequest({ id: 'req-stop-1' })
  rt.state.connectorRequests = { m1: [req] }

  let releaseSave
  let saveStartedResolve
  const saveStarted = new Promise(resolve => { saveStartedResolve = resolve })
  const origSave = rt.save
  rt.save = async (opts) => {
    opts?.stage?.()
    saveStartedResolve()
    await new Promise(resolve => { releaseSave = resolve })
    opts?.commit?.()
  }
  t.after(() => { rt.save = origSave })

  const settling = rt.connectorSettleRequests('github')
  await saveStarted

  // Stop connectors while rt.save() is in flight, then let save resolve.
  const disposing = ctx.dispose()
  releaseSave()
  await Promise.all([settling, disposing])

  assert.equal(deliveries.length, 0, 'stopping mid-save must suppress post-save rt.deliver')

  // Subsequent direct settle after stop must also be a strict no-op.
  const req2 = makePendingRequest({ id: 'req-stop-2' })
  rt.state.connectorRequests.m1.push(req2)
  let postStopSaves = 0
  rt.save = async () => { postStopSaves += 1 }
  await rt.connectorSettleRequests('github')
  assert.equal(postStopSaves, 0)
  assert.equal(req2.status, 'pending')
  assert.equal(deliveries.length, 0)
})

test('writable host persists connected status to disk and delivers Bot wake note; connector-request-cancel rolls back on save failure', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => okJson({ login: 'octo' }))

  const { ctx, home, mounts, rt, deliveries } = createHarness()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  const req = makePendingRequest({ id: 'req-ok-1', callId: 'c-ok', rootCallId: 'r-ok' })
  rt.state.connectorRequests = { m1: [req] }
  await rt.save({ required: true })

  await rt.connectorEndpoint('connector-connect', { id: 'github', token: freshToken() })
  await flushAsync()

  assert.equal(mounts.length, 1)
  assert.equal(req.status, 'connected')
  assert.equal(typeof req.settledAt, 'number')
  const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(onDisk.connectorRequests.m1[0].status, 'connected')
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].toId, 'm1')
  assert.equal(deliveries[0].role, 'connector')
  assert.equal(deliveries[0].callId, 'c-ok')
  assert.equal(deliveries[0].rootCallId, 'r-ok')
  assert.match(deliveries[0].text, /GitHub/)
  assert.match(deliveries[0].text, /mcp__github__\*/)

  // connector-request-cancel must also roll back and skip deliver on ELOCKLOST.
  const cancelReq = makePendingRequest({ id: 'req-cancel-fail' })
  rt.state.connectorRequests.m1.push(cancelReq)
  const origSave = rt.save
  rt.save = async (opts) => {
    const rollback = opts?.stage?.()
    assert.equal(cancelReq.status, 'canceled')
    const err = Object.assign(new Error('lock lost on cancel'), { code: 'ELOCKLOST' })
    rollback?.()
    throw err
  }
  t.after(() => { rt.save = origSave })

  await assert.rejects(
    rt.connectorEndpoint('connector-request-cancel', { requestId: 'req-cancel-fail' }),
    error => error?.code === 'ELOCKLOST',
  )
  assert.equal(cancelReq.status, 'pending')
  assert.equal(Object.hasOwn(cancelReq, 'settledAt'), false)
  assert.equal(deliveries.length, 1, 'failed cancel save must not deliver cancellation note')
})

test('slow rt.deliver during mountOne settle does not block connector queue and unwinds cleanly on stop', async (t) => {
  const { ctx, home, mounts, rt } = createHarness()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await seedGithubToken(rt, freshToken())
  await rt.connectorsInternals.sync(true)
  const mountsBefore = mounts.length
  const req = makePendingRequest({ id: 'req-slow-deliver' })
  rt.state.connectorRequests = { m1: [req] }

  let releaseDeliver
  let deliverStartedResolve
  const deliverStarted = new Promise(resolve => { deliverStartedResolve = resolve })
  rt.deliver = async () => {
    deliverStartedResolve()
    await new Promise(resolve => { releaseDeliver = resolve })
  }

  // sync(true) resolves once mountOne persists connected status, without waiting on slow rt.deliver.
  await rt.connectorsInternals.sync(true)
  assert.equal(mounts.length, mountsBefore + 1)
  assert.equal(req.status, 'connected', 'request status is persisted before mountOne finishes')
  await deliverStarted

  // Disposing while rt.deliver is stuck completes within the bounded teardown window.
  const startedAt = Date.now()
  await ctx.dispose()
  const elapsedMs = Date.now() - startedAt
  assert.ok(elapsedMs < 2000, `teardown should stay bounded even when deliver hangs (took ${elapsedMs}ms)`)
  releaseDeliver?.()
})
