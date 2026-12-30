import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { engineOf, profileRoute } from '../src/host/local-agents/engines.js'
import {
  DEFAULT_COOLDOWN_MS,
  MAX_COOLDOWN_MS,
  MIN_COOLDOWN_MS,
  QuotaFailoverPool,
  baseRouteOf,
  formatCooldownRemaining,
  parseQuotaCooldownMs,
} from '../src/host/local-agents/failover.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { install as installModels } from '../src/host/models.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function fakeEngine(route, handler) {
  const opens = []
  const prompts = []
  let closed = 0
  let seq = 0
  return {
    route,
    opens,
    prompts,
    get closed() { return closed },
    async open(sessionId, opts) {
      opens.push({ sessionId, opts })
      const events = []
      const waiters = []
      const push = (event) => {
        const waiter = waiters.shift()
        if (waiter !== undefined) waiter(event)
        else events.push(event)
      }
      const sess = {
        acpSessionId: `${route}-cli-${++seq}`,
        resumed: Boolean(opts.resumeId),
        dead: false,
        push,
        next: () => (events.length > 0 ? Promise.resolve(events.shift()) : new Promise(resolve => waiters.push(resolve))),
      }
      if (opts.resumeId && !opts.resumeId.startsWith(`${route}-cli-`)) {
        throw new Error(`cross-account resume leak: ${route} received ${opts.resumeId}`)
      }
      return sess
    },
    async prompt(session, blocks, opts) {
      prompts.push({ session, blocks, opts })
      await handler(session, blocks, opts)
    },
    async closeSession(session) {
      session.dead = true
    },
    async close() {
      closed += 1
    },
    forget() {},
    abortSession() {},
  }
}

async function collectStream(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

test('parseQuotaCooldownMs parses real Antigravity reset durations, ISO timestamps, retryAfterMs, and bounded fallbacks', () => {
  const now = Date.parse('2026-12-10T06:00:00.000Z')

  const agy = parseQuotaCooldownMs(
    { message: '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 71h49m38s.' },
    { now },
  )
  assert.equal(agy.resetsAtKnown, true)
  assert.equal(agy.cooldownMs, ((71 * 60 + 49) * 60 + 38) * 1_000)
  assert.equal(agy.cooldownUntil, now + agy.cooldownMs)

  const iso = parseQuotaCooldownMs({ message: 'Usage limit exceeded; resets at 2026-12-10T07:30:00Z' }, { now })
  assert.equal(iso.resetsAtKnown, true)
  assert.equal(iso.cooldownMs, 90 * 60_000)

  const header = parseQuotaCooldownMs({ providerRetryAfterMs: 45_000, message: '429 Too Many Requests' }, { now })
  assert.equal(header.resetsAtKnown, true)
  assert.equal(header.cooldownMs, 45_000)

  const tiny = parseQuotaCooldownMs({ retryAfterMs: 1_000 }, { now })
  assert.equal(tiny.cooldownMs, MIN_COOLDOWN_MS)

  const huge = parseQuotaCooldownMs({ message: 'Resets in 999d' }, { now })
  assert.equal(huge.cooldownMs, MAX_COOLDOWN_MS)

  const fromQuota = parseQuotaCooldownMs(
    { message: 'quota exceeded' },
    {
      now,
      quotaView: {
        status: 'ok',
        groups: [{ windows: [{ window: '5h', remainingFraction: 0, resetAt: now + 12 * 60_000, disabled: false }] }],
      },
    },
  )
  assert.equal(fromQuota.resetsAtKnown, true)
  assert.equal(fromQuota.cooldownMs, 12 * 60_000)

  const fb1 = parseQuotaCooldownMs({ message: 'quota reached' }, { now, consecutiveExhaustions: 1 })
  const fb2 = parseQuotaCooldownMs({ message: 'quota reached' }, { now, consecutiveExhaustions: 2 })
  const fb3 = parseQuotaCooldownMs({ message: 'quota reached' }, { now, consecutiveExhaustions: 3 })
  const fb4 = parseQuotaCooldownMs({ message: 'quota reached' }, { now, consecutiveExhaustions: 9 })
  assert.equal(fb1.resetsAtKnown, false)
  assert.equal(fb1.cooldownMs, DEFAULT_COOLDOWN_MS)
  assert.equal(fb2.cooldownMs, 15 * 60_000)
  assert.equal(fb3.cooldownMs, 30 * 60_000)
  assert.equal(fb4.cooldownMs, 30 * 60_000)
  assert.equal(formatCooldownRemaining(45_000), '45s')
  assert.equal(formatCooldownRemaining(12 * 60_000), '12m')
  assert.equal(formatCooldownRemaining(2 * 3_600_000 + 15 * 60_000), '2h 15m')
})

test('QuotaFailoverPool enforces strict same-engine boundaries, sign-in/gate guards, ranking, and cooldown recovery', () => {
  let clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })

  assert.equal(baseRouteOf('local-antigravity'), 'local-antigravity')
  assert.equal(baseRouteOf('local-antigravity@agy2'), 'local-antigravity')
  assert.equal(baseRouteOf('local-acp-custom'), null)

  // Never crosses engine boundary even when passed foreign routes.
  pool.markExhausted('local-antigravity', { error: { message: 'Resets in 10m' } })
  const noCross = pool.selectRoute('local-antigravity', {
    candidates: ['local-antigravity', 'local-codex-cli', 'local-devin-cli'],
    signInState: () => true,
  })
  assert.equal(noCross.route, null)
  assert.equal(noCross.allExhausted, true)
  assert.equal(noCross.poolSize, 1)

  // Respects signInState === false and hasRouteGate === true; prefers confirmed signed-in.
  const picked = pool.selectRoute('local-antigravity', {
    candidates: ['local-antigravity', 'local-antigravity@out', 'local-antigravity@gated', 'local-antigravity@unknown', 'local-antigravity@ready'],
    hasRouteGate: route => route === 'local-antigravity@gated',
    signInState: route => (route === 'local-antigravity@out' ? false : route === 'local-antigravity@ready' ? true : null),
  })
  assert.equal(picked.route, 'local-antigravity@ready')
  assert.equal(picked.switched, true)

  // Multi-group passive quota view does not falsely block when one group still has quota.
  const partialView = {
    status: 'ok',
    fetchedAt: clock,
    groups: [
      { label: 'Gemini', windows: [{ window: '5h', remainingFraction: 0, resetAt: clock + 60_000, disabled: false }] },
      { label: 'Claude', windows: [{ window: '5h', remainingFraction: 0.8, resetAt: clock + 60_000, disabled: false }] },
    ],
  }
  assert.equal(pool.isCoolingDown('local-antigravity@ready', { quotaView: partialView }), false)

  // All windows at 0% passively cools down the account until resetAt.
  const emptyView = {
    status: 'ok',
    fetchedAt: clock,
    groups: [{ label: 'All', windows: [{ window: '5h', remainingFraction: 0, resetAt: clock + 120_000, disabled: false }] }],
  }
  assert.equal(pool.isCoolingDown('local-antigravity@ready', { quotaView: emptyView }), true)

  // Advancing clock past cooldown expires it and restores primary on a cold turn.
  clock += 11 * 60_000
  const recovered = pool.selectRoute('local-antigravity', {
    candidates: ['local-antigravity', 'local-antigravity@ready'],
    signInState: () => true,
  })
  assert.equal(recovered.route, 'local-antigravity')
  assert.equal(recovered.switched, false)

  // Live healthy quota probe clears an earlier runtime exhaustion.
  pool.markExhausted('local-antigravity', { error: { message: 'Resets in 60m' } })
  assert.equal(pool.isCoolingDown('local-antigravity'), true)
  const cleared = pool.observeQuota('local-antigravity', {
    status: 'ok',
    fetchedAt: clock + 5_000,
    groups: [{ windows: [{ window: '5h', remainingFraction: 0.9, resetAt: clock + 3_600_000, disabled: false }] }],
  })
  assert.equal(cleared, true)
  assert.equal(pool.isCoolingDown('local-antigravity'), false)
})

test('LocalAgentAdapter automatically fails over across Antigravity accounts on LOCAL_AGENT_QUOTA without cross-account session bleed, and recovers after cooldown', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failover-'))
  let clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const profiles = [
    { id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' },
    { id: 'agy3', baseRoute: 'local-antigravity', name: 'AGY 3' },
  ]
  const routes = ['local-antigravity', 'local-antigravity@agy2', 'local-antigravity@agy3']
  const records = new Map()
  const failovers = []
  const statusEvents = []
  const quotaState = {
    'local-antigravity': 'quota',
    'local-antigravity@agy2': 'ok',
    'local-antigravity@agy3': 'ok',
  }
  const engines = new Map()

  const adapter = new LocalAgentAdapter({
    home,
    rt: {
      warn() {},
      noteLocalAgentEvent(sessionId, event) { statusEvents.push({ sessionId, event }) },
    },
    profiles: () => profiles,
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        if (quotaState[route] === 'quota') {
          session.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
          return
        }
        session.push({ type: 'text', text: `reply-from-${route}` })
        session.push({ type: 'done' })
      })
      engines.set(route, eng)
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
    onQuotaHealthy: route => pool.markHealthy(route),
    onQuotaFailover: (info) => {
      failovers.push(info)
      pool.recordSessionFailover(info.sessionId, {
        requestedRoute: info.requestedRoute,
        activeRoute: info.toRoute,
        fromRoute: info.fromRoute,
        cooldownUntil: info.fromCooldown?.cooldownUntil ?? null,
      })
      statusEvents.push({ sessionId: info.sessionId, event: { type: 'status', text: `${info.fromRoute}->${info.toRoute}` } })
    },
    formatQuotaExhausted: (requestedRoute, { triedRoutes, error } = {}) => {
      let earliestResetAt = null
      for (const route of routes) {
        const active = pool.cooldownOf(route)
        if (active && (earliestResetAt === null || active.cooldownUntil < earliestResetAt)) earliestResetAt = active.cooldownUntil
      }
      return pool.formatAllExhaustedMessage({
        engineName: 'Antigravity',
        triedNames: [...triedRoutes],
        earliestResetAt,
        lastMessage: error?.message ?? '',
      })
    },
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    // Seed an existing record belonging to primary so we prove failover does NOT pass primary's cliSessionId to agy2.
    records.set('sess-1', { route: 'local-antigravity', cliSessionId: 'local-antigravity-cli-old', cwd: home, handedId: 'm0' })

    const chunks1 = await collectStream(adapter.stream({
      sessionId: 'sess-1',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [
        { id: 'm0', role: 'user', content: [{ type: 'text', text: 'earlier' }] },
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
      ],
    }))
    const text1 = chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(text1, 'reply-from-local-antigravity@agy2')
    assert.equal(failovers.length, 1)
    assert.equal(failovers[0].fromRoute, 'local-antigravity')
    assert.equal(failovers[0].toRoute, 'local-antigravity@agy2')
    assert.equal(pool.isCoolingDown('local-antigravity'), true)
    assert.equal(engines.get('local-antigravity@agy2').opens[0].opts.resumeId, undefined)
    assert.equal(records.get('sess-1').route, 'local-antigravity@agy2')

    // Turn 2 while primary is still cooling down routes directly to agy2 with zero wasted primary prompts.
    const primaryPromptsBefore = engines.get('local-antigravity').prompts.length
    const chunks2 = await collectStream(adapter.stream({
      sessionId: 'sess-1',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [
        { id: 'm0', role: 'user', content: [{ type: 'text', text: 'earlier' }] },
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { id: 'm2', role: 'user', content: [{ type: 'text', text: 'follow up' }] },
      ],
    }))
    assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'reply-from-local-antigravity@agy2')
    assert.equal(engines.get('local-antigravity').prompts.length, primaryPromptsBefore)

    // Now agy2 hits quota too -> automatically hops to agy3!
    quotaState['local-antigravity@agy2'] = 'quota'
    const chunks3 = await collectStream(adapter.stream({
      sessionId: 'sess-1',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { id: 'm3', role: 'user', content: [{ type: 'text', text: 'third turn' }] },
      ],
    }))
    assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'reply-from-local-antigravity@agy3')
    assert.equal(pool.isCoolingDown('local-antigravity@agy2'), true)

    // Now agy3 ALSO hits quota on a fresh session -> all 3 exhausted -> clear LOCAL_AGENT_QUOTA error with reset window.
    quotaState['local-antigravity@agy3'] = 'quota'
    await assert.rejects(
      () => collectStream(adapter.stream({
        sessionId: 'sess-2',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'all out' }] }],
      })),
      (error) => {
        assert.equal(error.code, 'LOCAL_AGENT_QUOTA')
        assert.match(error.message, /quota/i)
        return true
      },
    )

    // Advance clock past 20m cooldown & restore primary quota -> new cold turn recovers to primary automatically!
    clock += 25 * 60_000
    quotaState['local-antigravity'] = 'ok'
    await adapter.closeSession('sess-1', 'idle')
    const chunks4 = await collectStream(adapter.stream({
      sessionId: 'sess-1',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [{ id: 'm4', role: 'user', content: [{ type: 'text', text: 'recovered' }] }],
    }))
    assert.equal(chunks4.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'reply-from-local-antigravity')
    assert.equal(records.get('sess-1').route, 'local-antigravity')

    // One-shot ask() also fails over cleanly when primary hits quota.
    quotaState['local-antigravity'] = 'quota'
    quotaState['local-antigravity@agy2'] = 'ok'
    pool.clear('local-antigravity@agy2')
    const askReply = await adapter.ask('sess-ask', {
      route: 'local-antigravity',
      model: 'gemini-4-neon',
      system: 'sys',
      prompt: 'decide',
    })
    assert.equal(askReply, 'reply-from-local-antigravity@agy2')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('LocalAgentAdapter does NOT replay mid-stream after partial output on LOCAL_AGENT_QUOTA, and arms failover for next turn', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failover-partial-'))
  const clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const profiles = [{ id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' }]
  const routes = ['local-antigravity', 'local-antigravity@agy2']
  const records = new Map()
  const armedEvents = []
  let backupPrompts = 0

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => profiles,
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => fakeEngine(route, async (session) => {
      if (route === 'local-antigravity') {
        session.push({ type: 'text', text: 'partial answer ' })
        await sleep(5)
        session.push({ type: 'error', error: { message: '429 Too Many Requests. Resets in 10m.' } })
        return
      }
      backupPrompts += 1
      session.push({ type: 'text', text: 'backup reply' })
      session.push({ type: 'done' })
    }),
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
    onQuotaHealthy: route => pool.markHealthy(route),
    onQuotaFailover: info => armedEvents.push(info),
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const partialChunks = []
    await assert.rejects(
      async () => {
        for await (const chunk of adapter.stream({
          sessionId: 'sess-partial',
          provider: 'local-antigravity',
          model: 'gemini-4-neon',
          messages: [{ id: 'p1', role: 'user', content: [{ type: 'text', text: 'run' }] }],
        })) {
          partialChunks.push(chunk)
        }
      },
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(partialChunks.some(c => c.type === 'text-delta' && c.text === 'partial answer '), true)
    assert.equal(backupPrompts, 0, 'must not silently re-run prompt on backup after partial output')
    assert.equal(pool.isCoolingDown('local-antigravity'), true)
    assert.equal(armedEvents.some(e => e.armedForNextTurn === true && e.toRoute === 'local-antigravity@agy2'), true)

    // Next explicit turn now seamlessly uses backup.
    const nextChunks = await collectStream(adapter.stream({
      sessionId: 'sess-partial',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [
        { id: 'p1', role: 'user', content: [{ type: 'text', text: 'run' }] },
        { id: 'p2', role: 'user', content: [{ type: 'text', text: 'continue' }] },
      ],
    }))
    assert.equal(nextChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'backup reply')
    assert.equal(backupPrompts, 1)
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('Antigravity and Devin named profile isolation contracts + profile fork capability fix', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-iso-check-'))
  try {
    const agySpec = engineOf(
      profileRoute('local-antigravity', 'agy2'),
      [],
      [{ id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' }],
      { home },
    )
    assert.equal(agySpec.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1')
    assert.deepEqual(agySpec.args, ['acp', '--gemini-dir', agySpec.profileDir, '--app-data-dir', 'antigravity-acp'])

    const devinSpec = engineOf(
      profileRoute('local-devin-cli', 'alt'),
      [],
      [{ id: 'alt', baseRoute: 'local-devin-cli', name: 'Devin Alt' }],
      { home: '/srv/home', platform: 'darwin' },
    )
    assert.deepEqual(devinSpec.args, ['acp', '--process-model', 'in-process'])
    assert.equal(devinSpec.env.XDG_DATA_HOME, posix.join(devinSpec.profileDir, 'data'))
    assert.equal(devinSpec.env.XDG_CONFIG_HOME, posix.join(devinSpec.profileDir, 'config'))
    assert.equal(devinSpec.env.XDG_CACHE_HOME, posix.join(devinSpec.profileDir, 'cache'))

    // Verify localAgentSupportsFork resolves baseRoute for named profiles via installLocalAgents.
    const registered = new Set()
    const effects = []
    const rt = {
      home,
      ctx: {
        get: (name) => (name === 'llm'
          ? {
              listProviders: () => [],
              registerAdapter: (routes) => {
                routes.forEach(r => registered.add(r))
                return Object.assign(() => {}, { replace: next => { registered.clear(); next.forEach(r => registered.add(r)) } })
              },
            }
          : undefined),
        effect: fn => effects.push(fn()),
      },
      state: {
        bots: {
          b1: { id: 'b1', name: 'Coder', model: 'local-codex-cli@work/gpt-6.2', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli' } },
        },
        localAgents: {
          custom: [],
          profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work' }],
          retiredProfiles: [],
          sessions: {},
          windows: {},
        },
      },
      teamTools: [],
      save: async () => {},
      load: async () => {},
      warn() {},
      releaseKickoff: async () => {},
    }
    installLocalAgents(rt, {
      findExecutable: cmd => (cmd === 'codex' ? '/usr/local/bin/codex' : undefined),
      probeVersion: async () => ({ ok: true, version: 'codex-cli 0.120.0' }),
      probeSignIn: async () => true,
      refreshSearchDirs: async () => {},
    })
    try {
      const canForkBase = await rt.ensureLocalAgentForkCapability('local-codex-cli')
      const canForkProfile = await rt.ensureLocalAgentForkCapability('local-codex-cli@work')
      assert.equal(canForkBase, true)
      assert.equal(canForkProfile, true)
      assert.equal(rt.localAgentSupportsFork('local-codex-cli@work'), true)

      // Adding a new healthy same-engine profile lifts bots blocked on LOCAL_AGENT_QUOTA.
      await rt.localAgentsEndpoint('local-agent-profile-add', { baseRoute: 'local-codex-cli', name: 'Backup' })
      assert.equal(rt.state.bots.b1.blocked, undefined)
    } finally {
      for (const dispose of effects) await dispose?.()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('models agent/request-error short-circuits LOCAL_AGENT_QUOTA without spinning on retry policies', async () => {
  const handlers = new Map()
  const rt = {
    ctx: {
      on: (event, fn) => handlers.set(event, fn),
      get: () => undefined,
      effect: () => {},
    },
    state: { bots: {}, rooms: {} },
    isBotSession: () => true,
    warn() {},
  }
  installModels(rt)
  const onRequestError = handlers.get('agent/request-error')
  assert.equal(typeof onRequestError, 'function')

  let nextCalled = false
  const decision = await onRequestError(
    {
      agent: { id: 'sess-q' },
      turn: 1,
      step: 1,
      provider: 'local-antigravity',
      signal: new AbortController().signal,
      retryPolicy: { mode: 'normal', maxRetries: 5, retryableCodes: ['LOCAL_AGENT_QUOTA'] },
      failure: { code: 'LOCAL_AGENT_QUOTA', message: 'All 3 Antigravity accounts are out of quota' },
    },
    async () => {
      nextCalled = true
      return { kind: 'retry' }
    },
  )
  assert.equal(decision, undefined)
  assert.equal(nextCalled, false)
})

// Regression: the P1 out-of-order completion race. Bot A starts a long healthy turn
// on an account; meanwhile Bot B hits quota on the SAME account and writes a cooldown;
// A's turn ends successfully afterwards. A's success only proves the account served
// requests started before B's evidence — it must not erase B's cooldown, or the next
// turn would pick the rate-limited account again.
function raceHarness(home, { handler }) {
  const records = new Map()
  const pool = new QuotaFailoverPool({ now: () => Date.parse('2026-12-10T06:00:00.000Z') })
  const routes = ['local-antigravity', 'local-antigravity@agy2']
  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => [{ id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' }],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => fakeEngine(route, handler),
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    quotaEpochOf: route => pool.generationOf(route),
    onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
    onQuotaHealthy: (route, { generation } = {}) => pool.markHealthy(route, { generation }),
    onQuotaFailover: () => {},
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  return { adapter, pool, records }
}

test('a late healthy stream completion does not erase a fresher cooldown written by a concurrent failure', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failover-race-'))
  // Gate lets bot A's turn hold mid-stream while bot B's failure lands.
  let releaseA
  const gateA = new Promise(resolve => { releaseA = resolve })
  let gateArmed = false
  const sessions = new Map()
  const { adapter, pool } = raceHarness(home, {
    handler: async (session) => {
      sessions.set(session.acpSessionId, true)
      if (session.quotaBehavior === 'fail') {
        session.push({ type: 'error', error: { message: '429 Too Many Requests. Resets in 20m.' } })
        return
      }
      session.push({ type: 'text', text: 'half reply ' })
      if (!gateArmed) {
        gateArmed = true
        await gateA
      }
      session.push({ type: 'text', text: 'rest of reply' })
      session.push({ type: 'done' })
    },
  })
  try {
    // Patch open() so bot B's session can be told to fail while bot A's succeeds.
    const engineFor = adapter.engine('local-antigravity')
    const rawOpen = engineFor.open.bind(engineFor)
    engineFor.open = async (sessionId, opts) => {
      const session = await rawOpen(sessionId, opts)
      session.quotaBehavior = sessionId === 'sess-b' ? 'fail' : 'ok'
      return session
    }

    const turnA = collectStream(adapter.stream({
      sessionId: 'sess-a',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [{ id: 'a1', role: 'user', content: [{ type: 'text', text: 'slow turn' }] }],
    }))
    // Let A start and hold inside the gate.
    await sleep(30)
    // B hits quota on the same account; its failover retry runs on the backup account.
    const turnB = collectStream(adapter.stream({
      sessionId: 'sess-b',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [{ id: 'b1', role: 'user', content: [{ type: 'text', text: 'fast turn' }] }],
    }))
    await turnB
    assert.equal(pool.isCoolingDown('local-antigravity'), true, 'B wrote the cooldown')
    // A finishes successfully only now — its health report is stale evidence.
    releaseA()
    const chunksA = await turnA
    assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'half reply rest of reply')
    assert.equal(pool.isCoolingDown('local-antigravity'), true, 'the fresher cooldown survives the late success')
    // And the pool keeps routing away from the rate-limited account.
    const picked = pool.selectRoute('local-antigravity', {
      candidates: ['local-antigravity', 'local-antigravity@agy2'],
      signInState: () => true,
    })
    assert.equal(picked.route, 'local-antigravity@agy2')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('a late healthy auxiliary ask does not erase a fresher cooldown written by a concurrent failure', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failover-ask-race-'))
  let releaseA
  const gateA = new Promise(resolve => { releaseA = resolve })
  let primaryStarted = 0
  const firstSeen = Promise.withResolvers()
  const { adapter, pool } = raceHarness(home, {
    handler: async (session) => {
      if (session.acpSessionId.startsWith('local-antigravity@agy2')) {
        // The backup account always serves.
        session.push({ type: 'text', text: 'backup-decision' })
        session.push({ type: 'done' })
        return
      }
      primaryStarted += 1
      if (primaryStarted === 1) {
        // First ask (bot A) holds in the gate, then succeeds.
        firstSeen.resolve()
        await gateA
        session.push({ type: 'text', text: 'a-decision' })
        session.push({ type: 'done' })
        return
      }
      // Second ask (bot B) hits quota immediately.
      session.push({ type: 'error', error: { message: 'Individual quota reached. Resets in 20m.' } })
    },
  })
  try {
    const askA = adapter.ask('sess-side-a', {
      route: 'local-antigravity', model: 'gemini-4-neon', system: 'sys', prompt: 'decide slowly',
    })
    await firstSeen.promise
    const askB = adapter.ask('sess-side-b', {
      route: 'local-antigravity', model: 'gemini-4-neon', system: 'sys', prompt: 'decide fast',
    })
    // B hit quota on the primary and failed over to the backup account.
    const replyB = await askB
    assert.equal(replyB, 'backup-decision', 'B failed over to the backup account')
    assert.equal(pool.isCoolingDown('local-antigravity'), true, 'B wrote the cooldown')
    releaseA()
    const replyA = await askA
    assert.equal(replyA, 'a-decision')
    assert.equal(pool.isCoolingDown('local-antigravity'), true, 'the fresher cooldown survives the late ask success')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

// Regression: when every signed-in account of the same-engine pool sits in cooldown,
// the adapter must fail fast BEFORE spawning a CLI or sending a prompt — re-hitting
// the rate-limited accounts only burns them further and delays the error the user
// needs. The error names the earliest known recovery moment.
function allCoolingHarness(home) {
  const records = new Map()
  const pool = new QuotaFailoverPool({ now: () => Date.parse('2026-12-10T06:00:00.000Z') })
  const routes = ['local-antigravity', 'local-antigravity@agy2']
  const engines = new Map()
  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => [{ id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' }],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        session.push({ type: 'text', text: 'should never run' })
        session.push({ type: 'done' })
      })
      engines.set(route, eng)
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    quotaEpochOf: route => pool.generationOf(route),
    onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
    onQuotaHealthy: (route, { generation } = {}) => pool.markHealthy(route, { generation }),
    onQuotaFailover: () => {},
    formatQuotaExhausted: (requestedRoute, { triedRoutes } = {}) => {
      let earliestResetAt = null
      for (const route of routes) {
        const active = pool.cooldownOf(route)
        if (active && (earliestResetAt === null || active.cooldownUntil < earliestResetAt)) earliestResetAt = active.cooldownUntil
      }
      return pool.formatAllExhaustedMessage({
        engineName: 'Antigravity',
        triedNames: [...(triedRoutes ?? [])],
        earliestResetAt,
        lastMessage: '',
      })
    },
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  const spawnCounts = () => ({
    opens: [...engines.values()].reduce((n, e) => n + e.opens.length, 0),
    prompts: [...engines.values()].reduce((n, e) => n + e.prompts.length, 0),
  })
  return { adapter, pool, engines, spawnCounts }
}

test('a fully cooling pool fails a stream fast without spawning any CLI, naming the recovery window', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failfast-stream-'))
  const { adapter, pool, engines, spawnCounts } = allCoolingHarness(home)
  try {
    // Both pool members have just proven rate-limited.
    pool.markExhausted('local-antigravity', { error: { message: 'Resets in 20m' } })
    pool.markExhausted('local-antigravity@agy2', { error: { message: 'Resets in 35m' } })
    assert.equal(pool.isCoolingDown('local-antigravity'), true)
    assert.equal(pool.isCoolingDown('local-antigravity@agy2'), true)

    await assert.rejects(
      () => collectStream(adapter.stream({
        sessionId: 'sess-fast',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'f1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      })),
      (error) => {
        assert.equal(error.code, 'LOCAL_AGENT_QUOTA')
        assert.match(error.message, /out of quota/i)
        assert.match(error.message, /earliest cooldown ends in/i)
        return true
      },
    )
    const counts = spawnCounts()
    assert.equal(counts.opens, 0, `no CLI may start while the whole pool cools, got ${counts.opens} opens`)
    assert.equal(counts.prompts, 0, `no prompt may go out while the whole pool cools, got ${counts.prompts} prompts`)
    void engines
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('a fully cooling pool fails an auxiliary ask fast without spawning any CLI, naming the recovery window', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failfast-ask-'))
  const { adapter, pool, spawnCounts } = allCoolingHarness(home)
  try {
    pool.markExhausted('local-antigravity', { error: { message: 'Resets in 20m' } })
    pool.markExhausted('local-antigravity@agy2', { error: { message: 'Resets in 35m' } })

    await assert.rejects(
      () => adapter.ask('sess-side-fast', {
        route: 'local-antigravity', model: 'gemini-4-neon', system: 'sys', prompt: 'decide',
      }),
      (error) => {
        assert.equal(error.code, 'LOCAL_AGENT_QUOTA')
        assert.match(error.message, /out of quota/i)
        assert.match(error.message, /earliest cooldown ends in/i)
        return true
      },
    )
    const counts = spawnCounts()
    assert.equal(counts.opens, 0, `no CLI may start while the whole pool cools, got ${counts.opens} opens`)
    assert.equal(counts.prompts, 0, `no prompt may go out while the whole pool cools, got ${counts.prompts} prompts`)
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('a lone signed-in account in cooldown fails fast consistently, while a healthy one is never blocked', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-failfast-single-'))
  const records = new Map()
  const pool = new QuotaFailoverPool({ now: () => Date.parse('2026-12-10T06:00:00.000Z') })
  const routes = ['local-antigravity']
  const engines = new Map()
  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        session.push({ type: 'text', text: 'lone reply' })
        session.push({ type: 'done' })
      })
      engines.set(route, eng)
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    quotaEpochOf: route => pool.generationOf(route),
    onQuotaExhausted: (route, { error } = {}) => { pool.markExhausted(route, { error }) },
    onQuotaHealthy: (route, { generation } = {}) => pool.markHealthy(route, { generation }),
    onQuotaFailover: () => {},
    formatQuotaExhausted: (requestedRoute, { triedRoutes } = {}) => {
      let earliestResetAt = null
      for (const route of routes) {
        const active = pool.cooldownOf(route)
        if (active && (earliestResetAt === null || active.cooldownUntil < earliestResetAt)) earliestResetAt = active.cooldownUntil
      }
      return pool.formatAllExhaustedMessage({
        engineName: 'Antigravity',
        triedNames: [...(triedRoutes ?? [])],
        earliestResetAt,
        lastMessage: '',
      })
    },
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  const counts = () => ({
    opens: [...engines.values()].reduce((n, e) => n + e.opens.length, 0),
    prompts: [...engines.values()].reduce((n, e) => n + e.prompts.length, 0),
  })
  try {
    // Healthy single account: no blocking, the turn just runs.
    const chunks = await collectStream(adapter.stream({
      sessionId: 'sess-lone',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [{ id: 'l1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'lone reply')
    assert.equal(counts().opens > 0, true, 'a healthy single account must keep serving')

    // The same account freshly cooling: the policy is uniform — fail fast instead of
    // hammering the proven-limited account again, with the recovery window in the error.
    pool.markExhausted('local-antigravity', { error: { message: 'Resets in 20m' } })
    const before = counts()
    await assert.rejects(
      () => collectStream(adapter.stream({
        sessionId: 'sess-lone-2',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'l2', role: 'user', content: [{ type: 'text', text: 'hi again' }] }],
      })),
      (error) => {
        assert.equal(error.code, 'LOCAL_AGENT_QUOTA')
        assert.match(error.message, /out of quota/i)
        return true
      },
    )
    assert.equal(counts().opens, before.opens, 'no extra CLI spawn for the cooling single account')
    assert.equal(counts().prompts, before.prompts, 'no extra prompt for the cooling single account')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('switching to another model on the same local-agent route works immediately after one model exhausts quota', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-model-switch-quota-'))
  const records = new Map()
  let clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const routes = ['local-antigravity']
  const seenModels = []
  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => fakeEngine(route, async (session) => {
      const activeModel = seenModels.at(-1)
      if (activeModel === 'claude-opus-4-6-thinking') {
        session.push({ type: 'error', error: new Error('Individual quota reached. Resets in 4h.') })
      } else {
        session.push({ type: 'text', text: `answered on ${activeModel}` })
        session.push({ type: 'done' })
      }
    }),
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
    onQuotaFailover: () => {},
    formatQuotaExhausted: (requestedRoute, { model, triedRoutes } = {}) => {
      let earliestResetAt = null
      for (const route of routes) {
        const active = pool.cooldownOf(route, { model })
        if (active && (earliestResetAt === null || active.cooldownUntil < earliestResetAt)) earliestResetAt = active.cooldownUntil
      }
      return pool.formatAllExhaustedMessage({
        engineName: 'Antigravity',
        triedNames: [...(triedRoutes ?? [])],
        earliestResetAt,
        lastMessage: '',
      })
    },
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  const origSpawn = adapter.deps.spawnEngine
  adapter.deps.spawnEngine = (kind, route, spec) => {
    const eng = origSpawn(kind, route, spec)
    const origOpen = eng.open.bind(eng)
    eng.open = async (sid, opts) => {
      seenModels.push(opts.model)
      return origOpen(sid, opts)
    }
    return eng
  }
  try {
    // 1. Model A hits quota in a group session and enters a 4h model-scoped cooldown.
    await assert.rejects(
      () => collectStream(adapter.stream({
        sessionId: 'group-sess-1',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [{ id: 'g1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] }],
      })),
      error => error.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), true)
    assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-3-pro' }), false)

    // 2. Switching the Bot to model B on the SAME CLI immediately succeeds instead of
    //    failing fast against model A's cooldown.
    const chunks = await collectStream(adapter.stream({
      sessionId: 'group-sess-1',
      provider: 'local-antigravity',
      model: 'gemini-3-pro',
      messages: [
        { id: 'g1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
        { id: 'g2', role: 'user', content: [{ type: 'text', text: 'turn 2 after switch' }] },
      ],
    }))
    assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'answered on gemini-3-pro')

    // 3. Model A's cooldown remains intact even after model B succeeds.
    assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), true)
    const opensBefore = seenModels.length
    await assert.rejects(
      () => collectStream(adapter.stream({
        sessionId: 'group-sess-1',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [{ id: 'g3', role: 'user', content: [{ type: 'text', text: 'back to exhausted' }] }],
      })),
      error => error.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(seenModels.length, opensBefore, 'exhausted model A still fails fast during its own cooldown')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('switching a local-agent session back from an explicit model to default starts a clean CLI session instead of resuming the exhausted model', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-switch-back-default-'))
  const records = new Map()
  const pool = new QuotaFailoverPool({ now: () => Date.parse('2026-12-10T06:00:00.000Z') })
  const routes = ['local-antigravity']
  const openHistory = []
  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        const lastOpen = openHistory.at(-1)
        if (lastOpen.model === 'claude-opus-4-6-thinking' && openHistory.length >= 2) {
          session.push({ type: 'error', error: new Error('Individual quota reached. Resets in 2h.') })
        } else {
          session.push({ type: 'text', text: `ok:${lastOpen.model}:resumed=${Boolean(lastOpen.resumeId)}` })
          session.push({ type: 'done' })
        }
      })
      const origOpen = eng.open.bind(eng)
      eng.open = async (sid, opts) => {
        openHistory.push({ sid, model: opts.model, resumeId: opts.resumeId })
        return origOpen(sid, opts)
      }
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
    onQuotaFailover: () => {},
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  try {
    // Turn 1 succeeds on explicit model, saving cliSessionId with model='claude-opus-4-6-thinking'.
    const first = await collectStream(adapter.stream({
      sessionId: 'group-default-1',
      provider: 'local-antigravity',
      model: 'claude-opus-4-6-thinking',
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    }))
    assert.equal(first.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ok:claude-opus-4-6-thinking:resumed=false')
    assert.equal(records.get('group-default-1')?.model, 'claude-opus-4-6-thinking')
    assert.ok(records.get('group-default-1')?.cliSessionId)

    // Switch back to CLI default: must NOT resume the CLI session pinned to the old model.
    const second = await collectStream(adapter.stream({
      sessionId: 'group-default-1',
      provider: 'local-antigravity',
      model: 'default',
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { id: 'm2', role: 'user', content: [{ type: 'text', text: 'continue on default' }] },
      ],
    }))
    assert.equal(second.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ok:default:resumed=false')
    assert.equal(openHistory.at(-1).resumeId, undefined, 'switching back to default must not resume an explicit-model CLI thread')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('multi-account sticky failover returns to preferred account when the Bot switches to another healthy model', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-multi-model-switch-'))
  const records = new Map()
  const pool = new QuotaFailoverPool({ now: () => Date.parse('2026-12-10T06:00:00.000Z') })
  const routes = ['local-antigravity', 'local-antigravity@agy2']
  const calls = []
  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => [{ id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' }],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        const last = calls.at(-1)
        if (last.route === 'local-antigravity' && last.model === 'claude-opus-4-6-thinking') {
          session.push({ type: 'error', error: new Error('quota reached. Resets in 30m.') })
        } else {
          session.push({ type: 'text', text: `${last.route}/${last.model}` })
          session.push({ type: 'done' })
        }
      })
      const origOpen = eng.open.bind(eng)
      eng.open = async (sid, opts) => {
        calls.push({ route, model: opts.model })
        return origOpen(sid, opts)
      }
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
    onQuotaFailover: (info) => {
      pool.recordSessionFailover(info.sessionId, {
        requestedRoute: info.requestedRoute,
        activeRoute: info.toRoute,
        fromRoute: info.fromRoute,
        model: info.model,
        cooldownUntil: info.fromCooldown?.cooldownUntil ?? null,
      })
    },
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  try {
    // Primary hits quota on model A -> fails over to @agy2 (warm live session on @agy2).
    const r1 = await collectStream(adapter.stream({
      sessionId: 'group-multi-1',
      provider: 'local-antigravity',
      model: 'claude-opus-4-6-thinking',
      messages: [{ id: 'a1', role: 'user', content: [{ type: 'text', text: 'first' }] }],
    }))
    assert.equal(r1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'local-antigravity@agy2/claude-opus-4-6-thinking')

    // User switches the Bot to model B: primary is healthy for model B, so it must NOT stay
    // pinned on @agy2's warm failover session from model A.
    const r2 = await collectStream(adapter.stream({
      sessionId: 'group-multi-1',
      provider: 'local-antigravity',
      model: 'gemini-3-pro',
      messages: [
        { id: 'a1', role: 'user', content: [{ type: 'text', text: 'first' }] },
        { id: 'a2', role: 'user', content: [{ type: 'text', text: 'switched' }] },
      ],
    }))
    assert.equal(r2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'local-antigravity/gemini-3-pro')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('aside quota exhaustion on one model scopes cooldown to that model and never blocks another healthy model', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-aside-model-quota-'))
  const records = new Map()
  const pool = new QuotaFailoverPool({ now: () => Date.parse('2026-12-10T06:00:00.000Z') })
  const routes = ['local-antigravity']
  let lastOpenedModel
  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        if (lastOpenedModel === 'claude-opus-4-6-thinking') {
          session.push({ type: 'error', error: new Error('Individual quota reached. Resets in 3h.') })
        } else {
          session.push({ type: 'text', text: `stream-ok:${lastOpenedModel}` })
          session.push({ type: 'done' })
        }
      })
      const origOpen = eng.open.bind(eng)
      eng.open = async (sid, opts) => {
        lastOpenedModel = opts.model
        return origOpen(sid, opts)
      }
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
    onQuotaFailover: () => {},
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  try {
    // Aside request hits quota on opus: collect() reports exhaustion with model='claude-opus-4-6-thinking'.
    await assert.rejects(
      () => adapter.ask('aside-sess-1', {
        route: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        system: 'sys',
        prompt: 'quick aside',
      }),
      error => error.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), true)
    assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-3-pro' }), false)

    // A group Bot on the same account using gemini-3-pro must still succeed immediately.
    const chunks = await collectStream(adapter.stream({
      sessionId: 'group-after-aside',
      provider: 'local-antigravity',
      model: 'gemini-3-pro',
      messages: [{ id: 'a1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    }))
    assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'stream-ok:gemini-3-pro')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('switching back to CLI default resets context window and compaction metadata instead of inheriting the old model limits', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-default-context-reset-'))
  const records = new Map()
  const pool = new QuotaFailoverPool({ now: () => Date.parse('2026-12-10T06:00:00.000Z') })
  let lastOpenedModel
  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {}, noteLocalAgentEvent() {} },
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        if (lastOpenedModel === 'claude-opus-4-6-thinking') {
          session.push({ type: 'context', used: 30_000, size: 64_000 })
          session.push({ type: 'text', text: 'first' })
          session.push({ type: 'done' })
        } else {
          // Usage-only context event without a size must NOT inherit the old 64K size.
          session.push({ type: 'context', used: 1_200 })
          session.push({ type: 'text', text: 'second' })
          session.push({ type: 'done' })
        }
      })
      const origOpen = eng.open.bind(eng)
      eng.open = async (sid, opts) => {
        lastOpenedModel = opts.model
        return origOpen(sid, opts)
      }
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: ['local-antigravity'],
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
    onQuotaFailover: () => {},
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })
  try {
    await collectStream(adapter.stream({
      sessionId: 'ctx-reset-1',
      provider: 'local-antigravity',
      model: 'claude-opus-4-6-thinking',
      messages: [{ id: 'c1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    const prevRec = records.get('ctx-reset-1')
    assert.equal(prevRec?.context?.size, 64_000)
    records.set('ctx-reset-1', { ...prevRec, compactions: 3 })

    await collectStream(adapter.stream({
      sessionId: 'ctx-reset-1',
      provider: 'local-antigravity',
      model: 'default',
      messages: [
        { id: 'c1', role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { id: 'c2', role: 'user', content: [{ type: 'text', text: 'now default' }] },
      ],
    }))
    const afterRec = records.get('ctx-reset-1')
    assert.equal(afterRec?.context?.used, 1_200)
    assert.equal(afterRec?.context?.size, undefined, 'fresh default thread must not inherit the discarded model size')
    assert.equal(afterRec?.compactions, undefined, 'fresh default thread must not inherit prior compaction count')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('QuotaFailoverPool generation guard protects model-scoped cooldowns from un-modeled markHealthy while letting modeled success clear stale route-level cooldowns', () => {
  const clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })

  // 1. Un-modeled request starts before model M1 exhausts quota -> generation must change and block clear.
  const genBefore = pool.generationOf('local-antigravity')
  pool.markExhausted('local-antigravity', { model: 'claude-opus-4-6-thinking', error: { message: 'Resets in 20m' } })
  assert.notEqual(pool.generationOf('local-antigravity'), genBefore)
  pool.markHealthy('local-antigravity', { generation: genBefore })
  assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), true)

  // 2. Even an un-modeled request that started AFTER M1 exhausted quota must not sweep M1's cooldown.
  const genAfter = pool.generationOf('local-antigravity')
  pool.markHealthy('local-antigravity', { generation: genAfter })
  assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), true)

  // 3. A stale un-modeled route-level cooldown IS cleared by a modeled success whose generation matches,
  //    while sibling model M1's isolated cooldown stays intact.
  pool.markExhausted('local-antigravity', { error: { message: 'Resets in 10m' } })
  assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-3-pro' }), true)
  const geminiGen = pool.generationOf('local-antigravity', { model: 'gemini-3-pro' })
  pool.markHealthy('local-antigravity', { model: 'gemini-3-pro', generation: geminiGen })
  assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-3-pro' }), false, 'modeled success clears stale route-level cooldown')
  assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), true, 'sibling model cooldown stays preserved')
})

test('busy live on old model attributes LOCAL_AGENT_QUOTA to live.model and recovers cleanly across both aborted turns and suspended tool continuations', async () => {
  // Scenario 1: Turn 1 is aborted via AbortSignal while still running on gemini-4-neon,
  // leaving live.state === 'running'. Turn 2 switches to claude-opus-4-6-thinking; the
  // reused old-model CLI emits LOCAL_AGENT_QUOTA, which cools down ONLY gemini-4-neon
  // and transparently recovers Turn 2 on a fresh claude-opus-4-6-thinking CLI.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-busy-abort-model-quota-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const profiles = [{ id: 'default', route: 'local-antigravity', engine: 'antigravity', name: 'Antigravity', home }]
    const records = new Map()
    const openedModels = []
    const receivedPrompts = []
    let activeOldSession
    let firstPromptStarted
    const waitFirstPrompt = new Promise(resolve => { firstPromptStarted = resolve })

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => profiles,
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          openedModels.push(model)
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          receivedPrompts.push({ model, text })
          if (model === 'gemini-4-neon') {
            activeOldSession = session
            firstPromptStarted?.()
            // Stay running without pushing done until aborted + quota error arrives.
            return
          }
          session.push({ type: 'text', text: `ok-on-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const ac1 = new AbortController()
      const firstTurn = collectStream(adapter.stream({
        sessionId: 'busy-abort-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        signal: ac1.signal,
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] }],
      }))
      await waitFirstPrompt
      // Abort Turn 1 while the CLI is still running, then simulate a busy live still
      // in state='running' when Turn 2 arrives on claude-opus-4-6-thinking.
      ac1.abort(new Error('user switched model'))
      const firstChunks = await firstTurn
      assert.equal(firstChunks.at(-1)?.reason?.kind, 'aborted')
      const busyLive = adapter.live.get('busy-abort-sess')
      assert.equal(busyLive?.model, 'gemini-4-neon')
      busyLive.state = 'running'
      // Simulate unconfirmed m1 (handed='m1', handedBefore=undefined, turnConfirmed=false):
      // rollbackUnread must rewind to handedBefore=undefined and MODEL_MISMATCH_RETRIED
      // must NOT overwrite it forward back to 'm1'.
      busyLive.handed = 'm1'
      busyLive.handedBefore = undefined
      busyLive.turnConfirmed = false
      busyLive.handedRolledBack = false

      // Old CLI now reports quota exhaustion as Turn 2 arrives on claude-opus-4-6-thinking.
      activeOldSession.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
      const secondChunks = await collectStream(adapter.stream({
        sessionId: 'busy-abort-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'switched' }] },
        ],
      }))
      const secondText = secondChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      assert.equal(secondText, 'ok-on-claude-opus-4-6-thinking')
      assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-4-neon' }), true, 'old running model must be cooled down')
      assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), false, 'newly requested model must NOT be poisoned')
      assert.ok(openedModels.includes('claude-opus-4-6-thinking'))
      const retriedPrompt = receivedPrompts.find(entry => entry.model === 'claude-opus-4-6-thinking')
      assert.ok(retriedPrompt, 'new model CLI must receive prompt')
      assert.match(retriedPrompt.text, /first/, 'unconfirmed m1 rolled back by rollbackUnread must not be dropped on model-mismatch retry')
      assert.match(retriedPrompt.text, /switched/)
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // Scenario 2: Suspended bridged tool call + explicit model switch on the same route.
  // Rewinding the handed cursor before closing the mismatched live ensures the fresh
  // replacement CLI receives the tool continuation instead of finishing with no input.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-busy-tool-model-quota-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const profiles = [{ id: 'default', route: 'local-antigravity', engine: 'antigravity', name: 'Antigravity', home }]
    const records = new Map()
    const receivedPrompts = []
    let activeOldSession

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => profiles,
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          receivedPrompts.push({ model, text })
          if (model === 'gemini-4-neon') {
            activeOldSession = session
            session.push({ type: 'text', text: 'asking user' })
            session.push({ type: 'done' })
            return
          }
          session.push({ type: 'text', text: `continued-on-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      await collectStream(adapter.stream({
        sessionId: 'busy-tool-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'start' }] }],
      }))

      // Place the warm live into the exact state left after suspending on a bridged tool call:
      // state='suspended', turnConfirmed=true, pending tool call waiting for its DSH tool result.
      const suspendedLive = adapter.live.get('busy-tool-sess')
      assert.equal(suspendedLive?.model, 'gemini-4-neon')
      suspendedLive.state = 'suspended'
      suspendedLive.turnConfirmed = true
      suspendedLive.pending.set('call-1', {
        name: 'ask_user',
        resolve: () => {
          // Resuming the suspended old-model turn immediately hits quota before streaming output.
          activeOldSession.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
        },
      })

      // User switches Bot to claude-opus-4-6-thinking and answers the tool call.
      // Pass team instructions so we also prove fresh ACP settled-continuation replay does
      // not dispatch a duplicate standalone instructions-only prompt.
      const resumedChunks = await collectStream(adapter.stream({
        sessionId: 'busy-tool-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        system: 'Be concise and helpful.',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'start' }] },
          { id: 'm2', role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'approved by user' }] },
        ],
      }))
      const resumedText = resumedChunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      assert.equal(resumedText, 'continued-on-claude-opus-4-6-thinking')
      assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-4-neon' }), true)
      assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), false)
      const replacementPrompts = receivedPrompts.filter(entry => entry.model === 'claude-opus-4-6-thinking')
      assert.equal(replacementPrompts.length, 1, 'fresh ACP settled-continuation must not send a duplicate standalone instructions turn')
      assert.match(replacementPrompts[0].text, /approved by user/, 'replacement CLI must receive the settled tool continuation')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('switching models while a cross-account failover sibling is still busy preserves the in-flight failover turn and returns to primary once idle', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-busy-failover-switch-'))
  const clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const profiles = [
    { id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' },
  ]
  const routes = ['local-antigravity', 'local-antigravity@agy2']
  const records = new Map()
  const engines = new Map()
  const closedSessions = []
  let activeAgy2Session

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    profiles: () => profiles,
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        const model = eng.opens.at(-1)?.opts?.model
        if (route === 'local-antigravity' && model === 'gemini-4-neon') {
          session.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
          return
        }
        if (route === 'local-antigravity@agy2') {
          activeAgy2Session = session
        }
        session.push({ type: 'text', text: `${route}:${model}` })
        session.push({ type: 'done' })
      })
      const origClose = eng.closeSession.bind(eng)
      eng.closeSession = async (session) => {
        closedSessions.push(`${route}:${session.acpSessionId}`)
        return origClose(session)
      }
      engines.set(route, eng)
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
    onQuotaFailover: (info) => {
      pool.recordSessionFailover(info.sessionId, {
        requestedRoute: info.requestedRoute,
        activeRoute: info.toRoute,
        fromRoute: info.fromRoute,
        model: info.model,
        cooldownUntil: info.fromCooldown?.cooldownUntil ?? null,
      })
    },
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    // Turn 1: primary exhausts gemini-4-neon and fails over to local-antigravity@agy2.
    const t1 = await collectStream(adapter.stream({
      sessionId: 'failover-busy-sess',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] }],
    }))
    assert.equal(t1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'local-antigravity@agy2:gemini-4-neon')

    // Simulate the failover sibling live still being busy (suspended on a tool call) when the
    // user switches to claude-opus-4-6-thinking and clears session failover stickiness.
    const agy2Live = adapter.live.get('failover-busy-sess')
    assert.equal(agy2Live?.route, 'local-antigravity@agy2')
    agy2Live.state = 'suspended'
    agy2Live.turnConfirmed = true
    agy2Live.pending.set('call-busy', {
      name: 'ask_user',
      resolve: () => {
        activeAgy2Session.push({ type: 'text', text: 'finished-inflight-on-agy2' })
        activeAgy2Session.push({ type: 'done' })
      },
    })
    pool.clearSessionFailover('failover-busy-sess')
    const closedBeforeBusyResume = closedSessions.length

    // Turn 2 arrives with the new model while @agy2 is still suspended/busy: must NOT kill
    // @agy2 mid-turn; let the suspended turn finish cleanly first.
    const t2 = await collectStream(adapter.stream({
      sessionId: 'failover-busy-sess',
      provider: 'local-antigravity',
      model: 'claude-opus-4-6-thinking',
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
        { id: 'm2', role: 'tool', toolCallId: 'call-busy', content: [{ type: 'text', text: 'answer' }] },
      ],
    }))
    assert.equal(t2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'finished-inflight-on-agy2')
    assert.equal(closedSessions.length, closedBeforeBusyResume, 'busy cross-account failover live must not be killed mid-turn')
    assert.equal(adapter.live.get('failover-busy-sess')?.state, 'idle')

    // Turn 3 now that @agy2 is idle: immediately returns to the healthy primary account on claude-opus-4-6-thinking.
    const t3 = await collectStream(adapter.stream({
      sessionId: 'failover-busy-sess',
      provider: 'local-antigravity',
      model: 'claude-opus-4-6-thinking',
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
        { id: 'm2', role: 'tool', toolCallId: 'call-busy', content: [{ type: 'text', text: 'answer' }] },
        { id: 'm3', role: 'user', content: [{ type: 'text', text: 'turn 3 on new model' }] },
      ],
    }))
    assert.equal(t3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'local-antigravity:claude-opus-4-6-thinking')
    assert.equal(adapter.live.get('failover-busy-sess')?.route, 'local-antigravity')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('explicitly switching to another healthy same-engine account profile with the same model takes effect immediately instead of being hijacked by warmRoute', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-same-model-profile-switch-'))
  const clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const profiles = [{ id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' }]
  const routes = ['local-antigravity', 'local-antigravity@agy2']
  const records = new Map()

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    profiles: () => profiles,
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => fakeEngine(route, async (session) => {
      session.push({ type: 'text', text: `answered-by-${route}` })
      session.push({ type: 'done' })
    }),
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
    onQuotaFailover: () => {},
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    // Turn 1 opens a warm idle CLI on local-antigravity using model 'default'.
    const t1 = await collectStream(adapter.stream({
      sessionId: 'profile-switch-sess',
      provider: 'local-antigravity',
      model: 'default',
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    assert.equal(t1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'answered-by-local-antigravity')
    assert.equal(adapter.live.get('profile-switch-sess')?.route, 'local-antigravity')

    // User switches Bot to local-antigravity@agy2 keeping the same model ('default').
    pool.clearSessionFailover('profile-switch-sess')
    const t2 = await collectStream(adapter.stream({
      sessionId: 'profile-switch-sess',
      provider: 'local-antigravity@agy2',
      model: 'default',
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { id: 'm2', role: 'user', content: [{ type: 'text', text: 'use agy2 now' }] },
      ],
    }))
    assert.equal(t2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'answered-by-local-antigravity@agy2')
    assert.equal(adapter.live.get('profile-switch-sess')?.route, 'local-antigravity@agy2')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('busy steerable non-ACP live queues post-switch prompt instead of steering onto old model, and recycles onto the new model when the old turn finishes or hits quota', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-busy-steer-queue-switch-'))
  const clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const profiles = []
  const records = new Map()
  const promptsByModel = []
  let steered = 0
  let activeOldSession

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    profiles: () => profiles,
    customAgents: () => [],
    findExecutable: () => '/usr/bin/codex',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session, blocks) => {
        const model = eng.opens.at(-1)?.opts?.model
        const text = Array.isArray(blocks)
          ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
          : String(blocks ?? '')
        promptsByModel.push({ model, text })
        if (model === 'gpt-5.3-codex') {
          activeOldSession = session
          session.push({ type: 'text', text: 'turn-1-ok' })
          session.push({ type: 'done' })
          return
        }
        session.push({ type: 'text', text: `ran-on-${model}` })
        session.push({ type: 'done' })
      })
      eng.canSteer = () => true
      eng.steer = async () => {
        steered += 1
      }
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: ['local-codex-cli'],
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
    onQuotaFailover: () => {},
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    // Establish warm Codex live on gpt-5.3-codex.
    await collectStream(adapter.stream({
      sessionId: 'steer-sess',
      provider: 'local-codex-cli',
      model: 'gpt-5.3-codex',
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] }],
    }))
    const busyLive = adapter.live.get('steer-sess')
    assert.equal(busyLive?.model, 'gpt-5.3-codex')
    busyLive.state = 'running'

    // Old Codex turn fails with LOCAL_AGENT_QUOTA while post-switch m2 arrives for gpt-5.4.
    // sendInput must queue m2 (NEVER steer onto gpt-5.3-codex), cool down ONLY gpt-5.3-codex,
    // and recycle cleanly onto gpt-5.4.
    activeOldSession.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
    const res = await collectStream(adapter.stream({
      sessionId: 'steer-sess',
      provider: 'local-codex-cli',
      model: 'gpt-5.4',
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] },
        { id: 'm2', role: 'user', content: [{ type: 'text', text: 'run on new model' }] },
      ],
    }))
    assert.equal(steered, 0, 'post-switch prompt must NOT be steered onto the busy old-model Codex CLI')
    assert.equal(res.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ran-on-gpt-5.4')
    assert.equal(pool.isCoolingDown('local-codex-cli', { model: 'gpt-5.3-codex' }), true, 'old model must be cooled down')
    assert.equal(pool.isCoolingDown('local-codex-cli', { model: 'gpt-5.4' }), false, 'new model must NOT be cooled down')
    assert.ok(promptsByModel.some(p => p.model === 'gpt-5.4' && /run on new model/.test(p.text)))
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('warm failover session returns to preferred account after cooldown expiry while side-chat ask never mutates failover binding', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-side-ask-failover-'))
  let clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const profiles = [{ id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' }]
  const routes = ['local-antigravity', 'local-antigravity@agy2']
  const records = new Map()
  let primaryQuotaExhausted = true

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    profiles: () => profiles,
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => fakeEngine(route, async (session) => {
      if (route === 'local-antigravity' && primaryQuotaExhausted) {
        session.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
        return
      }
      session.push({ type: 'text', text: `reply-from-${route}` })
      session.push({ type: 'done' })
    }),
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: routes,
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
    onQuotaFailover: (info) => {
      pool.recordSessionFailover(info.sessionId, {
        requestedRoute: info.requestedRoute,
        activeRoute: info.toRoute,
        fromRoute: info.fromRoute,
        model: info.model,
        cooldownUntil: info.fromCooldown?.cooldownUntil ?? null,
      })
    },
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    // Turn 1: primary hits quota and fails over to agy2.
    const t1 = await collectStream(adapter.stream({
      sessionId: 'side-preserve-sess',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] }],
    }))
    assert.equal(t1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'reply-from-local-antigravity@agy2')
    assert.equal(adapter.live.get('side-preserve-sess')?.route, 'local-antigravity@agy2')
    assert.equal(pool.sessionFailoverOf('side-preserve-sess')?.activeRoute, 'local-antigravity@agy2')

    // Primary cooldown expires while agy2 stays warm; a side-chat ask() runs with
    // preserveSessionBinding: true and must NOT mutate sessionRoutes on its own.
    primaryQuotaExhausted = false
    clock += 25 * 60_000
    const aside = await adapter.ask('side-preserve-sess', {
      route: 'local-antigravity',
      model: 'gemini-4-neon',
      prompt: 'quick side question',
    })
    assert.equal(aside, 'reply-from-local-antigravity')
    assert.equal(pool.sessionFailoverOf('side-preserve-sess')?.activeRoute, 'local-antigravity@agy2', 'side-chat ask must never delete the main chat failover record')

    // While agy2 is actively busy (warmBusy: true), selectRoute keeps it on agy2 so
    // an in-flight turn is never interrupted by primary recovery.
    const busyPick = pool.selectRoute('local-antigravity', {
      sessionId: 'side-preserve-sess',
      model: 'gemini-4-neon',
      candidates: routes,
      signInState: () => true,
      warmRoute: 'local-antigravity@agy2',
      warmBusy: true,
    })
    assert.equal(busyPick.route, 'local-antigravity@agy2')

    // Once idle between turns after primary's cooldown expired, the next same-model
    // main-chat turn must recover back to the preferred primary account (not stay
    // pinned on agy2 indefinitely) and clear the stale failover binding.
    const t2 = await collectStream(adapter.stream({
      sessionId: 'side-preserve-sess',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
        { id: 'm2', role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
      ],
    }))
    assert.equal(t2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'reply-from-local-antigravity')
    assert.equal(adapter.live.get('side-preserve-sess')?.route, 'local-antigravity')
    assert.equal(pool.sessionFailoverOf('side-preserve-sess'), null)
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('non-steerable old model rejecting settled continuation turn/start with quota still retries on the newly requested model', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-codex-start-reject-quota-'))
  const clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const records = new Map()
  const promptsByModel = []

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/codex',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session, blocks) => {
        const model = eng.opens.at(-1)?.opts?.model
        const text = Array.isArray(blocks)
          ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
          : String(blocks ?? '')
        promptsByModel.push({ model, text })
        if (model === 'gpt-5.3-codex' && promptsByModel.length >= 2) {
          throw new Error('⚠ Individual quota reached. Resets in 20m.')
        }
        session.push({ type: 'text', text: `ok-on-${model}` })
        session.push({ type: 'done' })
      })
      eng.canSteer = () => false
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: ['local-codex-cli'],
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
    onQuotaFailover: () => {},
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    await collectStream(adapter.stream({
      sessionId: 'codex-reject-sess',
      provider: 'local-codex-cli',
      model: 'gpt-5.3-codex',
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'start' }] }],
    }))
    const suspendedLive = adapter.live.get('codex-reject-sess')
    suspendedLive.state = 'suspended'
    suspendedLive.turnConfirmed = true
    suspendedLive.pending.set('call-start-reject', { name: 'ask_user', resolve: () => {} })

    const resumed = await collectStream(adapter.stream({
      sessionId: 'codex-reject-sess',
      provider: 'local-codex-cli',
      model: 'gpt-5.4',
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'start' }] },
        { id: 'm2', role: 'tool', toolCallId: 'call-start-reject', content: [{ type: 'text', text: 'user confirmed' }] },
      ],
    }))
    assert.equal(resumed.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ok-on-gpt-5.4')
    assert.equal(pool.isCoolingDown('local-codex-cli', { model: 'gpt-5.3-codex' }), true)
    assert.equal(pool.isCoolingDown('local-codex-cli', { model: 'gpt-5.4' }), false)
    const retryPrompt = promptsByModel.find(p => p.model === 'gpt-5.4')
    assert.ok(retryPrompt && /user confirmed/.test(retryPrompt.text))
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('queued post-switch input recycles the now-idle CLI onto the new model when the busy old-model turn completes normally', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-queued-switch-normal-done-'))
  const clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const records = new Map()
  const promptsByModel = []
  let activeOldSession

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session, blocks) => {
        const model = eng.opens.at(-1)?.opts?.model
        const text = Array.isArray(blocks)
          ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
          : String(blocks ?? '')
        promptsByModel.push({ model, text })
        if (model === 'gemini-4-neon') {
          activeOldSession = session
          session.push({ type: 'text', text: 'turn-1-ok' })
          session.push({ type: 'done' })
          return
        }
        session.push({ type: 'text', text: `answered-by-${model}` })
        session.push({ type: 'done' })
      })
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: ['local-antigravity'],
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
    onQuotaFailover: () => {},
    record: sid => records.get(sid),
    saveRecord: (sid, rec) => records.set(sid, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    // Establish warm ACP live on gemini-4-neon.
    await collectStream(adapter.stream({
      sessionId: 'queued-normal-done-sess',
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] }],
    }))
    const busyLive = adapter.live.get('queued-normal-done-sess')
    assert.equal(busyLive?.model, 'gemini-4-neon')
    busyLive.state = 'running'

    // Old gemini-4-neon turn finishes normally right after Turn 2 (switched to
    // claude-opus-4-6-thinking) is queued behind it.
    activeOldSession.push({ type: 'text', text: 'old-turn-finished' })
    activeOldSession.push({ type: 'done' })
    const t2 = await collectStream(adapter.stream({
      sessionId: 'queued-normal-done-sess',
      provider: 'local-antigravity',
      model: 'claude-opus-4-6-thinking',
      messages: [
        { id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] },
        { id: 'm2', role: 'user', content: [{ type: 'text', text: 'run this on claude' }] },
      ],
    }))
    const t2Text = t2.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.match(t2Text, /answered-by-claude-opus-4-6-thinking/)
    assert.equal(adapter.live.get('queued-normal-done-sess')?.model, 'claude-opus-4-6-thinking')
    const newModelPrompt = promptsByModel.find(p => p.model === 'claude-opus-4-6-thinking')
    assert.ok(newModelPrompt && /run this on claude/.test(newModelPrompt.text), 'queued input must execute on the newly selected model, not the old model')
    assert.equal(
      promptsByModel.some(p => p.model === 'gemini-4-neon' && /run this on claude/.test(p.text)),
      false,
      'old model must never receive the post-switch queued prompt',
    )
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('queued explicit-to-default switch replays full history on fresh default CLI, exhausted queued target leaves old model healthy, and same-model queued profile switch recycles route', async () => {
  // 1. Explicit-to-default queued switch replays full conversation history (Orchid + follow-up)
  //    on a fresh default CLI thread instead of sending only a delta.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-queued-default-replay-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const promptsByModel = []
    let activeOldSession

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model ?? 'default'
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          promptsByModel.push({ model, text })
          if (model === 'gemini-4-neon') {
            activeOldSession = session
            session.push({ type: 'text', text: 'noted orchid' })
            session.push({ type: 'done' })
            return
          }
          session.push({ type: 'text', text: `default-saw-orchid` })
          session.push({ type: 'done', usage: { inputTokens: 30, outputTokens: 15 } })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      await collectStream(adapter.stream({
        sessionId: 'queued-default-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'Project is called Orchid' }] }],
      }))
      const busyLive = adapter.live.get('queued-default-sess')
      busyLive.state = 'running'
      activeOldSession.push({ type: 'text', text: 'still working' })
      activeOldSession.push({ type: 'done', usage: { inputTokens: 100, outputTokens: 20 } })

      const t2 = await collectStream(adapter.stream({
        sessionId: 'queued-default-sess',
        provider: 'local-antigravity',
        model: 'default',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'Project is called Orchid' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'What is the project name?' }] },
        ],
      }))
      assert.match(t2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /default-saw-orchid/)
      const startIndices = t2.filter(c => c.type === 'block-start').map(c => c.index)
      const endIndices = t2.filter(c => c.type === 'block-end').map(c => c.index)
      assert.deepEqual(startIndices, [0, 1], 'replacement stream must continue sequential block indices without colliding on index 0')
      assert.deepEqual(endIndices, [0, 1])
      const finalUsage = t2.filter(c => c.type === 'usage').at(-1)?.usage
      assert.equal(finalUsage?.inputTokens, 130, 'merged usage must retain earlier drain tokens across model-switch handoff')
      assert.equal(finalUsage?.outputTokens, 35)
      const defaultPrompt = promptsByModel.find(p => p.model === 'default')
      assert.ok(defaultPrompt, 'fresh default CLI must be prompted')
      assert.match(defaultPrompt.text, /Orchid/, 'fresh default CLI must replay earlier history, not only the queued delta')
      assert.match(defaultPrompt.text, /What is the project name\?/)
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // 2. Queued target model becomes exhausted while old model turn is finishing: must fail
  //    with LOCAL_AGENT_QUOTA WITHOUT marking the healthy old model as cooling down.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-queued-target-exhausted-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let activeOldSession

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => fakeEngine(route, async (session) => {
        activeOldSession = session
        session.push({ type: 'text', text: 'turn-1-ok' })
        session.push({ type: 'done' })
      }),
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      await collectStream(adapter.stream({
        sessionId: 'queued-exhausted-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] }],
      }))
      const busyLive = adapter.live.get('queued-exhausted-sess')
      busyLive.state = 'running'

      // Start queued stream for claude-opus-4-6-thinking while it is still healthy, then
      // exhaust claude-opus-4-6-thinking before the running gemini-4-neon turn emits done.
      const streamPromise = collectStream(adapter.stream({
        sessionId: 'queued-exhausted-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'second' }] },
        ],
      }))
      await new Promise(resolve => setImmediate(resolve))
      pool.markExhausted('local-antigravity', {
        model: 'claude-opus-4-6-thinking',
        error: { message: '⚠ Individual quota reached. Resets in 30m.' },
      })
      activeOldSession.push({ type: 'text', text: 'old-ok' })
      activeOldSession.push({ type: 'done' })

      await assert.rejects(streamPromise, err => err?.code === 'LOCAL_AGENT_QUOTA')
      assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-4-neon' }), false, 'healthy old model must NOT be falsely cooled down')
      assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), true)
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // 3. Queued account/profile switch keeping the SAME model name ('default') while acct1
  //    is busy recycles onto acct2 once acct1 completes.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-queued-same-model-profile-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const profiles = [{ id: 'agy2', baseRoute: 'local-antigravity', name: 'AGY 2' }]
    const routes = ['local-antigravity', 'local-antigravity@agy2']
    const records = new Map()
    let activePrimarySession

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => profiles,
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => fakeEngine(route, async (session) => {
        if (route === 'local-antigravity') activePrimarySession = session
        session.push({ type: 'text', text: `ran-on-${route}` })
        session.push({ type: 'done' })
      }),
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: routes,
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      await collectStream(adapter.stream({
        sessionId: 'queued-profile-sess',
        provider: 'local-antigravity',
        model: 'default',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] }],
      }))
      const busyLive = adapter.live.get('queued-profile-sess')
      busyLive.state = 'running'
      activePrimarySession.push({ type: 'text', text: 'primary-finished' })
      activePrimarySession.push({ type: 'done' })

      pool.clearSessionFailover('queued-profile-sess')
      const t2 = await collectStream(adapter.stream({
        sessionId: 'queued-profile-sess',
        provider: 'local-antigravity@agy2',
        model: 'default',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'switch to agy2' }] },
        ],
      }))
      assert.match(t2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /ran-on-local-antigravity@agy2/)
      assert.equal(adapter.live.get('queued-profile-sess')?.route, 'local-antigravity@agy2')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // 4. Attaching to an already-busy live on model A AFTER another session already put
  //    model A into cooldown must NOT clear model A's active cooldown when the pre-existing
  //    busy turn finishes normally and hands off to queued model B.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-busy-attach-preserve-cooldown-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let activeOldSession

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (model === 'gemini-4-neon') activeOldSession = session
          session.push({ type: 'text', text: `reply-on-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      await collectStream(adapter.stream({
        sessionId: 'busy-cooldown-preserve-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] }],
      }))
      const busyLive = adapter.live.get('busy-cooldown-preserve-sess')
      busyLive.state = 'running'

      // Another session exhausts gemini-4-neon BEFORE the post-switch stream attaches to busyLive.
      pool.markExhausted('local-antigravity', {
        model: 'gemini-4-neon',
        error: { message: '⚠ Individual quota reached. Resets in 20m.' },
      })
      assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-4-neon' }), true)

      activeOldSession.push({ type: 'text', text: 'old-turn-done' })
      activeOldSession.push({ type: 'done' })
      const t2 = await collectStream(adapter.stream({
        sessionId: 'busy-cooldown-preserve-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'switched' }] },
        ],
      }))
      assert.match(t2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /reply-on-claude-opus-4-6-thinking/)
      assert.equal(
        pool.isCoolingDown('local-antigravity', { model: 'gemini-4-neon' }),
        true,
        'pre-existing busy turn completion must NOT wipe an active cooldown on the old model using a post-cooldown attach epoch',
      )
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // 5. Busy old-model turn streams partial text and THEN fails with LOCAL_AGENT_QUOTA
  //    while a post-switch prompt for a healthy new model is queued (never dispatched):
  //    must close block 0, preserve old-model cooldown, hand off sequential block index 1
  //    to the new model, and succeed cleanly on the new model.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-busy-partial-quota-handoff-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const promptsByModel = []
    let activeOldSession

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          promptsByModel.push({ model, text })
          if (model === 'gemini-4-neon') {
            activeOldSession = session
            session.push({ type: 'text', text: 'turn-1-ok' })
            session.push({ type: 'done' })
            return
          }
          session.push({ type: 'text', text: `recovered-on-${model}` })
          session.push({ type: 'done', usage: { inputTokens: 40, outputTokens: 12 } })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      await collectStream(adapter.stream({
        sessionId: 'partial-quota-handoff-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] }],
      }))
      const busyLive = adapter.live.get('partial-quota-handoff-sess')
      busyLive.state = 'running'

      // Old busy turn emits partial text AND then fails with LOCAL_AGENT_QUOTA before
      // finishing, while Turn 2 (switched to claude-opus-4-6-thinking) is queued.
      activeOldSession.push({ type: 'text', text: 'partial-from-old-model' })
      activeOldSession.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
      const t2 = await collectStream(adapter.stream({
        sessionId: 'partial-quota-handoff-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'continue on claude' }] },
        ],
      }))
      assert.match(t2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /recovered-on-claude-opus-4-6-thinking/)
      assert.deepEqual(t2.filter(c => c.type === 'block-start').map(c => c.index), [0, 1])
      assert.deepEqual(t2.filter(c => c.type === 'block-end').map(c => c.index), [0, 1])
      assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-4-neon' }), true, 'old exhausted model must stay in cooldown')
      assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), false, 'new healthy model must NOT be cooled down')
      assert.ok(promptsByModel.some(p => p.model === 'claude-opus-4-6-thinking' && /continue on claude/.test(p.text)))
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // 6. Reused busy old-model live transitions to idle while stream() is still preparing
  //    input (before dispatch): must recycle the now-idle CLI onto the new model instead
  //    of starting a new turn on the old model.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-busy-becomes-idle-before-dispatch-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const promptsByModel = []

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/codex',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          promptsByModel.push({ model, text })
          session.push({ type: 'text', text: `ran-on-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-codex-cli'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      await collectStream(adapter.stream({
        sessionId: 'idle-before-dispatch-sess',
        provider: 'local-codex-cli',
        model: 'gpt-5.3-codex',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] }],
      }))
      const busyLive = adapter.live.get('idle-before-dispatch-sess')
      assert.equal(busyLive?.model, 'gpt-5.3-codex')
      busyLive.state = 'running'

      // Simulate busyLive finishing its prior turn and becoming idle during async image
      // resolution right before sendInput/startTurn dispatches the switched-model turn.
      const origResolveImage = adapter.resolveImageBlock.bind(adapter)
      adapter.resolveImageBlock = async (block, opts) => {
        busyLive.state = 'idle'
        return origResolveImage(block, opts)
      }

      const t2 = await collectStream(adapter.stream({
        sessionId: 'idle-before-dispatch-sess',
        provider: 'local-codex-cli',
        model: 'gpt-5.4',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] },
          {
            id: 'm2',
            role: 'user',
            content: [
              { type: 'image', attachment: undefined },
              { type: 'text', text: 'run on gpt-5.4' },
            ],
          },
        ],
      }))
      assert.equal(t2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ran-on-gpt-5.4')
      assert.equal(adapter.live.get('idle-before-dispatch-sess')?.model, 'gpt-5.4')
      assert.equal(
        promptsByModel.some(p => p.model === 'gpt-5.3-codex' && /run on gpt-5\.4/.test(p.text)),
        false,
        'old model CLI must never receive a fresh turn once live became idle before dispatch',
      )
      assert.ok(promptsByModel.some(p => p.model === 'gpt-5.4' && /run on gpt-5\.4/.test(p.text)))
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // 7. Suspended ACP turn on a failover account interrupted by a human steer after
  //    switching to a model healthy on the primary account: cancels the old turn,
  //    routes the replacement prompt to the new model on the primary account, and
  //    carries settled tool results + redirect message.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-acp-interrupt-model-switch-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const routes = ['local-antigravity', 'local-antigravity@backup']
    const promptsByRoute = []
    let cancelledRoutes = []

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [{ id: 'backup', name: 'Backup', baseRoute: 'local-antigravity' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          promptsByRoute.push({ route, model, text })
          session.push({ type: 'text', text: `reply-from-${route}:${model}` })
          session.push({ type: 'done' })
        })
        eng.cancel = () => { cancelledRoutes.push(route) }
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: routes,
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      // Primary is exhausted for gemini, so session starts on backup account.
      pool.markExhausted('local-antigravity', { model: 'gemini-4-neon', error: { message: 'Resets in 2h' } })
      await collectStream(adapter.stream({
        sessionId: 'acp-interrupt-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'initial request' }] }],
      }))
      const live = adapter.live.get('acp-interrupt-sess')
      assert.equal(live?.route, 'local-antigravity@backup')
      assert.equal(live?.model, 'gemini-4-neon')

      // Suspend the failover ACP live on a bridged tool call (e.g. message_bot).
      let pendingResolved
      live.state = 'suspended'
      live.pending.set('call-1', {
        name: 'message_bot',
        resolve: (res) => { pendingResolved = res },
      })

      // User switches to claude (healthy on primary!) and sends a human redirect while
      // the tool result arrives. Must cancel backup/gemini and run on primary/claude.
      const t2 = await collectStream(adapter.stream({
        sessionId: 'acp-interrupt-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'initial request' }] },
          { id: 'a1', role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'message_bot', arguments: {} }] },
          { id: 'tr1', role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'delivered to Chief' }], isError: false },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'redirect to claude' }], source: { kind: 'user' } },
        ],
      }))
      assert.equal(t2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'reply-from-local-antigravity:claude-opus-4-6-thinking')
      assert.equal(cancelledRoutes.includes('local-antigravity@backup'), true, 'old suspended failover ACP turn must be cancelled')
      assert.equal(pendingResolved?.isError, true, 'suspended tool call on old CLI must be failed after cancel')
      assert.equal(adapter.live.get('acp-interrupt-sess')?.route, 'local-antigravity')
      assert.equal(adapter.live.get('acp-interrupt-sess')?.model, 'claude-opus-4-6-thinking')
      assert.equal(
        promptsByRoute.some(p => p.route === 'local-antigravity@backup' && /redirect to claude/.test(p.text)),
        false,
        'old failover account/model must NOT receive the replacement redirect prompt',
      )
      const replacement = promptsByRoute.find(p => p.route === 'local-antigravity' && p.model === 'claude-opus-4-6-thinking')
      assert.ok(replacement, 'primary healthy account must receive the replacement prompt on the new model')
      assert.match(replacement.text, /redirect to claude/)
      assert.match(replacement.text, /delivered to Chief/)

      // 8. Contrast: tool-result-only continuation (NO human redirect) on a suspended ACP
      //    turn after model switch must still finish on the suspended CLI instead of cancelling it.
      const live2 = adapter.live.get('acp-interrupt-sess')
      let contResolved
      live2.state = 'suspended'
      live2.pending.set('call-2', {
        name: 'message_bot',
        resolve: (res) => {
          contResolved = res
          live2.engineSession.push({ type: 'text', text: 'continued-old-turn' })
          live2.engineSession.push({ type: 'done' })
        },
      })
      cancelledRoutes = []
      const t3 = await collectStream(adapter.stream({
        sessionId: 'acp-interrupt-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'initial request' }] },
          { id: 'a1', role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'message_bot', arguments: {} }] },
          { id: 'tr1', role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'delivered to Chief' }], isError: false },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'redirect to claude' }], source: { kind: 'user' } },
          { id: 'a2', role: 'assistant', content: [{ type: 'tool-call', id: 'call-2', name: 'message_bot', arguments: {} }] },
          { id: 'tr2', role: 'tool', toolCallId: 'call-2', content: [{ type: 'text', text: 'tool finished' }], isError: false },
        ],
      }))
      assert.equal(cancelledRoutes.length, 0, 'tool-result-only continuation must NOT cancel the suspended ACP turn')
      assert.equal(contResolved?.text, 'tool finished')
      assert.equal(t3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'continued-old-turn')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // 9. Overlapping drain race: stream S1 is actively draining a busy ACP turn on model A
  //    while stream S2 queues a post-switch prompt for model B and model A emits `done`
  //    in the microtask right after queue insertion (before S2 resumes after `await sendInput`).
  //    Queue metadata (`targetModel`, `requestedRoute`, `ownerStream`) must already be present
  //    at insertion time so S1 does NOT dispatch S2's prompt on model A, and S2 recycles onto B.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-overlapping-drain-switch-race-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const promptsByModel = []
    let firstTurnSession
    const firstTurnStarted = Promise.withResolvers()

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          promptsByModel.push({ model, text })
          if (model === 'gemini-4-neon' && firstTurnSession === undefined) {
            firstTurnSession = session
            session.push({ type: 'text', text: 'first-turn-reply' })
            firstTurnStarted.resolve()
            return
          }
          session.push({ type: 'text', text: `second-turn-on-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      // Start stream S1 on model A and wait until S1 is actively draining.
      const s1Promise = collectStream(adapter.stream({
        sessionId: 'overlap-race-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 on gemini' }] }],
      }))
      await firstTurnStarted.promise
      // Let S1 drain the initial text event and park on nextEvent(live).
      await new Promise(resolve => setImmediate(resolve))

      // Intercept sendInput so the exact moment S2 inserts its entry into live.queue
      // (before S2's `await this.sendInput(...)` continuation runs), model A emits `done`
      // and wakes S1's waiting drain FIRST.
      const origSendInput = adapter.sendInput.bind(adapter)
      let triggeredDone = false
      adapter.sendInput = (...args) => {
        const result = origSendInput(...args)
        if (!triggeredDone) {
          triggeredDone = true
          firstTurnSession.push({ type: 'done' })
        }
        return result
      }

      const s2Promise = collectStream(adapter.stream({
        sessionId: 'overlap-race-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 on gemini' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'turn 2 on claude' }] },
        ],
      }))

      const [s1Chunks, s2Chunks] = await Promise.all([s1Promise, s2Promise])
      assert.equal(s1Chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'first-turn-reply')
      assert.equal(s2Chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'second-turn-on-claude-opus-4-6-thinking')
      assert.equal(
        promptsByModel.some(p => p.model === 'gemini-4-neon' && /turn 2 on claude/.test(p.text)),
        false,
        'overlapping S1 drain must NEVER dispatch S2 post-switch prompt onto the old model',
      )
      assert.ok(
        promptsByModel.some(p => p.model === 'claude-opus-4-6-thinking' && /turn 2 on claude/.test(p.text)),
        'S2 must recycle the now-idle CLI and run turn 2 on the newly selected model',
      )
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // 10. Cross-engine switch while an older engine is busy must NOT pin effectiveRoute
  //     to the old engine, and same-engine warmBusy turning idle before liveFor() must
  //     re-resolve onto the real target route before openLiveSession() runs.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-cross-engine-and-toctou-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const opens = []
    const routes = ['local-antigravity', 'local-antigravity@backup']

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [{ id: 'backup', name: 'Backup', baseRoute: 'local-antigravity' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/fake',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          session.push({ type: 'text', text: `ok:${route}:${model}` })
          session.push({ type: 'done' })
        })
        const origOpen = eng.open.bind(eng)
        eng.open = async (sid, opts) => {
          opens.push({ route, model: opts.model })
          return origOpen(sid, opts)
        }
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => {
        if (baseRouteOf(requestedRoute) === 'local-antigravity') {
          return pool.selectRoute(requestedRoute, { ...opts, candidates: routes, signInState: () => true })
        }
        return pool.selectRoute(requestedRoute, { ...opts, candidates: [requestedRoute], signInState: () => true })
      },
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      // Part A: Cross-engine switch from busy local-codex-cli to local-antigravity
      // must NOT pin to local-codex-cli or open local-codex-cli with a foreign model.
      await collectStream(adapter.stream({
        sessionId: 'cross-engine-sess',
        provider: 'local-codex-cli',
        model: 'gpt-5.3-codex',
        messages: [{ id: 'c1', role: 'user', content: [{ type: 'text', text: 'codex turn' }] }],
      }))
      const codexLive = adapter.live.get('cross-engine-sess')
      codexLive.state = 'running'

      const crossRes = await collectStream(adapter.stream({
        sessionId: 'cross-engine-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'c1', role: 'user', content: [{ type: 'text', text: 'codex turn' }] },
          { id: 'c2', role: 'user', content: [{ type: 'text', text: 'switch to antigravity' }] },
        ],
      }))
      assert.equal(crossRes.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ok:local-antigravity:claude-opus-4-6-thinking')
      assert.equal(
        opens.some(o => o.route === 'local-codex-cli' && o.model === 'claude-opus-4-6-thinking'),
        false,
        'cross-engine switch must NEVER open the old engine with a foreign model ID',
      )

      // Part B: Same-engine warmBusy TOCTOU where backup/gemini turns idle right as
      // liveFor() runs while switching to claude (healthy on primary). Must NOT open
      // claude on backup; must re-resolve to primary before openLiveSession().
      pool.markExhausted('local-antigravity', { model: 'gemini-4-neon', error: { message: 'Resets in 2h' } })
      await collectStream(adapter.stream({
        sessionId: 'toctou-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 't1', role: 'user', content: [{ type: 'text', text: 'on backup' }] }],
      }))
      const backupLive = adapter.live.get('toctou-sess')
      assert.equal(backupLive?.route, 'local-antigravity@backup')
      backupLive.state = 'running'

      const origLiveFor = adapter.liveFor.bind(adapter)
      let flippedIdle = false
      adapter.liveFor = async (...args) => {
        if (!flippedIdle) {
          flippedIdle = true
          backupLive.state = 'idle'
        }
        return origLiveFor(...args)
      }

      const toctouRes = await collectStream(adapter.stream({
        sessionId: 'toctou-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 't1', role: 'user', content: [{ type: 'text', text: 'on backup' }] },
          { id: 't2', role: 'user', content: [{ type: 'text', text: 'switch to claude on primary' }] },
        ],
      }))
      assert.equal(toctouRes.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ok:local-antigravity:claude-opus-4-6-thinking')
      assert.equal(
        opens.some(o => o.route === 'local-antigravity@backup' && o.model === 'claude-opus-4-6-thinking'),
        false,
        'idle TOCTOU must NEVER spawn the new model on the stale backup failover route',
      )

      // Part C: Settled tool-card continuation in drain() case 'done' (index === 0) after
      // model switch — EVEN when the old CLI emits a usage chunk before done — must carry
      // EXIT_ORPHANED and recycle onto the new model instead of dropping the settled result.
      await collectStream(adapter.stream({
        sessionId: 'cont-switch-sess',
        provider: 'local-codex-cli',
        model: 'gpt-5.3-codex',
        messages: [{ id: 'k1', role: 'user', content: [{ type: 'text', text: 'ask tool' }] }],
      }))
      const contLive = adapter.live.get('cont-switch-sess')
      contLive.state = 'suspended'
      contLive.turnConfirmed = true
      contLive.pending.set('call-cont', {
        name: 'ask_user',
        resolve: () => {
          // Old CLI emits usage then ends without outputting text after the card answer.
          contLive.engineSession.push({ type: 'usage', usage: { inputTokens: 12, outputTokens: 0 } })
          contLive.engineSession.push({ type: 'done' })
        },
      })
      const contRes = await collectStream(adapter.stream({
        sessionId: 'cont-switch-sess',
        provider: 'local-codex-cli',
        model: 'gpt-5.4',
        messages: [
          { id: 'k1', role: 'user', content: [{ type: 'text', text: 'ask tool' }] },
          { id: 'k2', role: 'tool', toolCallId: 'call-cont', content: [{ type: 'text', text: 'yes proceed' }] },
        ],
      }))
      assert.equal(contRes.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ok:local-codex-cli:gpt-5.4')
      assert.equal(adapter.live.get('cont-switch-sess')?.model, 'gpt-5.4')

      // Part D: Running non-steerable (canSteer() === false) old-model live must NOT be
      // killed mid-turn on model switch; post-switch input queues and recycles after done.
      let nonSteerFirstSession
      const nonSteerPrompts = []
      const nonSteerHome = mkdtempSync(join(tmpdir(), 'dsb-non-steer-busy-'))
      const nonSteerRecords = new Map()
      const nonSteerAdapter = new LocalAgentAdapter({
        home: nonSteerHome,
        rt: { warn() {} },
        profiles: () => [],
        customAgents: () => [],
        findExecutable: () => '/usr/bin/codex',
        spawnEngine: (_kind, route) => {
          const eng = fakeEngine(route, async (session, blocks) => {
            const model = eng.opens.at(-1)?.opts?.model
            const text = Array.isArray(blocks)
              ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
              : String(blocks ?? '')
            nonSteerPrompts.push({ model, text })
            if (model === 'gpt-5.3-codex') {
              nonSteerFirstSession = session
              session.push({ type: 'text', text: 'old-turn-finished' })
              session.push({ type: 'done' })
              return
            }
            session.push({ type: 'text', text: `switched:${model}` })
            session.push({ type: 'done' })
          })
          eng.canSteer = () => false
          return eng
        },
        resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, { ...opts, candidates: ['local-codex-cli'], signInState: () => true }),
        quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
        onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
        onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
        onQuotaFailover: () => {},
        record: sid => nonSteerRecords.get(sid),
        saveRecord: (sid, rec) => nonSteerRecords.set(sid, rec),
        presetFor: () => 'workspace-write',
        cwdFor: async () => nonSteerHome,
        probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
        toolsFor: () => [],
      })
      try {
        await collectStream(nonSteerAdapter.stream({
          sessionId: 'non-steer-busy-sess',
          provider: 'local-codex-cli',
          model: 'gpt-5.3-codex',
          messages: [{ id: 'ns1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] }],
        }))
        const runningLive = nonSteerAdapter.live.get('non-steer-busy-sess')
        runningLive.state = 'running'
        // Queue in-flight tail output + done from the running old-model turn.
        nonSteerFirstSession.push({ type: 'text', text: 'in-flight-tail' })
        nonSteerFirstSession.push({ type: 'done' })
        const ns2 = await collectStream(nonSteerAdapter.stream({
          sessionId: 'non-steer-busy-sess',
          provider: 'local-codex-cli',
          model: 'gpt-5.4',
          messages: [
            { id: 'ns1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
            { id: 'ns2', role: 'user', content: [{ type: 'text', text: 'turn 2 on 5.4' }] },
          ],
        }))
        const combinedText = ns2.filter(c => c.type === 'text-delta').map(c => c.text).join('')
        assert.match(combinedText, /in-flight-tail/, 'running non-steerable old-model turn must NOT be killed before finishing')
        assert.match(combinedText, /switched:gpt-5\.4/, 'post-switch prompt must run on gpt-5.4 after old turn finishes')
        assert.equal(nonSteerPrompts.some(p => p.model === 'gpt-5.3-codex' && /turn 2 on 5\.4/.test(p.text)), false)
      } finally {
        await nonSteerAdapter.dispose()
        rmSync(nonSteerHome, { recursive: true, force: true })
      }
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

async function waitUntil(predicate, label, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(5)
  }
}

test('true concurrent post-switch streaming isolates Turn 1 output from queued Stream B across done, LOCAL_AGENT_QUOTA, non-quota errors, consecutive M0->M1->M2 switches, aborts, multi-queue FIFO, and steerable CLIs', async () => {
  // (a) Turn 1 ends normally (`done`) while Stream B is concurrently queued on M2:
  //     100% of Turn 1 text/thought/usage goes ONLY to Stream A; 100% of Turn 2 (M2)
  //     text/usage goes ONLY to Stream B; zero waiter stealing or cross-contamination.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-concurrent-switch-done-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const promptsByModel = []
    let turn1Session
    const turn1Started = Promise.withResolvers()

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          promptsByModel.push({ model, text })
          if (model === 'gemini-4-neon') {
            turn1Session = session
            session.push({ type: 'text', text: 'turn1-part1-' })
            turn1Started.resolve()
            return
          }
          session.push({ type: 'text', text: `turn2-only-${model}` })
          session.push({ type: 'done', usage: { inputTokens: 50, outputTokens: 10 } })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const streamAPromise = collectStream(adapter.stream({
        sessionId: 'conc-done-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 prompt' }] }],
      }))
      await turn1Started.promise
      const live1 = adapter.live.get('conc-done-sess')
      await waitUntil(() => live1.waiters.length === 1, 'Stream A actively draining live1')

      // Start Stream B concurrently on M2 without aborting Stream A.
      const streamBPromise = collectStream(adapter.stream({
        sessionId: 'conc-done-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 prompt' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'turn 2 prompt on claude' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream B queued on live1')
      // Give Stream B multiple microtask ticks to confirm it NEVER enters live1.waiters.
      await sleep(15)
      assert.equal(live1.waiters.length, 1, 'queued post-switch Stream B must NEVER register a waiter in live.waiters')

      // Emit Turn 1 thought, text deltas, usage, and done while Stream B is parked.
      turn1Session.push({ type: 'thought', text: 'turn1-reasoning' })
      turn1Session.push({ type: 'text', text: 'turn1-part2-' })
      turn1Session.push({ type: 'usage', usage: { inputTokens: 111, outputTokens: 22 } })
      turn1Session.push({ type: 'text', text: 'turn1-part3' })
      turn1Session.push({ type: 'done' })

      const [chunksA, chunksB] = await Promise.all([streamAPromise, streamBPromise])
      const textA = chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      const thoughtA = chunksA.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
      const usageA = chunksA.filter(c => c.type === 'usage').at(-1)?.usage
      const textB = chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      const thoughtB = chunksB.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
      const usageB = chunksB.filter(c => c.type === 'usage').at(-1)?.usage

      assert.equal(textA, 'turn1-part1-turn1-part2-turn1-part3', 'Stream A must receive 100% of Turn 1 text')
      assert.equal(thoughtA, 'turn1-reasoning', 'Stream A must receive 100% of Turn 1 reasoning')
      assert.equal(usageA?.inputTokens, 111)
      assert.equal(usageA?.outputTokens, 22)

      assert.equal(textB, 'turn2-only-claude-opus-4-6-thinking', 'Stream B must receive ONLY Turn 2 output with zero Turn 1 contamination')
      assert.equal(thoughtB, '', 'Stream B must receive zero Turn 1 reasoning')
      assert.equal(usageB?.inputTokens, 50, 'Stream B usage must not absorb Turn 1 tokens')
      assert.equal(usageB?.outputTokens, 10)

      assert.equal(promptsByModel.some(p => p.model === 'gemini-4-neon' && /turn 2 prompt on claude/.test(p.text)), false)
      assert.ok(promptsByModel.some(p => p.model === 'claude-opus-4-6-thinking' && /turn 2 prompt on claude/.test(p.text)))
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) Turn 1 fails with LOCAL_AGENT_QUOTA while Stream B is concurrently queued on M2:
  //     Stream A rejects with LOCAL_AGENT_QUOTA (receiving only Turn 1 chunks, no M1 failover),
  //     Stream B wakes immediately, runs cleanly on M2 with zero Turn 1 leak, and cooldown is
  //     recorded ONLY for M1 (never M2).
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-concurrent-switch-quota-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const failovers = []
    let turn1Session
    const turn1Started = Promise.withResolvers()

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [{ id: 'backup', name: 'Backup', baseRoute: 'local-antigravity' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (model === 'gemini-4-neon') {
            turn1Session = session
            session.push({ type: 'text', text: 'turn1-before-quota-' })
            turn1Started.resolve()
            return
          }
          session.push({ type: 'text', text: `turn2-clean-${route}:${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity', 'local-antigravity@backup'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: (info) => { failovers.push(info) },
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const chunksA = []
      const streamAPromise = (async () => {
        for await (const chunk of adapter.stream({
          sessionId: 'conc-quota-sess',
          provider: 'local-antigravity',
          model: 'gemini-4-neon',
          messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] }],
        })) chunksA.push(chunk)
      })()
      await turn1Started.promise
      const live1 = adapter.live.get('conc-quota-sess')
      await waitUntil(() => live1.waiters.length === 1, 'Stream A draining before quota')

      const streamBPromise = collectStream(adapter.stream({
        sessionId: 'conc-quota-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'turn 2 on claude' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream B queued before quota')
      await sleep(15)
      assert.equal(live1.waiters.length, 1)

      turn1Session.push({ type: 'text', text: 'turn1-last-gasp' })
      turn1Session.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })

      const [resA, chunksB] = await Promise.all([
        streamAPromise.then(() => ({ ok: true }), error => ({ ok: false, error })),
        streamBPromise,
      ])
      assert.equal(resA.ok, false)
      assert.equal(resA.error?.code, 'LOCAL_AGENT_QUOTA')
      assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'turn1-before-quota-turn1-last-gasp')
      assert.equal(chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'turn2-clean-local-antigravity:claude-opus-4-6-thinking')
      assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-4-neon' }), true, 'M1 must be cooled down')
      assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), false, 'M2 must NOT be cooled down')
      assert.equal(failovers.length, 0, 'handed-off old-model quota error must not trigger or arm M1 failover')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (c) Turn 1 fails with a non-quota error (LOCAL_AGENT_ERROR) on a still-alive CLI:
  //     Stream B wakes immediately (NEVER hangs until idleSessionCloseMs) and runs on M2.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-concurrent-switch-non-quota-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let turn1Session
    const turn1Started = Promise.withResolvers()

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (model === 'gemini-4-neon') {
            turn1Session = session
            session.push({ type: 'text', text: 'turn1-partial' })
            turn1Started.resolve()
            return
          }
          session.push({ type: 'text', text: `recovered-after-error-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const streamAPromise = collectStream(adapter.stream({
        sessionId: 'conc-non-quota-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] }],
      }))
      await turn1Started.promise
      const live1 = adapter.live.get('conc-non-quota-sess')
      await waitUntil(() => live1.waiters.length === 1, 'Stream A draining before non-quota error')

      const streamBPromise = collectStream(adapter.stream({
        sessionId: 'conc-non-quota-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'turn 2 on claude' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream B queued before non-quota error')

      // Still-alive CLI emits a non-quota error (`!live1.dead`).
      turn1Session.push({ type: 'error', error: { message: 'Model refused request due to transient backend failure' } })

      const [resA, chunksB] = await Promise.race([
        Promise.all([
          streamAPromise.then(() => ({ ok: true }), error => ({ ok: false, error })),
          streamBPromise,
        ]),
        sleep(2_000).then(() => { throw new Error('Stream B hung instead of waking on non-quota error') }),
      ])
      assert.equal(resA.ok, false)
      assert.equal(resA.error?.code, 'LOCAL_AGENT_ERROR')
      assert.equal(chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'recovered-after-error-claude-opus-4-6-thinking')
      assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-4-neon' }), false)
      assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), false)
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (d) Consecutive model switch M0 -> M1 (carrying MODEL_MISMATCH_RETRIED) -> M2:
  //     Covers both normal completion (`done`) AND `LOCAL_AGENT_QUOTA` on M1.
  for (const m1Outcome of ['done', 'quota']) {
    const home = mkdtempSync(join(tmpdir(), `dsb-consecutive-switch-${m1Outcome}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const promptsByModel = []
    let m0Session
    let m1Session
    const m0Started = Promise.withResolvers()
    const m1Started = Promise.withResolvers()

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          promptsByModel.push({ model, text })
          if (model === 'gemini-4-flash') {
            m0Session = session
            session.push({ type: 'text', text: 'm0-output' })
            m0Started.resolve()
            return
          }
          if (model === 'gemini-4-neon') {
            m1Session = session
            session.push({ type: 'text', text: 'm1-output' })
            m1Started.resolve()
            return
          }
          session.push({ type: 'text', text: `m2-output-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const sid = `consecutive-${m1Outcome}-sess`
      // Step 1: Turn 0 starts on M0 and pauses mid-turn.
      const stream0Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-flash',
        messages: [{ id: 'm0', role: 'user', content: [{ type: 'text', text: 'prompt on M0' }] }],
      }))
      await m0Started.promise
      const live0 = adapter.live.get(sid)
      await waitUntil(() => live0.waiters.length === 1, 'Stream 0 draining M0')

      // Step 2: Switch M0 -> M1 while M0 is busy; Stream A queues, then M0 finishes, so
      // Stream A re-enters stream() on M1 carrying MODEL_MISMATCH_RETRIED === true!
      const streamAPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [
          { id: 'm0', role: 'user', content: [{ type: 'text', text: 'prompt on M0' }] },
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'prompt on M1' }] },
        ],
      }))
      await waitUntil(() => live0.queue.length === 1, 'Stream A queued behind M0')
      m0Session.push({ type: 'done' })
      const chunks0 = await stream0Promise
      assert.equal(chunks0.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'm0-output')

      // Wait until Stream A (carrying MODEL_MISMATCH_RETRIED === true) is actively draining M1.
      await m1Started.promise
      const live1 = adapter.live.get(sid)
      assert.equal(live1?.model, 'gemini-4-neon')
      await waitUntil(() => live1.waiters.length === 1, 'Stream A actively draining M1')

      // Step 3: Switch M1 -> M2 while Stream A (M1) is actively busy.
      const streamBPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'm0', role: 'user', content: [{ type: 'text', text: 'prompt on M0' }] },
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'prompt on M1' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'prompt on M2' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream B queued behind M1')
      assert.equal(live1.waiters.length, 1)

      if (m1Outcome === 'done') {
        m1Session.push({ type: 'done' })
        const [chunksA, chunksB] = await Promise.all([streamAPromise, streamBPromise])
        assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'm1-output')
        assert.equal(chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'm2-output-claude-opus-4-6-thinking')
      } else {
        m1Session.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
        const [resA, chunksB] = await Promise.all([
          streamAPromise.then(() => ({ ok: true }), error => ({ ok: false, error })),
          streamBPromise,
        ])
        assert.equal(resA.ok, false)
        assert.equal(resA.error?.code, 'LOCAL_AGENT_QUOTA')
        assert.equal(chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'm2-output-claude-opus-4-6-thinking')
        assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-4-neon' }), true)
        assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), false)
      }
      assert.equal(promptsByModel.some(p => p.model === 'gemini-4-neon' && /prompt on M2/.test(p.text)), false, 'M2 prompt must NEVER run on M1 CLI')
      assert.ok(promptsByModel.some(p => p.model === 'claude-opus-4-6-thinking' && /prompt on M2/.test(p.text)))
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (e) Stream B aborts while queued behind active Stream A:
  //     Stream B rejects with AbortError, removes its queued entry from live.queue,
  //     and Stream A completes Turn 1 completely undisturbed without opening M2.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-concurrent-switch-abort-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const openedModels = []
    let turn1Session
    const turn1Started = Promise.withResolvers()

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          openedModels.push(model)
          if (model === 'gemini-4-neon') {
            turn1Session = session
            session.push({ type: 'text', text: 'turn1-start-' })
            turn1Started.resolve()
            return
          }
          session.push({ type: 'text', text: `unexpected-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const streamAPromise = collectStream(adapter.stream({
        sessionId: 'conc-abort-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] }],
      }))
      await turn1Started.promise
      const live1 = adapter.live.get('conc-abort-sess')
      await waitUntil(() => live1.waiters.length === 1, 'Stream A draining before B abort')

      const acB = new AbortController()
      const streamBPromise = collectStream(adapter.stream({
        sessionId: 'conc-abort-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        signal: acB.signal,
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'aborted turn 2' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream B queued before abort')
      assert.equal(live1.waiters.length, 1)

      acB.abort()
      await assert.rejects(streamBPromise, err => err?.name === 'AbortError')
      assert.equal(live1.queue.length, 0, 'aborted Stream B must remove its queued entry from live.queue')
      assert.equal(live1.dead, false, 'aborting queued Stream B must NOT close Stream A live')
      assert.equal(live1.state, 'running', 'aborting queued Stream B must NOT disturb Stream A running state')

      turn1Session.push({ type: 'text', text: 'turn1-finish' })
      turn1Session.push({ type: 'done' })
      const chunksA = await streamAPromise
      assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'turn1-start-turn1-finish')
      assert.deepEqual(openedModels, ['gemini-4-neon'], 'aborted Stream B must never open M2')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (f) Two switch requests (Stream B on M2, Stream C on M3) queued behind active Stream A (M1):
  //     Wakes strictly in FIFO order (A -> B -> C) with zero races, lost prompts, or cross-leaks.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-concurrent-switch-fifo-bc-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const executionOrder = []
    const sessionsByModel = new Map()
    const startedByModel = {
      'gemini-4-flash': Promise.withResolvers(),
      'gemini-4-neon': Promise.withResolvers(),
      'claude-opus-4-6-thinking': Promise.withResolvers(),
    }

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          executionOrder.push(model)
          sessionsByModel.set(model, session)
          session.push({ type: 'text', text: `only-${model}` })
          startedByModel[model]?.resolve()
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const streamAPromise = collectStream(adapter.stream({
        sessionId: 'conc-fifo-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-flash',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] }],
      }))
      await startedByModel['gemini-4-flash'].promise
      const live1 = adapter.live.get('conc-fifo-sess')
      await waitUntil(() => live1.waiters.length === 1, 'Stream A draining M1')

      const streamBPromise = collectStream(adapter.stream({
        sessionId: 'conc-fifo-sess',
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'second' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream B queued')

      const streamCPromise = collectStream(adapter.stream({
        sessionId: 'conc-fifo-sess',
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'first' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'second' }] },
          { id: 'm3', role: 'user', content: [{ type: 'text', text: 'third' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 2, 'Stream C queued behind Stream B')
      assert.equal(live1.waiters.length, 1)

      // Finish Turn 1 (M1) -> ONLY Stream B (M2) must start next; Stream C must wait.
      sessionsByModel.get('gemini-4-flash').push({ type: 'done' })
      await startedByModel['gemini-4-neon'].promise
      await sleep(15)
      assert.deepEqual(executionOrder, ['gemini-4-flash', 'gemini-4-neon'], 'Stream C must wait until Stream B finishes')

      // Finish Turn 2 (M2) -> Stream C (M3) now starts cleanly.
      sessionsByModel.get('gemini-4-neon').push({ type: 'done' })
      await startedByModel['claude-opus-4-6-thinking'].promise
      sessionsByModel.get('claude-opus-4-6-thinking').push({ type: 'done' })

      const [chunksA, chunksB, chunksC] = await Promise.all([streamAPromise, streamBPromise, streamCPromise])
      assert.deepEqual(executionOrder, ['gemini-4-flash', 'gemini-4-neon', 'claude-opus-4-6-thinking'])
      assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'only-gemini-4-flash')
      assert.equal(chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'only-gemini-4-neon')
      assert.equal(chunksC.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'only-claude-opus-4-6-thinking')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (g) True concurrent steerable Codex CLI: queued post-switch Stream B never steers
  //     onto M1, never steals M1 events, and runs cleanly on M2 after M1 finishes.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-concurrent-codex-switch-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let steered = 0
    let turn1Session
    const turn1Started = Promise.withResolvers()

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/codex',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (model === 'gpt-5.3-codex') {
            turn1Session = session
            session.push({ type: 'text', text: 'codex-t1-a-' })
            turn1Started.resolve()
            return
          }
          session.push({ type: 'text', text: `codex-t2-${model}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steer = async () => { steered += 1 }
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-codex-cli'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const streamAPromise = collectStream(adapter.stream({
        sessionId: 'conc-codex-sess',
        provider: 'local-codex-cli',
        model: 'gpt-5.3-codex',
        messages: [{ id: 'c1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] }],
      }))
      await turn1Started.promise
      const live1 = adapter.live.get('conc-codex-sess')
      await waitUntil(() => live1.waiters.length === 1, 'Codex Stream A draining')

      const streamBPromise = collectStream(adapter.stream({
        sessionId: 'conc-codex-sess',
        provider: 'local-codex-cli',
        model: 'gpt-5.4',
        messages: [
          { id: 'c1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
          { id: 'c2', role: 'user', content: [{ type: 'text', text: 'turn 2 on 5.4' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Codex Stream B queued')
      assert.equal(steered, 0)
      assert.equal(live1.waiters.length, 1)

      turn1Session.push({ type: 'text', text: 'codex-t1-b' })
      turn1Session.push({ type: 'done' })

      const [chunksA, chunksB] = await Promise.all([streamAPromise, streamBPromise])
      assert.equal(steered, 0, 'post-switch prompt must never steer busy old-model Codex CLI')
      assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'codex-t1-a-codex-t1-b')
      assert.equal(chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'codex-t2-gpt-5.4')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('suspended bridged tool-call turn keeps queued post-switch followups serialized in FIFO order and preserves per-live mismatch retry', async () => {
  // (a) Three concurrent streams (M1 -> M2 -> M3) plus a fourth stream (M4) queued
  //     while M2 runs before suspending on a bridged tool call:
  //     - M1 finishes -> M2 wakes and suspends on a bridged tool call (`live2.state === 'suspended'`).
  //     - M3 (earlier followup) is re-queued onto `live2.queue` AHEAD of M4 (newer queued switch),
  //       and NEITHER M3 nor M4 wakes prematurely while `live2` is suspended.
  //     - M2 resumes with its tool result and completes (`done` AND `LOCAL_AGENT_QUOTA`).
  //     - M3 wakes first and runs cleanly on M3 (never M2), followed by M4 on M4.
  for (const m2ResumeOutcome of ['done', 'quota']) {
    const home = mkdtempSync(join(tmpdir(), `dsb-suspended-handoff-${m2ResumeOutcome}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const executionOrder = []
    const promptsByModel = []
    const failovers = []
    const sessionsByModel = new Map()
    const startedByModel = {
      'gemini-4-flash': Promise.withResolvers(),
      'gemini-4-neon': Promise.withResolvers(),
      'claude-opus-4-6-thinking': Promise.withResolvers(),
      'claude-sonnet-4-6': Promise.withResolvers(),
    }
    const sid = `suspended-handoff-${m2ResumeOutcome}-sess`

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'backup', name: 'Backup', baseRoute: 'local-antigravity' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          executionOrder.push(model)
          promptsByModel.push({ model, text })
          sessionsByModel.set(model, session)
          session.push({ type: 'text', text: `start-${model}` })
          startedByModel[model]?.resolve()
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity', 'local-antigravity@backup'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: (info) => { failovers.push(info) },
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      // Stream 1 starts on M1.
      const stream1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-flash',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 on M1' }] }],
      }))
      await startedByModel['gemini-4-flash'].promise
      const live1 = adapter.live.get(sid)
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining M1')

      // Stream 2 (M2) and Stream 3 (M3) queue behind active Stream 1.
      const stream2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 on M1' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'turn 2 on M2' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream 2 queued behind live1')

      const stream3Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 on M1' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'turn 2 on M2' }] },
          { id: 'm3', role: 'user', content: [{ type: 'text', text: 'turn 3 on M3' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 2, 'Stream 3 queued behind Stream 2')

      // Finish Stream 1 -> Stream 2 wakes on M2 carrying Stream 3 as a pending followup.
      sessionsByModel.get('gemini-4-flash').push({ type: 'done' })
      const chunks1 = await stream1Promise
      assert.equal(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'start-gemini-4-flash')

      await startedByModel['gemini-4-neon'].promise
      const live2 = adapter.live.get(sid)
      assert.equal(live2?.model, 'gemini-4-neon')
      await waitUntil(() => live2.waiters.length === 1, 'Stream 2 draining M2')

      // Queue Stream 4 (M4) onto live2 BEFORE live2 suspends so we also verify
      // earlier followup Stream 3 is re-inserted AHEAD of newer Stream 4 (strict FIFO).
      const stream4Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-sonnet-4-6',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 on M1' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'turn 2 on M2' }] },
          { id: 'm3', role: 'user', content: [{ type: 'text', text: 'turn 3 on M3' }] },
          { id: 'm4', role: 'user', content: [{ type: 'text', text: 'turn 4 on M4' }] },
        ],
      }))
      await waitUntil(() => live2.queue.length === 1, 'Stream 4 queued on live2')

      // Stream 2 suspends mid-turn on a bridged tool call.
      const m2Session = sessionsByModel.get('gemini-4-neon')
      let toolAnswerReceived
      live2.pending.set('dsbot-call-m2', {
        name: 'ask_user',
        resolve: (result) => {
          toolAnswerReceived = result?.text
          if (m2ResumeOutcome === 'done') {
            m2Session.push({ type: 'text', text: '-resumed-m2' })
            m2Session.push({ type: 'done' })
          } else {
            m2Session.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
          }
        },
      })
      m2Session.push({ type: 'call', name: 'ask_user', args: { question: 'continue?' }, dshCallId: 'dsbot-call-m2' })

      const chunks2 = await stream2Promise
      assert.equal(chunks2.at(-1)?.reason?.kind, 'tool-calls')

      // Give microtasks/timers time to prove Stream 3 and Stream 4 stay parked on live2.queue.
      await sleep(25)
      assert.equal(live2.state, 'suspended', 'live2 must stay suspended until tool result arrives')
      assert.equal(live2.dead, false, 'live2 must remain alive while suspended')
      assert.deepEqual(
        live2.queue.map(entry => entry.targetModel),
        ['claude-opus-4-6-thinking', 'claude-sonnet-4-6'],
        'earlier followup Stream 3 must be re-queued ahead of newer Stream 4 on live2.queue',
      )
      assert.deepEqual(executionOrder, ['gemini-4-flash', 'gemini-4-neon'], 'Stream 3 must NOT wake prematurely while live2 is suspended')

      // Resume Stream 2 with its bridged tool result.
      const stream2ResumePromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 on M1' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'turn 2 on M2' }] },
          { id: 'm2-tool', role: 'tool', toolCallId: 'dsbot-call-m2', content: [{ type: 'text', text: 'go ahead' }] },
        ],
      }))

      if (m2ResumeOutcome === 'done') {
        const resumeChunks = await stream2ResumePromise
        assert.equal(resumeChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '-resumed-m2')
        assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-4-neon' }), false)
      } else {
        await assert.rejects(stream2ResumePromise, err => err?.code === 'LOCAL_AGENT_QUOTA')
        assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-4-neon' }), true, 'M2 quota must be cooled down')
        assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), false, 'M3 must NOT inherit M2 cooldown')
        assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-sonnet-4-6' }), false, 'M4 must NOT inherit M2 cooldown')
        assert.equal(failovers.length, 0, 'handed-off M2 quota error must not fail over M2 while M3 is queued')
      }
      assert.equal(toolAnswerReceived, 'go ahead')

      // Stream 3 must wake first and run cleanly on M3 (NOT M2).
      await startedByModel['claude-opus-4-6-thinking'].promise
      await sleep(15)
      assert.deepEqual(
        executionOrder,
        ['gemini-4-flash', 'gemini-4-neon', 'claude-opus-4-6-thinking'],
        'Stream 4 must wait until Stream 3 completes',
      )
      sessionsByModel.get('claude-opus-4-6-thinking').push({ type: 'done' })
      const chunks3 = await stream3Promise
      assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'start-claude-opus-4-6-thinking')

      // Stream 4 wakes next and runs cleanly on M4.
      await startedByModel['claude-sonnet-4-6'].promise
      sessionsByModel.get('claude-sonnet-4-6').push({ type: 'done' })
      const chunks4 = await stream4Promise
      assert.equal(chunks4.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'start-claude-sonnet-4-6')

      assert.deepEqual(executionOrder, [
        'gemini-4-flash',
        'gemini-4-neon',
        'claude-opus-4-6-thinking',
        'claude-sonnet-4-6',
      ])
      assert.equal(promptsByModel.some(p => p.model === 'gemini-4-neon' && /turn 3 on M3|turn 4 on M4/.test(p.text)), false, 'post-switch prompts must NEVER dispatch onto M2')
      assert.ok(promptsByModel.some(p => p.model === 'claude-opus-4-6-thinking' && /turn 3 on M3/.test(p.text)))
      assert.ok(promptsByModel.some(p => p.model === 'claude-sonnet-4-6' && /turn 4 on M4/.test(p.text)))
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) If a suspended live2 holding re-queued followups closes via closeSession/closeLive,
  //     the queued followup wakes cleanly without hanging and runs on M3.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-suspended-handoff-close-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const sessionsByModel = new Map()
    const startedByModel = {
      'gemini-4-flash': Promise.withResolvers(),
      'gemini-4-neon': Promise.withResolvers(),
      'claude-opus-4-6-thinking': Promise.withResolvers(),
    }
    const sid = 'suspended-close-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          sessionsByModel.set(model, session)
          session.push({ type: 'text', text: `close-path-${model}` })
          startedByModel[model]?.resolve()
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const s1 = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-flash',
        messages: [{ id: 'c1', role: 'user', content: [{ type: 'text', text: 'one' }] }],
      }))
      await startedByModel['gemini-4-flash'].promise
      const live1 = adapter.live.get(sid)
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining before close-path suspend')

      const s2 = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [
          { id: 'c1', role: 'user', content: [{ type: 'text', text: 'one' }] },
          { id: 'c2', role: 'user', content: [{ type: 'text', text: 'two' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream 2 queued')

      const s3 = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'c1', role: 'user', content: [{ type: 'text', text: 'one' }] },
          { id: 'c2', role: 'user', content: [{ type: 'text', text: 'two' }] },
          { id: 'c3', role: 'user', content: [{ type: 'text', text: 'three' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 2, 'Stream 3 queued')

      sessionsByModel.get('gemini-4-flash').push({ type: 'done' })
      await s1
      await startedByModel['gemini-4-neon'].promise
      const live2 = adapter.live.get(sid)
      await waitUntil(() => live2.waiters.length === 1, 'Stream 2 draining M2')

      live2.pending.set('dsbot-call-close', { name: 'ask_user', resolve() {} })
      sessionsByModel.get('gemini-4-neon').push({ type: 'call', name: 'ask_user', args: {}, dshCallId: 'dsbot-call-close' })
      const chunks2 = await s2
      assert.equal(chunks2.at(-1)?.reason?.kind, 'tool-calls')
      assert.equal(live2.state, 'suspended')
      assert.equal(live2.queue.length, 1)

      // Closing live2 while suspended must wake Stream 3 cleanly instead of hanging.
      await adapter.closeLive(live2, { idle: true })
      await startedByModel['claude-opus-4-6-thinking'].promise
      sessionsByModel.get('claude-opus-4-6-thinking').push({ type: 'done' })
      const chunks3 = await Promise.race([
        s3,
        sleep(2_000).then(() => { throw new Error('Stream 3 hung after closeLive on suspended live2') }),
      ])
      assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'close-path-claude-opus-4-6-thinking')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (c) Waking from waitingForOtherDrain on live1 must NOT burn mismatch-retry
  //     eligibility for a different mismatched live2 (covers both idle-before-dispatch
  //     recycling and old-model LOCAL_AGENT_QUOTA retry on live2).
  for (const live2Scenario of ['idle-before-dispatch', 'quota-error']) {
    const home = mkdtempSync(join(tmpdir(), `dsb-per-live-retry-${live2Scenario}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const promptsByModel = []
    let turn1Session
    const turn1Started = Promise.withResolvers()
    const sid = `per-live-retry-${live2Scenario}-sess`
    let injectedLive2 = false

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          promptsByModel.push({ model, text })
          if (model === 'gemini-4-flash') {
            turn1Session = session
            session.push({ type: 'text', text: 'm1-done' })
            turn1Started.resolve()
            return
          }
          session.push({ type: 'text', text: `ran-on-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const s1 = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-flash',
        messages: [{ id: 'p1', role: 'user', content: [{ type: 'text', text: 'm1' }] }],
      }))
      await turn1Started.promise
      const live1 = adapter.live.get(sid)
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining live1')

      // Intercept liveFor once after Stream 2 wakes from live1 to simulate encountering
      // a distinct mismatched live2 (M2) before Stream 2 acquires M3.
      const origLiveFor = adapter.liveFor.bind(adapter)
      adapter.liveFor = async function patchedLiveFor(opts, preset, extra) {
        if (!injectedLive2 && opts.model === 'claude-opus-4-6-thinking' && live1.dead) {
          injectedLive2 = true
          const live2 = await origLiveFor({ ...opts, model: 'gemini-4-neon' }, preset, extra)
          const fakeEvents = []
          const fakeWaiters = []
          live2.engineSession = {
            acpSessionId: `local-antigravity-cli-injected-${live2Scenario}`,
            dead: false,
            next: () => (fakeEvents.length > 0 ? Promise.resolve(fakeEvents.shift()) : new Promise(resolve => fakeWaiters.push(resolve))),
          }
          if (live2Scenario === 'idle-before-dispatch') {
            live2.state = 'idle'
          } else {
            live2.state = 'running'
            live2.events.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
          }
          return live2
        }
        return origLiveFor(opts, preset, extra)
      }

      const s2 = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'p1', role: 'user', content: [{ type: 'text', text: 'm1' }] },
          { id: 'p2', role: 'user', content: [{ type: 'text', text: 'run onto M3' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream 2 queued on live1')

      turn1Session.push({ type: 'done' })
      await s1
      const chunks2 = await s2
      assert.equal(injectedLive2, true, 'test must exercise encountering a distinct mismatched live2 after waitingForOtherDrain')
      assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ran-on-claude-opus-4-6-thinking')
      assert.equal(promptsByModel.some(p => p.model === 'gemini-4-neon' && /run onto M3/.test(p.text)), false, 'Stream 2 must recycle live2 onto M3 instead of dispatching onto M2')
      assert.ok(promptsByModel.some(p => p.model === 'claude-opus-4-6-thinking' && /run onto M3/.test(p.text)))
      if (live2Scenario === 'quota-error') {
        assert.equal(pool.isCoolingDown('local-antigravity', { model: 'gemini-4-neon' }), true, 'old mismatched live2 model must be cooled down')
        assert.equal(pool.isCoolingDown('local-antigravity', { model: 'claude-opus-4-6-thinking' }), false, 'newly requested M3 must NOT be cooled down')
      }
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (d) Bounded per-live + hop cycle guards prevent infinite recursion when:
  //     1. The exact same `live` instance mismatches twice (e.g. closeLive does not evict it), and
  //     2. Brand-new `live` instances mismatch repeatedly on every retry.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-mismatch-cycle-guard-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const sidSame = 'same-live-guard-sess'
    const sidHop = 'hop-cap-guard-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => fakeEngine(route, async (session) => {
        session.push({ type: 'text', text: 'bounded-ok' })
        session.push({ type: 'done' })
      }),
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      // Subcase 1: Same `live` instance returned twice while still mismatched.
      await collectStream(adapter.stream({
        sessionId: sidSame,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'g1', role: 'user', content: [{ type: 'text', text: 'seed' }] }],
      }))
      const stuckLive = adapter.live.get(sidSame)
      assert.equal(stuckLive?.model, 'gemini-4-neon')

      const origLiveFor = adapter.liveFor.bind(adapter)
      const origCloseLive = adapter.closeLive.bind(adapter)
      let sameLiveCloseCount = 0
      adapter.liveFor = async (opts, preset, extra) => {
        if (String(opts.sessionId) === sidSame) {
          extra?.onClaim?.(stuckLive)
          return stuckLive
        }
        return origLiveFor(opts, preset, extra)
      }
      adapter.closeLive = async (target, opts) => {
        if (target === stuckLive) {
          sameLiveCloseCount += 1
          return
        }
        return origCloseLive(target, opts)
      }

      const sameChunks = await collectStream(adapter.stream({
        sessionId: sidSame,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'g1', role: 'user', content: [{ type: 'text', text: 'seed' }] },
          { id: 'g2', role: 'user', content: [{ type: 'text', text: 'switch' }] },
        ],
      }))
      assert.equal(sameLiveCloseCount, 1, 'per-live guard must stop retrying after the same live mismatches once')
      assert.equal(sameChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'bounded-ok')

      // Subcase 2: Fresh `live` instances mismatch on every retry -> bounded hop cap stops recursion.
      adapter.liveFor = origLiveFor
      let hopCloseCount = 0
      adapter.closeLive = async (target, opts) => {
        if (String(target?.sessionId) === sidHop) hopCloseCount += 1
        return origCloseLive(target, opts)
      }
      const origNeedsRouteSwitch = adapter.needsRouteSwitch.bind(adapter)
      adapter.needsRouteSwitch = (target, targetModel, targetRequestedRoute) => {
        if (String(target?.sessionId) === sidHop) return true
        return origNeedsRouteSwitch(target, targetModel, targetRequestedRoute)
      }

      const hopChunks = await collectStream(adapter.stream({
        sessionId: sidHop,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [{ id: 'h1', role: 'user', content: [{ type: 'text', text: 'hop-capped' }] }],
      }))
      assert.ok(hopCloseCount > 1 && hopCloseCount <= 8, `expected bounded hop retries (got ${hopCloseCount})`)
      assert.equal(hopChunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'bounded-ok')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('pinnedBusyLive suspended at liveFor barrier never kills a concurrently opened busy live2 on model-b or model-c', async () => {
  // (a) Same-route race on local-claude-code (steerable CLI):
  //     Stream B pins busy live1 (model-a) and suspends inside liveFor() on
  //     prepareSecretEnvForSession. While suspended, live1 finishes and closes, and
  //     Stream C starts a brand-new busy live2 on BOTH `model-b` (target model) and
  //     `model-c` (another model). Stream B must NEVER call closeLive(live2), splice
  //     live2's non-handoff queue, steer live2, or steal live2.waiters; Stream C must
  //     complete intact with full output and Stream B must execute cleanly afterwards.
  for (const live2Model of ['claude-opus-4-6', 'claude-sonnet-4-6']) {
    const home = mkdtempSync(join(tmpdir(), `dsb-pinned-race-${live2Model}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const promptsByModel = []
    const sessionsByTurn = new Map()
    const turn1Started = Promise.withResolvers()
    const turnCStarted = Promise.withResolvers()
    const streamBEnteredBarrier = Promise.withResolvers()
    const releaseStreamBBarrier = Promise.withResolvers()
    let secretPrepCalls = 0
    let steered = 0
    let live2NonHandoffRan = false
    const sid = `pinned-live2-race-${live2Model}`

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      prepareSecretEnvForSession: async () => {
        secretPrepCalls += 1
        // Call 1: Stream A (live1). Call 2: Stream B (pinned to live1) — hold here!
        // Call 3: Stream C (opens busy live2 while Stream B is suspended).
        if (secretPrepCalls === 2) {
          streamBEnteredBarrier.resolve()
          await releaseStreamBBarrier.promise
        }
      },
      secretEnvForSession: () => ({}),
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          promptsByModel.push({ model, text })
          if (model === 'claude-haiku-4-5') {
            sessionsByTurn.set('A', session)
            session.push({ type: 'text', text: 'streamA-live1-out' })
            turn1Started.resolve()
            return
          }
          if (/stream C prompt/.test(text)) {
            sessionsByTurn.set('C', session)
            session.push({ type: 'text', text: `streamC-${live2Model}-part1-` })
            turnCStarted.resolve()
            return
          }
          if (/stream C queued followup/.test(text)) {
            live2NonHandoffRan = true
            session.push({ type: 'text', text: 'streamC-queued-ok' })
            session.push({ type: 'done' })
            return
          }
          session.push({ type: 'text', text: `streamB-clean-${model}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steer = async () => { steered += 1 }
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      // 1. Stream A starts busy live1 on model-a (claude-haiku-4-5).
      const streamAPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'stream A prompt' }] }],
      }))
      await turn1Started.promise
      const live1 = adapter.live.get(sid)
      assert.equal(live1?.model, 'claude-haiku-4-5')
      await waitUntil(() => live1.waiters.length === 1, 'Stream A draining live1')

      // 2. Stream B targets model-b (claude-opus-4-6), pins pinnedBusyLive = live1,
      //    and suspends inside liveFor() at prepareSecretEnvForSession.
      const streamBPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'stream A prompt' }] },
          { id: 'mb', role: 'user', content: [{ type: 'text', text: 'stream B prompt on model-b' }] },
        ],
      }))
      await streamBEnteredBarrier.promise

      // 3. While Stream B is suspended in liveFor(), Stream A finishes live1 and closes it.
      sessionsByTurn.get('A').push({ type: 'done' })
      const chunksA = await streamAPromise
      assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'streamA-live1-out')
      await adapter.closeLive(live1, { idle: true })
      assert.equal(live1.dead, true)

      // 4. Stream C opens a brand-new busy live2 on live2Model (model-b OR model-c).
      const streamCPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: live2Model,
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'stream A prompt' }] },
          { id: 'mc', role: 'user', content: [{ type: 'text', text: 'stream C prompt' }] },
        ],
      }))
      await turnCStarted.promise
      const live2 = adapter.live.get(sid)
      assert.ok(live2 !== undefined && live2 !== live1)
      assert.equal(live2.model, live2Model)
      assert.equal(live2.state, 'running')
      await waitUntil(() => live2.waiters.length === 1, 'Stream C actively draining live2')

      // Plant a non-handoff queued prompt owned by Stream C on live2.queue to verify
      // Stream B never splices or discards live2's queued prompts on resume.
      const nonHandoffQueued = {
        blocks: [{ type: 'text', text: 'stream C queued followup' }],
        targetModel: live2Model,
        requestedRoute: 'local-claude-code',
        ownerStream: live2.drainOwner,
      }
      live2.queue.push(nonHandoffQueued)

      // 5. Release Stream B's liveFor barrier -> Stream B acquires busy live2.
      releaseStreamBBarrier.resolve()
      await waitUntil(() => live2.queue.some(entry => entry.handoff !== undefined), 'Stream B parked as handoff behind live2')
      await sleep(20)

      // Stream B must NEVER kill live2, drop nonHandoffQueued, steer live2, or join live2.waiters.
      assert.equal(live2.dead, false, `Stream B must NOT close busy live2 (${live2Model})`)
      assert.equal(live2.state, 'running', `live2 (${live2Model}) must remain running`)
      assert.equal(live2.waiters.length, 1, 'Stream B must NOT enter live2.waiters while Stream C owns drain')
      assert.equal(steered, 0, 'Stream B must NOT steer onto Stream C active turn')
      assert.equal(live2.queue[0], nonHandoffQueued, 'Stream B must NOT splice non-handoff queued prompts on live2')

      // 6. Stream C finishes its turn intact -> its non-handoff queued prompt runs next ->
      //    then Stream B wakes and runs cleanly on model-b (claude-opus-4-6).
      sessionsByTurn.get('C').push({ type: 'text', text: 'part2-complete' })
      sessionsByTurn.get('C').push({ type: 'done' })

      const [chunksC, chunksB] = await Promise.all([streamCPromise, streamBPromise])
      assert.equal(live2NonHandoffRan, true, 'Stream C non-handoff queued prompt must run intact')
      assert.equal(
        chunksC.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
        `streamC-${live2Model}-part1-part2-completestreamC-queued-ok`,
        `Stream C on ${live2Model} must complete intact with full output`,
      )
      assert.equal(
        chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
        'streamB-clean-claude-opus-4-6',
        'Stream B must execute cleanly on model-b after Stream C completes with zero Stream C contamination',
      )
      assert.equal(steered, 0)
      assert.equal(
        promptsByModel.some(p => p.model !== 'claude-opus-4-6' && /stream B prompt on model-b/.test(p.text)),
        false,
        'Stream B prompt must NEVER dispatch onto model-a or model-c',
      )
      if (live2Model === 'claude-opus-4-6') {
        assert.equal(adapter.live.get(sid), live2, 'warm live2 already matching model-b should be reused cleanly')
      } else {
        assert.equal(live2.dead, true, 'mismatched live2 (model-c) should be recycled once Stream C finishes')
        assert.equal(adapter.live.get(sid)?.model, 'claude-opus-4-6')
      }
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) Cross-route same-engine race on ACP (local-antigravity):
  //     live1 runs model-a on @backup. Stream B (targeting primary + model-b, with real
  //     human source.kind='user') pins @backup and suspends on @backup's route gate inside
  //     liveFor(). Meanwhile live1 closes and Stream C starts busy live2 on primary
  //     (model-b AND model-c). Releasing @backup's gate must NEVER let liveFor() close
  //     live2 under the stale @backup route and must NEVER cancel Stream C's ACP turn.
  for (const live2Model of ['claude-opus-4-6-thinking', 'claude-sonnet-4-6']) {
    const home = mkdtempSync(join(tmpdir(), `dsb-pinned-xroute-${live2Model}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const promptsByRouteModel = []
    const sessionsByTurn = new Map()
    let cancelCount = 0
    const turnAStarted = Promise.withResolvers()
    const turnCStarted = Promise.withResolvers()
    const sid = `pinned-xroute-${live2Model}`

    // Cool down primary for model-a only so live1 opens on @backup while primary stays healthy for model-b/model-c.
    pool.markExhausted('local-antigravity', { model: 'gemini-4-neon', error: { message: 'Resets in 20m' } })

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'backup', name: 'Backup', baseRoute: 'local-antigravity' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          promptsByRouteModel.push({ route, model, text })
          if (model === 'gemini-4-neon') {
            sessionsByTurn.set('A', session)
            session.push({ type: 'text', text: 'backup-live1-out' })
            turnAStarted.resolve()
            return
          }
          if (/stream C acp prompt/.test(text)) {
            sessionsByTurn.set('C', session)
            session.push({ type: 'text', text: `primary-streamC-${live2Model}-p1-` })
            turnCStarted.resolve()
            return
          }
          session.push({ type: 'text', text: `primary-streamB-${route}:${model}` })
          session.push({ type: 'done' })
        })
        eng.cancel = () => { cancelCount += 1 }
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity', 'local-antigravity@backup'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const streamAPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'a1', role: 'user', content: [{ type: 'text', text: 'turn A on backup' }] }],
      }))
      await turnAStarted.promise
      const live1 = adapter.live.get(sid)
      assert.equal(live1?.route, 'local-antigravity@backup')
      await waitUntil(() => live1.waiters.length === 1, 'Stream A draining backup live1')

      // Gate @backup so Stream B suspends inside liveFor() on gateOfRoute('@backup').
      const releaseBackupGate = adapter.gateRoute('local-antigravity@backup')
      const streamBPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'a1', role: 'user', content: [{ type: 'text', text: 'turn A on backup' }] },
          { id: 'ab', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'stream B human prompt' }] },
        ],
      }))
      await sleep(15)

      // Finish & close backup live1, then start Stream C on primary (ungated!).
      sessionsByTurn.get('A').push({ type: 'done' })
      await streamAPromise
      await adapter.closeLive(live1, { idle: true })

      const streamCPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: live2Model,
        messages: [
          { id: 'a1', role: 'user', content: [{ type: 'text', text: 'turn A on backup' }] },
          { id: 'ac', role: 'user', content: [{ type: 'text', text: 'stream C acp prompt' }] },
        ],
      }))
      await turnCStarted.promise
      const live2 = adapter.live.get(sid)
      assert.equal(live2?.route, 'local-antigravity')
      assert.equal(live2?.model, live2Model)
      await waitUntil(() => live2.waiters.length === 1, 'Stream C draining primary live2')

      // Release @backup gate -> Stream B wakes in liveFor, sees live2 on primary, must NOT
      // kill live2, must re-resolve cleanly onto primary, and must park behind Stream C.
      releaseBackupGate()
      await waitUntil(() => live2.queue.some(entry => entry.handoff !== undefined), 'Stream B parked behind primary live2')
      await sleep(20)
      assert.equal(live2.dead, false, 'liveFor must NEVER kill primary live2 under stale @backup pin')
      assert.equal(live2.state, 'running')
      assert.equal(live2.waiters.length, 1)
      assert.equal(cancelCount, 0, 'Stream B human prompt must NOT cancel Stream C active ACP turn')

      sessionsByTurn.get('C').push({ type: 'text', text: 'p2-done' })
      sessionsByTurn.get('C').push({ type: 'done' })

      const [chunksC, chunksB] = await Promise.all([streamCPromise, streamBPromise])
      assert.equal(
        chunksC.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
        `primary-streamC-${live2Model}-p1-p2-done`,
      )
      assert.equal(
        chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
        'primary-streamB-local-antigravity:claude-opus-4-6-thinking',
      )
      assert.equal(cancelCount, 0)
      assert.equal(
        promptsByRouteModel.some(p => p.route === 'local-antigravity@backup' && /stream B human prompt/.test(p.text)),
        false,
        'Stream B must run on healthy primary, never stale @backup',
      )
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (c) Genuine idle unowned TOCTOU when pinned primary route is cooled down for model-b:
  //     live1 (model-a on primary) finishes and closes while Stream B (model-b on primary)
  //     is suspended in liveFor(). With no Stream C owning the session, the unstarted idle
  //     live on primary must recycle and proactively fail over to healthy @backup.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-pinned-idle-cooldown-failover-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const opens = []
    const turnAStarted = Promise.withResolvers()
    const sessionsByTurn = new Map()
    const sid = 'pinned-idle-cooldown-sess'

    pool.markExhausted('local-antigravity', { model: 'claude-opus-4-6-thinking', error: { message: 'Resets in 20m' } })

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [{ id: 'backup', name: 'Backup', baseRoute: 'local-antigravity' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (model === 'gemini-4-neon') {
            sessionsByTurn.set('A', session)
            session.push({ type: 'text', text: 'primary-gemini-ok' })
            turnAStarted.resolve()
            return
          }
          session.push({ type: 'text', text: `failover-ok:${route}:${model}` })
          session.push({ type: 'done' })
        })
        const origOpen = eng.open.bind(eng)
        eng.open = async (sessionId, opts) => {
          opens.push({ route, model: opts.model })
          return origOpen(sessionId, opts)
        }
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity', 'local-antigravity@backup'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => { pool.markHealthy(route, { model, generation }) },
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const streamAPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'f1', role: 'user', content: [{ type: 'text', text: 'turn A' }] }],
      }))
      await turnAStarted.promise
      const live1 = adapter.live.get(sid)
      await waitUntil(() => live1.waiters.length === 1, 'Stream A draining primary live1')

      const releasePrimaryGate = adapter.gateRoute('local-antigravity')
      const streamBPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'f1', role: 'user', content: [{ type: 'text', text: 'turn A' }] },
          { id: 'f2', role: 'user', content: [{ type: 'text', text: 'turn B on claude' }] },
        ],
      }))
      await sleep(15)

      sessionsByTurn.get('A').push({ type: 'done' })
      await streamAPromise
      await adapter.closeLive(live1, { idle: true })
      releasePrimaryGate()

      const chunksB = await streamBPromise
      assert.equal(
        chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
        'failover-ok:local-antigravity@backup:claude-opus-4-6-thinking',
      )
      assert.equal(
        opens.some(o => o.route === 'local-antigravity' && o.model === 'claude-opus-4-6-thinking'),
        false,
        'idle unowned pinned live must recycle and proactively fail over instead of opening cooled-down primary',
      )
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('recursive stream() early throws (allExhausted and disposed) wake queued HANDOFF_FOLLOWUPS instead of deadlocking', async () => {
  // (a) Stream 1 (model-A) -> Stream 2 (all-exhausted model-B) -> Stream 3 (healthy model-C):
  //     When Stream 2's recursive stream() throws LOCAL_AGENT_QUOTA before acquiring a live,
  //     it MUST release Stream 3 from [HANDOFF_FOLLOWUPS] so Stream 3 runs immediately on model-C.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-followup-all-exhausted-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const sessionsByModel = new Map()
    const modelAStarted = Promise.withResolvers()
    const sid = 'followup-all-exhausted-sess'

    // Model-B is already cooling down on the single-account pool (allExhausted: true).
    pool.markExhausted('local-claude-code', { model: 'claude-sonnet-4-6', error: { message: 'Resets in 20m' } })

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          sessionsByModel.set(model, session)
          if (model === 'claude-haiku-4-5') {
            session.push({ type: 'text', text: 'model-A-ok' })
            modelAStarted.resolve()
            return
          }
          session.push({ type: 'text', text: `completed-on-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const s1 = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 on A' }] }],
      }))
      await modelAStarted.promise
      const live1 = adapter.live.get(sid)
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining model-A')

      // Stream 2 targets all-exhausted model-B; pins busy live1 and queues H2.
      const s2 = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 on A' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'turn 2 on exhausted B' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream 2 queued on live1')

      // Stream 3 targets healthy model-C; queues H3 behind H2.
      const s3 = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'turn 1 on A' }] },
          { id: 'm2', role: 'user', content: [{ type: 'text', text: 'turn 2 on exhausted B' }] },
          { id: 'm3', role: 'user', content: [{ type: 'text', text: 'turn 3 on healthy C' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 2, 'Stream 3 queued behind Stream 2')

      // Finish Stream 1 -> Stream 2 wakes, closes live1, fails fast on model-B allExhausted,
      // and MUST immediately wake Stream 3 to complete on model-C.
      sessionsByModel.get('claude-haiku-4-5').push({ type: 'done' })
      const [chunks1, res2, chunks3] = await Promise.race([
        Promise.all([
          s1,
          s2.then(() => ({ ok: true }), error => ({ ok: false, error })),
          s3,
        ]),
        sleep(2_000).then(() => { throw new Error('Stream 3 deadlocked after Stream 2 allExhausted early throw') }),
      ])
      assert.equal(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'model-A-ok')
      assert.equal(res2.ok, false)
      assert.equal(res2.error?.code, 'LOCAL_AGENT_QUOTA')
      assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'completed-on-claude-opus-4-6')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) adapter.disposed becomes true during closeLive in Stream 2's handoff recycle:
  //     Stream 2's recursive stream() throws NO_ADAPTER at line 1 and MUST still wake
  //     Stream 3 from [HANDOFF_FOLLOWUPS] so Stream 3 rejects with NO_ADAPTER instead of hanging.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-followup-disposed-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let modelASession
    const modelAStarted = Promise.withResolvers()
    const sid = 'followup-disposed-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (model === 'claude-haiku-4-5') {
            modelASession = session
            session.push({ type: 'text', text: 'model-A-before-dispose' })
            modelAStarted.resolve()
            return
          }
          session.push({ type: 'text', text: `unexpected-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const s1 = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [{ id: 'd1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] }],
      }))
      await modelAStarted.promise
      const live1 = adapter.live.get(sid)
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining before dispose')

      const s2 = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [
          { id: 'd1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
          { id: 'd2', role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream 2 queued before dispose')

      const s3 = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [
          { id: 'd1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
          { id: 'd2', role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
          { id: 'd3', role: 'user', content: [{ type: 'text', text: 'turn 3' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 2, 'Stream 3 queued behind Stream 2 before dispose')

      // Flip adapter.disposed = true during Stream 2's closeLive(live1) so Stream 2 hits
      // the disposed early throw at the top of recursive stream() while holding H3.
      const origCloseLive = adapter.closeLive.bind(adapter)
      let flippedDisposed = false
      adapter.closeLive = async (target, opts) => {
        const result = await origCloseLive(target, opts)
        if (!flippedDisposed && target === live1) {
          flippedDisposed = true
          adapter.disposed = true
        }
        return result
      }

      modelASession.push({ type: 'done' })
      const [chunks1, res2, res3] = await Promise.race([
        Promise.all([
          s1,
          s2.then(() => ({ ok: true }), error => ({ ok: false, error })),
          s3.then(() => ({ ok: true }), error => ({ ok: false, error })),
        ]),
        sleep(2_000).then(() => { throw new Error('Stream 3 deadlocked after disposed early throw in Stream 2') }),
      ])
      assert.equal(flippedDisposed, true)
      assert.equal(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'model-A-before-dispose')
      assert.equal(res2.ok, false)
      assert.equal(res2.error?.code, 'NO_ADAPTER')
      assert.equal(res3.ok, false)
      assert.equal(res3.error?.code, 'NO_ADAPTER')
    } finally {
      adapter.disposed = false
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('own-stream needsSwitch queue entry leaves no zombie handoff across consecutive bridged tool-call suspensions', async () => {
  // (a) live1 (M1) suspends on bridged tool call_1; bot switches to M2; Stream 2 carries
  //     tool(call_1) + context + msg and M1 invokes a second bridged tool call_2 before
  //     finishing (`done` AND `LOCAL_AGENT_QUOTA`). Stream 3 carries tool(call_2) + msg;
  //     verify Stream 2 cleans its queued entry and restores pendingContext, M1 finishes
  //     cleanly, live1 recycles to M2, and M2 receives msg + context with zero zombie handoffs.
  for (const m1Outcome of ['done', 'quota']) {
    const home = mkdtempSync(join(tmpdir(), `dsb-double-suspend-switch-${m1Outcome}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const promptsByModel = []
    let steered = 0
    let m1Session
    const sid = `double-suspend-switch-${m1Outcome}-sess`

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'backup', name: 'Backup', baseRoute: 'local-claude-code' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks)
            ? blocks.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
            : String(blocks ?? '')
          promptsByModel.push({ route, model, text })
          if (model === 'claude-haiku-4-5') {
            m1Session = session
            session.push({ type: 'call', name: 'ask_user', args: { step: 1 }, dshCallId: 'call_1' })
            return
          }
          session.push({ type: 'text', text: `m2-delivered:${model}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steer = async () => { steered += 1 }
        const origOpen = eng.open.bind(eng)
        eng.open = async (sessionId, opts) => {
          const sess = await origOpen(sessionId, opts)
          if (opts?.resumeId) sess.acpSessionId = opts.resumeId
          return sess
        }
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code', 'local-claude-code@backup'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      // Stream 1 starts on M1 and suspends on bridged tool call_1.
      const m1 = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'start on M1' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 created')
      const live1 = adapter.live.get(sid)
      live1.pending.set('call_1', {
        name: 'ask_user',
        resolve: () => {
          live1.pending.set('call_2', {
            name: 'ask_user',
            resolve: () => {
              if (m1Outcome === 'done') {
                m1Session.push({ type: 'text', text: 'm1-after-call2|' })
                m1Session.push({ type: 'done' })
              } else {
                m1Session.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
              }
            },
          })
          m1Session.push({ type: 'call', name: 'ask_user', args: { step: 2 }, dshCallId: 'call_2' })
        },
      })
      const chunks1 = await s1Promise
      assert.equal(chunks1.at(-1)?.reason?.kind, 'tool-calls')
      assert.equal(live1.state, 'suspended')

      // Bot switches to M2; Stream 2 carries tool(call_1) + context update + user follow-up msg.
      // Also seed an earlier staged context entry not repeated in Stream 3's delta to prove
      // Stream 2's finally restores flushedContext into live1.pendingContext.
      live1.pendingContext.push({ id: 'pre-ctx', kind: 'ds-bot-im-channel', text: '[Pre-staged channel note]' })
      const t1 = { id: 't1', role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'result-1' }] }
      const ctx1 = { id: 'ctx1', role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: '[Current time: 12:00]' }] }
      const msg = { id: 'm2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'post-switch followup msg' }] }
      const chunks2 = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [m1, t1, ctx1, msg],
      }))
      assert.equal(chunks2.at(-1)?.reason?.kind, 'tool-calls')
      assert.equal(live1.state, 'suspended')
      assert.equal(live1.dead, false)
      assert.equal(live1.queue.length, 0, 'Stream 2 must clean its own un-dispatched queued entry on suspension')
      assert.equal(
        live1.pendingContext.some(entry => entry.id === 'ctx1') && live1.pendingContext.some(entry => entry.id === 'pre-ctx'),
        true,
        'Stream 2 must restore flushedContext into live.pendingContext when removing un-dispatched queued entry',
      )

      // Stream 3 carries tool(call_2) + msg (still targeting M2).
      const a2 = { id: 'a2', role: 'assistant', content: [{ type: 'tool-call', id: 'call_2', name: 'ask_user', arguments: '{}' }] }
      const t2 = { id: 't2', role: 'tool', toolCallId: 'call_2', content: [{ type: 'text', text: 'result-2' }] }
      const chunks3 = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [m1, t1, ctx1, msg, a2, t2],
      }))

      const text3 = chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      if (m1Outcome === 'done') {
        assert.equal(text3, 'm1-after-call2|m2-delivered:claude-opus-4-6')
        assert.equal(pool.isCoolingDown('local-claude-code', { model: 'claude-haiku-4-5' }), false)
      } else {
        assert.equal(text3, 'm2-delivered:claude-opus-4-6', 'M1 quota error must NOT suppress model-switch retry onto M2')
        assert.equal(pool.isCoolingDown('local-claude-code', { model: 'claude-haiku-4-5' }), true, 'M1 quota must be cooled down')
        assert.equal(pool.isCoolingDown('local-claude-code', { model: 'claude-opus-4-6' }), false, 'M2 must NOT inherit M1 cooldown')
      }
      assert.equal(steered, 0, 'post-switch msg must never steer onto old M1 CLI')
      assert.equal(live1.dead, true, 'old M1 live must be recycled')
      assert.equal(adapter.live.get(sid)?.model, 'claude-opus-4-6')
      assert.equal(
        promptsByModel.some(p => p.model === 'claude-haiku-4-5' && /post-switch followup msg/.test(p.text)),
        false,
        'M1 must NEVER receive post-switch msg',
      )
      assert.ok(
        promptsByModel.some(p => p.model === 'claude-opus-4-6'
          && /post-switch followup msg/.test(p.text)
          && (m1Outcome !== 'done' || (/Current time: 12:00/.test(p.text) && /Pre-staged channel note/.test(p.text)))),
        'M2 must receive post-switch msg (and restored pendingContext on delta resume)',
      )
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) If Bot switches M1 -> M2 (Stream 2 suspends on call_2) and then switches BACK to M1
  //     before Stream 3 hits LOCAL_AGENT_QUOTA on M1, removing Stream 2's entry ensures
  //     SWITCH_HANDED_OFF is NOT falsely set and quota failover to @backup succeeds!
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-double-suspend-failover-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const failovers = []
    let m1Session
    const sid = 'double-suspend-failover-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'backup', name: 'Backup', baseRoute: 'local-claude-code' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (route === 'local-claude-code' && model === 'claude-haiku-4-5') {
            m1Session = session
            session.push({ type: 'call', name: 'ask_user', args: { step: 1 }, dshCallId: 'f_call_1' })
            return
          }
          session.push({ type: 'text', text: `failover-ok:${route}:${model}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steer = async () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code', 'local-claude-code@backup'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: (info) => { failovers.push(info) },
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'fm1', role: 'user', content: [{ type: 'text', text: 'start on M1' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('f_call_1', {
        name: 'ask_user',
        resolve: () => {
          live1.pending.set('f_call_2', {
            name: 'ask_user',
            resolve: () => {
              m1Session.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
            },
          })
          m1Session.push({ type: 'call', name: 'ask_user', args: { step: 2 }, dshCallId: 'f_call_2' })
        },
      })
      await s1Promise

      // Stream 2 targets M2 briefly, suspends on f_call_2, and MUST clean up its queued entry.
      const t1 = { id: 'ft1', role: 'tool', toolCallId: 'f_call_1', content: [{ type: 'text', text: 'r1' }] }
      const msg = { id: 'fm2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'extra note' }] }
      const chunks2 = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [m1, t1, msg],
      }))
      assert.equal(chunks2.at(-1)?.reason?.kind, 'tool-calls')
      assert.equal(live1.queue.length, 0)

      // Bot switches back to M1 before Stream 3 resolves f_call_2; M1 hits quota and must fail over to @backup!
      const a2 = { id: 'fa2', role: 'assistant', content: [{ type: 'tool-call', id: 'f_call_2', name: 'ask_user', arguments: '{}' }] }
      const t2 = { id: 'ft2', role: 'tool', toolCallId: 'f_call_2', content: [{ type: 'text', text: 'r2' }] }
      const chunks3 = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1, t1, msg, a2, t2],
      }))
      assert.equal(
        chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
        'failover-ok:local-claude-code@backup:claude-haiku-4-5',
        'quota failover to @backup must NOT be suppressed by a zombie handoff entry',
      )
      assert.equal(failovers.length, 1)
      assert.equal(failovers[0].toRoute, 'local-claude-code@backup')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (c) A post-switch stream arriving while a bridged call is STILL pending (pending.size > 0)
  //     must still receive a real handoff entry, park without stealing drainOwner, and run on M2
  //     once the suspended M1 turn resolves and finishes.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-suspended-pending-handoff-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let m1Session
    const sid = 'suspended-pending-handoff-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (model === 'claude-haiku-4-5') {
            m1Session = session
            session.push({ type: 'call', name: 'approve_agent_action', args: { action: 'run' }, dshCallId: 'appr_1' })
            return
          }
          session.push({ type: 'text', text: `parked-then-ran-${model}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steer = async () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'p1', role: 'user', content: [{ type: 'text', text: 'start approval' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('appr_1', {
        name: 'approve_agent_action',
        resolve: () => {
          m1Session.push({ type: 'text', text: 'm1-approved-done' })
          m1Session.push({ type: 'done' })
        },
      })
      const chunks1 = await s1Promise
      assert.equal(chunks1.at(-1)?.reason?.kind, 'tool-calls')
      assert.equal(live1.state, 'suspended')
      assert.equal(live1.pending.size, 1)

      // Stream 2 arrives for M2 WITHOUT resolving appr_1 -> must park as a handoff, not steal drainOwner!
      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [
          m1,
          { id: 'p2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'later on M2' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream 2 parked while appr_1 pending')
      await sleep(15)
      assert.ok(live1.queue[0].handoff !== undefined, 'parked post-switch stream while pending.size > 0 must have a handoff')
      assert.equal(live1.drainOwner, undefined, 'parked stream must not steal drainOwner while call is pending')
      assert.equal(live1.waiters.length, 0, 'parked stream must not enter live1.waiters while call is pending')

      // Stream 3 delivers appr_1 result on M1 -> M1 finishes -> Stream 2 wakes and runs on M2!
      const chunks3 = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [
          m1,
          { id: 'pt1', role: 'tool', toolCallId: 'appr_1', content: [{ type: 'text', text: '{"decision":"allow"}' }] },
        ],
      }))
      const chunks2 = await Promise.race([
        s2Promise,
        sleep(2_000).then(() => { throw new Error('Stream 2 hung after appr_1 resolved') }),
      ])
      assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'm1-approved-done')
      assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'parked-then-ran-claude-opus-4-6')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('same-model cross-account route switch while busy pins pinnedBusyLive without killing active turn or spawning stale-route CLI', async () => {
  // (a) Active turn on local-claude-code ('claude-sonnet-4-6') whose route enters cooldown
  //     (e.g. from another session) while Bot switches account route to local-claude-code@work
  //     keeping the SAME model 'claude-sonnet-4-6': Stream 2 must NOT kill live1 mid-turn;
  //     Stream 1 finishes intact and Stream 2 recycles onto local-claude-code@work cleanly.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-same-model-xacct-busy-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const sessionsByRoute = new Map()
    const primaryStarted = Promise.withResolvers()
    const sid = 'same-model-xacct-busy-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-claude-code' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          sessionsByRoute.set(route, session)
          if (route === 'local-claude-code') {
            session.push({ type: 'text', text: 'primary-part1-' })
            primaryStarted.resolve()
            return
          }
          session.push({ type: 'text', text: `switched:${route}:${model}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steer = async () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code', 'local-claude-code@work'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [{ id: 'x1', role: 'user', content: [{ type: 'text', text: 'turn 1 on primary' }] }],
      }))
      await primaryStarted.promise
      const live1 = adapter.live.get(sid)
      assert.equal(live1?.route, 'local-claude-code')
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining primary')

      // Mark primary cooling down (e.g. from another session) before Stream 2 switches to @work on SAME model.
      pool.markExhausted('local-claude-code', { model: 'claude-sonnet-4-6', error: { message: 'Resets in 20m' } })

      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code@work',
        model: 'claude-sonnet-4-6',
        messages: [
          { id: 'x1', role: 'user', content: [{ type: 'text', text: 'turn 1 on primary' }] },
          { id: 'x2', role: 'user', content: [{ type: 'text', text: 'turn 2 on work' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream 2 queued on busy live1')
      await sleep(20)
      assert.equal(live1.dead, false, 'same-model cross-account switch must NOT kill running live1')
      assert.equal(live1.state, 'running')

      sessionsByRoute.get('local-claude-code').push({ type: 'text', text: 'primary-part2' })
      sessionsByRoute.get('local-claude-code').push({ type: 'done' })

      const [chunks1, chunks2] = await Promise.all([s1Promise, s2Promise])
      assert.equal(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'primary-part1-primary-part2')
      assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'switched:local-claude-code@work:claude-sonnet-4-6')
      assert.equal(adapter.live.get(sid)?.route, 'local-claude-code@work')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) Healthy primary live1 closes right before Stream 2 enters liveFor() on a same-model
  //     switch to @work: pinnedBusyLive recycle must prevent spawning a fresh CLI on old primary!
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-same-model-xacct-toctou-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const opens = []
    let primarySession
    const primaryStarted = Promise.withResolvers()
    const stream2InBarrier = Promise.withResolvers()
    const releaseStream2Barrier = Promise.withResolvers()
    let secretPrepCalls = 0
    const sid = 'same-model-xacct-toctou-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-claude-code' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      prepareSecretEnvForSession: async () => {
        secretPrepCalls += 1
        if (secretPrepCalls === 2) {
          stream2InBarrier.resolve()
          await releaseStream2Barrier.promise
        }
      },
      secretEnvForSession: () => ({}),
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (route === 'local-claude-code') {
            primarySession = session
            session.push({ type: 'text', text: 'primary-done' })
            primaryStarted.resolve()
            return
          }
          session.push({ type: 'text', text: `work-direct:${route}:${model}` })
          session.push({ type: 'done' })
        })
        const origOpen = eng.open.bind(eng)
        eng.open = async (sessionId, opts) => {
          opens.push({ route, model: opts.model })
          return origOpen(sessionId, opts)
        }
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code', 'local-claude-code@work'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [{ id: 'y1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] }],
      }))
      await primaryStarted.promise
      const live1 = adapter.live.get(sid)
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining')

      // Stream 2 pins live1 (same model, different account @work) and pauses in liveFor().
      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code@work',
        model: 'claude-sonnet-4-6',
        messages: [
          { id: 'y1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
          { id: 'y2', role: 'user', content: [{ type: 'text', text: 'turn 2 on work' }] },
        ],
      }))
      await stream2InBarrier.promise

      // Finish and close primary live1 while Stream 2 is suspended inside liveFor().
      primarySession.push({ type: 'done' })
      await s1Promise
      await adapter.closeLive(live1, { idle: true })
      const opensBeforeStream2Resume = opens.length

      releaseStream2Barrier.resolve()
      const chunks2 = await s2Promise
      assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'work-direct:local-claude-code@work:claude-sonnet-4-6')
      assert.deepEqual(
        opens.slice(opensBeforeStream2Resume),
        [{ route: 'local-claude-code@work', model: 'claude-sonnet-4-6' }],
        'Stream 2 must NOT open a stale CLI on old primary route after live1 closed',
      )
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('handoff wakeup waits for onQuotaHealthy and releaseClaim so shouldRecycleHandoffLive enforces live.activeStreams === 0', async () => {
  // (a) Normal handoff on done: Stream 1 must run onQuotaHealthy and releaseClaim()
  //     (bringing live1.activeStreams to 0) BEFORE Stream 2 wakes and calls closeLive(live1).
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-handoff-active-streams-order-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const timeline = []
    let turn1Session
    const turn1Started = Promise.withResolvers()
    const sid = 'handoff-active-streams-order-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (model === 'gemini-4-neon') {
            turn1Session = session
            session.push({ type: 'text', text: 't1-out' })
            turn1Started.resolve()
            return
          }
          session.push({ type: 'text', text: `t2-out-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => {
        timeline.push({ event: 'onQuotaHealthy', route, model })
        return pool.markHealthy(route, { model, generation })
      },
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'o1', role: 'user', content: [{ type: 'text', text: 't1' }] }],
      }))
      await turn1Started.promise
      const live1 = adapter.live.get(sid)
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining')

      const origCloseLive = adapter.closeLive.bind(adapter)
      adapter.closeLive = async (target, opts) => {
        if (target === live1) {
          timeline.push({ event: 'closeLive', activeStreams: target.activeStreams, state: target.state })
        }
        return origCloseLive(target, opts)
      }

      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'o1', role: 'user', content: [{ type: 'text', text: 't1' }] },
          { id: 'o2', role: 'user', content: [{ type: 'text', text: 't2' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream 2 queued')

      turn1Session.push({ type: 'done' })
      const [chunks1, chunks2] = await Promise.all([s1Promise, s2Promise])
      assert.equal(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 't1-out')
      assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 't2-out-claude-opus-4-6-thinking')

      const healthyIdx = timeline.findIndex(e => e.event === 'onQuotaHealthy' && e.model === 'gemini-4-neon')
      const closeIdx = timeline.findIndex(e => e.event === 'closeLive')
      assert.ok(healthyIdx !== -1, 'Stream 1 must report onQuotaHealthy')
      assert.ok(closeIdx !== -1, 'Stream 2 must recycle live1 via closeLive')
      assert.ok(healthyIdx < closeIdx, `onQuotaHealthy (${healthyIdx}) must run BEFORE closeLive (${closeIdx})`)
      assert.equal(timeline[closeIdx].activeStreams, 0, 'closeLive(live1) must observe live1.activeStreams === 0')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) If a sibling stream still holds live1.activeStreams > 0 when Stream 2 wakes from handoff,
  //     shouldRecycleHandoffLive must NOT call closeLive(live1) while activeStreams > 0.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-handoff-active-streams-guard-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const closeObservations = []
    let turn1Session
    const turn1Started = Promise.withResolvers()
    const sid = 'handoff-active-streams-guard-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (model === 'gemini-4-neon') {
            turn1Session = session
            session.push({ type: 'text', text: 'guard-t1' })
            turn1Started.resolve()
            return
          }
          session.push({ type: 'text', text: `guard-t2-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [{ id: 'g1', role: 'user', content: [{ type: 'text', text: 't1' }] }],
      }))
      await turn1Started.promise
      const live1 = adapter.live.get(sid)
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining')

      const origCloseLive = adapter.closeLive.bind(adapter)
      adapter.closeLive = async (target, opts) => {
        if (target === live1) closeObservations.push(target.activeStreams)
        return origCloseLive(target, opts)
      }

      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [
          { id: 'g1', role: 'user', content: [{ type: 'text', text: 't1' }] },
          { id: 'g2', role: 'user', content: [{ type: 'text', text: 't2' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream 2 queued')

      // Simulate an extra active stream claim still holding live1 when Stream 1 finishes;
      // release that extra claim once Stream 2 re-enters liveFor() without tearing down live1 first.
      live1.activeStreams += 1
      let extraClaimReleased = false
      const origLiveFor = adapter.liveFor.bind(adapter)
      adapter.liveFor = async (opts, preset, extra) => {
        if (!extraClaimReleased && opts.model === 'claude-opus-4-6-thinking' && live1.state === 'idle') {
          extraClaimReleased = true
          assert.equal(live1.dead, false, 'shouldRecycleHandoffLive must NOT close live1 while activeStreams > 0')
          assert.deepEqual(closeObservations, [], 'closeLive(live1) must not have been called while activeStreams > 0')
          live1.activeStreams -= 1
        }
        return origLiveFor(opts, preset, extra)
      }

      turn1Session.push({ type: 'done' })
      const [chunks1, chunks2] = await Promise.all([s1Promise, s2Promise])
      assert.equal(extraClaimReleased, true)
      assert.equal(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'guard-t1')
      assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'guard-t2-claude-opus-4-6-thinking')
      assert.ok(closeObservations.every(count => count === 0), `every closeLive(live1) must happen with activeStreams === 0 (saw ${JSON.stringify(closeObservations)})`)
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('needsRouteSwitch returns false when resolveQuotaRoute returns undefined or null', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-needs-route-switch-nullish-'))
  const records = new Map()
  let resolverResult = undefined
  const opens = []

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-claude-code' }],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/claude',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        const model = eng.opens.at(-1)?.opts?.model
        session.push({ type: 'text', text: `ok:${route}:${model}` })
        session.push({ type: 'done' })
      })
      const origOpen = eng.open.bind(eng)
      eng.open = async (sessionId, opts) => {
        opens.push({ route, model: opts.model })
        return origOpen(sessionId, opts)
      }
      return eng
    },
    resolveQuotaRoute: () => resolverResult,
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const fakeLive = { sessionId: 'nrs-1', route: 'local-claude-code', model: 'claude-sonnet-4-6' }

    resolverResult = undefined
    assert.equal(adapter.needsRouteSwitch(fakeLive, 'claude-sonnet-4-6', 'local-claude-code@work'), false)

    resolverResult = null
    assert.equal(adapter.needsRouteSwitch(fakeLive, 'claude-sonnet-4-6', 'local-claude-code@work'), false)

    resolverResult = { route: null, allExhausted: false }
    assert.equal(adapter.needsRouteSwitch(fakeLive, 'claude-sonnet-4-6', 'local-claude-code@work'), false)

    resolverResult = { route: 'local-claude-code', allExhausted: false }
    assert.equal(adapter.needsRouteSwitch(fakeLive, 'claude-sonnet-4-6', 'local-claude-code@work'), false)

    resolverResult = { route: 'local-claude-code@work', allExhausted: false }
    assert.equal(adapter.needsRouteSwitch(fakeLive, 'claude-sonnet-4-6', 'local-claude-code@work'), true)

    resolverResult = { route: null, allExhausted: true }
    assert.equal(adapter.needsRouteSwitch(fakeLive, 'claude-sonnet-4-6', 'local-claude-code@work'), true)

    // Model difference still returns true even when resolver returns undefined.
    resolverResult = undefined
    assert.equal(adapter.needsRouteSwitch(fakeLive, 'claude-opus-4-6', 'local-claude-code'), true)

    // End-to-end check: a custom resolver returning undefined does not spin recycle hops.
    resolverResult = undefined
    const chunks = await collectStream(adapter.stream({
      sessionId: 'nrs-e2e',
      provider: 'local-claude-code',
      model: 'claude-sonnet-4-6',
      messages: [{ id: 'n1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    }))
    assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ok:local-claude-code:claude-sonnet-4-6')
    assert.equal(opens.length, 1)
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('aborting or cancelling a stream parked in waitingForOtherDrain cancels its handoff entry, preserves context, and wakes queued followups', async () => {
  // (a) Abort Stream 2 while parked in Promise.race behind running Turn 1 with Stream 3 queued behind it.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p1-1-abort-race-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let turn1Session
    const turn1Started = Promise.withResolvers()
    const promptsByModel = []
    const sid = 'p1-1-abort-race-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
          promptsByModel.push({ model, text })
          if (model === 'gemini-4-neon') {
            turn1Session = session
            session.push({ type: 'text', text: 't1-m1' })
            turn1Started.resolve()
            return
          }
          session.push({ type: 'text', text: `ran-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'a1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [m1],
      }))
      await turn1Started.promise
      const live1 = adapter.live.get(sid)
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining')

      // Stream 2 queues behind Turn 1 with an AbortController.
      const ac2 = new AbortController()
      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        signal: ac2.signal,
        messages: [m1, { id: 'a2', role: 'user', content: [{ type: 'text', text: 'turn 2 aborted' }] }],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream 2 queued')
      const entry2 = live1.queue[0]
      entry2.flushedContext = [{ text: 'staged-note-from-s2' }]

      // Stream 3 queues behind Stream 2.
      const s3Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-sonnet-4-6',
        messages: [m1, { id: 'a3', role: 'user', content: [{ type: 'text', text: 'turn 3 survives' }] }],
      }))
      await waitUntil(() => live1.queue.length === 2, 'Stream 3 queued behind Stream 2')
      const entry3 = live1.queue[1]

      // Abort Stream 2 while Turn 1 is still running.
      ac2.abort(new DOMException('aborted by user', 'AbortError'))
      await assert.rejects(() => s2Promise, err => err?.name === 'AbortError')
      assert.equal(entry2.cancelled, true, 'aborted waitingForOtherDrain entry must be marked cancelled')
      assert.equal(live1.queue.includes(entry2), false, 'aborted entry2 must be removed from live1.queue')
      assert.deepEqual(live1.queue, [entry3], 'entry3 must remain queued in live1.queue')
      assert.equal(
        live1.pendingContext.filter(c => c.text === 'staged-note-from-s2').length,
        1,
        'flushedContext from aborted entry2 must be stashed exactly once',
      )

      // Turn 1 finishes -> Stream 3 must wake up and complete on M3 without deadlocking.
      turn1Session.push({ type: 'done' })
      const [chunks1, chunks3] = await Promise.race([
        Promise.all([s1Promise, s3Promise]),
        sleep(2_000).then(() => { throw new Error('Stream 3 deadlocked after Stream 2 aborted in waitingForOtherDrain') }),
      ])
      assert.equal(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 't1-m1')
      assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ran-claude-sonnet-4-6')
      assert.equal(promptsByModel.some(p => p.model === 'claude-opus-4-6-thinking'), false)
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) External generator cancellation (gen.return()) on Stream 2 parked in waitingForOtherDrain
  //     must still forward followups to Stream 3 when Turn 1 finishes.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p1-1-gen-return-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let turn1Session
    const turn1Started = Promise.withResolvers()
    const sid = 'p1-1-gen-return-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (model === 'gemini-4-neon') {
            turn1Session = session
            session.push({ type: 'text', text: 'gr-t1' })
            turn1Started.resolve()
            return
          }
          session.push({ type: 'text', text: `gr-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'gr1', role: 'user', content: [{ type: 'text', text: 't1' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [m1],
      }))
      await turn1Started.promise
      const live1 = adapter.live.get(sid)
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining')

      const gen2 = adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [m1, { id: 'gr2', role: 'user', content: [{ type: 'text', text: 't2' }] }],
      })
      const gen2Next = gen2.next()
      await waitUntil(() => live1.queue.length === 1, 'Stream 2 queued')

      const s3Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-sonnet-4-6',
        messages: [m1, { id: 'gr3', role: 'user', content: [{ type: 'text', text: 't3' }] }],
      }))
      await waitUntil(() => live1.queue.length === 2, 'Stream 3 queued')

      // Request early generator return on Stream 2 while parked in await entry.handoff.promise.
      const gen2Return = gen2.return()
      turn1Session.push({ type: 'done' })
      const [chunks1, chunks3] = await Promise.race([
        Promise.all([s1Promise, s3Promise]),
        sleep(2_000).then(() => { throw new Error('Stream 3 deadlocked after Stream 2 gen.return()') }),
      ])
      await Promise.allSettled([gen2Next, gen2Return])
      assert.equal(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'gr-t1')
      assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'gr-claude-sonnet-4-6')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('overlapping drain finish during sendInput microtask cancels abandoned handoff entry so queued followups never deadlock', async () => {
  // (a) Stream 2 resumes after await sendInput() once Stream 1's drain() case 'done' already
  //     extracted [entry2, entry3] into Stream 1's pendingFollowups and paused at yield finish.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p1-2-sendinput-race-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let turn1Session
    let promptCount = 0
    const turn1Started = Promise.withResolvers()
    const stream2SendInputQueued = Promise.withResolvers()
    const releaseStream2SendInput = Promise.withResolvers()
    const sid = 'p1-2-sendinput-race-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => fakeEngine(route, async (session, blocks) => {
        promptCount += 1
        const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('') : String(blocks ?? '')
        if (promptCount === 1) {
          turn1Session = session
          session.push({ type: 'text', text: 't1-out' })
          turn1Started.resolve()
          return
        }
        session.push({ type: 'text', text: `reply:${text}` })
        session.push({ type: 'done' })
      }),
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'r1', role: 'user', content: [{ type: 'text', text: 'first' }] }
      const gen1 = adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [m1],
      })
      // Drive gen1 until Turn 1 yields its text chunk and blocks waiting on done.
      const s1Chunks = []
      const firstTextP = (async () => {
        while (true) {
          const step = await gen1.next()
          if (step.done) break
          s1Chunks.push(step.value)
          if (step.value.type === 'text-delta') break
        }
      })()
      await turn1Started.promise
      await firstTextP
      const live1 = adapter.live.get(sid)
      // Advance gen1 past `yield text-delta` so drain() awaits live1.next() while Turn 1 runs.
      const pendingStepAfterText = gen1.next()
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining')

      // Intercept Stream 2's first sendInput so we can pause its resolved microtask
      // right after entry2 is synchronously pushed onto live1.queue.
      const origSendInput = adapter.sendInput.bind(adapter)
      let intercepted = false
      let capturedEntry2
      adapter.sendInput = (targetLive, input, signal, effort, settled, flushedCtx, opts) => {
        const resPromise = origSendInput(targetLive, input, signal, effort, settled, flushedCtx, {
          ...opts,
          onQueued: (entry) => {
            if (!intercepted && opts?.queueForHandoff === true) capturedEntry2 = entry
            opts?.onQueued?.(entry)
          },
        })
        if (!intercepted && opts?.queueForHandoff === true) {
          intercepted = true
          stream2SendInputQueued.resolve()
          return releaseStream2SendInput.promise.then(() => resPromise)
        }
        return resPromise
      }

      // Stream 2 arrives on the SAME route/model (needsSwitchNow() === false) while Stream 1 owns drain.
      const m2 = { id: 'r2', role: 'user', content: [{ type: 'text', text: 'second' }] }
      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [m1, m2],
      }))
      await stream2SendInputQueued.promise
      assert.ok(capturedEntry2?.handoff !== undefined, 'Stream 2 pushed handoff entry2')

      // Stream 3 queues entry3 behind entry2 while Stream 2 is paused in await sendInput().
      const m3 = { id: 'r3', role: 'user', content: [{ type: 'text', text: 'third' }] }
      const s3Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [m1, m2, m3],
      }))
      await waitUntil(() => live1.queue.length === 2, 'Stream 3 queued behind Stream 2')

      // Now finish Turn 1 and step gen1 until it yields { type: 'finish' } (BEFORE gen1's finally runs!).
      // drain() case 'done' extracts [entry2, entry3] into gen1's pendingFollowups, clears drainOwner,
      // sets live1.state = 'idle', while entry2.handoffSettled is STILL undefined!
      turn1Session.push({ type: 'done' })
      let yieldedFinish = false
      let nextStep = await pendingStepAfterText
      while (!nextStep.done) {
        s1Chunks.push(nextStep.value)
        if (nextStep.value.type === 'finish') {
          yieldedFinish = true
          break
        }
        nextStep = await gen1.next()
      }
      assert.equal(yieldedFinish, true)
      assert.equal(live1.state, 'idle')
      assert.equal(live1.drainOwner, undefined)
      assert.equal(live1.queue.length, 0)
      assert.equal(capturedEntry2.handoffSettled, undefined)

      // Resume Stream 2's sendInput microtask -> enters recovery block (waitingForOtherDrain === false),
      // must set entry2.cancelled = true, and re-enter stream() cleanly!
      releaseStream2SendInput.resolve()
      await waitUntil(() => capturedEntry2.cancelled === true, 'Stream 2 cancelled abandoned entry2')

      // Now let gen1 run its finally (releaseOrRequeueFollowups on [entry2, entry3]).
      const finalStep = await gen1.next()
      assert.equal(finalStep.done, true)

      const [chunks2, chunks3] = await Promise.race([
        Promise.all([s2Promise, s3Promise]),
        sleep(2_000).then(() => { throw new Error('Stream 3 deadlocked after overlapping drain finish during sendInput') }),
      ])
      assert.match(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /second/)
      assert.match(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /third/)
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) Stream 2 aborts during sendInput before entering waitingForOtherDrain while Stream 1
  //     already extracted [entry2, entry3] -> Stream 2's finally marks entry2.cancelled = true
  //     so Stream 1's finally wakes Stream 3 instead of deadlocking.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p1-2-finally-abandon-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let turn1Session
    const turn1Started = Promise.withResolvers()
    const s2Queued = Promise.withResolvers()
    const releaseS2 = Promise.withResolvers()
    const sid = 'p1-2-finally-abandon-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (model === 'gemini-4-neon') {
            turn1Session = session
            session.push({ type: 'text', text: 'fa-t1' })
            turn1Started.resolve()
            return
          }
          session.push({ type: 'text', text: `fa-${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'fa1', role: 'user', content: [{ type: 'text', text: 't1' }] }
      const gen1 = adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [m1],
      })
      const firstStep = (async () => {
        while (true) {
          const step = await gen1.next()
          if (step.done || step.value.type === 'text-delta') break
        }
      })()
      await turn1Started.promise
      await firstStep
      const live1 = adapter.live.get(sid)
      const pendingStep = gen1.next()
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining')

      const origSendInput = adapter.sendInput.bind(adapter)
      let paused = false
      let entry2
      adapter.sendInput = (targetLive, input, signal, effort, settled, flushedCtx, opts) => {
        const p = origSendInput(targetLive, input, signal, effort, settled, flushedCtx, {
          ...opts,
          onQueued: (e) => {
            if (!paused && opts?.queueForHandoff === true) entry2 = e
            opts?.onQueued?.(e)
          },
        })
        if (!paused && opts?.queueForHandoff === true) {
          paused = true
          s2Queued.resolve()
          return releaseS2.promise.then(() => { throw new Error('injected sendInput failure') })
        }
        return p
      }

      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [m1, { id: 'fa2', role: 'user', content: [{ type: 'text', text: 't2' }] }],
      }))
      await s2Queued.promise

      const s3Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-sonnet-4-6',
        messages: [m1, { id: 'fa3', role: 'user', content: [{ type: 'text', text: 't3' }] }],
      }))
      await waitUntil(() => live1.queue.length === 2, 'Stream 3 queued')

      // Pause gen1 at yield finish after extracting [entry2, entry3].
      turn1Session.push({ type: 'done' })
      let step = await pendingStep
      while (!step.done && step.value.type !== 'finish') {
        step = await gen1.next()
      }

      // Reject Stream 2's sendInput -> Stream 2 hits finally with waitingForOtherDrain === false.
      releaseS2.resolve()
      await assert.rejects(() => s2Promise, /injected sendInput failure/)
      assert.equal(entry2.cancelled, true, 'finally must cancel abandoned handoff entry even when already extracted')

      // Complete gen1 -> must skip cancelled entry2 and wake Stream 3!
      await gen1.next()
      const chunks3 = await Promise.race([
        s3Promise,
        sleep(2_000).then(() => { throw new Error('Stream 3 deadlocked after Stream 2 finally abandonment') }),
      ])
      assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'fa-claude-sonnet-4-6')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('settledText branches respect queueForHandoff and never dispatch startTurn or mutate live.continuation on a stale live', async () => {
  // (a) waitingOnConcurrentIdleOpen + settledText from orphanedPending: must NOT startTurn on M1,
  //     must preserve orphanedPending, and must deliver the settled result after recycling onto M2.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p1-3-idle-open-settled-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const startTurnCalls = []
    const sid = 'p1-3-idle-open-settled-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
          session.push({ type: 'text', text: `${model}:${text}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => false
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'io1', role: 'user', content: [{ type: 'text', text: 'seed m1' }] }
      await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1],
      }))
      const live1 = adapter.live.get(sid)
      assert.equal(live1.state, 'idle')
      live1.orphanedPending = new Map([['orph_1', { name: 'ask_user' }]])

      const origStartTurn = adapter.startTurn.bind(adapter)
      adapter.startTurn = (targetLive, blocks, signal, effort, opts) => {
        startTurnCalls.push({ live: targetLive, model: targetLive.model, blocks })
        return origStartTurn(targetLive, blocks, signal, effort, opts)
      }

      // Hold a concurrent stream claim on idle live1 (simulating concurrent idle open).
      const stream1InOpen = Promise.withResolvers()
      const releaseStream1Open = Promise.withResolvers()
      const origOpenLive = adapter.openLiveSession.bind(adapter)
      let heldOnce = false
      adapter.openLiveSession = async (targetLive, s, opts, extra) => {
        if (!heldOnce && opts.model === 'claude-haiku-4-5') {
          heldOnce = true
          stream1InOpen.resolve()
          await releaseStream1Open.promise
        }
        return origOpenLive(targetLive, s, opts, extra)
      }

      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1, { id: 'io2', role: 'user', content: [{ type: 'text', text: 'm1 concurrent' }] }],
      }))
      await stream1InOpen.promise

      // Stream 2 targets M2 carrying an orphaned tool result while live1 is idle with activeStreams > 1.
      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [
          m1,
          { id: 'io_t1', role: 'tool', toolCallId: 'orph_1', content: [{ type: 'text', text: 'user-approved-choice' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream 2 queued as handoff on idle live1')
      await sleep(15)
      assert.equal(startTurnCalls.some(c => c.live === live1), false, 'Stream 2 must NOT call startTurn on stale M1 live')
      assert.equal(live1.continuation, undefined, 'Stream 2 must NOT mutate live1.continuation')
      assert.equal(live1.orphanedPending?.has('orph_1'), true, 'orphanedPending must not be prematurely deleted before dispatch')

      releaseStream1Open.resolve()
      const [chunks1, chunks2] = await Promise.race([
        Promise.all([s1Promise, s2Promise]),
        sleep(2_000).then(() => { throw new Error('waitingOnConcurrentIdleOpen settledText hung') }),
      ])
      assert.match(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /claude-haiku-4-5/)
      const text2 = chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      assert.match(text2, /^claude-opus-4-6:/)
      assert.match(text2, /user-approved-choice/, 'settled tool result must be delivered on M2 after recycle')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) waitingOnSuspendedPendingSwitch + settledText for BOTH canSteer: true and canSteer: false.
  for (const canSteer of [true, false]) {
    const home = mkdtempSync(join(tmpdir(), `dsb-p1-3-susp-settled-${canSteer}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const startTurnCalls = []
    let m1Session
    let m1PromptCount = 0
    const sid = `p1-3-susp-settled-${canSteer}-sess`

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
          if (model === 'claude-haiku-4-5') {
            m1Session = session
            m1PromptCount += 1
            if (m1PromptCount === 1) {
              session.push({ type: 'call', name: 'approve_agent_action', args: { step: 1 }, dshCallId: 'sp_appr_1' })
            } else {
              session.push({ type: 'text', text: 'm1-finished-after-appr' })
              session.push({ type: 'done' })
            }
            return
          }
          session.push({ type: 'text', text: `${model}:${text}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => canSteer
        eng.steer = async () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'sp1', role: 'user', content: [{ type: 'text', text: 'start suspended' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('sp_appr_1', {
        name: 'approve_agent_action',
        resolve: () => {
          m1Session.push({ type: 'text', text: 'm1-finished-after-appr' })
          m1Session.push({ type: 'done' })
        },
      })
      await s1Promise
      assert.equal(live1.state, 'suspended')
      assert.equal(live1.pending.size, 1)
      live1.orphanedPending = new Map([['sp_orph_0', { name: 'ask_user' }]])

      const origStartTurn = adapter.startTurn.bind(adapter)
      adapter.startTurn = (targetLive, blocks, signal, effort, opts) => {
        startTurnCalls.push({ live: targetLive, model: targetLive.model, blocks })
        return origStartTurn(targetLive, blocks, signal, effort, opts)
      }

      // Stream 2 arrives for M2 carrying an orphaned tool result + user message while sp_appr_1 is STILL pending.
      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [
          m1,
          { id: 'sp_ot0', role: 'tool', toolCallId: 'sp_orph_0', content: [{ type: 'text', text: 'orph-answer' }] },
          { id: 'sp_u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'm2-followup' }] },
        ],
      }))
      await waitUntil(() => live1.queue.length === 1, `Stream 2 parked (canSteer=${canSteer})`)
      await sleep(15)
      assert.equal(startTurnCalls.some(c => c.live === live1), false, `must NOT call startTurn on stale live1 (canSteer=${canSteer})`)
      assert.equal(live1.continuation, undefined, `must NOT mutate live1.continuation (canSteer=${canSteer})`)
      assert.equal(live1.state, 'suspended')
      assert.equal(live1.drainOwner, undefined)

      // Stream 3 resolves sp_appr_1 on M1 -> M1 completes -> Stream 2 wakes and runs on M2!
      const chunks3 = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [
          m1,
          { id: 'sp_at1', role: 'tool', toolCallId: 'sp_appr_1', content: [{ type: 'text', text: '{"decision":"allow"}' }] },
        ],
      }))
      const chunks2 = await Promise.race([
        s2Promise,
        sleep(2_000).then(() => { throw new Error(`Stream 2 hung after sp_appr_1 resolved (canSteer=${canSteer})`) }),
      ])
      assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'm1-finished-after-appr')
      const text2 = chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      assert.match(text2, /^claude-opus-4-6:/)
      assert.match(text2, /orph-answer/)
      assert.match(text2, /m2-followup/)
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('warmBusy pin protects same-route same-model suspended turns from sibling cooldown while preserving idle failover and healthy warm reuse', async () => {
  // (a) Single-account pool: sibling cooldown must NOT fail-fast Step 2 of an already suspended turn.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p2-1-single-suspended-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let m1Session
    const sid = 'p2-1-single-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          m1Session = session
          session.push({ type: 'call', name: 'approve_agent_action', args: { cmd: 'ls' }, dshCallId: 'single_appr_1' })
        })
        eng.canSteer = () => true
        eng.steer = async () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 's1', role: 'user', content: [{ type: 'text', text: 'run cmd' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('single_appr_1', {
        name: 'approve_agent_action',
        resolve: () => {
          m1Session.push({ type: 'text', text: 'single-suspended-completed' })
          m1Session.push({ type: 'done' })
        },
      })
      await s1Promise
      assert.equal(live1.state, 'suspended')

      // Sibling session puts the ONLY account/model into cooldown.
      pool.markExhausted('local-claude-code', { model: 'claude-sonnet-4-6', error: { message: 'Resets in 20m' } })

      // Step 2 on the SAME route/model must deliver the approval result and finish without LOCAL_AGENT_QUOTA!
      const chunks2 = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [
          m1,
          { id: 'st1', role: 'tool', toolCallId: 'single_appr_1', content: [{ type: 'text', text: '{"decision":"allow"}' }] },
        ],
      }))
      assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'single-suspended-completed')
      assert.equal(live1.dead, false)
      assert.equal(pool.isCoolingDown('local-claude-code', { model: 'claude-sonnet-4-6' }), true, 'sibling cooldown stays intact')

      // Next cold turn (now idle!) still fails fast with LOCAL_AGENT_QUOTA.
      await assert.rejects(
        () => collectStream(adapter.stream({
          sessionId: sid,
          provider: 'local-claude-code',
          model: 'claude-sonnet-4-6',
          messages: [
            m1,
            { id: 'st1', role: 'tool', toolCallId: 'single_appr_1', content: [{ type: 'text', text: '{"decision":"allow"}' }] },
            { id: 's2', role: 'user', content: [{ type: 'text', text: 'brand new turn' }] },
          ],
        })),
        err => err.code === 'LOCAL_AGENT_QUOTA',
      )
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) Multi-account pool: sibling cooldown must NOT close/kill a suspended same-route/same-model CLI,
  //     and the subsequent idle turn proactively fails over to @work.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p2-1-multi-suspended-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let primarySession
    const sid = 'p2-1-multi-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-claude-code' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          if (route === 'local-claude-code') {
            primarySession = session
            session.push({ type: 'call', name: 'approve_agent_action', args: { cmd: 'pwd' }, dshCallId: 'multi_appr_1' })
            return
          }
          session.push({ type: 'text', text: `failover-turn:${route}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steer = async () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code', 'local-claude-code@work'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'ms1', role: 'user', content: [{ type: 'text', text: 'start' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && primarySession !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('multi_appr_1', {
        name: 'approve_agent_action',
        resolve: () => {
          primarySession.push({ type: 'text', text: 'multi-suspended-intact' })
          primarySession.push({ type: 'done' })
        },
      })
      await s1Promise
      assert.equal(live1.state, 'suspended')

      // Sibling session puts primary into cooldown while @work is healthy.
      pool.markExhausted('local-claude-code', { model: 'claude-sonnet-4-6', error: { message: 'Resets in 20m' } })

      // Step 2 continues on suspended live1 without killing it.
      const chunks2 = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [
          m1,
          { id: 'mt1', role: 'tool', toolCallId: 'multi_appr_1', content: [{ type: 'text', text: '{"decision":"allow"}' }] },
        ],
      }))
      assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'multi-suspended-intact')
      assert.equal(live1.dead, false, 'suspended live1 must NOT be killed mid-turn')

      // Next idle turn proactively fails over to @work!
      const chunks3 = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [
          m1,
          { id: 'mt1', role: 'tool', toolCallId: 'multi_appr_1', content: [{ type: 'text', text: '{"decision":"allow"}' }] },
          { id: 'ms2', role: 'user', content: [{ type: 'text', text: 'next turn' }] },
        ],
      }))
      assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'failover-turn:local-claude-code@work')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (c) TOCTOU idle-before-liveFor on same-route/same-model:
  //     healthy warm live is REUSED without needless closeLive; cooling-down warm live fails over to @work.
  for (const cooling of [false, true]) {
    const home = mkdtempSync(join(tmpdir(), `dsb-p2-1-toctou-idle-${cooling}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const opens = []
    let primarySession
    let promptSeq = 0
    const primaryStarted = Promise.withResolvers()
    const s2Paused = Promise.withResolvers()
    const releaseS2 = Promise.withResolvers()
    let prepCount = 0
    const sid = `p2-1-toctou-idle-${cooling}-sess`

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-claude-code' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      prepareSecretEnvForSession: async () => {
        prepCount += 1
        if (prepCount === 2) {
          s2Paused.resolve()
          await releaseS2.promise
        }
      },
      secretEnvForSession: () => ({}),
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          promptSeq += 1
          if (route === 'local-claude-code' && promptSeq === 1) {
            primarySession = session
            session.push({ type: 'text', text: 't1-primary' })
            primaryStarted.resolve()
            return
          }
          session.push({ type: 'text', text: `t2:${route}` })
          session.push({ type: 'done' })
        })
        const origOpen = eng.open.bind(eng)
        eng.open = async (id, opts) => {
          opens.push({ route, model: opts.model })
          return origOpen(id, opts)
        }
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code', 'local-claude-code@work'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'ti1', role: 'user', content: [{ type: 'text', text: 't1' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [m1],
      }))
      await primaryStarted.promise
      const live1 = adapter.live.get(sid)
      await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining')

      if (cooling) {
        pool.markExhausted('local-claude-code', { model: 'claude-sonnet-4-6', error: { message: 'Resets in 20m' } })
      }

      // Stream 2 pins live1 while busy and pauses inside liveFor().
      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [m1, { id: 'ti2', role: 'user', content: [{ type: 'text', text: 't2' }] }],
      }))
      await s2Paused.promise

      // Finish Turn 1 while Stream 2 is paused in liveFor() -> live1 becomes idle!
      primarySession.push({ type: 'done' })
      await s1Promise
      assert.equal(live1.state, 'idle')

      releaseS2.resolve()
      const chunks2 = await s2Promise
      if (cooling) {
        assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 't2:local-claude-code@work')
        assert.equal(live1.dead, true, 'cooling-down idle pinned live must be recycled to @work')
      } else {
        assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 't2:local-claude-code')
        assert.equal(live1.dead, false, 'healthy warm same-route/same-model live must be reused without closing')
        assert.equal(opens.length, 1, 'healthy warm live must not be needlessly re-opened')
      }
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('concurrent idle switches, ended suspended non-ACP live, pinned retry failover clearing, and forkFallbackContext on switch-to-default', async () => {
  // (a) Two concurrent switching streams on an idle live both hitting waitingOnConcurrentIdleOpen
  //     must serialize cleanly in FIFO order without mutual deadlock.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-concurrent-idle-switch-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const sid = 'concurrent-idle-switch-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          session.push({ type: 'text', text: `ok:${model}` })
          session.push({ type: 'done' })
        })
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'ci1', role: 'user', content: [{ type: 'text', text: 'seed' }] }
      await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [m1],
      }))
      const live1 = adapter.live.get(sid)
      assert.equal(live1.state, 'idle')

      // Synchronize two concurrent switching streams inside openLiveSession so both see activeStreams === 2 on idle live1.
      const origOpen = adapter.openLiveSession.bind(adapter)
      let arrived = 0
      const bothArrived = Promise.withResolvers()
      adapter.openLiveSession = async (targetLive, s, opts, extra) => {
        if (targetLive === live1) {
          arrived += 1
          if (arrived === 2) bothArrived.resolve()
          await bothArrived.promise
        }
        return origOpen(targetLive, s, opts, extra)
      }

      const pA = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [m1, { id: 'ci2', role: 'user', content: [{ type: 'text', text: 'switch A' }] }],
      }))
      const pB = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-sonnet-4-6',
        messages: [m1, { id: 'ci3', role: 'user', content: [{ type: 'text', text: 'switch B' }] }],
      }))

      const [chunksA, chunksB] = await Promise.race([
        Promise.all([pA, pB]),
        sleep(2_000).then(() => { throw new Error('concurrent idle switching streams mutually deadlocked') }),
      ])
      assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ok:claude-opus-4-6-thinking')
      assert.equal(chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ok:claude-sonnet-4-6')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) Non-ACP suspended live with pending.size > 0 and drainOwner === undefined wakes parked switch
  //     stream (or recycles immediately) when CLI emits terminal done or quota error on its own.
  for (const timing of ['after-park-done', 'after-park-quota', 'before-arrive-done']) {
    const home = mkdtempSync(join(tmpdir(), `dsb-susp-ended-${timing}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let m1Session
    const sid = `susp-ended-${timing}-sess`

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (model === 'claude-haiku-4-5') {
            m1Session = session
            session.push({ type: 'call', name: 'approve_agent_action', args: { act: 'run' }, dshCallId: 'se_appr_1' })
            return
          }
          session.push({ type: 'text', text: `recovered-${model}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steer = async () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'se1', role: 'user', content: [{ type: 'text', text: 'start' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('se_appr_1', { name: 'approve_agent_action', resolve: () => {} })
      await s1Promise
      assert.equal(live1.state, 'suspended')
      assert.equal(live1.drainOwner, undefined)

      if (timing === 'before-arrive-done') {
        m1Session.push({ type: 'done' })
        await waitUntil(() => live1.events.some(e => e.type === 'done'), 'done buffered before Stream 2 arrives')
      }

      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [m1, { id: 'se2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'switch to m2' }] }],
      }))

      if (timing !== 'before-arrive-done') {
        await waitUntil(() => live1.queue.length === 1 && live1.activeStreams === 0, `Stream 2 parked (${timing})`)
        if (timing === 'after-park-done') {
          m1Session.push({ type: 'done' })
        } else {
          m1Session.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
        }
      }

      const chunks2 = await Promise.race([
        s2Promise,
        sleep(2_000).then(() => { throw new Error(`Stream 2 hung on ended suspended live (${timing})`) }),
      ])
      assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'recovered-claude-opus-4-6')
      if (timing === 'after-park-quota') {
        assert.equal(pool.isCoolingDown('local-claude-code', { model: 'claude-haiku-4-5' }), true)
        assert.equal(pool.isCoolingDown('local-claude-code', { model: 'claude-opus-4-6' }), false)
      }
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (c) Downstream retry (secretsStaleRetry) on a pinnedBusyLive cross-account switch must NOT lock
  //     [FAILOVER_ROUTE] to the old pinned account instead of returning to requestedRoute (@work).
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-pinned-retry-route-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let primarySession
    const sid = 'pinned-retry-route-sess'
    const secretVersion = 1

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-claude-code' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      secretEnvForSession: () => ({ TEST_TOKEN: `v${secretVersion}` }),
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          if (route === 'local-claude-code') {
            primarySession = session
            session.push({ type: 'call', name: 'approve_agent_action', args: {}, dshCallId: 'pr_appr_1' })
            return
          }
          session.push({ type: 'text', text: `retried-on:${route}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steer = async () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code', 'local-claude-code@work'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'pr1', role: 'user', content: [{ type: 'text', text: 'start on primary' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && primarySession !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('pr_appr_1', {
        name: 'approve_agent_action',
        resolve: () => {
          primarySession.push({
            type: 'error',
            error: Object.assign(new Error('secret access changed'), { secretsStaleRetry: true }),
          })
        },
      })
      await s1Promise
      assert.equal(live1.state, 'suspended')

      // Stream 2 switches requestedRoute to @work, pins busy live1 (primary), resolves pr_appr_1,
      // and hits secretsStaleRetry -> retry MUST close primary and open requestedRoute (@work)!
      const chunks2 = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code@work',
        model: 'claude-sonnet-4-6',
        messages: [
          m1,
          { id: 'prt1', role: 'tool', toolCallId: 'pr_appr_1', content: [{ type: 'text', text: '{"decision":"allow"}' }] },
        ],
      }))
      assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'retried-on:local-claude-code@work')
      assert.equal(adapter.live.get(sid)?.route, 'local-claude-code@work')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (d) Deferred fork switching back to `default` preserves and applies forkFallbackContext.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-fork-fallback-default-'))
    const records = new Map()
    const seenPrompts = []
    const sid = 'fork-fallback-default-sess'
    records.set(sid, {
      route: 'local-antigravity',
      cliSessionId: 'local-antigravity-cli-parent',
      forkFrom: true,
      forkFallbackContext: 'Inherited parent fork summary context.',
      model: 'claude-opus-4-6-thinking',
      cwd: home,
    })

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => fakeEngine(route, async (session, blocks) => {
        const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
        seenPrompts.push(text)
        session.push({ type: 'text', text: 'fork-default-ok' })
        session.push({ type: 'done' })
      }),
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const chunks = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'default',
        messages: [{ id: 'ff1', role: 'user', content: [{ type: 'text', text: 'run task' }] }],
      }))
      assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'fork-default-ok')
      assert.equal(seenPrompts.length, 1)
      assert.match(seenPrompts[0], /Inherited parent fork summary context\./, 'forkFallbackContext must be applied when switchedBackToDefault drops parent cliSessionId')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('drain case error prioritizes same-stream post-switch self-retry ahead of foreign queued handoffs in strict FIFO order', async () => {
  // Cover both:
  // (a) same-model cross-account switch hitting LOCAL_AGENT_QUOTA on old account, and
  // (b) model switch hitting a non-quota error after partial Turn 1 output.
  for (const mode of ['quota-account-switch', 'non-quota-partial-model-switch']) {
    const home = mkdtempSync(join(tmpdir(), `dsb-p1-1-error-fifo-${mode}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const executionOrder = []
    let oldSession
    const oldTurnResumed = Promise.withResolvers()
    const releaseOldTurnError = Promise.withResolvers()
    const sid = `p1-1-error-fifo-${mode}-sess`
    const targetRoute = mode === 'quota-account-switch' ? 'local-claude-code@work' : 'local-claude-code'
    const targetModel = mode === 'quota-account-switch' ? 'claude-sonnet-4-6' : 'claude-opus-4-6'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-claude-code' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
          if (route === 'local-claude-code' && model === 'claude-sonnet-4-6') {
            oldSession = session
            session.push({ type: 'call', name: 'approve_agent_action', args: { step: 1 }, dshCallId: 'ef_call_1' })
            return
          }
          const tag = /prompt2-second/.test(text) ? 'prompt2' : /prompt1-first/.test(text) ? 'prompt1' : text
          executionOrder.push(`${route}:${model}:${tag}`)
          session.push({ type: 'text', text: `ok:${route}:${model}:${tag}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steer = async () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code', 'local-claude-code@work'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'ef1', role: 'user', content: [{ type: 'text', text: 'start on old' }] }
      const s0Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && oldSession !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('ef_call_1', {
        name: 'approve_agent_action',
        resolve: () => {
          oldTurnResumed.resolve()
          void releaseOldTurnError.promise.then(() => {
            if (mode === 'quota-account-switch') {
              oldSession.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
            } else {
              oldSession.push({ type: 'text', text: 'partial-old-' })
              oldSession.push({ type: 'error', error: new Error('old CLI transient crash') })
            }
          })
        },
      })
      await s0Promise
      assert.equal(live1.state, 'suspended')

      // Stream 1 resolves ef_call_1 AND brings prompt1 targeting the new route/model.
      const t1 = { id: 'eft1', role: 'tool', toolCallId: 'ef_call_1', content: [{ type: 'text', text: '{"decision":"allow"}' }] }
      const p1Msg = { id: 'efp1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'prompt1-first' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: targetRoute,
        model: targetModel,
        messages: [m1, t1, p1Msg],
      }))
      await oldTurnResumed.promise
      await waitUntil(() => live1.queue.length === 1 && live1.drainOwner !== undefined, 'Stream 1 owns drain with entry0 queued')
      assert.equal(live1.queue[0].handoff, undefined, 'Stream 1 own post-switch prompt1 must be head without handoff')

      // Stream 2 arrives behind Stream 1 with prompt2 (foreign handoff entry1).
      const p2Msg = { id: 'efp2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'prompt2-second' }] }
      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: targetRoute,
        model: targetModel,
        messages: [m1, t1, p1Msg, p2Msg],
      }))
      await waitUntil(() => live1.queue.length === 2 && live1.queue[1].handoff !== undefined, 'Stream 2 foreign handoff queued behind entry0')

      // Trigger the old turn's error -> Stream 1 must self-retry prompt1 FIRST and forward prompt2 SECOND!
      releaseOldTurnError.resolve()
      const [chunks1, chunks2] = await Promise.race([
        Promise.all([s1Promise, s2Promise]),
        sleep(2_000).then(() => { throw new Error(`FIFO error handoff hung (${mode})`) }),
      ])
      const text1 = chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      const text2 = chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      assert.match(text1, new RegExp(`ok:${targetRoute}:${targetModel}:prompt1`))
      assert.equal(text2, `ok:${targetRoute}:${targetModel}:prompt2`)
      assert.deepEqual(
        executionOrder,
        [`${targetRoute}:${targetModel}:prompt1`, `${targetRoute}:${targetModel}:prompt2`],
        `prompt1 must execute before prompt2 in strict FIFO order (${mode})`,
      )
      if (mode === 'quota-account-switch') {
        assert.equal(pool.isCoolingDown('local-claude-code', { model: 'claude-sonnet-4-6' }), true, 'old route must stay cooled down')
        assert.equal(pool.isCoolingDown('local-claude-code@work', { model: 'claude-sonnet-4-6' }), false, 'target route must remain healthy')
      }
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('isReplacingAcpTurn does not close suspended ACP live while a concurrent sibling stream holds a claim', async () => {
  // (a) Stream B (tool continuation on M1) is paused inside openLiveSession while Stream A
  //     arrives with a human steer on M2: Stream A must NOT kill live1 with activeStreams === 2;
  //     Stream B finishes without LOCAL_AGENT_EXIT and wakes Stream A onto M2.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p2-1-acp-steer-sibling-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let m1Session
    const sid = 'p2-1-acp-steer-sibling-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
          if (model === 'gemini-4-neon') {
            m1Session = session
            session.push({ type: 'call', name: 'approve_agent_action', args: { act: 'run' }, dshCallId: 'acp_sib_1' })
            return
          }
          session.push({ type: 'text', text: `m2-ok:${model}:${text.includes('human steer') ? 'steered' : 'other'}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.cancel = () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'as1', role: 'user', content: [{ type: 'text', text: 'start acp' }] }
      const s0Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('acp_sib_1', {
        name: 'approve_agent_action',
        resolve: () => {
          m1Session.push({ type: 'text', text: 'sibling-b-m1-done' })
          m1Session.push({ type: 'done' })
        },
      })
      await s0Promise
      assert.equal(live1.state, 'suspended')

      // Pause Stream B inside openLiveSession while holding live1.activeStreams === 1.
      const streamBInOpen = Promise.withResolvers()
      const releaseStreamBOpen = Promise.withResolvers()
      const origOpen = adapter.openLiveSession.bind(adapter)
      let pausedB = false
      adapter.openLiveSession = async (targetLive, s, opts, extra) => {
        if (!pausedB && targetLive === live1 && opts.model === 'gemini-4-neon') {
          pausedB = true
          streamBInOpen.resolve()
          await releaseStreamBOpen.promise
        }
        return origOpen(targetLive, s, opts, extra)
      }

      const t1 = { id: 'ast1', role: 'tool', toolCallId: 'acp_sib_1', content: [{ type: 'text', text: '{"decision":"allow"}' }] }
      const streamBPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [m1, t1],
      }))
      await streamBInOpen.promise

      // Stream A arrives concurrently with a human steer on M2 -> must park instead of killing live1!
      const streamAPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [m1, { id: 'as2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'human steer on m2' }] }],
      }))
      await waitUntil(() => live1.queue.length === 1, 'Stream A parked as handoff while Stream B holds live1')
      await sleep(15)
      assert.equal(live1.dead, false, 'isReplacingAcpTurn must NOT close live1 while Stream B holds an active claim')

      // Release Stream B -> must finish without LOCAL_AGENT_EXIT and wake Stream A onto M2!
      releaseStreamBOpen.resolve()
      const [chunksB, chunksA] = await Promise.race([
        Promise.all([streamBPromise, streamAPromise]),
        sleep(2_000).then(() => { throw new Error('concurrent ACP steer + sibling continuation hung') }),
      ])
      assert.equal(chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'sibling-b-m1-done')
      assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'm2-ok:claude-opus-4-6-thinking:steered')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) Stream B (non-steer post-switch stream NOT resolving pending) is paused in openLiveSession while
  //     Stream A (human steer on M2) arrives and parks with interruptAcpSwitch: true. When Stream B
  //     resumes and also parks (dropping activeStreams to 0), Stream A must wake immediately, cancel
  //     live1, run on M2, and wake Stream B with zero deadlock or LOCAL_AGENT_EXIT.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-p2-1-acp-steer-both-park-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let m1Session
    const sid = 'p2-1-acp-steer-both-park-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/agy',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
          if (model === 'gemini-4-neon') {
            m1Session = session
            session.push({ type: 'call', name: 'approve_agent_action', args: {}, dshCallId: 'acp_bp_1' })
            return
          }
          session.push({ type: 'text', text: `bp:${model}:${text.includes('steer-A') ? 'A' : 'B'}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.cancel = () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-antigravity'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'bp1', role: 'user', content: [{ type: 'text', text: 'start' }] }
      const s0Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'gemini-4-neon',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('acp_bp_1', { name: 'approve_agent_action', resolve: () => {} })
      await s0Promise

      const streamBInOpen = Promise.withResolvers()
      const releaseStreamBOpen = Promise.withResolvers()
      const origOpen = adapter.openLiveSession.bind(adapter)
      let pausedB = false
      adapter.openLiveSession = async (targetLive, s, opts, extra) => {
        if (!pausedB && targetLive === live1 && opts.model === 'claude-sonnet-4-6') {
          pausedB = true
          streamBInOpen.resolve()
          await releaseStreamBOpen.promise
        }
        return origOpen(targetLive, s, opts, extra)
      }

      // Stream B (non-steer message targeting claude-sonnet-4-6) pauses in openLiveSession.
      const streamBPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-sonnet-4-6',
        messages: [m1, { id: 'bp2', role: 'user', content: [{ type: 'text', text: 'bot-note-B' }] }],
      }))
      await streamBInOpen.promise

      // Stream A (human steer targeting claude-opus-4-6-thinking) parks instead of closing live1 while B is opening.
      const streamAPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'claude-opus-4-6-thinking',
        messages: [m1, { id: 'bp3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer-A' }] }],
      }))
      await waitUntil(() => live1.queue.length === 1 && live1.queue[0].interruptAcpSwitch === true, 'Stream A parked with interruptAcpSwitch')
      assert.equal(live1.dead, false)

      // Release Stream B -> B also parks (activeStreams -> 0) -> wakes Stream A -> both succeed!
      releaseStreamBOpen.resolve()
      const [chunksA, chunksB] = await Promise.race([
        Promise.all([streamAPromise, streamBPromise]),
        sleep(2_000).then(() => { throw new Error('concurrent ACP steer + non-steer switch deadlocked') }),
      ])
      assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'bp:claude-opus-4-6-thinking:A')
      assert.equal(chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'bp:claude-sonnet-4-6:B')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('ACP suspended tool-result plus human steer with concurrent claim queues for switch and sendInput never startsTurn on old model when needsSwitch is true', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r6-p1-1-acp-tool-steer-'))
  const clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const records = new Map()
  const promptsByModel = []
  let m1Session
  const sid = 'r6-p1-1-acp-tool-steer-sess'

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    callBatchWindowMs: 0,
    idleCloseMs: 60_000,
    idleSessionCloseMs: 60_000,
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session, blocks) => {
        const model = eng.opens.at(-1)?.opts?.model
        const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
        promptsByModel.push({ model, text })
        if (model === 'gemini-4-neon') {
          m1Session = session
          session.push({ type: 'call', name: 'fetch_data', args: { q: 'continue?' }, dshCallId: 'ts_call_1' })
          return
        }
        session.push({ type: 'text', text: `ran:${model}:${text.includes('steer-m2') ? 'steer' : 'other'}` })
        session.push({ type: 'done' })
      })
      eng.canSteer = () => true
      eng.cancel = () => {}
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: ['local-antigravity'],
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
    onQuotaFailover: () => {},
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const m1 = { id: 'ts1', role: 'user', content: [{ type: 'text', text: 'initial turn' }] }
    const s0Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [m1],
    }))
    await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 ready')
    const live1 = adapter.live.get(sid)
    live1.pending.set('ts_call_1', { name: 'fetch_data', resolve: () => {} })
    await s0Promise
    assert.equal(live1.state, 'suspended')

    // Direct defense-in-depth check: sendInput with interruptAcp + needsSwitch must enqueue, not startTurn on old model.
    const promptsBeforeDirect = promptsByModel.length
    const directRes = await adapter.sendInput(
      live1,
      [{ type: 'text', text: 'should-not-start-on-m1' }],
      undefined,
      undefined,
      '',
      undefined,
      { interruptAcp: true, needsSwitch: true },
    )
    assert.deepEqual(directRes, { started: false, queued: true })
    assert.equal(promptsByModel.length, promptsBeforeDirect, 'sendInput must not startTurn on old model when needsSwitch is true')
    live1.queue.length = 0

    // Pause concurrent sibling Stream B inside openLiveSession so live1.activeStreams > 1.
    const streamBInOpen = Promise.withResolvers()
    const releaseStreamBOpen = Promise.withResolvers()
    const origOpen = adapter.openLiveSession.bind(adapter)
    let pausedB = false
    adapter.openLiveSession = async (targetLive, s, opts, extra) => {
      if (!pausedB && targetLive === live1 && opts.model === 'claude-sonnet-4-6') {
        pausedB = true
        streamBInOpen.resolve()
        await releaseStreamBOpen.promise
      }
      return origOpen(targetLive, s, opts, extra)
    }

    const streamBPromise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-antigravity',
      model: 'claude-sonnet-4-6',
      messages: [m1, { id: 'ts_b', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'sibling-b' }] }],
    }))
    await streamBInOpen.promise
    assert.equal(live1.drainOwner, undefined, 'Stream B human steer must not swallow fetch_data or claim drainOwner')

    // Stream A arrives with toolResult(ts_call_1) + human steer targeting claude-opus-4-6-thinking.
    const t1 = { id: 'tst1', role: 'tool', toolCallId: 'ts_call_1', content: [{ type: 'text', text: 'tool-done' }] }
    const streamAPromise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-antigravity',
      model: 'claude-opus-4-6-thinking',
      messages: [m1, t1, { id: 'ts_a', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer-m2' }] }],
    }))
    await waitUntil(() => live1.queue.length === 1 && live1.queue[0].interruptAcpSwitch === true, 'Stream A queued with interruptAcpSwitch')
    await sleep(15)
    assert.equal(
      promptsByModel.filter(p => p.model === 'gemini-4-neon').length,
      1,
      'Stream A must NOT dispatch steer onto old gemini-4-neon CLI when live has a concurrent claim',
    )

    // Release Stream B -> B parks, drops activeStreams to 0 -> wakes Stream A -> both complete on target models!
    releaseStreamBOpen.resolve()
    const [chunksA, chunksB] = await Promise.race([
      Promise.all([streamAPromise, streamBPromise]),
      sleep(2_000).then(() => { throw new Error('ACP tool-result + steer concurrent switch hung') }),
    ])
    assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ran:claude-opus-4-6-thinking:steer')
    assert.equal(chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ran:claude-sonnet-4-6:other')
    assert.equal(promptsByModel.filter(p => p.model === 'gemini-4-neon').length, 1, 'old model must never receive post-switch steer')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('concurrent post-switch stream paused in openLiveSession recovers cleanly when active turn recycles live via continuation or quota-mismatch', async () => {
  for (const recyclePath of ['continuation-recycle', 'quota-mismatch-recycle']) {
    const home = mkdtempSync(join(tmpdir(), `dsb-r6-p1-2-${recyclePath}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    let m1Session
    const sid = `r6-p1-2-${recyclePath}-sess`

    const s2InOpen = Promise.withResolvers()
    const releaseS2Open = Promise.withResolvers()
    let s2Started = false
    let pausedS2 = false

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
          if (model === 'claude-haiku-4-5') {
            m1Session = session
            session.push({ type: 'call', name: 'ask_user', args: {}, dshCallId: 'rec_call_1' })
            return
          }
          session.push({ type: 'text', text: `ok:${model}:${text.includes('stream2') ? 's2' : 's1'}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steer = async () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'rc1', role: 'user', content: [{ type: 'text', text: 'start' }] }
      const s0Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      const releaseM1Turn = Promise.withResolvers()
      live1.pending.set('rec_call_1', {
        name: 'ask_user',
        resolve: () => {
          void releaseM1Turn.promise.then(() => {
            if (recyclePath === 'continuation-recycle') {
              m1Session.push({ type: 'done' })
            } else {
              m1Session.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
            }
          })
        },
      })
      await s0Promise

      // Pause concurrent Stream 2 inside real openLiveSession -> ensureMcp so origEnsureMcp throws
      // LOCAL_AGENT_EXIT once live1 is closed by Stream 1's switch-recycle path!
      const origEnsureMcp = adapter.ensureMcp.bind(adapter)
      adapter.ensureMcp = async (targetLive, ...rest) => {
        if (s2Started && !pausedS2 && targetLive === live1) {
          pausedS2 = true
          s2InOpen.resolve()
          await releaseS2Open.promise
        }
        return origEnsureMcp(targetLive, ...rest)
      }

      // Stream 1 resolves rec_call_1 targeting M2 -> enters drain() on live1.
      const t1 = { id: 'rct1', role: 'tool', toolCallId: 'rec_call_1', content: [{ type: 'text', text: 'answer' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [m1, t1],
      }))
      await waitUntil(() => live1.drainOwner !== undefined, 'Stream 1 draining live1')

      // Concurrent Stream 2 acquires live1 from liveFor() and pauses inside openLiveSession -> ensureMcp().
      s2Started = true
      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [m1, t1, { id: 'rc2', role: 'user', content: [{ type: 'text', text: 'stream2' }] }],
      }))
      await s2InOpen.promise

      // Trigger Stream 1 recycle (closeLive on live1) while Stream 2 is suspended inside openLiveSession!
      releaseM1Turn.resolve()
      const chunks1 = await s1Promise
      assert.equal(live1.dead, true)
      assert.equal(live1.recycledForSwitch, true, `${recyclePath} must mark live1.recycledForSwitch`)

      // Release Stream 2 inside openLiveSession -> ensureMcp throws LOCAL_AGENT_EXIT -> catch recovers onto M2!
      releaseS2Open.resolve()
      const chunks2 = await Promise.race([
        s2Promise,
        sleep(2_000).then(() => { throw new Error(`Stream 2 hung after ${recyclePath}`) }),
      ])
      assert.match(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /^ok:claude-opus-4-6:/)
      assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ok:claude-opus-4-6:s2')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('drain secretsStale and secretsStaleRetry reopen branches honor needsRouteSwitch and route cooldown instead of reopening exhausted route', async () => {
  // (a) case 'done' live.secretsStale with a non-handoff queued item while R1 enters cooldown ->
  //     must trigger onModelSwitchRetry onto healthy @work instead of reopening exhausted R1!
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-r6-p1-3-stale-done-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const opensByRoute = []
    let primarySession
    let secretVal = 'v1'
    const sid = 'r6-p1-3-stale-done-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-claude-code' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      secretEnvForSession: () => ({ API_SECRET: secretVal }),
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
          if (route === 'local-claude-code') {
            primarySession = session
            session.push({ type: 'call', name: 'ask_user', args: {}, dshCallId: 'sd_call_1' })
            return
          }
          session.push({ type: 'text', text: `work-ok:${text.includes('queued-followup') ? 'followup' : 'other'}` })
          session.push({ type: 'done' })
        })
        const origOpen = eng.open.bind(eng)
        eng.open = async (id, opts) => {
          opensByRoute.push(route)
          return origOpen(id, opts)
        }
        eng.canSteer = () => true
        eng.steer = async () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code', 'local-claude-code@work'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'sd1', role: 'user', content: [{ type: 'text', text: 'start' }] }
      const s0Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && primarySession !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('sd_call_1', {
        name: 'ask_user',
        resolve: () => {
          // Rotate secrets AFTER liveFor() returns live1 so sendInput() hits hasStaleSecrets(live1) ->
          // marks live1.secretsStale = true and enqueues the followup (non-handoff), while Turn 1 yields
          // partial output and R1 enters cooldown before done lands!
          secretVal = 'v2'
          primarySession.push({ type: 'text', text: 't1-partial-' })
          pool.markExhausted('local-claude-code', { model: 'claude-sonnet-4-6', error: { message: 'Resets in 20m' } })
          primarySession.push({ type: 'done' })
        },
      })
      await s0Promise
      assert.equal(opensByRoute.filter(r => r === 'local-claude-code').length, 1)

      const t1 = { id: 'sdt1', role: 'tool', toolCallId: 'sd_call_1', content: [{ type: 'text', text: 'ans' }] }
      const m2 = { id: 'sd2', role: 'user', content: [{ type: 'text', text: 'queued-followup' }] }
      const chunks = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [m1, t1, m2],
      }))
      const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      assert.equal(text, 't1-partial-work-ok:followup')
      assert.equal(opensByRoute.filter(r => r === 'local-claude-code').length, 1, 'must NOT reopen exhausted local-claude-code')
      assert.equal(opensByRoute.filter(r => r === 'local-claude-code@work').length, 1, 'must switch onto healthy @work')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) case 'error' secretsStaleRetry (fromDrain startTurn hitting stale secrets) while R1 is in cooldown ->
  //     must trigger onModelSwitchRetry onto healthy @work instead of reopening exhausted R1!
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-r6-p1-3-stale-err-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const opensByRoute = []
    let primarySession
    let secretVal = 'v1'
    const sid = 'r6-p1-3-stale-err-sess'

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-claude-code' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      secretEnvForSession: () => ({ API_SECRET: secretVal }),
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
          if (route === 'local-claude-code') {
            primarySession = session
            session.push({ type: 'call', name: 'ask_user', args: {}, dshCallId: 'se_call_1' })
            return
          }
          session.push({ type: 'text', text: `err-work-ok:${text.includes('err-queued') ? 'queued' : 'other'}` })
          session.push({ type: 'done' })
        })
        const origOpen = eng.open.bind(eng)
        eng.open = async (id, opts) => {
          opensByRoute.push(route)
          return origOpen(id, opts)
        }
        eng.canSteer = () => true
        eng.steerDropsInput = () => true
        eng.steer = async () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code', 'local-claude-code@work'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'ser1', role: 'user', content: [{ type: 'text', text: 'start' }] }
      const s0Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && primarySession !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('se_call_1', {
        name: 'ask_user',
        resolve: () => {
          // Turn 1 finishes without live1.secretsStale yet; right as drain dispatches `next`
          // via sendInput(..., { fromDrain: true }), secrets rotate AND R1 enters cooldown!
          primarySession.push({ type: 'text', text: 't1-done-' })
          const origStartTurn = adapter.startTurn.bind(adapter)
          adapter.startTurn = (target, blocks, sig, eff, opts) => {
            if (target === live1 && opts?.fromDrain === true) {
              secretVal = 'v2'
              pool.markExhausted('local-claude-code', { model: 'claude-sonnet-4-6', error: { message: 'Resets in 20m' } })
            }
            return origStartTurn(target, blocks, sig, eff, opts)
          }
          primarySession.push({ type: 'done' })
        },
      })
      await s0Promise

      const t1 = { id: 'sert1', role: 'tool', toolCallId: 'se_call_1', content: [{ type: 'text', text: 'ans' }] }
      const m2 = { id: 'ser2', role: 'user', content: [{ type: 'text', text: 'err-queued' }] }
      const chunks = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [m1, t1, m2],
      }))
      const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      assert.equal(text, 't1-done-err-work-ok:queued')
      assert.equal(opensByRoute.filter(r => r === 'local-claude-code').length, 1, 'must NOT reopen exhausted local-claude-code in case error secretsStaleRetry')
      assert.equal(opensByRoute.filter(r => r === 'local-claude-code@work').length, 1, 'must switch onto healthy @work')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('exceeding MAX_MODEL_MISMATCH_HOPS on an unparked idle handoff throws LOCAL_AGENT_ERROR instead of hanging in drain()', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r6-p2-1-hop-limit-'))
  const records = new Map()
  const sid = 'r6-p2-1-hop-limit-sess'

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    idleCloseMs: 60_000,
    idleSessionCloseMs: 60_000,
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => fakeEngine(route, async (session) => {
      session.push({ type: 'text', text: 'seed' })
      session.push({ type: 'done' })
    }),
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const m1 = { id: 'hl1', role: 'user', content: [{ type: 'text', text: 'seed' }] }
    await collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [m1],
    }))
    const live1 = adapter.live.get(sid)
    assert.equal(live1.state, 'idle')

    // Drive 9 consecutive unparked idle handoff hops (other drain clears right inside sendInput microtask):
    // hops 1..8 retry, hop 9 exceeds MAX_MODEL_MISMATCH_HOPS (8) and must fail fast with LOCAL_AGENT_ERROR
    // rather than falling through into drain() on an idle live.
    const fakeOwner = Symbol('fakeDrainOwner')
    const origLiveFor = adapter.liveFor.bind(adapter)
    adapter.liveFor = async (...args) => {
      const target = await origLiveFor(...args)
      target.state = 'running'
      target.drainOwner = fakeOwner
      return target
    }
    const origSendInput = adapter.sendInput.bind(adapter)
    let interceptedHops = 0
    adapter.sendInput = (targetLive, input, signal, effort, settled, flushedCtx, opts) => {
      const p = origSendInput(targetLive, input, signal, effort, settled, flushedCtx, opts)
      if (opts?.queueForHandoff === true) {
        interceptedHops += 1
        // Simulate overlapping drain finishing during the sendInput microtask without settling handoff.
        targetLive.drainOwner = undefined
        targetLive.state = 'idle'
      }
      return p
    }

    await assert.rejects(
      () => Promise.race([
        collectStream(adapter.stream({
          sessionId: sid,
          provider: 'local-antigravity',
          model: 'gemini-4-neon',
          messages: [m1, { id: 'hl2', role: 'user', content: [{ type: 'text', text: 'hop-test' }] }],
        })),
        sleep(2_000).then(() => { throw new Error('unparked idle handoff hung in drain() past MAX_MODEL_MISMATCH_HOPS') }),
      ]),
      err => err.code === 'LOCAL_AGENT_ERROR' && /exceeded retry limit/i.test(err.message),
    )
    assert.equal(interceptedHops, 9, 'must retry 8 hops then fail fast on the 9th')
    assert.equal(live1.queue.length, 0, 'abandoned handoff entry must be removed from live1.queue')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('forkFallbackContext stays preserved across pre-dispatch abort and handoff parking until prompt actually dispatches', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r6-p2-2-fork-fallback-'))
  const records = new Map()
  const seenPrompts = []
  const sid = 'r6-p2-2-fork-fallback-sess'
  records.set(sid, {
    route: 'local-antigravity',
    cliSessionId: 'local-antigravity-cli-parent',
    forkFrom: true,
    forkFallbackContext: 'Deferred fork summary must survive pre-dispatch abort.',
    model: 'claude-opus-4-6-thinking',
    cwd: home,
  })

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => fakeEngine(route, async (session, blocks) => {
      const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
      seenPrompts.push(text)
      session.push({ type: 'text', text: 'fork-delivered' })
      session.push({ type: 'done' })
    }),
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    // Attempt 1: abort inside sendInput (pre-dispatch abort) before any prompt reaches the CLI.
    const ac = new AbortController()
    const origSendInput = adapter.sendInput.bind(adapter)
    let abortedOnce = false
    adapter.sendInput = (...args) => {
      if (!abortedOnce) {
        abortedOnce = true
        ac.abort(new DOMException('pre-dispatch abort', 'AbortError'))
        return Promise.reject(ac.signal.reason)
      }
      return origSendInput(...args)
    }

    await assert.rejects(
      () => collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-antigravity',
        model: 'default',
        signal: ac.signal,
        messages: [{ id: 'p22_1', role: 'user', content: [{ type: 'text', text: 'first try' }] }],
      })),
      err => err?.name === 'AbortError',
    )
    const live = adapter.live.get(sid)
    assert.equal(live?.applyForkFallback, true, 'applyForkFallback must remain true after pre-dispatch abort')
    assert.equal(live?.forkFallbackContext, 'Deferred fork summary must survive pre-dispatch abort.')
    assert.equal(seenPrompts.length, 0)

    // Attempt 2: normal dispatch on the still-alive live delivers forkFallbackContext once and clears it.
    const chunks = await collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-antigravity',
      model: 'default',
      messages: [{ id: 'p22_1', role: 'user', content: [{ type: 'text', text: 'second try' }] }],
    }))
    assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'fork-delivered')
    assert.equal(seenPrompts.length, 1)
    assert.match(seenPrompts[0], /Deferred fork summary must survive pre-dispatch abort\./)
    assert.equal(live.applyForkFallback, false)
    assert.equal(live.forkFallbackContext, undefined)

    // Sub-case (b): handoff parking while another drain owns a fresh forkFallback live must NOT
    // consume forkFallbackContext before the parked stream retries and dispatches on its target model.
    const sid2 = 'r6-p2-2-fork-fallback-handoff-sess'
    records.set(sid2, {
      route: 'local-antigravity',
      cliSessionId: 'local-antigravity-cli-parent-2',
      forkFrom: true,
      forkFallbackContext: 'Deferred fork summary must survive handoff parking.',
      model: 'claude-opus-4-6-thinking',
      cwd: home,
    })
    const live2 = await adapter.liveFor({ sessionId: sid2, provider: 'local-antigravity', model: 'default' })
    live2.state = 'running'
    const otherOwner = Symbol('otherDrain')
    live2.drainOwner = otherOwner
    const parkedPromise = collectStream(adapter.stream({
      sessionId: sid2,
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [{ id: 'p22_2', role: 'user', content: [{ type: 'text', text: 'after handoff' }] }],
    }))
    await waitUntil(() => live2.queue.length === 1 && live2.queue[0].handoff !== undefined, 'parked handoff queued')
    assert.equal(live2.applyForkFallback, true, 'handoff parking must NOT clear applyForkFallback before dispatch')
    assert.equal(live2.forkFallbackContext, 'Deferred fork summary must survive handoff parking.')
    // Finish the synthetic other drain and wake the parked handoff -> retries onto gemini-4-neon with forkFallback intact!
    live2.state = 'idle'
    live2.drainOwner = undefined
    const [parkedEntry] = live2.queue.splice(0)
    parkedEntry.handoffSettled = true
    parkedEntry.handoff.resolve({ followups: [] })
    const chunks2 = await Promise.race([
      parkedPromise,
      sleep(2_000).then(() => { throw new Error('parked forkFallback handoff hung') }),
    ])
    assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'fork-delivered')
    assert.equal(seenPrompts.length, 2)
    assert.match(seenPrompts[1], /Deferred fork summary must survive handoff parking\./)
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('drain() non-secretsStale done path checks needsQuotaReResolve so same-route queued followups fail over off a cooling-down account', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r7-p1-1-qrr-done-'))
  const clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const records = new Map()
  const promptsByRoute = []
  let primarySession
  const sid = 'r7-p1-1-qrr-done-sess'

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    callBatchWindowMs: 0,
    idleCloseMs: 60_000,
    idleSessionCloseMs: 60_000,
    profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-codex-cli' }],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/codex',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session, blocks) => {
        const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
        promptsByRoute.push({ route, text })
        if (route === 'local-codex-cli') {
          if (promptsByRoute.filter(p => p.route === 'local-codex-cli').length === 1) {
            primarySession = session
            session.push({ type: 'call', name: 'ask_user', args: {}, dshCallId: 'qrr_call_1' })
            return
          }
          // If a second prompt were erroneously dispatched onto cooling-down local-codex-cli, fail with quota!
          session.push({ type: 'error', error: { message: 'Usage limit reached. Try again in 30m.' } })
          return
        }
        session.push({ type: 'text', text: `work-ok:${text.includes('queued-m2') ? 'm2' : 'other'}` })
        session.push({ type: 'done' })
      })
      eng.canSteer = () => true
      eng.steerDropsInput = () => true
      eng.steer = async () => {}
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: ['local-codex-cli', 'local-codex-cli@work'],
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => { pool.markHealthy(route, { model, generation }) },
    onQuotaFailover: () => {},
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const m1 = { id: 'qrr1', role: 'user', content: [{ type: 'text', text: 'start' }] }
    const s0Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-codex-cli',
      model: 'gpt-5.4',
      messages: [m1],
    }))
    await waitUntil(() => adapter.live.get(sid) !== undefined && primarySession !== undefined, 'live1 ready')
    const live1 = adapter.live.get(sid)
    live1.pending.set('qrr_call_1', {
      name: 'ask_user',
      resolve: () => {
        // Turn 1 yields partial output (so yieldedFromDrain === true!), then sibling session marks
        // local-codex-cli/gpt-5.4 exhausted in the pool BEFORE Turn 1 succeeds with done!
        primarySession.push({ type: 'text', text: 't1-partial-' })
        pool.markExhausted('local-codex-cli', { model: 'gpt-5.4', error: { message: 'Usage limit reached. Try again in 30m.' } })
        primarySession.push({ type: 'done' })
      },
    })
    await s0Promise

    // Non-secretsStale resume with queued same-route/same-model followup m2:
    // drain() case 'done' must detect needsQuotaReResolve and switch m2 onto healthy local-codex-cli@work!
    const t1 = { id: 'qrrt1', role: 'tool', toolCallId: 'qrr_call_1', content: [{ type: 'text', text: 'ans' }] }
    const m2 = { id: 'qrr2', role: 'user', content: [{ type: 'text', text: 'queued-m2' }] }
    const chunks = await collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-codex-cli',
      model: 'gpt-5.4',
      messages: [m1, t1, m2],
    }))
    const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.equal(text, 't1-partial-work-ok:m2', 'done path must fail over queued same-route prompt onto @work')
    assert.equal(promptsByRoute.filter(p => p.route === 'local-codex-cli').length, 1, 'done path must NOT dispatch m2 to cooling-down local-codex-cli')
    assert.equal(promptsByRoute.filter(p => p.route === 'local-codex-cli@work').length, 1, 'done path must dispatch m2 to healthy @work')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('same-model queued foreign stream does not suppress active turn LOCAL_AGENT_QUOTA failover via SWITCH_HANDED_OFF', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r8-p1-1-same-model-handoff-'))
  const clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const records = new Map()
  const failoverEvents = []
  let primarySession
  const sid = 'r8-p1-1-same-model-handoff-sess'

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    callBatchWindowMs: 0,
    idleCloseMs: 60_000,
    idleSessionCloseMs: 60_000,
    profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-claude-code' }],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/claude',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session, blocks) => {
        const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
        if (route === 'local-claude-code') {
          primarySession = session
          // Stay in-flight with zero yielded chunks until Stream 2 parks behind Turn 1.
          return
        }
        session.push({ type: 'text', text: `work:${text.includes('turn2') ? 't2' : 't1'}` })
        session.push({ type: 'done' })
      })
      eng.canSteer = () => true
      eng.steer = async () => {}
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: ['local-claude-code', 'local-claude-code@work'],
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => { pool.markHealthy(route, { model, generation }) },
    onQuotaFailover: info => { failoverEvents.push(info) },
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const m1 = { id: 'smh1', role: 'user', content: [{ type: 'text', text: 'turn1' }] }
    const s1Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-claude-code',
      model: 'claude-sonnet-4-6',
      messages: [m1],
    }))
    await waitUntil(() => adapter.live.get(sid)?.drainOwner !== undefined && primarySession !== undefined, 'Turn 1 active on primary')
    const live1 = adapter.live.get(sid)

    // Stream 2 arrives for the exact same route and model -> queues a foreign handoff behind Turn 1.
    const m2 = { id: 'smh2', role: 'user', content: [{ type: 'text', text: 'turn2' }] }
    const s2Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-claude-code',
      model: 'claude-sonnet-4-6',
      messages: [m1, m2],
    }))
    await waitUntil(() => live1.queue.length === 1 && live1.queue[0].handoff !== undefined, 'Stream 2 queued behind Turn 1')

    // Turn 1 hits LOCAL_AGENT_QUOTA before yielding anything -> must transparently fail over to @work
    // (NOT fail hard due to false SWITCH_HANDED_OFF!), and Stream 2 must complete after it on @work.
    primarySession.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
    const [chunks1, chunks2] = await Promise.race([
      Promise.all([s1Promise, s2Promise]),
      sleep(2_000).then(() => { throw new Error('Turn 1 failover or Stream 2 follow-up hung') }),
    ])
    assert.equal(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'work:t1')
    assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'work:t2')
    assert.ok(failoverEvents.some(e => e.fromRoute === 'local-claude-code' && e.toRoute === 'local-claude-code@work'))
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('drain() case error never swallows mid-stream quota or non-quota errors for owned same-model queue entries', async () => {
  for (const scenario of ['midstream-quota', 'cooldown-non-quota']) {
    const home = mkdtempSync(join(tmpdir(), `dsb-r8-p1-2-${scenario}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const promptsByRoute = []
    const failoverEvents = []
    let primarySession
    const sid = `r8-p1-2-${scenario}-sess`

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-codex-cli' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/codex',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
          promptsByRoute.push({ route, text })
          if (route === 'local-codex-cli') {
            primarySession = session
            session.push({ type: 'call', name: 'ask_user', args: {}, dshCallId: 'p12_call_1' })
            return
          }
          session.push({ type: 'text', text: 'unexpected-work-replay' })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steerDropsInput = () => true
        eng.steer = async () => {}
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-codex-cli', 'local-codex-cli@work'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => { pool.markHealthy(route, { model, generation }) },
      onQuotaFailover: info => { failoverEvents.push(info) },
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'e12_1', role: 'user', content: [{ type: 'text', text: 'start' }] }
      const s0Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-codex-cli',
        model: 'gpt-5.4',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && primarySession !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('p12_call_1', {
        name: 'ask_user',
        resolve: () => {
          if (scenario === 'midstream-quota') {
            primarySession.push({ type: 'text', text: 'partial-before-quota-' })
            primarySession.push({ type: 'error', error: { message: 'Usage limit reached. Try again in 30m.' } })
          } else {
            // Sibling session already placed local-codex-cli in cooldown; Turn 1 fails with a non-quota error!
            pool.markExhausted('local-codex-cli', { model: 'gpt-5.4', error: { message: 'Usage limit reached. Try again in 30m.' } })
            primarySession.push({ type: 'error', error: { message: 'upstream process crashed mid-turn' } })
          }
        },
      })
      await s0Promise

      const t1 = { id: 'e12_t1', role: 'tool', toolCallId: 'p12_call_1', content: [{ type: 'text', text: 'ans' }] }
      const m2 = { id: 'e12_2', role: 'user', content: [{ type: 'text', text: 'owned-followup' }] }
      const emitted = []
      const runStream = async () => {
        for await (const chunk of adapter.stream({
          sessionId: sid,
          provider: 'local-codex-cli',
          model: 'gpt-5.4',
          messages: [m1, t1, m2],
        })) {
          emitted.push(chunk)
        }
      }

      if (scenario === 'midstream-quota') {
        await assert.rejects(runStream, err => err?.code === 'LOCAL_AGENT_QUOTA')
        assert.equal(emitted.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'partial-before-quota-')
        assert.equal(promptsByRoute.filter(p => p.route === 'local-codex-cli@work').length, 0, 'must NOT replay mid-stream onto @work')
        assert.ok(failoverEvents.some(e => e.armedForNextTurn === true), 'should arm failover for next turn after partial output')
      } else {
        await assert.rejects(runStream, err => err?.code !== 'LOCAL_AGENT_QUOTA' && /upstream process crashed/i.test(err?.message ?? ''))
        assert.equal(promptsByRoute.filter(p => p.route === 'local-codex-cli@work').length, 0, 'must NOT swallow non-quota error to retry on @work')
      }
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('stream() preserves LOCAL_AGENT_MISSING and NO_ADAPTER when liveFor() fails instead of masking with TypeError', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r8-p1-3-live-undef-'))
  const records = new Map()
  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/claude',
    spawnEngine: (_kind, route) => fakeEngine(route, async (session) => {
      session.push({ type: 'done' })
    }),
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    // (a) Missing/unknown local route throws LOCAL_AGENT_MISSING from liveFor() while live === undefined.
    await assert.rejects(
      () => collectStream(adapter.stream({
        sessionId: 'r8-p1-3-missing',
        provider: 'local-nonexistent',
        model: 'default',
        messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })),
      err => !(err instanceof TypeError) && err?.code === 'LOCAL_AGENT_MISSING',
    )

    // (b) Disposed adapter throws NO_ADAPTER cleanly rather than TypeError.
    await adapter.dispose()
    await assert.rejects(
      () => collectStream(adapter.stream({
        sessionId: 'r8-p1-3-disposed',
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [{ id: 'u2', role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })),
      err => !(err instanceof TypeError) && err?.code === 'NO_ADAPTER',
    )
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('stream() finally settles an unowned ended-suspended live and wakes parked post-switch handoffs when a sibling aborts before drain()', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r7-p1-3-finally-ended-'))
  const records = new Map()
  let m1Session
  const sid = 'r7-p1-3-finally-ended-sess'

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    callBatchWindowMs: 0,
    idleCloseMs: 60_000,
    idleSessionCloseMs: 60_000,
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/claude',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session, blocks) => {
        const model = eng.opens.at(-1)?.opts?.model
        const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
        if (model === 'claude-haiku-4-5') {
          m1Session = session
          session.push({ type: 'call', name: 'fetch_data', args: {}, dshCallId: 'fe_call_1' })
          return
        }
        session.push({ type: 'text', text: `woke:${model}:${text.includes('s3-switch') ? 's3' : 'other'}` })
        session.push({ type: 'done' })
      })
      eng.canSteer = () => true
      eng.steer = async () => {}
      return eng
    },
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const m1 = { id: 'fe1', role: 'user', content: [{ type: 'text', text: 'start' }] }
    const s0Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-claude-code',
      model: 'claude-haiku-4-5',
      messages: [m1],
    }))
    await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 ready')
    const live1 = adapter.live.get(sid)
    live1.pending.set('fe_call_1', { name: 'fetch_data', resolve: () => {} })
    await s0Promise
    assert.equal(live1.state, 'suspended')
    assert.equal(live1.drainOwner, undefined)

    // Stream S2 acquires activeStreams=1 and pauses inside ensureMcp before drain().
    const s2InOpen = Promise.withResolvers()
    const releaseS2Open = Promise.withResolvers()
    const origEnsureMcp = adapter.ensureMcp.bind(adapter)
    let pausedS2 = false
    adapter.ensureMcp = async (targetLive, ...rest) => {
      if (!pausedS2 && targetLive === live1) {
        pausedS2 = true
        s2InOpen.resolve()
        await releaseS2Open.promise
        throw new Error('s2 failed before drain')
      }
      return origEnsureMcp(targetLive, ...rest)
    }

    const s2Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-claude-code',
      model: 'claude-haiku-4-5',
      messages: [m1, { id: 'fe_s2', role: 'user', content: [{ type: 'text', text: 's2-same' }] }],
    }))
    await s2InOpen.promise

    // While S2 holds activeStreams=1, CLI pushes terminal `done` -> live.push() buffers it in live1.events
    // without settling because activeStreams !== 0.
    m1Session.push({ type: 'done' })
    await waitUntil(() => live1.events.some(e => e?.type === 'done'), 'done buffered in live1.events')
    assert.equal(live1.state, 'suspended')

    // Concurrent post-switch Stream S3 parks in waitingForOtherDrain; its releaseClaim() drops
    // activeStreams from 2 to 1 (NOT 0), so waitingForOtherDrain cannot settle live1 yet.
    const s3Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-claude-code',
      model: 'claude-opus-4-6',
      messages: [m1, { id: 'fe_s3', role: 'user', content: [{ type: 'text', text: 's3-switch' }] }],
    }))
    await waitUntil(() => live1.queue.length === 1 && live1.queue[0].handoff !== undefined, 'S3 parked on handoff')

    // Fail S2 before drain(): S2 enters finally, drops activeStreams to 0 -> finally must settle
    // the ended-suspended live1 from buffered live1.events and wake S3 cleanly!
    releaseS2Open.resolve()
    await assert.rejects(() => s2Promise, /s2 failed before drain/)

    const chunks3 = await Promise.race([
      s3Promise,
      sleep(2_000).then(() => { throw new Error('S3 hung in handoff after S2 finally exited on ended-suspended live') }),
    ])
    assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'woke:claude-opus-4-6:s3')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('drain() signals foreign non-handoff waiter via buffered done event in FIFO order ahead of later handoff entries', async () => {
  for (const mode of ['done', 'error']) {
    const home = mkdtempSync(join(tmpdir(), `dsb-r7-p2-1-foreign-waiter-${mode}-`))
    let clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const sid = `r7-p2-1-foreign-waiter-${mode}-sess`

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-codex-cli' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/codex',
      spawnEngine: (_kind, route) => fakeEngine(route, async (session) => {
        session.push({ type: 'done' })
      }),
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-codex-cli', 'local-codex-cli@work'],
        signInState: () => true,
      }),
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const live = await adapter.liveFor({ sessionId: sid, provider: 'local-codex-cli@work', model: 'gpt-5.4' })
      live.state = 'running'
      const owner1 = Symbol('stream1')
      const owner2 = Symbol('stream2')
      const owner3 = Symbol('stream3')
      live.drainOwner = owner1
      live.activeStreams = 2

      // Foreign non-handoff head (owner2) targeting primary local-codex-cli + later handoff entry (owner3).
      // Primary local-codex-cli is healthy (cooldown expired), so needsRouteSwitch flips true for head!
      const head2 = {
        blocks: [{ type: 'text', text: 'stream2-prompt' }],
        ownerStream: owner2,
        targetModel: 'gpt-5.4',
        requestedRoute: 'local-codex-cli',
      }
      const handoff3 = Promise.withResolvers()
      let handoff3Resolved = false
      void handoff3.promise.then(() => { handoff3Resolved = true })
      const entry3 = {
        blocks: [{ type: 'text', text: 'stream3-prompt' }],
        ownerStream: owner3,
        targetModel: 'gpt-5.4',
        requestedRoute: 'local-codex-cli',
        handoff: handoff3,
        queueLive: live,
      }
      live.queue.push(head2, entry3)

      // No waiter is registered in live.waiters yet (Stream 2 has not entered take(live) yet!).
      assert.equal(live.waiters.length, 0)
      const adoptedByStream1 = []
      const drainIter = adapter.drain(live, { sessionId: sid, provider: 'local-codex-cli@work', model: 'gpt-5.4' }, {
        ownerStream: owner1,
        requestedRoute: 'local-codex-cli',
        onAdoptFollowups: list => adoptedByStream1.push(...list),
      })

      if (mode === 'done') {
        live.events.push({ type: 'done' })
        await collectStream(drainIter)
      } else {
        live.events.push({ type: 'error', error: { message: 'Usage limit reached. Try again in 20m.' } })
        await assert.rejects(() => collectStream(drainIter), err => err?.code === 'LOCAL_AGENT_QUOTA')
      }

      assert.equal(live.drainOwner, undefined)
      assert.equal(adoptedByStream1.length, 0, `${mode}: must NOT steal later handoff3 ahead of foreign non-handoff head2`)
      assert.equal(handoff3Resolved, false, `${mode}: handoff3 must NOT wake out of FIFO order ahead of head2`)
      assert.ok(live.events.some(e => e?.type === 'done'), `${mode}: must buffer { type: 'done' } in live.events when live.waiters is empty`)
      assert.deepEqual(live.queue, [head2, entry3], `${mode}: queue order [head2, entry3] must stay intact for owner2`)

      // Now Stream 2 enters drain() -> immediately consumes buffered { type: 'done' }, adopts entry3, and retries first!
      let stream2Retry
      await collectStream(adapter.drain(live, { sessionId: sid, provider: 'local-codex-cli@work', model: 'gpt-5.4' }, {
        ownerStream: owner2,
        requestedRoute: 'local-codex-cli',
        onModelSwitchRetry: info => { stream2Retry = info },
      }))
      assert.ok(stream2Retry !== undefined, `${mode}: Stream 2 must receive onModelSwitchRetry immediately from buffered done`)
      assert.deepEqual(stream2Retry.followups, [entry3], `${mode}: Stream 2 must adopt entry3 to wake in strict FIFO order`)
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('pinned same-engine account switch hitting quota before dispatch recycles onto requestedRoute without spurious self-failover', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r7-p2-2-pinned-route-quota-'))
  const clock = Date.parse('2026-12-10T06:00:00.000Z')
  const pool = new QuotaFailoverPool({ now: () => clock })
  const records = new Map()
  const failoverEvents = []
  let acctASession
  const sid = 'r7-p2-2-pinned-route-quota-sess'

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    callBatchWindowMs: 0,
    idleCloseMs: 60_000,
    idleSessionCloseMs: 60_000,
    profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-codex-cli' }],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/codex',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        if (route === 'local-codex-cli') {
          acctASession = session
          session.push({ type: 'call', name: 'ask_user', args: {}, dshCallId: 'prq_call_1' })
          return
        }
        session.push({ type: 'text', text: 'switched-to-work-cleanly' })
        session.push({ type: 'done' })
      })
      eng.canSteer = () => true
      eng.steer = async () => {}
      return eng
    },
    resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
      ...opts,
      candidates: ['local-codex-cli', 'local-codex-cli@work'],
      signInState: () => true,
    }),
    quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
    onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
    onQuotaHealthy: (route, { model, generation } = {}) => { pool.markHealthy(route, { model, generation }) },
    onQuotaFailover: info => { failoverEvents.push(info) },
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const m1 = { id: 'prq1', role: 'user', content: [{ type: 'text', text: 'start on acctA' }] }
    const s0Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-codex-cli',
      model: 'gpt-5.4',
      messages: [m1],
    }))
    await waitUntil(() => adapter.live.get(sid) !== undefined && acctASession !== undefined, 'live1 ready')
    const live1 = adapter.live.get(sid)
    live1.pending.set('prq_call_1', {
      name: 'ask_user',
      resolve: () => {
        // Old busy acctA hits quota before yielding anything to the switched stream.
        acctASession.push({ type: 'error', error: { message: 'Usage limit reached. Try again in 20m.' } })
      },
    })
    await s0Promise

    // User switched Bot to local-codex-cli@work on the SAME model gpt-5.4.
    // Stream pins to warmBusy live1 on local-codex-cli, does NOT dispatch a fresh prompt on acctA,
    // and receives LOCAL_AGENT_QUOTA before yielding -> must recycle cleanly onto local-codex-cli@work
    // WITHOUT firing a degenerate self-failover onQuotaFailover event!
    const t1 = { id: 'prqt1', role: 'tool', toolCallId: 'prq_call_1', content: [{ type: 'text', text: 'ans' }] }
    const chunks = await collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-codex-cli@work',
      model: 'gpt-5.4',
      messages: [m1, t1],
    }))
    assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'switched-to-work-cleanly')
    assert.equal(live1.dead, true)
    assert.equal(live1.recycledForSwitch, true)
    assert.deepEqual(failoverEvents, [], 'pinned route switch must NOT emit a spurious self-failover event')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('drain() preserves forkFallbackContext and leaves next.dispatched unset if sendInput does not confirm dispatch', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r7-p2-4-drain-fork-dispatch-'))
  const records = new Map()
  const sid = 'r7-p2-4-drain-fork-dispatch-sess'

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    idleCloseMs: 60_000,
    idleSessionCloseMs: 60_000,
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => fakeEngine(route, async (session) => {
      session.push({ type: 'done' })
    }),
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const live = await adapter.liveFor({ sessionId: sid, provider: 'local-antigravity', model: 'gemini-4-neon' })
    live.state = 'running'
    live.applyForkFallback = true
    live.forkFallbackContext = 'Keep fork fallback until confirmed.'
    const queuedNotStarted = {
      blocks: [{ type: 'text', text: 'queued-1' }],
      hasForkFallback: true,
      targetModel: 'gemini-4-neon',
      requestedRoute: 'local-antigravity',
    }
    live.queue.push(queuedNotStarted)

    // Case (a): sendInput declines dispatch ({ started: false, queued: false }, e.g. aborted/dead/stale) ->
    // next.dispatched must stay unset and forkFallbackContext must stay intact!
    let sendMode = 'decline'
    adapter.sendInput = () => {
      if (sendMode === 'decline') {
        live.events.push({ type: 'done' })
        return Promise.resolve({ started: false, queued: false })
      }
      live.events.push({ type: 'done' })
      return Promise.resolve({ started: true, queued: false })
    }

    live.events.push({ type: 'done' })
    await collectStream(adapter.drain(live, { sessionId: sid, provider: 'local-antigravity', model: 'gemini-4-neon' }, {
      requestedRoute: 'local-antigravity',
    }))
    assert.notEqual(queuedNotStarted.dispatched, true, 'next.dispatched must NOT be set when sendInput declines dispatch')
    assert.equal(live.applyForkFallback, true, 'applyForkFallback must remain true when sendInput declines dispatch')
    assert.equal(live.forkFallbackContext, 'Keep fork fallback until confirmed.')

    // Case (b): sendInput confirms dispatch ({ started: true, queued: false }) ->
    // next.dispatched becomes true and forkFallbackContext is cleared!
    sendMode = 'confirm'
    const queuedStarted = {
      blocks: [{ type: 'text', text: 'queued-2' }],
      hasForkFallback: true,
      targetModel: 'gemini-4-neon',
      requestedRoute: 'local-antigravity',
    }
    live.state = 'running'
    live.queue.push(queuedStarted)
    live.events.push({ type: 'done' })
    await collectStream(adapter.drain(live, { sessionId: sid, provider: 'local-antigravity', model: 'gemini-4-neon' }, {
      requestedRoute: 'local-antigravity',
    }))
    assert.equal(queuedStarted.dispatched, true, 'next.dispatched must be set once sendInput confirms started')
    assert.equal(live.applyForkFallback, false, 'applyForkFallback must be cleared once sendInput confirms started')
    assert.equal(live.forkFallbackContext, undefined)
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('settleEndedSuspendedLive clears dead call and permission events so a reused same-model handoff stream does not emit Turn 1 ghosts', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r9-p1-1-dead-events-'))
  const records = new Map()
  let session1
  let promptCount = 0
  const sid = 'r9-p1-1-dead-events-sess'

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    callBatchWindowMs: 0,
    idleCloseMs: 60_000,
    idleSessionCloseMs: 60_000,
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/claude',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session) => {
        promptCount += 1
        session1 = session
        if (promptCount === 1) {
          session.push({ type: 'call', name: 'ask_user', args: {}, dshCallId: 'dsbot-1' })
          return
        }
        session.push({ type: 'text', text: 'clean-turn-2' })
        session.push({ type: 'done' })
      })
      eng.canSteer = () => true
      eng.steer = async () => {}
      return eng
    },
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const m1 = { id: 'de1', role: 'user', content: [{ type: 'text', text: 'turn 1' }] }
    const s0Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-claude-code',
      model: 'claude-sonnet-4-6',
      messages: [m1],
    }))
    await waitUntil(() => adapter.live.get(sid) !== undefined && session1 !== undefined, 'live1 ready')
    const live1 = adapter.live.get(sid)
    live1.pending.set('dsbot-1', { name: 'ask_user', resolve: () => {} })
    await s0Promise
    assert.equal(live1.state, 'suspended')

    // Park a same-model/same-route Stream 2 on live1 via a synthetic handoff (as happens when
    // Stream 2 arrived while Turn 1 still owned drain) so Stream 2 reuses live1 once it settles.
    const fakeOwner = Symbol('turn1Drain')
    live1.drainOwner = fakeOwner
    const s2Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-claude-code',
      model: 'claude-sonnet-4-6',
      messages: [m1, { id: 'de2', role: 'user', content: [{ type: 'text', text: 'turn 2' }] }],
    }))
    await waitUntil(() => live1.queue.length === 1 && live1.queue[0].handoff !== undefined, 'Stream 2 parked on handoff')
    // Turn 1 suspends without drainOwner; CLI emits a late dead call + permission RPC, then done!
    live1.drainOwner = undefined
    const permReplies = []
    live1.pending.set('dsbot-2', { name: 'fetch_data', resolve: () => {} })
    live1.events.push({ type: 'call', name: 'fetch_data', args: {}, dshCallId: 'dsbot-2' })
    live1.events.push({
      type: 'permission',
      id: 'perm-stale-1',
      action: 'write',
      options: [{ kind: 'allow_once', id: 'allow' }, { kind: 'reject', id: 'deny' }],
      reply: choice => permReplies.push(choice),
    })
    session1.push({ type: 'done' })

    const chunks2 = await Promise.race([
      s2Promise,
      sleep(2_000).then(() => { throw new Error('Stream 2 hung after suspended turn ended') }),
    ])
    assert.deepEqual(permReplies, [null], 'dead permission RPC from ended Turn 1 must receive reply(null)')
    assert.equal(chunks2.filter(c => c.type === 'tool-call-delta').length, 0, 'Turn 2 must NOT emit ghost tool calls from dead Turn 1')
    assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'clean-turn-2')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('ACP post-switch human interrupt queued behind a non-interrupt handoff on a suspended live wakes first instead of trapping in pendingFollowups', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r9-p1-2-acp-interrupt-order-'))
  const records = new Map()
  const executionOrder = []
  let m1Session
  const sid = 'r9-p1-2-acp-interrupt-order-sess'

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    callBatchWindowMs: 0,
    idleCloseMs: 60_000,
    idleSessionCloseMs: 60_000,
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session, blocks) => {
        const model = eng.opens.at(-1)?.opts?.model
        const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
        if (model === 'gemini-4-neon') {
          m1Session = session
          session.push({ type: 'call', name: 'approve_agent_action', args: {}, dshCallId: 'appr_1' })
          return
        }
        executionOrder.push(`${model}:${text.includes('human-steer-b') ? 'B' : 'A'}`)
        session.push({ type: 'text', text: `ok:${model}:${text.includes('human-steer-b') ? 'B' : 'A'}` })
        session.push({ type: 'done' })
      })
      eng.canSteer = () => true
      eng.cancel = () => {}
      return eng
    },
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const m1 = { id: 'aio1', role: 'user', content: [{ type: 'text', text: 'start' }] }
    const s0Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [m1],
    }))
    await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 ready')
    const live1 = adapter.live.get(sid)
    live1.pending.set('appr_1', { name: 'approve_agent_action', resolve: () => {} })
    await s0Promise
    assert.equal(live1.state, 'suspended')

    // Stream C (non-steer) pauses inside openLiveSession so activeStreams=1 while A and B enqueue in order [entryA, entryB].
    const streamCInOpen = Promise.withResolvers()
    const releaseStreamCOpen = Promise.withResolvers()
    const origOpen = adapter.openLiveSession.bind(adapter)
    let pausedC = false
    adapter.openLiveSession = async (targetLive, s, opts, extra) => {
      if (!pausedC && targetLive === live1 && opts.messages?.some(m => m.id === 'aio_c')) {
        pausedC = true
        streamCInOpen.resolve()
        await releaseStreamCOpen.promise
        throw new Error('stream C exited before drain')
      }
      return origOpen(targetLive, s, opts, extra)
    }

    const streamCPromise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-antigravity',
      model: 'claude-opus-4-6-thinking',
      messages: [m1, { id: 'aio_c', role: 'user', content: [{ type: 'text', text: 'holder-c' }] }],
    }))
    await streamCInOpen.promise

    // Non-interrupt Stream A queues entryA FIRST on live1.queue, releases its claim, and parks.
    const streamAPromise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-antigravity',
      model: 'claude-opus-4-6-thinking',
      messages: [m1, { id: 'aio_a', role: 'user', content: [{ type: 'text', text: 'non-steer-a' }] }],
    }))
    await waitUntil(() => live1.queue.length === 1 && live1.queue[0].interruptAcpSwitch !== true, 'entryA queued first')

    // Human-steer Stream B arrives while Stream C still holds activeStreams=1 -> queues entryB
    // (interruptAcpSwitch: true) BEHIND entryA, releases its claim, and parks.
    const streamBPromise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-antigravity',
      model: 'claude-sonnet-4-6',
      messages: [m1, { id: 'aio_b', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'human-steer-b' }] }],
    }))
    await waitUntil(() => live1.queue.length === 2 && live1.queue[1].interruptAcpSwitch === true, 'entryB queued behind entryA')

    // Release Stream C -> exits through finally, drops activeStreams to 0 -> must wake entryB FIRST
    // (passing [entryA] as followups) instead of waking non-interrupt entryA and trapping entryB!
    releaseStreamCOpen.resolve()
    await assert.rejects(() => streamCPromise, /stream C exited before drain/)

    const [chunksB, chunksA] = await Promise.race([
      Promise.all([streamBPromise, streamAPromise]),
      sleep(2_000).then(() => { throw new Error('ACP human interrupt B hung trapped behind non-interrupt entryA') }),
    ])
    assert.equal(chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ok:claude-sonnet-4-6:B')
    assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ok:claude-opus-4-6-thinking:A')
    assert.equal(executionOrder[0], 'claude-sonnet-4-6:B', 'human interrupt B must wake first to cancel suspended live')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('drain() fails closed when model-switch hop limit is reached and quota failover preserves forkFallbackContext', async () => {
  // (a) P2-1: drain() case 'done' throws LOCAL_AGENT_ERROR instead of dispatching onto old model when hops >= MAX.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-r9-p2-1-drain-hop-'))
    const records = new Map()
    const sid = 'r9-p2-1-drain-hop-sess'
    let fromDrainDispatches = 0
    let hopCount = 0
    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          session.push({ type: 'call', name: 'ask_user', args: {}, dshCallId: 'dh_call_1' })
        })
        eng.canSteer = () => true
        eng.steerDropsInput = () => true
        eng.steer = async () => {}
        return eng
      },
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })
    try {
      const m1 = { id: 'dh1', role: 'user', content: [{ type: 'text', text: 'seed' }] }
      const s0 = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined, 'seed live ready')
      const seedLive = adapter.live.get(sid)
      seedLive.pending.set('dh_call_1', { name: 'ask_user', resolve: () => { seedLive.events.push({ type: 'done' }) } })
      await s0

      // On every retry hop, force liveFor to hand back a fresh suspended old-model live so drain()
      // executes onModelSwitchRetry 8 times and hits !canRetryModelMismatch on the 9th hop!
      const origLiveFor = adapter.liveFor.bind(adapter)
      adapter.liveFor = async (opts, preset, extra) => {
        hopCount += 1
        const l = await origLiveFor({ ...opts, model: 'claude-haiku-4-5' }, preset, extra)
        l.model = 'claude-haiku-4-5'
        l.handed = 'dh1'
        l.state = 'suspended'
        l.pending.set('dh_call_1', {
          name: 'ask_user',
          resolve: () => {
            l.events.push({ type: 'text', text: 't1-' })
            l.events.push({ type: 'done' })
          },
        })
        return l
      }
      const origSendInput = adapter.sendInput.bind(adapter)
      adapter.sendInput = (target, input, sig, eff, settled, ctx, opts) => {
        if (opts?.fromDrain === true) fromDrainDispatches += 1
        return origSendInput(target, input, sig, eff, settled, ctx, opts)
      }

      const t1 = { id: 'dht1', role: 'tool', toolCallId: 'dh_call_1', content: [{ type: 'text', text: 'ans' }] }
      const m2 = { id: 'dh2', role: 'user', content: [{ type: 'text', text: 'must-not-run-on-old-model' }] }
      await assert.rejects(
        () => collectStream(adapter.stream({
          sessionId: sid,
          provider: 'local-claude-code',
          model: 'claude-opus-4-6',
          messages: [m1, t1, m2],
        })),
        err => err?.code === 'LOCAL_AGENT_ERROR' && /exceeded retry limit/i.test(err.message),
      )
      assert.equal(hopCount, 9, 'must retry 8 hops via drain() then fail closed on hop 9')
      assert.equal(fromDrainDispatches, 0, 'drain() must NEVER dispatch post-switch prompt onto old model when hop limit is reached')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (b) P2-2: resuming stream aborting before drain() must not let queued post-switch handoff enter old-model drain().
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-r9-p2-2-resume-abort-'))
    const records = new Map()
    let m1Session
    const sid = 'r9-p2-2-resume-abort-sess'
    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session) => {
          const model = eng.opens.at(-1)?.opts?.model
          if (model === 'claude-haiku-4-5') {
            m1Session = session
            session.push({ type: 'call', name: 'ask_user', args: {}, dshCallId: 'ra_call_1' })
            return
          }
          session.push({ type: 'text', text: `clean-on-${model}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steer = async () => {}
        eng.cancel = () => {}
        return eng
      },
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })
    try {
      const m1 = { id: 'ra1', role: 'user', content: [{ type: 'text', text: 'start' }] }
      const s0 = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('ra_call_1', {
        name: 'ask_user',
        resolve: () => {
          // Old CLI tries to emit stale output after being woken; Stream B must NEVER read it!
          m1Session.push({ type: 'text', text: 'STALE-OLD-MODEL-LEAK-' })
        },
      })
      await s0

      // Pause Stream A inside ensureMcp right after Stream A resolved ra_call_1 (pending.size=0, drainOwner=streamA).
      const streamAInOpen = Promise.withResolvers()
      const releaseStreamAOpen = Promise.withResolvers()
      const origEnsureMcp = adapter.ensureMcp.bind(adapter)
      let pausedA = false
      adapter.ensureMcp = async (targetLive, ...rest) => {
        if (!pausedA && targetLive === live1) {
          pausedA = true
          streamAInOpen.resolve()
          await releaseStreamAOpen.promise
          throw new DOMException('stream A aborted before drain', 'AbortError')
        }
        return origEnsureMcp(targetLive, ...rest)
      }

      const t1 = { id: 'rat1', role: 'tool', toolCallId: 'ra_call_1', content: [{ type: 'text', text: 'ans' }] }
      const streamAPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1, t1],
      }))
      await streamAInOpen.promise
      assert.equal(live1.pending.size, 0)
      assert.ok(live1.drainOwner !== undefined)

      // Post-switch Stream B arrives while Stream A owns drain -> queues handoff on live1.
      const streamBPromise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [m1, t1, { id: 'ra2', role: 'user', content: [{ type: 'text', text: 'new-model-turn' }] }],
      }))
      await waitUntil(() => live1.queue.length === 1 && live1.queue[0].handoff !== undefined, 'Stream B queued handoff')

      // Stream A aborts before entering drain() -> stopTurn cleans live1 and wakes Stream B onto claude-opus-4-6
      // without leaking STALE-OLD-MODEL-LEAK- into Stream B!
      releaseStreamAOpen.resolve()
      await assert.rejects(() => streamAPromise, err => err?.name === 'AbortError')

      const chunksB = await Promise.race([
        streamBPromise,
        sleep(2_000).then(() => { throw new Error('Stream B hung after Stream A aborted before drain') }),
      ])
      assert.equal(chunksB.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'clean-on-claude-opus-4-6')
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }

  // (c) P2-4: LOCAL_AGENT_QUOTA failover recycle preserves forkFallbackContext onto sibling account.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-r9-p2-4-quota-fork-'))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const seenWorkPrompts = []
    const sid = 'r9-p2-4-quota-fork-sess'
    records.set(sid, {
      route: 'local-claude-code',
      cliSessionId: 'parent-cli-id',
      forkFrom: true,
      forkFallbackContext: 'Fork context must survive cross-account quota failover.',
      model: 'claude-sonnet-4-6',
      cwd: home,
    })

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-claude-code' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => fakeEngine(route, async (session, blocks) => {
        const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
        if (route === 'local-claude-code') {
          // Simulate primary hitting quota before yielding any output.
          session.push({ type: 'error', error: { message: '⚠ Individual quota reached. Resets in 20m.' } })
          return
        }
        seenWorkPrompts.push(text)
        session.push({ type: 'text', text: 'work-with-fork-ok' })
        session.push({ type: 'done' })
      }),
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code', 'local-claude-code@work'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => { pool.markHealthy(route, { model, generation }) },
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      // Pre-populate live1 with in-memory applyForkFallback=true and overwrite record so ONLY
      // live1's in-memory forkFallbackContext (via stashCarriedState) can carry it across failover!
      const live1 = await adapter.liveFor({ sessionId: sid, provider: 'local-claude-code', model: 'claude-sonnet-4-6' })
      live1.applyForkFallback = true
      live1.forkFallbackContext = 'In-memory fork context must survive quota failover.'
      records.set(sid, { route: 'local-claude-code', model: 'claude-sonnet-4-6', cwd: home })
      // Keep applyForkFallback true on primary by making primary throw quota inside openLiveSession
      // (before prompt dispatch consumes forkFallback).
      const origOpen = adapter.openLiveSession.bind(adapter)
      adapter.openLiveSession = async (targetLive, ...rest) => {
        if (targetLive === live1) {
          throw Object.assign(new Error('⚠ Individual quota reached. Resets in 20m.'), { code: 'LOCAL_AGENT_QUOTA' })
        }
        return origOpen(targetLive, ...rest)
      }

      const chunks = await collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [{ id: 'qf1', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      }))
      assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'work-with-fork-ok')
      assert.equal(seenWorkPrompts.length, 1)
      assert.match(seenWorkPrompts[0], /In-memory fork context must survive quota failover\./)
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('concurrent switched stream during mid-openLiveSession on failover sibling pins and queues without killing Stream 1', async () => {
  // (a) Stream 1 opens on failover sibling local-claude-code@work (model-A) and pauses inside
  //     engine.open(); Stream 2 arrives for local-claude-code (model-B) -> must pin live1 and
  //     park in handoff instead of closing live1 with LOCAL_AGENT_EXIT, then switch cleanly.
  for (const stream1FailsOpen of [false, true]) {
    const home = mkdtempSync(join(tmpdir(), `dsb-mid-open-pin-${stream1FailsOpen ? 'fail' : 'ok'}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const promptsByRouteModel = []
    const openEntered = Promise.withResolvers()
    const releaseOpen = Promise.withResolvers()
    const sid = `mid-open-pin-${stream1FailsOpen ? 'fail' : 'ok'}-sess`

    // Cool down primary for model-A only so Stream 1 opens on @work while model-B is healthy on primary.
    pool.markExhausted('local-claude-code', { model: 'claude-haiku-4-5', error: { message: 'Resets in 20m' } })

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-claude-code' }],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
          promptsByRouteModel.push({ route, model, text })
          session.push({ type: 'text', text: `${route}:${model}:${text.includes('turn2') ? 't2' : 't1'}` })
          session.push({ type: 'done' })
        })
        const origOpen = eng.open.bind(eng)
        let pausedWorkOpen = false
        eng.open = async (sessionId, opts) => {
          if (route === 'local-claude-code@work' && !pausedWorkOpen) {
            pausedWorkOpen = true
            openEntered.resolve()
            await releaseOpen.promise
            if (stream1FailsOpen) throw new Error('simulated @work open failure')
          }
          return origOpen(sessionId, opts)
        }
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code', 'local-claude-code@work'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => pool.markHealthy(route, { model, generation }),
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'mo1', role: 'user', content: [{ type: 'text', text: 'turn1-on-work' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1],
      }))
      await openEntered.promise
      const live1 = adapter.live.get(sid)
      assert.equal(live1?.route, 'local-claude-code@work')
      assert.equal(live1?.state, 'idle')
      assert.equal(live1?.engineSession, undefined)
      assert.equal(live1?.activeStreams, 1)
      assert.ok((live1?.openingCount ?? 0) >= 1)

      // Stream 2 arrives for primary local-claude-code / model-B while Stream 1 is mid-open.
      const m2 = { id: 'mo2', role: 'user', content: [{ type: 'text', text: 'turn2-on-primary' }] }
      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [m1, m2],
      }))
      await waitUntil(() => live1.queue.some(entry => entry.handoff !== undefined), 'Stream 2 parked in handoff behind opening live1')
      await sleep(15)
      assert.equal(live1.dead, false, 'Stream 2 must NOT close live1 while Stream 1 is mid-openLiveSession')
      assert.equal(adapter.live.get(sid), live1)

      releaseOpen.resolve()
      if (stream1FailsOpen) {
        await assert.rejects(() => s1Promise, /simulated @work open failure/)
        const chunks2 = await Promise.race([
          s2Promise,
          sleep(2_000).then(() => { throw new Error('Stream 2 deadlocked after Stream 1 open failure') }),
        ])
        assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'local-claude-code:claude-opus-4-6:t2')
        assert.deepEqual(promptsByRouteModel.map(p => `${p.route}:${p.model}`), ['local-claude-code:claude-opus-4-6'])
      } else {
        const [chunks1, chunks2] = await Promise.race([
          Promise.all([s1Promise, s2Promise]),
          sleep(2_000).then(() => { throw new Error('Stream 1 or Stream 2 deadlocked after mid-open handoff') }),
        ])
        assert.equal(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'local-claude-code@work:claude-haiku-4-5:t1')
        assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'local-claude-code:claude-opus-4-6:t2')
        assert.deepEqual(
          promptsByRouteModel.map(p => `${p.route}:${p.model}`),
          ['local-claude-code@work:claude-haiku-4-5', 'local-claude-code:claude-opus-4-6'],
        )
      }
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('liveFor preserves forkFallbackContext, orphanedPending, and pendingContext across idle model switch, envOrArgsChanged, and cross-route recycle', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-livefor-carry-state-'))
  const records = new Map()
  let currentSecrets = { API_KEY: 'v1' }

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    idleCloseMs: 60_000,
    idleSessionCloseMs: 60_000,
    profiles: () => [{ id: 'work', name: 'Work', baseRoute: 'local-claude-code' }],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/claude',
    secretEnvForSession: () => currentSecrets,
    spawnEngine: (_kind, route) => fakeEngine(route, async (session) => {
      session.push({ type: 'done' })
    }),
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    // (a) Same-route idle model switch recycle.
    {
      const sid = 'carry-same-route-model'
      const live1 = await adapter.liveFor({ sessionId: sid, provider: 'local-claude-code', model: 'claude-haiku-4-5' })
      live1.applyForkFallback = true
      live1.forkFallbackContext = 'Fork fallback across idle model switch.'
      live1.orphanedPending = new Map([['orph-a1', { name: 'ask_user' }]])
      live1.pendingContext = [{ id: 'ctx-a1', text: 'staged-a1' }]

      const live2 = await adapter.liveFor({ sessionId: sid, provider: 'local-claude-code', model: 'claude-opus-4-6' })
      assert.notEqual(live2, live1)
      assert.equal(live2.applyForkFallback, true)
      assert.equal(live2.forkFallbackContext, 'Fork fallback across idle model switch.')
      assert.deepEqual([...(live2.orphanedPending?.entries() ?? [])], [['orph-a1', { name: 'ask_user' }]])
      assert.deepEqual(live2.pendingContext.map(e => e.id), ['ctx-a1'])
    }

    // (b) envOrArgsChanged recycle (secret rotation while pending + orphanedPending + applyForkFallback exist).
    {
      const sid = 'carry-env-changed'
      const live1 = await adapter.liveFor({ sessionId: sid, provider: 'local-claude-code', model: 'claude-sonnet-4-6' })
      live1.state = 'suspended'
      live1.applyForkFallback = true
      live1.forkFallbackContext = 'Fork fallback across envOrArgsChanged.'
      live1.orphanedPending = new Map([['orph-b0', { name: 'prev_tool' }]])
      live1.pending.set('pend-b1', { name: 'open_tool', resolve: () => {} })
      live1.pendingContext = [{ id: 'ctx-b1', text: 'staged-b1' }]

      currentSecrets = { API_KEY: 'v2' }
      const live2 = await adapter.liveFor({ sessionId: sid, provider: 'local-claude-code', model: 'claude-sonnet-4-6' })
      assert.notEqual(live2, live1)
      assert.equal(live2.applyForkFallback, true)
      assert.equal(live2.forkFallbackContext, 'Fork fallback across envOrArgsChanged.')
      assert.deepEqual(
        [...(live2.orphanedPending?.entries() ?? [])],
        [['orph-b0', { name: 'prev_tool' }], ['pend-b1', { name: 'open_tool' }]],
      )
      assert.deepEqual(live2.pendingContext.map(e => e.id), ['ctx-b1'])
    }

    // (c) Cross-route recycle + abort safety during closeLive().
    {
      const sid = 'carry-cross-route'
      const live1 = await adapter.liveFor({ sessionId: sid, provider: 'local-claude-code', model: 'claude-sonnet-4-6' })
      live1.applyForkFallback = true
      live1.forkFallbackContext = 'Fork fallback across cross-route failover.'
      live1.orphanedPending = new Map([['orph-c1', { name: 'bridge_tool' }]])
      live1.pendingContext = [{ id: 'ctx-c1', text: 'staged-c1' }]

      // Abort the first cross-route liveFor() right after closeLive() runs -> carried state must
      // remain stashed (not eagerly consumed) and land intact on the next liveFor()!
      const ac = new AbortController()
      const origCloseLive = adapter.closeLive.bind(adapter)
      let abortedOnce = false
      adapter.closeLive = async (target, opts) => {
        const res = await origCloseLive(target, opts)
        if (!abortedOnce && target === live1) {
          abortedOnce = true
          ac.abort(new DOMException('aborted during closeLive', 'AbortError'))
        }
        return res
      }
      await assert.rejects(
        () => adapter.liveFor({ sessionId: sid, provider: 'local-claude-code@work', model: 'claude-sonnet-4-6', signal: ac.signal }),
        err => err?.name === 'AbortError',
      )
      adapter.closeLive = origCloseLive

      const live2 = await adapter.liveFor({ sessionId: sid, provider: 'local-claude-code@work', model: 'claude-sonnet-4-6' })
      assert.notEqual(live2, live1)
      assert.equal(live2.route, 'local-claude-code@work')
      assert.equal(live2.applyForkFallback, true)
      assert.equal(live2.forkFallbackContext, 'Fork fallback across cross-route failover.')
      assert.deepEqual([...(live2.orphanedPending?.entries() ?? [])], [['orph-c1', { name: 'bridge_tool' }]])
      assert.deepEqual(live2.pendingContext.map(e => e.id), ['ctx-c1'])
    }
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('carried pendingFollowups handoff wakes cleanly when an unowned suspended live ends with empty live.queue', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r11-p1-1-carried-ended-'))
  const records = new Map()
  let live1Session
  let live2Session
  let live2Ref
  let openCount = 0
  const live1Started = Promise.withResolvers()
  const stream2PausedOnLive2 = Promise.withResolvers()
  const releaseStream2OnLive2 = Promise.withResolvers()
  const sid = 'r11-p1-1-carried-ended-sess'

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    callBatchWindowMs: 0,
    idleCloseMs: 60_000,
    idleSessionCloseMs: 60_000,
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/claude',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session, blocks) => {
        const model = eng.opens.at(-1)?.opts?.model
        const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
        openCount += 1
        if (openCount === 1) {
          live1Session = session
          session.push({ type: 'text', text: 't1-out' })
          live1Started.resolve()
          return
        }
        if (text.includes('seed-suspended-live2')) {
          live2Session = session
          session.push({ type: 'call', name: 'ask_user', args: {}, dshCallId: 'susp_call_2' })
          return
        }
        session.push({ type: 'text', text: `woke-s3:${model}` })
        session.push({ type: 'done' })
      })
      eng.canSteer = () => true
      eng.steer = async () => {}
      return eng
    },
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const m1 = { id: 'ce1', role: 'user', content: [{ type: 'text', text: 'turn-1' }] }
    const s1Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-claude-code',
      model: 'claude-haiku-4-5',
      messages: [m1],
    }))
    await live1Started.promise
    const live1 = adapter.live.get(sid)
    await waitUntil(() => live1.waiters.length === 1, 'Stream 1 draining live1')

    // Queue Stream 2 (M2) and Stream 3 (M3, non-interrupt) behind live1.
    const s2Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-claude-code',
      model: 'claude-opus-4-6',
      messages: [m1, { id: 'ce2', role: 'user', content: [{ type: 'text', text: 'turn-2' }] }],
    }))
    await waitUntil(() => live1.queue.length === 1, 'Stream 2 queued')

    const s3Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-claude-code',
      model: 'claude-sonnet-4-6',
      messages: [m1, { id: 'ce3', role: 'user', content: [{ type: 'text', text: 'turn-3' }] }],
    }))
    await waitUntil(() => live1.queue.length === 2, 'Stream 3 queued behind Stream 2')

    // Right when Stream 2 closes live1 and re-enters stream() carrying [entry3] in pendingFollowups,
    // seed a fresh suspended live2 (pending.size === 1, live2.queue EMPTY) before Stream 2 acquires live2,
    // then pause Stream 2 in ensureMcp so live2 emits `done` while activeStreams === 1.
    const origCloseLive = adapter.closeLive.bind(adapter)
    let seededLive2 = false
    adapter.closeLive = async (target, opts) => {
      const res = await origCloseLive(target, opts)
      if (!seededLive2 && target === live1) {
        seededLive2 = true
        const seedP = collectStream(adapter.stream({
          sessionId: sid,
          provider: 'local-claude-code',
          model: 'claude-opus-4-6',
          messages: [{ id: 'ce_seed', role: 'user', content: [{ type: 'text', text: 'seed-suspended-live2' }] }],
        }))
        await waitUntil(() => adapter.live.get(sid) !== undefined && live2Session !== undefined, 'live2 seeded')
        live2Ref = adapter.live.get(sid)
        live2Ref.pending.set('susp_call_2', { name: 'ask_user', resolve: () => {} })
        await seedP
        assert.equal(live2Ref.state, 'suspended')
        assert.equal(live2Ref.pending.size, 1)
        assert.equal(live2Ref.queue.length, 0)
      }
      return res
    }
    const origEnsureMcp = adapter.ensureMcp.bind(adapter)
    let pausedStream2 = false
    adapter.ensureMcp = async (target, ...rest) => {
      if (!pausedStream2 && live2Ref !== undefined && target === live2Ref) {
        pausedStream2 = true
        stream2PausedOnLive2.resolve()
        await releaseStream2OnLive2.promise
        throw new Error('stream 2 aborted before drain on live2')
      }
      return origEnsureMcp(target, ...rest)
    }

    // Finish Turn 1 -> Stream 2 wakes carrying [entry3] in pendingFollowups and attaches to suspended live2.
    live1Session.push({ type: 'done' })
    await s1Promise
    await stream2PausedOnLive2.promise
    assert.equal(live2Ref.queue.length, 0, 'live2.queue must be empty (entry3 lives only in Stream 2 pendingFollowups)')

    // While Stream 2 holds activeStreams=1, live2 CLI terminates with done -> buffered in live2.events.
    live2Session.push({ type: 'done' })
    await waitUntil(() => live2Ref.events.some(e => e?.type === 'done'), 'done buffered in live2.events')
    assert.equal(live2Ref.state, 'suspended')

    // Fail Stream 2 -> finally drops activeStreams to 0 with empty live2.queue and [entry3] in pendingFollowups ->
    // must settle live2 and wake Stream 3 cleanly instead of requeuing entry3 onto deadlocked live2!
    releaseStream2OnLive2.resolve()
    await assert.rejects(() => s2Promise, /stream 2 aborted before drain on live2/)

    const chunks3 = await Promise.race([
      s3Promise,
      sleep(2_000).then(() => { throw new Error('Stream 3 deadlocked in carried pendingFollowups on ended suspended live') }),
    ])
    assert.equal(chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'woke-s3:claude-sonnet-4-6')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('aborted post-switch stream arriving while Stream A drains live throws AbortError without touching Stream A state or stopTurn', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r11-p1-2-abort-post-switch-'))
  const records = new Map()
  let turn1Session
  let streamAFollowupRan = false
  let stopTurnCalls = 0
  const turn1Started = Promise.withResolvers()
  const sid = 'r11-p1-2-abort-post-switch-sess'

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    idleCloseMs: 60_000,
    idleSessionCloseMs: 60_000,
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/claude',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session, blocks) => {
        const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
        if (text.includes('streamA-turn1')) {
          turn1Session = session
          session.push({ type: 'text', text: 'streamA-part1-' })
          turn1Started.resolve()
          return
        }
        if (text.includes('streamA-queued-next')) {
          streamAFollowupRan = true
          session.push({ type: 'text', text: 'streamA-queued-ok' })
          session.push({ type: 'done' })
          return
        }
        session.push({ type: 'text', text: 'unexpected-streamB' })
        session.push({ type: 'done' })
      })
      eng.canSteer = () => true
      eng.steer = async () => {}
      return eng
    },
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const m1 = { id: 'ab_m1', role: 'user', content: [{ type: 'text', text: 'streamA-turn1' }] }
    const sAPromise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-claude-code',
      model: 'claude-sonnet-4-6',
      messages: [m1],
    }))
    await turn1Started.promise
    const live1 = adapter.live.get(sid)
    await waitUntil(() => live1.waiters.length === 1, 'Stream A actively draining live1')
    live1.turnConfirmed = true
    live1.orphanedPending = new Map([['orph-keep', { name: 'keep_tool' }]])
    const ownedEntry = {
      blocks: [{ type: 'text', text: 'streamA-queued-next' }],
      ownerStream: live1.drainOwner,
      targetModel: 'claude-sonnet-4-6',
      requestedRoute: 'local-claude-code',
    }
    live1.queue.push(ownedEntry)
    assert.equal(live1.handed, 'ab_m1')

    const origStopTurn = adapter.stopTurn.bind(adapter)
    adapter.stopTurn = (...args) => {
      stopTurnCalls += 1
      return origStopTurn(...args)
    }

    // Abort Stream B's signal right as openLiveSession finishes (so sendInput sees signal.aborted
    // and returns { started: false, queued: false } without calling onQueued).
    const acB = new AbortController()
    const origOpen = adapter.openLiveSession.bind(adapter)
    let abortedStreamB = false
    adapter.openLiveSession = async (target, sessionId, opts, extra) => {
      const res = await origOpen(target, sessionId, opts, extra)
      if (!abortedStreamB && opts.model === 'claude-opus-4-6') {
        abortedStreamB = true
        acB.abort(new DOMException('aborted before sendInput', 'AbortError'))
      }
      return res
    }

    await assert.rejects(
      () => collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        signal: acB.signal,
        messages: [m1, { id: 'ab_m2', role: 'user', content: [{ type: 'text', text: 'streamB-aborted' }] }],
      })),
      err => err?.name === 'AbortError',
    )

    assert.equal(abortedStreamB, true)
    assert.equal(stopTurnCalls, 0, 'aborted post-switch Stream B must NEVER call stopTurn on Stream A')
    assert.equal(live1.handed, 'ab_m1', 'aborted post-switch Stream B must NEVER advance live.handed')
    assert.equal(live1.orphanedPending?.has('orph-keep'), true, 'aborted post-switch Stream B must NEVER clear live.orphanedPending')
    assert.deepEqual(live1.queue, [ownedEntry], 'aborted post-switch Stream B must NEVER hijack or mutate Stream A queue')
    assert.equal(ownedEntry.targetModel, 'claude-sonnet-4-6')
    assert.equal(live1.waiters.length, 1, 'aborted post-switch Stream B must NEVER enter Stream A drain()')

    turn1Session.push({ type: 'text', text: 'part2-' })
    turn1Session.push({ type: 'done' })
    const chunksA = await sAPromise
    assert.equal(streamAFollowupRan, true)
    assert.equal(chunksA.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'streamA-part1-part2-streamA-queued-ok')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('resuming a suspended live with a parked foreign handoff inserts own queued followup ahead of it without dropping either stream', async () => {
  for (const stream3Model of ['claude-opus-4-6', 'claude-haiku-4-5']) {
    const home = mkdtempSync(join(tmpdir(), `dsb-r12-p1-own-ahead-${stream3Model}-`))
    const records = new Map()
    const promptsByModel = []
    let turn1Session
    const sid = `r12-p1-own-ahead-${stream3Model}-sess`

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      callBatchWindowMs: 0,
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
          promptsByModel.push({ model, text })
          if (model === 'claude-haiku-4-5' && text.includes('seed-turn1')) {
            turn1Session = session
            session.push({ type: 'call', name: 'approve_agent_action', args: {}, dshCallId: 'oa_call_1' })
            return
          }
          const tag = text.includes('stream3-own-followup') ? 's3' : text.includes('stream2-foreign') ? 's2' : 'other'
          session.push({ type: 'text', text: `${model}:${tag}` })
          session.push({ type: 'done' })
        })
        eng.canSteer = () => true
        eng.steerDropsInput = () => true
        eng.steer = async () => {}
        return eng
      },
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'oa1', role: 'user', content: [{ type: 'text', text: 'seed-turn1' }] }
      const s0Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1],
      }))
      await waitUntil(() => adapter.live.get(sid) !== undefined && turn1Session !== undefined, 'live1 ready')
      const live1 = adapter.live.get(sid)
      live1.pending.set('oa_call_1', {
        name: 'approve_agent_action',
        resolve: () => {
          setTimeout(() => {
            turn1Session.push({ type: 'text', text: 't1-resumed-' })
            turn1Session.push({ type: 'done' })
          }, 15)
        },
      })
      await s0Promise
      assert.equal(live1.state, 'suspended')

      // Stream 2 (foreign, M2) arrives first on the suspended live and parks a foreign handoff entry2.
      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-sonnet-4-6',
        messages: [m1, { id: 'oa2', role: 'user', content: [{ type: 'text', text: 'stream2-foreign' }] }],
      }))
      await waitUntil(() => live1.queue.length === 1 && live1.queue[0].handoff !== undefined, 'entry2 parked in live1.queue')
      const entry2 = live1.queue[0]

      // Stream 3 resumes oa_call_1 AND carries its own followup prompt (stream3-own-followup) on stream3Model
      // (both switching to M2 claude-opus-4-6 AND non-switching on M1 claude-haiku-4-5).
      const t1 = { id: 'oat1', role: 'tool', toolCallId: 'oa_call_1', content: [{ type: 'text', text: '{"decision":"allow"}' }] }
      const m3 = { id: 'oa3', role: 'user', content: [{ type: 'text', text: 'stream3-own-followup' }] }
      const s3Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: stream3Model,
        messages: [m1, t1, m3],
      }))

      // Stream 3's non-handoff entry3 must be inserted ahead of parked foreign handoff entry2.
      await waitUntil(() => live1.queue.length === 2, 'entry3 queued alongside entry2')
      assert.equal(live1.queue[0].handoff, undefined, `${stream3Model}: own non-handoff entry3 must sit at index 0`)
      assert.equal(live1.queue[1], entry2, `${stream3Model}: foreign handoff entry2 must remain behind entry3`)

      const [chunks3, chunks2] = await Promise.race([
        Promise.all([s3Promise, s2Promise]),
        sleep(2_000).then(() => { throw new Error(`${stream3Model}: Stream 2 or Stream 3 deadlocked`) }),
      ])
      assert.equal(
        chunks3.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
        `t1-resumed-${stream3Model}:s3`,
        `${stream3Model}: Stream 3 own followup must NOT be dropped and must run on ${stream3Model}`,
      )
      assert.equal(
        chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
        'claude-sonnet-4-6:s2',
        `${stream3Model}: foreign handoff Stream 2 must wake and complete cleanly`,
      )
      if (stream3Model !== 'claude-haiku-4-5') {
        assert.equal(
          promptsByModel.some(p => p.model === 'claude-haiku-4-5' && p.text.includes('stream3-own-followup')),
          false,
          'switching Stream 3 followup must never dispatch onto old model M1',
        )
      }
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})

test('ACP interruptAcpSwitch parking under concurrent claim cancels old ACP turn and engages loopback gate instead of waking with real tool output', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-r12-p2-acp-defer-cancel-'))
  const records = new Map()
  const resolvedToolPayloads = []
  let cancelCalls = 0
  let m1Session
  const sid = 'r12-p2-acp-defer-cancel-sess'

  const adapter = new LocalAgentAdapter({
    home,
    rt: { warn() {} },
    callBatchWindowMs: 0,
    idleCloseMs: 60_000,
    idleSessionCloseMs: 60_000,
    profiles: () => [],
    customAgents: () => [],
    findExecutable: () => '/usr/bin/agy',
    spawnEngine: (_kind, route) => {
      const eng = fakeEngine(route, async (session, blocks) => {
        const model = eng.opens.at(-1)?.opts?.model
        const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
        if (model === 'gemini-4-neon') {
          m1Session = session
          session.push({ type: 'call', name: 'fetch_data', args: {}, dshCallId: 'dc_call_1' })
          return
        }
        session.push({ type: 'text', text: `ran:${model}:${text.includes('steer-switch') ? 's1' : 's2'}` })
        session.push({ type: 'done' })
      })
      eng.canSteer = () => true
      eng.cancel = () => { cancelCalls += 1 }
      return eng
    },
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    presetFor: () => 'workspace-write',
    cwdFor: async () => home,
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    toolsFor: () => [],
  })

  try {
    const m1 = { id: 'dc1', role: 'user', content: [{ type: 'text', text: 'start' }] }
    const s0Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-antigravity',
      model: 'gemini-4-neon',
      messages: [m1],
    }))
    await waitUntil(() => adapter.live.get(sid) !== undefined && m1Session !== undefined, 'live1 ready')
    const live1 = adapter.live.get(sid)
    live1.pending.set('dc_call_1', {
      name: 'fetch_data',
      resolve: (payload) => { resolvedToolPayloads.push(payload) },
    })
    await s0Promise
    assert.equal(live1.state, 'suspended')

    // Concurrent Stream 2 holds activeStreams=1 in openLiveSession (without owning drain).
    const s2InOpen = Promise.withResolvers()
    const releaseS2Open = Promise.withResolvers()
    const origOpen = adapter.openLiveSession.bind(adapter)
    let pausedS2 = false
    adapter.openLiveSession = async (target, s, opts, extra) => {
      if (!pausedS2 && target === live1 && opts.model === 'claude-sonnet-4-6') {
        pausedS2 = true
        s2InOpen.resolve()
        await releaseS2Open.promise
      }
      return origOpen(target, s, opts, extra)
    }

    const s2Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-antigravity',
      model: 'claude-sonnet-4-6',
      messages: [m1, { id: 'dc_s2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'sibling-s2' }] }],
    }))
    await s2InOpen.promise
    assert.equal(live1.drainOwner, undefined)

    // Stream 1 brings tool result for dc_call_1 + human steer on M2 -> parks with interruptAcpSwitch === true.
    const t1 = { id: 'dct1', role: 'tool', toolCallId: 'dc_call_1', content: [{ type: 'text', text: 'REAL-SECRET-TOOL-OUTPUT' }] }
    const s1Promise = collectStream(adapter.stream({
      sessionId: sid,
      provider: 'local-antigravity',
      model: 'claude-opus-4-6-thinking',
      messages: [m1, t1, { id: 'dc_s1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer-switch' }] }],
    }))
    await waitUntil(() => live1.queue.length === 1 && live1.queue[0].interruptAcpSwitch === true, 'Stream 1 parked with interruptAcpSwitch')

    // Before Stream 2 even releases, the doomed old ACP process must already be cancelled and gated,
    // and dc_call_1 must have received { isError: true, text: 'interrupted by user' } — NEVER real tool output!
    assert.equal(cancelCalls, 1, 'old ACP turn must receive engine.cancel() when interruptAcpSwitch parks')
    assert.equal(live1.mcpGate?.reason, 'interrupted by user', 'loopback gate must be engaged on doomed old ACP live')
    assert.deepEqual(
      resolvedToolPayloads,
      [{ text: 'interrupted by user', isError: true }],
      'deferredInterruptPending must resolve with interrupted error rather than real tool output',
    )

    releaseS2Open.resolve()
    const [chunks1, chunks2] = await Promise.race([
      Promise.all([s1Promise, s2Promise]),
      sleep(2_000).then(() => { throw new Error('ACP interruptAcpSwitch streams hung') }),
    ])
    assert.equal(chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ran:claude-opus-4-6-thinking:s1')
    assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ran:claude-sonnet-4-6:s2')
  } finally {
    await adapter.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('parkBeforeOpen never falls into drain() when an unopened pinned live dies between liveFor() and parkBeforeOpen', async () => {
  for (const withCloseFailure of [false, true]) {
    const home = mkdtempSync(join(tmpdir(), `dsb-r13-p1-dead-park-${withCloseFailure ? 'fail' : 'clean'}-`))
    const clock = Date.parse('2026-12-10T06:00:00.000Z')
    const pool = new QuotaFailoverPool({ now: () => clock })
    const records = new Map()
    const healthyCalls = []
    let drainCallsOnDeadLive = 0
    const openEntered = Promise.withResolvers()
    const releaseOpen = Promise.withResolvers()
    const sid = `r13-p1-dead-park-${withCloseFailure ? 'fail' : 'clean'}-sess`

    const adapter = new LocalAgentAdapter({
      home,
      rt: { warn() {} },
      idleCloseMs: 60_000,
      idleSessionCloseMs: 60_000,
      profiles: () => [],
      customAgents: () => [],
      findExecutable: () => '/usr/bin/claude',
      spawnEngine: (_kind, route) => {
        const eng = fakeEngine(route, async (session, blocks) => {
          const model = eng.opens.at(-1)?.opts?.model
          const text = Array.isArray(blocks) ? blocks.map(b => b.text ?? '').join('\n') : String(blocks ?? '')
          session.push({ type: 'text', text: `ok:${model}:${text.includes('turn2') ? 't2' : 't1'}` })
          session.push({ type: 'done' })
        })
        const origOpen = eng.open.bind(eng)
        let pausedFirst = false
        eng.open = async (sessionId, opts) => {
          if (!pausedFirst && opts.model === 'claude-haiku-4-5') {
            pausedFirst = true
            openEntered.resolve()
            await releaseOpen.promise
            throw new Error('stream 1 open aborted')
          }
          return origOpen(sessionId, opts)
        }
        return eng
      },
      resolveQuotaRoute: (requestedRoute, opts) => pool.selectRoute(requestedRoute, {
        ...opts,
        candidates: ['local-claude-code'],
        signInState: () => true,
      }),
      quotaEpochOf: (route, opts) => pool.generationOf(route, opts),
      onQuotaExhausted: (route, { model, error } = {}) => { pool.markExhausted(route, { model, error }) },
      onQuotaHealthy: (route, { model, generation } = {}) => {
        healthyCalls.push({ route, model })
        pool.markHealthy(route, { model, generation })
      },
      onQuotaFailover: () => {},
      record: id => records.get(id),
      saveRecord: (id, rec) => records.set(id, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => home,
      probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
      toolsFor: () => [],
    })

    try {
      const m1 = { id: 'dp1', role: 'user', content: [{ type: 'text', text: 'turn1' }] }
      const s1Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-haiku-4-5',
        messages: [m1],
      }))
      await openEntered.promise
      const live1 = adapter.live.get(sid)
      assert.equal(live1?.model, 'claude-haiku-4-5')
      assert.equal(live1?.engineSession, undefined)
      assert.equal(live1?.state, 'idle')

      // Intercept Stream 2's liveFor() return: right as liveFor() returns live1 (before parkBeforeOpen runs),
      // close live1 synchronously (setting live1.dead = true while activeStreams === 2 and openingCount >= 1)
      // and release Stream 1's open so closeLive completes cleanly.
      const origLiveFor = adapter.liveFor.bind(adapter)
      let killedOnce = false
      let closePromise
      adapter.liveFor = async (opts, preset, extra) => {
        const target = await origLiveFor(opts, preset, extra)
        if (!killedOnce && opts.model === 'claude-opus-4-6' && target === live1) {
          killedOnce = true
          closePromise = withCloseFailure
            ? adapter.closeLive(live1, { error: Object.assign(new Error('process crashed during open'), { code: 'LOCAL_AGENT_EXIT' }) })
            : adapter.closeLive(live1, { idle: true })
          assert.equal(live1.dead, true)
          releaseOpen.resolve()
        }
        return target
      }
      const origDrain = adapter.drain.bind(adapter)
      adapter.drain = function wrappedDrain(target, ...rest) {
        if (target === live1) drainCallsOnDeadLive += 1
        return origDrain(target, ...rest)
      }

      const m2 = { id: 'dp2', role: 'user', content: [{ type: 'text', text: 'turn2' }] }
      const s2Promise = collectStream(adapter.stream({
        sessionId: sid,
        provider: 'local-claude-code',
        model: 'claude-opus-4-6',
        messages: [m1, m2],
      }))

      if (withCloseFailure) {
        await assert.rejects(() => s2Promise, err => err?.code === 'LOCAL_AGENT_EXIT' && /process crashed during open/.test(err.message))
        assert.equal(drainCallsOnDeadLive, 0, 'Stream 2 must NEVER enter drain() on dead live1 with closeFailure')
        assert.deepEqual(healthyCalls, [], 'Stream 2 must NOT call onQuotaHealthy on dead live1')
      } else {
        const chunks2 = await Promise.race([
          s2Promise,
          sleep(2_000).then(() => { throw new Error('Stream 2 hung instead of recycling dead pinned live1') }),
        ])
        assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ok:claude-opus-4-6:t2')
        assert.equal(drainCallsOnDeadLive, 0, 'Stream 2 must NEVER enter drain() on dead live1')
        assert.equal(
          healthyCalls.some(c => c.model === 'claude-haiku-4-5'),
          false,
          'Stream 2 must NEVER report onQuotaHealthy for dead old model claude-haiku-4-5',
        )
        assert.ok(healthyCalls.some(c => c.model === 'claude-opus-4-6'))
      }

      await closePromise
      await assert.rejects(() => s1Promise)
    } finally {
      await adapter.dispose()
      rmSync(home, { recursive: true, force: true })
    }
  }
})
