// Regression tests for #3097:
// Main Bot team-admin tools (create_bot / stop_bot / create_group / delete_group)
// must survive slow cold starts (>5s) via capped exponential backoff, respect
// `held.foreign` without spinning, clean up timers on every disposal path, and
// actively resync with a fresh retry budget after lock takeover or live-work adoption.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import {
  BOT_TOOLS_RETRY_BASE_MS,
  BOT_TOOLS_RETRY_MAX_ATTEMPTS,
  BOT_TOOLS_RETRY_MAX_MS,
  retryBotToolsDelayMs,
} from '../src/host/tools.js'
import { cleanup } from './cleanup.js'
import { fakeContext } from './fake-ctx.js'

const MAIN_ADMIN_TOOLS = ['create_bot', 'stop_bot', 'create_group', 'delete_group']

const makeTeam = () => ({
  version: 1,
  mainBotIds: ['chief'],
  workspaceId: 'w1',
  bots: {
    chief: { id: 'chief', name: 'Chief', role: 'Lead', sessionId: 'chief', createdAt: 1 },
    worker: { id: 'worker', name: 'Worker', role: 'Helper', sessionId: 'worker', createdAt: 2 },
  },
  rooms: {
    r1: {
      id: 'r1',
      name: 'Ops',
      members: ['chief', 'worker'],
      mode: 'admin',
      admin: 'chief',
      named: true,
      sessions: {},
      log: [],
      seq: 0,
      seen: {},
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 1,
})

function startHost({ home, team = makeTeam(), liveAgents = new Map(), scoped = [] } = {}) {
  const ownsHome = home === undefined
  const dir = home ?? mkdtempSync(join(tmpdir(), 'dsb-3097-'))
  if (ownsHome) writeFileSync(join(dir, 'state.json'), JSON.stringify(team))
  const warnings = []
  const services = {
    agents: { list: () => [...liveAgents.values()], get: id => liveAgents.get(id) },
  }
  const ctx = fakeContext({ services })
  ctx.logger = {
    info: () => {},
    warn: (...args) => { warnings.push(args.map(String).join(' ')) },
    error: () => {},
  }
  const rt = createRuntime(ctx, { home: dir, github: false, diagnosticsFile: false, browserExecutablePath: process.execPath })
  const effectDisposers = new Map()
  const agentOf = (sessionId) => {
    const existing = liveAgents.get(sessionId)
    if (existing !== undefined) return existing
    const disposers = []
    effectDisposers.set(sessionId, disposers)
    const agent = {
      id: sessionId,
      session: { id: sessionId, header: { cwd: '/team' }, requestHeader: () => undefined, deriveMessages: () => [] },
      status: 'idle',
      ctx: {
        fiber: { uid: 1, state: 0 },
        tools: {
          register: (tool) => {
            const entry = { sessionId, name: tool.name, tool }
            scoped.push(entry)
            return () => {
              const at = scoped.indexOf(entry)
              if (at !== -1) scoped.splice(at, 1)
            }
          },
          restrict: () => () => {},
        },
        effect: (execute) => {
          const cleanup = typeof execute === 'function' ? execute() : undefined
          if (typeof cleanup === 'function') disposers.push(cleanup)
          return cleanup
        },
        on: () => () => {},
      },
    }
    liveAgents.set(sessionId, agent)
    return agent
  }
  const scopedNames = sessionId => scoped.filter(entry => entry.sessionId === sessionId).map(entry => entry.name)
  const fireAgentCreated = async (sessionId) => {
    const agent = agentOf(sessionId)
    for (const listener of ctx.listeners.get('agent/created') ?? []) {
      await listener({ agent })
    }
    return agent
  }
  const fireAgentDisposed = (agent) => {
    for (const listener of ctx.listeners.get('agent/disposed') ?? []) {
      listener({ agent })
    }
  }
  const stop = async () => {
    await ctx.dispose()
    if (ownsHome) rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }
  return {
    home: dir,
    ctx,
    rt,
    warnings,
    liveAgents,
    scoped,
    agentOf,
    effectDisposers,
    scopedNames,
    fireAgentCreated,
    fireAgentDisposed,
    stop,
  }
}

test('#3097 slow cold start (>5s) mounts all Main Bot team-admin tools via exponential backoff', async (t) => {
  const host = startHost()
  t.after(host.stop)
  await host.rt.load()
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const agent = host.agentOf('chief')
  const realRegister = agent.ctx.tools.register
  agent.ctx.tools.register = undefined
  await host.fireAgentCreated('chief')
  assert.deepEqual(host.scopedNames('chief'), [], 'no tools registered while register API is absent')

  // Stay unavailable past the old 5s (5 x 1000ms) cliff: 500 + 1000 + 2000 + 4000 = 7500ms.
  t.mock.timers.tick(500)
  t.mock.timers.tick(1000)
  t.mock.timers.tick(2000)
  t.mock.timers.tick(4000)
  assert.deepEqual(host.scopedNames('chief'), [], 'still waiting cleanly past 7.5s')

  // Tools service becomes ready around 12s into boot; the 8000ms backoff slot picks it up.
  agent.ctx.tools.register = realRegister
  t.mock.timers.tick(8000)
  const names = host.scopedNames('chief')
  for (const tool of MAIN_ADMIN_TOOLS) {
    assert.equal(names.filter(n => n === tool).length, 1, `Main Bot must receive ${tool} exactly once after >5s boot`)
  }

  // Once mounted, no more background retry timers remain active.
  let extraCalls = 0
  agent.ctx.tools.register = (tool) => {
    extraCalls += 1
    return realRegister(tool)
  }
  t.mock.timers.tick(300_000)
  assert.equal(extraCalls, 0, 'retry timer stops after all tools register')
})

test('#3097 partial slow startup (>30s) recovers missing Main Bot team tools without duplicating mounted ones', async (t) => {
  const host = startHost()
  t.after(host.stop)
  await host.rt.load()
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const agent = host.agentOf('chief')
  const realRegister = agent.ctx.tools.register
  let adminReady = false
  agent.ctx.tools.register = (tool) => {
    if (!adminReady && MAIN_ADMIN_TOOLS.includes(tool.name)) {
      throw new Error('admin service still warming up')
    }
    return realRegister(tool)
  }

  await host.fireAgentCreated('chief')
  assert.equal(host.scopedNames('chief').includes('list_bots'), true, 'non-failing tools mount immediately')
  for (const tool of MAIN_ADMIN_TOOLS) {
    assert.equal(host.scopedNames('chief').includes(tool), false, `${tool} starts missing`)
  }

  // Fail for 31.5s (attempts 0..5: 500 + 1000 + 2000 + 4000 + 8000 + 16000 = 31500ms).
  for (let attempt = 0; attempt < 6; attempt += 1) {
    t.mock.timers.tick(retryBotToolsDelayMs(attempt))
  }
  for (const tool of MAIN_ADMIN_TOOLS) {
    assert.equal(host.scopedNames('chief').includes(tool), false, `${tool} still missing before service warms`)
  }

  // Become ready before the 30s capped slot (attempt 6, cumulative 61.5s).
  adminReady = true
  t.mock.timers.tick(BOT_TOOLS_RETRY_MAX_MS)
  const names = host.scopedNames('chief')
  for (const tool of [...MAIN_ADMIN_TOOLS, 'list_bots']) {
    assert.equal(names.filter(n => n === tool).length, 1, `${tool} mounted once without duplication`)
  }
})

test('#3097 retry schedule uses capped exponential backoff, stops at max attempts, and warns once', async (t) => {
  const expectedDelays = [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000]
  assert.equal(BOT_TOOLS_RETRY_BASE_MS, 500)
  assert.equal(BOT_TOOLS_RETRY_MAX_MS, 30_000)
  assert.equal(BOT_TOOLS_RETRY_MAX_ATTEMPTS, expectedDelays.length)
  for (let i = 0; i < expectedDelays.length; i += 1) {
    assert.equal(retryBotToolsDelayMs(i), expectedDelays[i], `attempt ${i} delay`)
  }

  const host = startHost()
  t.after(host.stop)
  await host.rt.load()
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const agent = host.agentOf('chief')
  let attempts = 0
  agent.ctx.tools.register = () => {
    attempts += 1
    throw new Error('temporarily unavailable')
  }

  // Trigger a single initial scoping pass so per-pass attempt counts match each retry tick 1:1.
  host.rt.hideBotUnusedTools(agent)
  const perPass = attempts
  assert.ok(perPass > 0)

  for (let i = 0; i < expectedDelays.length; i += 1) {
    const delay = expectedDelays[i]
    const before = attempts
    t.mock.timers.tick(delay - 1)
    assert.equal(attempts, before, `attempt ${i} must not fire before ${delay}ms`)
    t.mock.timers.tick(1)
    assert.equal(attempts, before + perPass, `attempt ${i} fires at exact ${delay}ms boundary`)
  }

  const exhaustedAttempts = attempts
  const exhaustionWarnings = host.warnings.filter(w => w.includes('pausing background team tool retries'))
  assert.equal(exhaustionWarnings.length, 1, 'exhaustion emits one diagnostic warning instead of failing silently')

  // Further ticks must never spin or warn again.
  t.mock.timers.tick(600_000)
  assert.equal(attempts, exhaustedAttempts, 'no retries after budget exhaustion')
  assert.equal(
    host.warnings.filter(w => w.includes('pausing background team tool retries')).length,
    1,
    'exhaustion warning does not repeat',
  )
})

test('#3097 held.foreign never spins retry timer on initial or mixed failures, yet recovers on later assembly', async (t) => {
  const host = startHost()
  t.after(host.stop)
  await host.rt.load()
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const agent = host.agentOf('chief')
  const realRegister = agent.ctx.tools.register
  let foreignLocked = true
  let stopTransientFail = true
  let calls = 0

  agent.ctx.tools.register = (tool) => {
    calls += 1
    if (foreignLocked && tool.name === 'create_bot') {
      throw new Error('tool "create_bot" is already registered')
    }
    if (stopTransientFail && tool.name === 'stop_bot') {
      throw new Error('transient error')
    }
    return realRegister(tool)
  }

  await host.fireAgentCreated('chief')
  assert.equal(host.scopedNames('chief').includes('create_group'), true)
  assert.equal(host.scopedNames('chief').includes('delete_group'), true)
  assert.equal(host.scopedNames('chief').includes('create_bot'), false)
  assert.equal(host.scopedNames('chief').includes('stop_bot'), false)

  // First retry recovers transient stop_bot, while create_bot stays foreign-held.
  stopTransientFail = false
  t.mock.timers.tick(BOT_TOOLS_RETRY_BASE_MS)
  assert.equal(host.scopedNames('chief').includes('stop_bot'), true, 'transient tool recovered on retry')
  assert.equal(host.scopedNames('chief').includes('create_bot'), false, 'foreign-held tool remains unmounted')

  const callsAfterTransientRecovered = calls
  // Only foreign-held create_bot remains missing -> retry timer must stop completely.
  t.mock.timers.tick(600_000)
  assert.equal(calls, callsAfterTransientRecovered, 'held.foreign must not keep retry timer spinning')

  // Once the other scope releases create_bot, a later hook picks it up immediately.
  foreignLocked = false
  await host.fireAgentCreated('chief')
  assert.equal(host.scopedNames('chief').includes('create_bot'), true, 'released foreign tool mounts on next hook')
})

test('#3097 dispose, agent/disposed, and session release cancel pending retry timers with zero leaks', async (t) => {
  const host = startHost()
  t.after(host.stop)
  await host.rt.load()
  t.mock.timers.enable({ apis: ['setTimeout'] })

  // 1. agent.ctx.effect cleanup cancels its pending retry timer.
  const chief = host.agentOf('chief')
  let chiefCalls = 0
  chief.ctx.tools.register = () => { chiefCalls += 1; throw new Error('offline') }
  await host.fireAgentCreated('chief')
  const chiefInitial = chiefCalls
  assert.ok(chiefInitial > 0)
  for (const cleanup of host.effectDisposers.get('chief') ?? []) cleanup()
  t.mock.timers.tick(300_000)
  assert.equal(chiefCalls, chiefInitial, 'agent scope cleanup stops retry timer')

  // 2. agent/disposed cancels its pending retry timer.
  const worker = host.agentOf('worker')
  let workerCalls = 0
  worker.ctx.tools.register = () => { workerCalls += 1; throw new Error('offline') }
  await host.fireAgentCreated('worker')
  const workerInitial = workerCalls
  host.fireAgentDisposed(worker)
  t.mock.timers.tick(300_000)
  assert.equal(workerCalls, workerInitial, 'agent/disposed stops retry timer')

  // 3. ctx.dispose() cancels all active timers and blocks post-dispose rescheduling.
  const freshChief = host.agentOf('chief')
  let afterDisposeCalls = 0
  freshChief.ctx.tools.register = () => { afterDisposeCalls += 1; throw new Error('offline') }
  await host.fireAgentCreated('chief')
  const beforeDispose = afterDisposeCalls
  await host.ctx.dispose()
  host.rt.hideBotUnusedTools(freshChief)
  host.rt.syncScopedTools({ resetRetries: true })
  t.mock.timers.tick(300_000)
  assert.equal(afterDisposeCalls, beforeDispose, 'ctx.dispose clears timers and prevents re-arming')
})

test('#3097 lock takeover refresh and adoptLiveWork resync Main Bot tools even after retry exhaustion', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-3097-lock-'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify(makeTeam()))
  const lockPath = join(dir, 'state.lock')
  // Simulate another live DSH instance holding state.lock so this host boots read-only.
  writeFileSync(lockPath, JSON.stringify({
    pid: process.pid + 999_999,
    host: 'other-host',
    token: 'test-lock-holder',
    since: Date.now(),
  }))
  cleanup(t, () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const hostB = startHost({ home: dir })
  cleanup(t, hostB.stop)
  await hostB.rt.load()
  assert.notEqual(hostB.rt.readOnly(), undefined, 'host B starts read-only while another host holds state.lock')

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const agentB = hostB.agentOf('chief')
  const realRegister = agentB.ctx.tools.register
  agentB.ctx.tools.register = () => {
    throw new Error('booting under read-only lock')
  }

  hostB.rt.hideBotUnusedTools(agentB)
  for (let i = 0; i < BOT_TOOLS_RETRY_MAX_ATTEMPTS; i += 1) {
    t.mock.timers.tick(retryBotToolsDelayMs(i))
  }
  assert.deepEqual(hostB.scopedNames('chief'), [], 'retry budget exhausted while host B was read-only')

  // The other host exits and releases state.lock; host B's tools service warms up right after takeover.
  unlinkSync(lockPath)
  let delayedReady = false
  agentB.ctx.tools.register = (tool) => {
    if (!delayedReady) throw new Error('still finishing post-takeover init')
    return realRegister(tool)
  }

  await hostB.rt.refresh()
  assert.equal(hostB.rt.readOnly(), undefined, 'host B took over write lock')

  // Takeover reset the exhausted retry budget, so the subsequent backoff retry mounts all Main Bot tools.
  delayedReady = true
  t.mock.timers.tick(BOT_TOOLS_RETRY_BASE_MS)
  const names = hostB.scopedNames('chief')
  for (const tool of MAIN_ADMIN_TOOLS) {
    assert.equal(names.filter(n => n === tool).length, 1, `lock takeover restores ${tool}`)
  }
})

test('#3097 adoptLiveWork resyncs live Main Bot agents after startup retry exhaustion while respecting held.foreign', async (t) => {
  const host = startHost()
  t.after(host.stop)
  await host.rt.load()
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const agent = host.agentOf('chief')
  const realRegister = agent.ctx.tools.register
  let mode = 'unavailable'
  let calls = 0
  agent.ctx.tools.register = (tool) => {
    calls += 1
    if (mode === 'unavailable') throw new Error('not ready')
    if (mode === 'foreign-create' && tool.name === 'create_bot') {
      throw new Error('tool "create_bot" is already registered')
    }
    return realRegister(tool)
  }

  await host.fireAgentCreated('chief')
  for (let i = 0; i < BOT_TOOLS_RETRY_MAX_ATTEMPTS; i += 1) {
    t.mock.timers.tick(retryBotToolsDelayMs(i))
  }
  assert.deepEqual(host.scopedNames('chief'), [])

  // During adoptLiveWork recovery, non-foreign tools mount immediately and foreign-held create_bot does not spin.
  mode = 'foreign-create'
  await host.rt.adoptLiveWork({ lazy: true })
  const names = host.scopedNames('chief')
  assert.equal(names.includes('stop_bot'), true)
  assert.equal(names.includes('create_group'), true)
  assert.equal(names.includes('delete_group'), true)
  assert.equal(names.includes('create_bot'), false)

  const callsAfterAdopt = calls
  t.mock.timers.tick(300_000)
  assert.equal(calls, callsAfterAdopt, 'adoptLiveWork resync must still respect held.foreign without polling')
})
