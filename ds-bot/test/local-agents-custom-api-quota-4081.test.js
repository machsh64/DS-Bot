import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { fakeContext } from './fake-ctx.js'

const CUSTOM_CODEX_TOML = `model_provider = "custom"

[model_providers.custom]
name = "ThirdParty"
base_url = "https://api.tokenplus.cn/v1"
requires_openai_auth = false
`
const OFFICIAL_CODEX_TOML = 'model_provider = "openai"\n'
const CUSTOM_CLAUDE_SETTINGS = JSON.stringify({
  env: {
    ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
    ANTHROPIC_AUTH_TOKEN: 'third-party-token',
  },
})
const OFFICIAL_CLAUDE_SETTINGS = JSON.stringify({ env: {} })

let mtimeTick = 0
function writeFresh(file, content) {
  writeFileSync(file, content)
  mtimeTick += 2
  const stamp = new Date(Date.now() + mtimeTick * 1000)
  utimesSync(file, stamp, stamp)
}

function makeShim(root, name) {
  const file = join(root, `${name}.mjs`)
  writeFileSync(file, '#!/usr/bin/env node\nprocess.exit(0)\n', { mode: 0o755 })
  chmodSync(file, 0o755)
  if (process.platform === 'win32') {
    const cmd = `${file}.cmd`
    writeFileSync(cmd, `@ECHO off\r\n"${process.execPath}" "${file}" %*\r\n`)
    return cmd
  }
  return file
}

function withProcessEnv(t, env) {
  const backup = {}
  for (const key of Object.keys(env)) backup[key] = process.env[key]
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (backup[key] === undefined) delete process.env[key]
      else process.env[key] = backup[key]
    }
  })
}

async function collectText(iterable) {
  let out = ''
  for await (const chunk of iterable) {
    if (chunk?.type === 'text' && typeof chunk.text === 'string') out += chunk.text
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
  }
  return out
}

function makeFakeSession(route, seq) {
  const events = []
  const waiters = []
  return {
    acpSessionId: `${route}-sess-${seq}`,
    cliSessionId: `${route}-cli-${seq}`,
    dead: false,
    pendingToolUses: new Set(),
    pendingPermissions: new Map(),
    pendingHooks: new Map(),
    cancel() {},
    push(event) {
      const w = waiters.shift()
      if (w !== undefined) w(event)
      else events.push(event)
    },
    next() {
      return events.length > 0 ? Promise.resolve(events.shift()) : new Promise(resolve => waiters.push(resolve))
    },
  }
}

function patchPrototypeEngine(t, Proto, handler) {
  const saved = {
    open: Proto.open,
    prompt: Proto.prompt,
    steer: Proto.steer,
    compact: Proto.compact,
    closeSession: Proto.closeSession,
    close: Proto.close,
    forget: Proto.forget,
    abortSession: Proto.abortSession,
    readRateLimits: Proto.readRateLimits,
    listModels: Proto.listModels,
    fork: Proto.fork,
  }
  let seq = 0
  Proto.open = async function open(_sessionId, opts) {
    const sess = makeFakeSession(this.route, ++seq)
    if (opts?.customProvider !== undefined) {
      sess.customProvider = opts.customProvider
      this.lastCustomProvider = opts.customProvider
    }
    if (typeof opts?.cwd === 'string' && opts.cwd !== '') {
      sess.quotaCwd = opts.cwd
      this.lastQuotaCwd = opts.cwd
    }
    if (opts?.resumeId) {
      sess.acpSessionId = opts.resumeId
      sess.cliSessionId = opts.resumeId
      sess.resumed = true
    }
    handler.onOpen?.(this, sess, opts)
    return sess
  }
  Proto.prompt = async function prompt(session, blocks, opts) {
    await handler.onPrompt(this, session, blocks, opts)
  }
  if (handler.onSteer !== undefined) {
    Proto.steer = async function steer(session, blocks, opts) {
      await handler.onSteer(this, session, blocks, opts)
    }
  }
  if (handler.onCompact !== undefined) {
    Proto.compact = function compact(session, opts) {
      return handler.onCompact(this, session, opts)
    }
  }
  if (handler.onListModels !== undefined) {
    Proto.listModels = async function listModels(opts) {
      return await handler.onListModels(this, opts)
    }
  }
  if (handler.onFork !== undefined) {
    Proto.fork = async function fork(...args) {
      return await handler.onFork(this, ...args)
    }
  }
  Proto.closeSession = async function closeSession(session) {
    session.dead = true
    handler.onCloseSession?.(this, session)
  }
  Proto.close = async function close() {
    handler.onClose?.(this)
  }
  Proto.forget = function forget() {}
  Proto.abortSession = function abortSession() {}
  if (Proto === CodexEngine.prototype) {
    Proto.readRateLimits = async function readRateLimits() {
      return handler.onReadRateLimits?.(this)
    }
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete Proto[k]
      else Proto[k] = v
    }
  })
}

async function setupHost(t, {
  codexConfig,
  claudeSettings,
  profiles = [],
  bots = {},
  signInMap = {},
  probeSignIn,
  engineKey = 'local-codex-cli',
  version = '9.9.9',
  now,
  skipFreshList = false,
  onProbeVersion,
  releaseKickoff,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-4081-host-'))
  const home = join(root, 'bot-home')
  const codexHome = join(root, 'codex-home')
  const claudeHome = join(root, 'claude-home')
  mkdirSync(home, { recursive: true })
  mkdirSync(codexHome, { recursive: true })
  mkdirSync(claudeHome, { recursive: true })
  if (codexConfig !== undefined) writeFresh(join(codexHome, 'config.toml'), codexConfig)
  if (claudeSettings !== undefined) writeFresh(join(claudeHome, 'settings.json'), claudeSettings)

  withProcessEnv(t, { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome, OPENAI_BASE_URL: undefined })

  const savedEngines = {}
  const keys = Array.isArray(engineKey) ? engineKey : [engineKey]
  for (const key of keys) {
    savedEngines[key] = ENGINES[key]
    const shim = makeShim(root, key)
    ENGINES[key] = { ...ENGINES[key], command: shim, commands: [shim] }
  }
  t.after(() => {
    for (const [key, val] of Object.entries(savedEngines)) ENGINES[key] = val
  })

  const owner = new Context()
  const llm = new LlmRuntime(owner)
  let capturedAdapter
  const origRegister = llm.registerAdapter.bind(llm)
  llm.registerAdapter = (routes, adapter, opts) => {
    capturedAdapter = adapter
    return origRegister(routes, adapter, opts)
  }
  const ctx = fakeContext({ services: { llm } })
  const realEffect = ctx.effect?.bind(ctx)
  ctx.effect = (fn, label) => (realEffect ? realEffect(fn, label) : fn())

  const saves = []
  const rt = {
    ctx,
    home,
    state: {
      bots,
      rooms: {},
      agents: {},
      localAgents: { custom: [], profiles, retiredProfiles: [], sessions: {} },
    },
    save: async () => { saves.push(Date.now()) },
    catalog: async () => [],
    teamTools: [],
    selfOf: () => undefined,
    botOf: id => bots[id],
    roomOf: () => undefined,
    groupOwners: new Map(),
    permissionCatalog: () => ({ defaultPreset: 'workspace-write' }),
    isBotSession: () => true,
    teamFolder: () => root,
    ...(releaseKickoff === undefined ? {} : { releaseKickoff }),
  }
  t.after(async () => {
    try {
      await ctx.dispose()
      await owner.fiber.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  installLocalAgents(rt, {
    ...(now === undefined ? {} : { now }),
    probeVersion: async (...args) => {
      onProbeVersion?.(...args)
      return { ok: true, version }
    },
    probeSignIn: async (exe, check, opts) => {
      if (typeof probeSignIn === 'function') return probeSignIn(exe, check, opts)
      const dir = opts?.extraEnv?.CODEX_HOME ?? opts?.extraEnv?.CLAUDE_CONFIG_DIR
      if (dir && Object.hasOwn(signInMap, dir)) return signInMap[dir]
      return true
    },
  })
  if (skipFreshList) {
    await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true })
  } else {
    await rt.localAgentsEndpoint('local-agents', {})
  }
  assert.ok(capturedAdapter, 'installLocalAgents must register LocalAgentAdapter')
  return { root, home, codexHome, claudeHome, llm, adapter: capturedAdapter, rt, saves }
}

const exhaustedCodexPayload = (futureEpochSec = Math.floor(Date.now() / 1000) + 3600) => ({
  rateLimits: {
    limitId: 'codex',
    planType: 'plus',
    primary: { usedPercent: 100, resetsAt: futureEpochSec, windowDurationMins: 300 },
  },
})

const exhaustedClaudeEvent = (futureEpochMs = Date.now() + 3_600_000) => ({
  rateLimitType: 'five_hour',
  utilization: 1,
  resetsAt: futureEpochMs,
})

test('Codex custom API route ignores exhausted official meter (100% + future resetAt) and dispatches every turn (#4081)', async (t) => {
  const calls = []
  let capturedOnQuotaUpdate
  patchPrototypeEngine(t, CodexEngine.prototype, {
    onOpen(engine) { capturedOnQuotaUpdate = engine.onQuotaUpdate },
    async onPrompt(engine, session) {
      calls.push(engine.route)
      // Simulate an exhausted official ChatGPT rateLimits push arriving during a custom-API turn.
      engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload())
      session.push({ type: 'text', text: 'ok-from-proxy' })
      session.push({ type: 'done' })
    },
  })
  const { adapter, rt } = await setupHost(t, { codexConfig: CUSTOM_CODEX_TOML })

  const reply1 = await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's1', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }))
  assert.equal(reply1, 'ok-from-proxy')
  assert.equal(typeof capturedOnQuotaUpdate, 'function')
  capturedOnQuotaUpdate('local-codex-cli', exhaustedCodexPayload())

  const reply2 = await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's1', messages: [{ role: 'user', content: [{ type: 'text', text: 'again' }] }] }))
  assert.equal(reply2, 'ok-from-proxy')
  assert.deepEqual(calls, ['local-codex-cli', 'local-codex-cli'])

  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(entry => entry.route === 'local-codex-cli')
  assert.equal(codex.supportsQuota, false)
  assert.equal(codex.quota, null)
  assert.equal(codex.cooldown, null)

  const quota = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli' })
  assert.equal(quota.status, 'unsupported')
  assert.equal(quota.unsupportedReason, 'custom-provider')

  const bulk = await rt.localAgentsEndpoint('local-agent-quotas', { cachedOnly: true })
  assert.equal(Object.hasOwn(bulk.quotas, 'local-codex-cli'), false)
})

test('Codex proxy 429 surfaces honestly on the failing turn without arming cooldown that blocks subsequent stream() or ask() (#3926)', async (t) => {
  let attempt = 0
  const calls = []
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      attempt += 1
      calls.push({ route: engine.route, attempt })
      if (attempt === 1 || attempt === 3) {
        session.push({ type: 'error', error: Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429 }) })
        return
      }
      session.push({ type: 'text', text: `recovered-${attempt}` })
      session.push({ type: 'done' })
    },
  })
  const { adapter, rt } = await setupHost(t, { codexConfig: CUSTOM_CODEX_TOML })

  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-proxy', messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  // Next stream turn must reach the proxy immediately instead of being pre-blocked.
  const recovered = await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-proxy', messages: [{ role: 'user', content: [{ type: 'text', text: 'second' }] }] }))
  assert.equal(recovered, 'recovered-2')

  // Same for ask() after a transient 429.
  await assert.rejects(
    () => rt.localAgentAsk('s-proxy', { route: 'local-codex-cli', model: 'default', system: 'sys', prompt: 'p1' }),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  const askOk = await rt.localAgentAsk('s-proxy', { route: 'local-codex-cli', model: 'default', system: 'sys', prompt: 'p2' })
  assert.equal(askOk, 'recovered-4')
  assert.equal(calls.length, 4)
})

test('Official direct Codex route still arms passive and active quota cooldowns', async (t) => {
  let calls = 0
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      calls += 1
      engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload())
      session.push({ type: 'text', text: 'official-ok' })
      session.push({ type: 'done' })
    },
  })
  const { adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML })

  assert.equal(
    await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-off', messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }] })),
    'official-ok',
  )
  assert.equal(calls, 1)

  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-off', messages: [{ role: 'user', content: [{ type: 'text', text: 'second' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(calls, 1, 'official route must stay pre-blocked by exhausted meter')

  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(entry => entry.route === 'local-codex-cli')
  assert.equal(codex.supportsQuota, true)
  assert.equal(codex.cooldown?.coolingDown, true)
})

test('Switching a cooled route to custom API immediately unblocks only that exact route and leaves official sibling blocked', async (t) => {
  let calls = []
  let failOfficial = true
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      calls.push(engine.route)
      if (failOfficial) {
        engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload())
        session.push({ type: 'error', error: Object.assign(new Error('429 quota exceeded'), { status: 429 }) })
        return
      }
      session.push({ type: 'text', text: 'after-switch' })
      session.push({ type: 'done' })
    },
  })
  const bots = {
    bProxy: { id: 'bProxy', name: 'ProxyBot', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli' } },
    bSibling: { id: 'bSibling', name: 'SiblingBot', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli@work' } },
  }
  const { root, codexHome, adapter, rt } = await setupHost(t, {
    codexConfig: OFFICIAL_CODEX_TOML,
    bots,
  })
  const workDir = join(root, 'codex-work')
  mkdirSync(workDir, { recursive: true })
  writeFresh(join(workDir, 'config.toml'), OFFICIAL_CODEX_TOML)
  rt.state.localAgents.profiles.push({ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: workDir })
  await rt.localAgentsEndpoint('local-agents', {})

  // First turn exhausts both official global and official work sibling.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-sw', messages: [{ role: 'user', content: [{ type: 'text', text: 'fail' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  // Switch global config.toml to custom third-party API.
  failOfficial = false
  writeFresh(join(codexHome, 'config.toml'), CUSTOM_CODEX_TOML)

  const reply = await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-sw', messages: [{ role: 'user', content: [{ type: 'text', text: 'retry' }] }] }))
  assert.equal(reply, 'after-switch')
  assert.equal(bots.bProxy.blocked, undefined, 'custom route must lift its own stale LOCAL_AGENT_QUOTA block')
  assert.equal(bots.bSibling.blocked?.provider, 'local-codex-cli@work', 'sibling official route block must stay untouched')
  const listAfter = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(listAfter.detected.find(entry => entry.route === 'local-codex-cli')?.cooldown, null)
  assert.equal(listAfter.profiles.find(entry => entry.route === 'local-codex-cli@work')?.cooldown?.coolingDown, true)
})

test('Official and custom-proxy Codex profiles are isolated from each other during failover', async (t) => {
  const calls = []
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      calls.push(engine.route)
      session.push({ type: 'error', error: Object.assign(new Error('429 rate limit'), { status: 429 }) })
    },
  })
  const { root, adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML })
  const proxyDir = join(root, 'codex-proxy')
  mkdirSync(proxyDir, { recursive: true })
  writeFresh(join(proxyDir, 'config.toml'), CUSTOM_CODEX_TOML)
  rt.state.localAgents.profiles.push({ id: 'proxy', baseRoute: 'local-codex-cli', name: 'Proxy', configDir: proxyDir })
  await rt.localAgentsEndpoint('local-agents', {})

  // Official route hitting 429 must NOT fail over to custom proxy sibling.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-iso-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'official' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.deepEqual(calls, ['local-codex-cli'])

  // Custom proxy route hitting 429 must NOT fail over to official global route.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli@proxy', model: 'default', sessionId: 's-iso-2', messages: [{ role: 'user', content: [{ type: 'text', text: 'proxy' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.deepEqual(calls, ['local-codex-cli', 'local-codex-cli@proxy'])
})

test('Mid-turn config.toml flip attributes 429 and telemetry to the backend that started the turn, and idle flip recycles session', async (t) => {
  const opens = []
  let mode = 'proxy-fail'
  let capturedProxyUpdate
  patchPrototypeEngine(t, CodexEngine.prototype, {
    onOpen(engine, session) {
      opens.push(session.acpSessionId)
      if (!capturedProxyUpdate) capturedProxyUpdate = engine.onQuotaUpdate
    },
    async onPrompt(engine, session) {
      if (mode === 'proxy-fail') {
        // Flip config.toml from custom -> official mid-turn before proxy 429 lands.
        writeFresh(join(codexHomeRef, 'config.toml'), OFFICIAL_CODEX_TOML)
        session.push({ type: 'error', error: Object.assign(new Error('429 proxy burst'), { status: 429 }) })
        return
      }
      session.push({ type: 'text', text: 'official-still-healthy' })
      session.push({ type: 'done' })
    },
  })
  const { codexHome, adapter, rt } = await setupHost(t, { codexConfig: CUSTOM_CODEX_TOML })
  const codexHomeRef = codexHome

  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-flip', messages: [{ role: 'user', content: [{ type: 'text', text: 'turn1' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  // Stale telemetry from the proxy-started engine must not poison official cache.
  capturedProxyUpdate('local-codex-cli', exhaustedCodexPayload())

  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(entry => entry.route === 'local-codex-cli')
  assert.equal(codex.supportsQuota, true)
  assert.equal(codex.cooldown, null, 'proxy 429 started before config flip must not cool official route')
  assert.equal(codex.quota, null, 'proxy-started engine telemetry must not enter official quota cache')

  // Next turn runs on official and must succeed and recycle the old idle session.
  mode = 'official-ok'
  const ok = await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-flip', messages: [{ role: 'user', content: [{ type: 'text', text: 'turn2' }] }] }))
  assert.equal(ok, 'official-still-healthy')
  assert.equal(opens.length, 2, 'idle Codex session must recycle after provider flips between turns')
})

test('Claude Code with custom settings.json bypasses official rate_limit_event cooldown while official Claude retains protection', async (t) => {
  let calls = 0
  patchPrototypeEngine(t, ClaudeEngine.prototype, {
    async onPrompt(engine, session) {
      calls += 1
      engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent())
      if (calls === 2) {
        session.push({ type: 'error', error: Object.assign(new Error('429 custom endpoint'), { status: 429 }) })
        return
      }
      session.push({ type: 'text', text: `claude-${calls}` })
      session.push({ type: 'done' })
    },
  })
  const { claudeHome, adapter, rt } = await setupHost(t, {
    claudeSettings: CUSTOM_CLAUDE_SETTINGS,
    engineKey: 'local-claude-code',
  })

  // Custom settings.json: exhausted live event and 429 never pre-block follow-up turns.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c1', messages: [{ role: 'user', content: [{ type: 'text', text: '1' }] }] })),
    'claude-1',
  )
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c1', messages: [{ role: 'user', content: [{ type: 'text', text: '2' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c1', messages: [{ role: 'user', content: [{ type: 'text', text: '3' }] }] })),
    'claude-3',
  )
  const customView = (await rt.localAgentsEndpoint('local-agents', {})).detected.find(entry => entry.route === 'local-claude-code')
  assert.equal(customView.supportsQuota, false)
  assert.equal(customView.quota, null)
  assert.equal(customView.cooldown, null)
  const customQuota = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-claude-code' })
  assert.equal(customQuota.unsupportedReason, 'custom-provider')

  // Switch back to official Claude settings: live exhausted event pre-blocks next turn.
  writeFresh(join(claudeHome, 'settings.json'), OFFICIAL_CLAUDE_SETTINGS)
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c1', messages: [{ role: 'user', content: [{ type: 'text', text: '4' }] }] })),
    'claude-4',
  )
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c1', messages: [{ role: 'user', content: [{ type: 'text', text: '5' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(calls, 4, 'official Claude route must stay pre-blocked after live 100% rate_limit_event')
})

test('Hot-flipping ~/.claude/settings.json while Session A is active retires driver without aborting Session A and closes once drained', async (t) => {
  const closedDrivers = []
  let releaseTurnA
  const turnAStarted = new Promise((resolve) => {
    patchPrototypeEngine(t, ClaudeEngine.prototype, {
      async onPrompt(engine, session, blocks) {
        const promptText = blocks?.[0]?.text ?? ''
        if (promptText.includes('turn-a')) {
          resolve(engine)
          await new Promise((done) => { releaseTurnA = done })
        }
        session.push({ type: 'text', text: `ok-${promptText}` })
        session.push({ type: 'done' })
      },
      onClose(engine) {
        closedDrivers.push(engine)
      },
    })
  })

  const { claudeHome, adapter } = await setupHost(t, {
    claudeSettings: OFFICIAL_CLAUDE_SETTINGS,
    engineKey: 'local-claude-code',
  })

  const pA = collectText(adapter.stream({
    provider: 'local-claude-code',
    model: 'default',
    sessionId: 'sess-a',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'turn-a' }] }],
  }))
  const driverA = await turnAStarted

  // Flip user settings.json to custom proxy while Session A is mid-turn, then start Session B.
  writeFresh(join(claudeHome, 'settings.json'), CUSTOM_CLAUDE_SETTINGS)
  const replyB = await collectText(adapter.stream({
    provider: 'local-claude-code',
    model: 'default',
    sessionId: 'sess-b',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'turn-b' }] }],
  }))
  assert.match(replyB, /ok-.*turn-b/s)
  assert.equal(adapter.retiredDrivers.has(driverA), true, 'driverA must be tracked in retiredDrivers while Session A is active')
  assert.equal(closedDrivers.includes(driverA), false, 'retired driverA must stay open while Session A is still running')

  releaseTurnA()
  const replyA = await pA
  assert.match(replyA, /ok-.*turn-a/s)

  // Closing Session A now drains driverA.
  await adapter.closeSession('sess-a', 'test-done')
  assert.equal(closedDrivers.includes(driverA), true, 'retired driverA must close once its last active holder exits')
  assert.equal(adapter.retiredDrivers.size, 0, 'retiredDrivers must be empty once driverA closes')
})

test('Codex route configured via $CODEX_HOME/.env OPENAI_BASE_URL bypasses official meter and never fails over to official sibling', async (t) => {
  const calls = []
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      calls.push(engine.route)
      engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload())
      if (calls.length === 1) {
        session.push({ type: 'error', error: Object.assign(new Error('429 proxy limit'), { status: 429 }) })
        return
      }
      session.push({ type: 'text', text: 'dotenv-proxy-ok' })
      session.push({ type: 'done' })
    },
  })
  const { root, codexHome, adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML })
  writeFresh(join(codexHome, '.env'), 'OPENAI_BASE_URL=http://127.0.0.1:4000/v1\n')
  const officialSiblingDir = join(root, 'codex-official')
  mkdirSync(officialSiblingDir, { recursive: true })
  writeFresh(join(officialSiblingDir, 'config.toml'), OFFICIAL_CODEX_TOML)
  rt.state.localAgents.profiles.push({ id: 'official', baseRoute: 'local-codex-cli', name: 'Official', configDir: officialSiblingDir })
  await rt.localAgentsEndpoint('local-agents', {})

  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(entry => entry.route === 'local-codex-cli')
  assert.equal(codex.supportsQuota, false)

  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-env-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.deepEqual(calls, ['local-codex-cli'], 'dotenv proxy must not fail over to official sibling')

  const ok = await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-env-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'second' }] }] }))
  assert.equal(ok, 'dotenv-proxy-ok')
  assert.deepEqual(calls, ['local-codex-cli', 'local-codex-cli'])
})

test('Claude project-level .claude/settings.json isolates proxy cwd from official cwd on the same route', async (t) => {
  const proxyRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-repo-proxy-'))
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-repo-official-'))
  t.after(() => {
    rmSync(proxyRepo, { recursive: true, force: true })
    rmSync(officialRepo, { recursive: true, force: true })
  })
  mkdirSync(join(proxyRepo, '.git'), { recursive: true })
  mkdirSync(join(proxyRepo, '.claude'), { recursive: true })
  writeFresh(join(proxyRepo, '.claude', 'settings.json'), CUSTOM_CLAUDE_SETTINGS)
  mkdirSync(join(officialRepo, '.git'), { recursive: true })

  const cwdBySession = { 'c-proxy': proxyRepo, 'c-official': officialRepo }
  const calls = []
  let proxyAttempts = 0
  const observedCustomFlags = {}
  patchPrototypeEngine(t, ClaudeEngine.prototype, {
    onOpen(_engine, session, opts) {
      observedCustomFlags[session.acpSessionId] = opts?.customProvider
    },
    async onPrompt(engine, session, blocks) {
      const promptText = blocks?.[0]?.text ?? ''
      calls.push(promptText)
      if (promptText.includes('proxy-1')) {
        assert.equal(session.customProvider, true, 'adapter must pass customProvider:true for project-proxy cwd')
        engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent(), { customProvider: session.customProvider })
        proxyAttempts += 1
        session.push({ type: 'error', error: Object.assign(new Error('429 project proxy'), { status: 429 }) })
        return
      }
      if (promptText.includes('official-1')) {
        assert.equal(session.customProvider, false, 'adapter must pass customProvider:false for official cwd')
        engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent(), { customProvider: session.customProvider })
      }
      session.push({ type: 'text', text: promptText.includes('proxy-2') ? 'ok-proxy-2' : 'ok-official-1' })
      session.push({ type: 'done' })
    },
  })
  const { adapter, rt } = await setupHost(t, {
    claudeSettings: OFFICIAL_CLAUDE_SETTINGS,
    engineKey: 'local-claude-code',
  })
  rt.sessionFolder = session => cwdBySession[session?.id] ?? officialRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? officialRepo } } })

  // Project-proxy session's 429 and live rate_limit_event must not cool official session.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c-proxy', messages: [{ role: 'user', content: [{ type: 'text', text: 'proxy-1' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(proxyAttempts, 1)

  const officialList = await rt.localAgentsEndpoint('local-agents', {})
  assert.equal(officialList.detected.find(entry => entry.route === 'local-claude-code')?.cooldown, null)

  // Official session runs and hits its real exhausted rate_limit_event -> pre-blocks itself only.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c-official', messages: [{ role: 'user', content: [{ type: 'text', text: 'official-1' }] }] })),
    'ok-official-1',
  )
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c-official', messages: [{ role: 'user', content: [{ type: 'text', text: 'official-2' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  // Project-proxy session still runs and does NOT clear official session's real cooldown.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'c-proxy', messages: [{ role: 'user', content: [{ type: 'text', text: 'proxy-2' }] }] })),
    'ok-proxy-2',
  )
  assert.equal(
    (await rt.localAgentsEndpoint('local-agents', {})).detected.find(entry => entry.route === 'local-claude-code')?.cooldown?.coolingDown,
    true,
    'project-level proxy turn must not wipe the official route cooldown',
  )
})

test('readLiveQuota refuses and evicts a stale custom-provider Codex peer after hot-flipping back to official', async (t) => {
  let staleReadCalls = 0
  let staleClosed = false
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(_engine, session) {
      session.push({ type: 'text', text: 'proxy-turn-ok' })
      session.push({ type: 'done' })
    },
    onReadRateLimits() {
      staleReadCalls += 1
      return exhaustedCodexPayload()
    },
    onClose() {
      staleClosed = true
    },
  })
  const { codexHome, adapter } = await setupHost(t, { codexConfig: CUSTOM_CODEX_TOML })

  // Seed adapter.engines with a warm custom-provider CodexEngine (as readLiveQuota inspects adapter.engines).
  const staleDriver = adapter.engine('local-codex-cli')
  assert.ok(staleDriver)
  assert.equal(adapter.engines.get('local-codex-cli'), staleDriver)
  assert.equal(adapter.engineSpecs.get('local-codex-cli')?.customProvider, true)

  // Even while still custom, readLiveQuota must refuse a custom-provider driver.
  assert.equal(await adapter.readLiveQuota('local-codex-cli'), undefined)
  assert.equal(staleReadCalls, 0)

  // Flip config.toml back to official OpenAI while the stale custom driver sits idle in adapter.engines.
  writeFresh(join(codexHome, 'config.toml'), OFFICIAL_CODEX_TOML)
  assert.equal(await adapter.readLiveQuota('local-codex-cli'), undefined)
  assert.equal(staleReadCalls, 0, 'readLiveQuota must never query the stale custom-provider peer')
  assert.equal(adapter.engines.has('local-codex-cli'), false, 'stale custom-provider driver must be evicted')
  assert.equal(staleClosed, true, 'idle stale custom-provider driver must be closed immediately')
})

test('local-agent-refresh drops lastGood official quota after hot flip to custom provider', async (t) => {
  let readCount = 0
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload())
      session.push({ type: 'text', text: 'seeded' })
      session.push({ type: 'done' })
    },
    onReadRateLimits() {
      readCount += 1
      throw new Error('rate limit probe failed')
    },
  })
  const { codexHome, adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML })

  // Seed official lastGood snapshot via live telemetry.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 's-lastgood', messages: [{ role: 'user', content: [{ type: 'text', text: 'seed' }] }] })),
    'seeded',
  )
  assert.equal((await rt.localAgentsEndpoint('local-agents', {})).detected.find(entry => entry.route === 'local-codex-cli')?.quota?.status, 'ok')

  // Flip to custom provider and run local-agent-refresh without calling local-agent-quota.
  writeFresh(join(codexHome, 'config.toml'), CUSTOM_CODEX_TOML)
  await rt.localAgentsEndpoint('local-agent-refresh', {})

  // Flip back to official; a failing read must NOT resurrect the stale pre-custom lastGood snapshot.
  writeFresh(join(codexHome, 'config.toml'), OFFICIAL_CODEX_TOML)
  const res = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli', refresh: true })
  assert.notEqual(res.status, 'ok', 'stale pre-custom lastGood snapshot must have been dropped by local-agent-refresh')
  assert.ok(readCount >= 0)
})

test('Codex project-scoped .codex/config.toml isolates trusted proxy cwd from official cwd (pre-0.129.0) and enforces >=0.129.0 denylist', async (t) => {
  const proxyRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-codex-proj-proxy-'))
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-codex-proj-official-'))
  t.after(() => {
    rmSync(proxyRepo, { recursive: true, force: true })
    rmSync(officialRepo, { recursive: true, force: true })
  })
  mkdirSync(join(proxyRepo, '.git'), { recursive: true })
  mkdirSync(join(proxyRepo, '.codex'), { recursive: true })
  writeFresh(join(proxyRepo, '.codex', 'config.toml'), CUSTOM_CODEX_TOML)
  mkdirSync(join(officialRepo, '.git'), { recursive: true })

  const cwdBySession = { 'x-proxy': proxyRepo, 'x-official': officialRepo }
  const observedOpenFlags = {}
  let proxyAttempts = 0
  patchPrototypeEngine(t, CodexEngine.prototype, {
    onOpen(_engine, session, opts) {
      observedOpenFlags[session.quotaCwd] = opts?.customProvider
    },
    async onPrompt(engine, session, blocks) {
      const promptText = blocks?.[0]?.text ?? ''
      if (promptText.includes('proxy-1')) {
        assert.equal(session.customProvider, true, 'adapter must pass customProvider:true for Codex project-proxy cwd')
        engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload(), { customProvider: session.customProvider, cwd: session.quotaCwd })
        proxyAttempts += 1
        session.push({ type: 'error', error: Object.assign(new Error('429 project proxy'), { status: 429 }) })
        return
      }
      if (promptText.includes('official-1')) {
        assert.equal(session.customProvider, false, 'adapter must pass customProvider:false for Codex official cwd')
        engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload(), { customProvider: session.customProvider, cwd: session.quotaCwd })
      }
      session.push({ type: 'text', text: promptText.includes('proxy-2') ? 'codex-proxy-2' : 'codex-official-1' })
      session.push({ type: 'done' })
    },
  })

  const userToml = `model_provider = "openai"
[projects.${JSON.stringify(proxyRepo)}]
trust_level = "trusted"
`
  const { adapter, rt } = await setupHost(t, {
    codexConfig: userToml,
    version: 'codex-cli 0.128.0',
  })
  rt.sessionFolder = session => cwdBySession[session?.id] ?? officialRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? officialRepo } } })

  // Project-proxy 429 and live telemetry must not cool the official route.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'x-proxy', messages: [{ role: 'user', content: [{ type: 'text', text: 'proxy-1' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(proxyAttempts, 1)
  assert.equal(observedOpenFlags[proxyRepo], true)
  assert.equal((await rt.localAgentsEndpoint('local-agents', {})).detected.find(e => e.route === 'local-codex-cli')?.cooldown, null)

  // Official cwd records its real exhausted meter and pre-blocks itself only.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'x-official', messages: [{ role: 'user', content: [{ type: 'text', text: 'official-1' }] }] })),
    'codex-official-1',
  )
  assert.equal(observedOpenFlags[officialRepo], false)
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'x-official', messages: [{ role: 'user', content: [{ type: 'text', text: 'official-2' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  // Project-proxy cwd still dispatches and does not clear official cwd's cooldown.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'x-proxy', messages: [{ role: 'user', content: [{ type: 'text', text: 'proxy-2' }] }] })),
    'codex-proxy-2',
  )
  assert.equal(
    (await rt.localAgentsEndpoint('local-agents', {})).detected.find(e => e.route === 'local-codex-cli')?.cooldown?.coolingDown,
    true,
  )
})

test('Codex inverse project config (global custom + trusted project official) keeps official cooldown protection without custom turns wiping it', async (t) => {
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-codex-inv-official-'))
  const customRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-codex-inv-custom-'))
  t.after(() => {
    rmSync(officialRepo, { recursive: true, force: true })
    rmSync(customRepo, { recursive: true, force: true })
  })
  mkdirSync(join(officialRepo, '.git'), { recursive: true })
  mkdirSync(join(officialRepo, '.codex'), { recursive: true })
  writeFresh(join(officialRepo, '.codex', 'config.toml'), OFFICIAL_CODEX_TOML)
  mkdirSync(join(customRepo, '.git'), { recursive: true })

  const cwdBySession = { 'inv-official': officialRepo, 'inv-custom': customRepo }
  const calls = []
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(_engine, session, blocks) {
      const promptText = blocks?.[0]?.text ?? ''
      calls.push({ text: promptText, customProvider: session.customProvider, cwd: session.quotaCwd })
      if (promptText.includes('off-429')) {
        assert.equal(session.customProvider, false)
        session.push({ type: 'error', error: Object.assign(new Error('429 official limit'), { status: 429 }) })
        return
      }
      assert.equal(session.customProvider, true)
      session.push({ type: 'text', text: 'custom-ok' })
      session.push({ type: 'done' })
    },
  })

  const userToml = `${CUSTOM_CODEX_TOML}
[projects.${JSON.stringify(officialRepo)}]
trust_level = "trusted"
`
  const { adapter, rt } = await setupHost(t, {
    codexConfig: userToml,
    version: 'codex-cli 0.128.0',
  })
  rt.sessionFolder = session => cwdBySession[session?.id] ?? customRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? customRepo } } })

  // Project-official turn hits 429 -> arms official cooldown even though global config is custom.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'inv-official', messages: [{ role: 'user', content: [{ type: 'text', text: 'off-429' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )

  // A custom-cwd turn on the same route runs cleanly and must NOT clear the project-official cooldown.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'inv-custom', messages: [{ role: 'user', content: [{ type: 'text', text: 'cust-1' }] }] })),
    'custom-ok',
  )

  // Subsequent project-official turn is pre-blocked without dispatching another CLI turn.
  const callsBefore = calls.length
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'inv-official', messages: [{ role: 'user', content: [{ type: 'text', text: 'off-2' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(calls.length, callsBefore, 'project-official turn must be pre-blocked by its armed official cooldown')
})

test('Codex >= 0.129.0 ignores denylisted project model_provider in host stream classification', async (t) => {
  const proxyRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-codex-deny-'))
  t.after(() => rmSync(proxyRepo, { recursive: true, force: true }))
  mkdirSync(join(proxyRepo, '.git'), { recursive: true })
  mkdirSync(join(proxyRepo, '.codex'), { recursive: true })
  writeFresh(join(proxyRepo, '.codex', 'config.toml'), CUSTOM_CODEX_TOML)

  let calls = 0
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(_engine, session) {
      calls += 1
      assert.equal(session.customProvider, false, 'Codex >= 0.129.0 strips project model_provider via denylist')
      session.push({ type: 'error', error: Object.assign(new Error('429 official'), { status: 429 }) })
    },
  })

  const { adapter, rt } = await setupHost(t, {
    codexConfig: `model_provider = "openai"\n[projects.${JSON.stringify(proxyRepo)}]\ntrust_level = "trusted"\n`,
    version: 'codex-cli 0.179.0',
  })
  rt.sessionFolder = () => proxyRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: proxyRepo } } })

  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'deny-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'deny-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'second' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(calls, 1, 'second turn must be pre-blocked because >= 0.129.0 stays on official OpenAI')
})

test('Claude inverse project config (global custom + project official) retains official cooldown protection', async (t) => {
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-claude-inv-off-'))
  const customRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-claude-inv-cust-'))
  t.after(() => {
    rmSync(officialRepo, { recursive: true, force: true })
    rmSync(customRepo, { recursive: true, force: true })
  })
  mkdirSync(join(officialRepo, '.git'), { recursive: true })
  mkdirSync(join(officialRepo, '.claude'), { recursive: true })
  writeFresh(join(officialRepo, '.claude', 'settings.local.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: '' },
  }))
  mkdirSync(join(customRepo, '.git'), { recursive: true })

  const cwdBySession = { 'cl-off': officialRepo, 'cl-cust': customRepo }
  let officialCalls = 0
  patchPrototypeEngine(t, ClaudeEngine.prototype, {
    async onPrompt(engine, session, blocks) {
      const promptText = blocks?.[0]?.text ?? ''
      if (promptText.includes('off-1')) {
        officialCalls += 1
        assert.equal(session.customProvider, false)
        engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent(), { customProvider: false, cwd: officialRepo })
        session.push({ type: 'text', text: 'claude-off-1' })
        session.push({ type: 'done' })
        return
      }
      assert.equal(session.customProvider, true)
      session.push({ type: 'text', text: 'claude-cust-ok' })
      session.push({ type: 'done' })
    },
  })

  const { adapter, rt } = await setupHost(t, {
    claudeSettings: CUSTOM_CLAUDE_SETTINGS,
    engineKey: 'local-claude-code',
  })
  rt.sessionFolder = session => cwdBySession[session?.id] ?? customRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? customRepo } } })

  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'cl-off', messages: [{ role: 'user', content: [{ type: 'text', text: 'off-1' }] }] })),
    'claude-off-1',
  )
  // Custom-cwd turn runs freely without clearing the official-cwd live exhausted state.
  assert.equal(
    await collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'cl-cust', messages: [{ role: 'user', content: [{ type: 'text', text: 'cust-1' }] }] })),
    'claude-cust-ok',
  )
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-claude-code', model: 'default', sessionId: 'cl-off', messages: [{ role: 'user', content: [{ type: 'text', text: 'off-2' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(officialCalls, 1)
})

test('CodexEngine.onNotice forwards per-thread customProvider and cwd metadata on account/rateLimits/updated', () => {
  const received = []
  const engine = new CodexEngine('local-codex-cli', ENGINES['local-codex-cli'], {
    onQuotaUpdate: (route, payload, meta) => received.push({ route, payload, meta }),
  })
  const thread = engine.threadFor('s-meta')
  thread.threadId = 'thr-1'
  thread.customProvider = true
  thread.quotaCwd = '/tmp/proj-proxy'
  engine.lastCustomProvider = true
  engine.lastQuotaCwd = '/tmp/proj-proxy'

  const payload = exhaustedCodexPayload()
  engine.onNotice('account/rateLimits/updated', payload)
  assert.equal(received.length, 1)
  assert.deepEqual(received[0], {
    route: 'local-codex-cli',
    payload,
    meta: { customProvider: true, cwd: '/tmp/proj-proxy' },
  })
})

test('formatQuotaExhausted ignores official sibling cooldowns for a custom route', async (t) => {
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(engine, session) {
      engine.onQuotaUpdate?.(engine.route, exhaustedCodexPayload())
      session.push({ type: 'error', error: Object.assign(new Error('429 official'), { status: 429 }) })
    },
  })
  const { root, adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML })
  const proxyDir = join(root, 'codex-proxy-fmt')
  mkdirSync(proxyDir, { recursive: true })
  writeFresh(join(proxyDir, 'config.toml'), CUSTOM_CODEX_TOML)
  rt.state.localAgents.profiles.push({ id: 'proxy', baseRoute: 'local-codex-cli', name: 'Proxy', configDir: proxyDir })
  await rt.localAgentsEndpoint('local-agents', {})

  // Arm a long cooldown on the official route.
  await assert.rejects(
    () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: 'fmt-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }] })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  // formatQuotaExhausted called for the custom profile must not leak the official route's reset timer.
  const msg = adapter.deps.formatQuotaExhausted('local-codex-cli@proxy', {
    triedRoutes: new Set(['local-codex-cli@proxy']),
    error: new Error('proxy 429'),
  })
  assert.doesNotMatch(msg, /resets in|try again in|retry/i, `custom route message leaked official reset timer: ${msg}`)
})

test('readRouteQuota re-checks custom provider state after awaiting an in-flight probe', async (t) => {
  let releaseLiveProbe
  const liveProbeStarted = new Promise((resolve) => {
    patchPrototypeEngine(t, CodexEngine.prototype, {
      async onPrompt(_engine, session) {
        session.push({ type: 'text', text: 'ok' })
        session.push({ type: 'done' })
      },
      async onReadRateLimits() {
        resolve()
        await new Promise((done) => { releaseLiveProbe = done })
        return exhaustedCodexPayload()
      },
    })
  })
  const { codexHome, adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML })

  // Seed a warm official driver so readRouteQuota awaits onReadRateLimits(), then flip to custom mid-probe.
  const warmDriver = adapter.engine('local-codex-cli')
  assert.ok(warmDriver)
  const quotaPromise = rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli', refresh: true })
  await liveProbeStarted
  writeFresh(join(codexHome, 'config.toml'), CUSTOM_CODEX_TOML)
  releaseLiveProbe()
  const afterFlip = await quotaPromise
  assert.equal(afterFlip.status, 'unsupported')
  assert.equal(afterFlip.unsupportedReason, 'custom-provider')
})

test('ask() hot-flip from custom to official mid-flight does not poison official cooldown when collect(side) sees 429', async (t) => {
  let attempt = 0
  let codexHomeRef
  patchPrototypeEngine(t, CodexEngine.prototype, {
    async onPrompt(_engine, session) {
      attempt += 1
      if (attempt === 1) {
        assert.equal(session.customProvider, true, 'ask() started under custom provider')
        // User edits config.toml back to official while ask() is in flight, before the custom 429 arrives inside collect(side).
        writeFresh(join(codexHomeRef, 'config.toml'), OFFICIAL_CODEX_TOML)
        session.push({ type: 'error', error: Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429 }) })
        return
      }
      assert.equal(session.customProvider, false, 'subsequent ask() must run under official provider')
      session.push({ type: 'text', text: 'official-ask-ok' })
      session.push({ type: 'done' })
    },
  })
  const { codexHome, rt } = await setupHost(t, { codexConfig: CUSTOM_CODEX_TOML })
  codexHomeRef = codexHome

  await assert.rejects(
    () => rt.localAgentAsk('s-ask-flip', { route: 'local-codex-cli', model: 'default', system: 'sys', prompt: 'p1' }),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )

  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(entry => entry.route === 'local-codex-cli')
  assert.equal(codex.supportsQuota, true)
  assert.equal(codex.cooldown, null, 'custom-started ask() 429 inside collect(side) must not poison official cooldown after hot-flip')

  const reply = await rt.localAgentAsk('s-ask-flip', { route: 'local-codex-cli', model: 'default', system: 'sys', prompt: 'p2' })
  assert.equal(reply, 'official-ask-ok')
  assert.equal(attempt, 2)
})

test('compact() and note() on global-custom + project-official workspace hitting LOCAL_AGENT_QUOTA inside collect(live) arm official cooldown', async (t) => {
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-maint-official-'))
  const customRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-maint-custom-'))
  t.after(() => {
    rmSync(officialRepo, { recursive: true, force: true })
    rmSync(customRepo, { recursive: true, force: true })
  })
  mkdirSync(join(officialRepo, '.git'), { recursive: true })
  mkdirSync(join(officialRepo, '.codex'), { recursive: true })
  writeFresh(join(officialRepo, '.codex', 'config.toml'), OFFICIAL_CODEX_TOML)
  mkdirSync(join(customRepo, '.git'), { recursive: true })

  const runScenario = async (st, kind) => {
    const cwdBySession = { [`maint-${kind}`]: officialRepo, [`cust-${kind}`]: customRepo }
    let officialDispatches = 0
    patchPrototypeEngine(st, CodexEngine.prototype, {
      async onPrompt(_engine, session, blocks) {
        const text = blocks?.[0]?.text ?? ''
        if (session.quotaCwd === officialRepo) officialDispatches += 1
        if (text.includes('handoff-note-429')) {
          session.push({ type: 'error', error: Object.assign(new Error('429 official limit'), { status: 429 }) })
          return
        }
        session.push({ type: 'text', text: session.quotaCwd === officialRepo ? 'official-warm' : 'custom-ok' })
        session.push({ type: 'done' })
      },
      onCompact(_engine, session, { beforeDispatch, onDispatch } = {}) {
        beforeDispatch?.(true)
        onDispatch?.()
        session.push({ type: 'error', error: Object.assign(new Error('429 official compact limit'), { status: 429 }) })
        return true
      },
    })

    const userToml = `${CUSTOM_CODEX_TOML}
[projects.${JSON.stringify(officialRepo)}]
trust_level = "trusted"
`
    const { adapter, rt } = await setupHost(st, {
      codexConfig: userToml,
      version: 'codex-cli 0.128.0',
    })
    rt.sessionFolder = session => cwdBySession[session?.id] ?? customRepo
    rt.isFolder = async () => true
    rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? customRepo } } })

    // Warm up the project-official session so maintain() runs on live with cwd = officialRepo, customProvider = false.
    assert.equal(
      await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: `maint-${kind}`, messages: [{ role: 'user', content: [{ type: 'text', text: 'warm' }] }] })),
      'official-warm',
    )
    assert.equal(officialDispatches, 1)

    // Hit LOCAL_AGENT_QUOTA inside collect(live, ...) via compact() or note().
    if (kind === 'compact') {
      await assert.rejects(
        () => rt.localAgentCompact(`maint-${kind}`),
        err => err.code === 'LOCAL_AGENT_QUOTA',
      )
    } else {
      await assert.rejects(
        () => rt.localAgentNote(`maint-${kind}`, 'handoff-note-429'),
        err => err.code === 'LOCAL_AGENT_QUOTA',
      )
      assert.equal(officialDispatches, 2)
    }

    // Custom-cwd turn still runs freely without clearing the armed project-official cooldown.
    assert.equal(
      await collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: `cust-${kind}`, messages: [{ role: 'user', content: [{ type: 'text', text: 'custom-turn' }] }] })),
      'custom-ok',
    )

    // Next project-official turn must be pre-blocked without dispatching another CLI turn.
    const dispatchesBefore = officialDispatches
    await assert.rejects(
      () => collectText(adapter.stream({ provider: 'local-codex-cli', model: 'default', sessionId: `maint-${kind}`, messages: [{ role: 'user', content: [{ type: 'text', text: 'after-maint' }] }] })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(officialDispatches, dispatchesBefore, `${kind}() quota error in collect(live) must arm official cooldown`)
  }

  await t.test('compact()', st => runScenario(st, 'compact'))
  await t.test('note()', st => runScenario(st, 'note'))
})

test('CodexEngine threadless account/rateLimits/updated fails closed on mixed custom/official threads and passes official cwd when all threads are official', async (t) => {
  const received = []
  const engine = new CodexEngine('local-codex-cli', ENGINES['local-codex-cli'], {
    onQuotaUpdate: (route, payload, meta) => received.push({ route, payload, meta }),
  })
  const payload = exhaustedCodexPayload()

  // 1) Custom thread opened first, official thread opened second (overwriting lastCustomProvider=false, lastQuotaCwd='/official').
  const customThread = engine.threadFor('s-custom')
  customThread.threadId = 'thr-custom'
  customThread.customProvider = true
  customThread.quotaCwd = '/tmp/proj-custom'
  engine.lastCustomProvider = true
  engine.lastQuotaCwd = '/tmp/proj-custom'

  const officialThread = engine.threadFor('s-official')
  officialThread.threadId = 'thr-official'
  officialThread.customProvider = false
  officialThread.quotaCwd = '/tmp/proj-official'
  engine.lastCustomProvider = false
  engine.lastQuotaCwd = '/tmp/proj-official'

  engine.onNotice('account/rateLimits/updated', payload)
  assert.equal(received.length, 1)
  assert.deepEqual(received[0].meta, { customProvider: true }, 'mixed threads must fail closed as customProvider:true')

  // 2) A mid-open official thread with threadId === undefined must NOT be spuriously matched by a threadless notice.
  const openingOfficial = engine.threadFor('s-opening')
  openingOfficial.threadId = undefined
  openingOfficial.customProvider = false
  openingOfficial.quotaCwd = '/tmp/proj-opening'
  engine.onNotice('account/rateLimits/updated', payload)
  assert.equal(received.length, 2)
  assert.deepEqual(received[1].meta, { customProvider: true }, 'threadless notice must not match threadId:undefined entry')

  // 3) Explicit threadId on notification still attributes directly to that official thread.
  engine.onNotice('account/rateLimits/updated', { ...payload, threadId: 'thr-official' })
  assert.equal(received.length, 3)
  assert.deepEqual(received[2].meta, { customProvider: false, cwd: '/tmp/proj-official' })

  // 4) Once custom thread dies, remaining active threads are all official — must emit customProvider:false + active official cwd
  // even if lastCustomProvider/lastQuotaCwd still pointed at the dead custom thread.
  customThread.dead = true
  openingOfficial.threadId = 'thr-opening'
  engine.lastCustomProvider = true
  engine.lastQuotaCwd = '/tmp/proj-custom'
  engine.onNotice('account/rateLimits/updated', payload)
  assert.equal(received.length, 4)
  assert.deepEqual(received[3].meta, { customProvider: false, cwd: '/tmp/proj-opening' })

  // 5) End-to-end host check: shared CodexEngine with mixed threads never ingests threadless exhausted payload into official quotaProbes.
  const { adapter, rt } = await setupHost(t, { codexConfig: OFFICIAL_CODEX_TOML, version: 'codex-cli 0.128.0' })
  const shared = adapter.engine('local-codex-cli')
  const tCustom = shared.threadFor('host-custom')
  tCustom.threadId = 'host-thr-custom'
  tCustom.customProvider = true
  tCustom.quotaCwd = '/tmp/host-custom'
  const tOfficial = shared.threadFor('host-official')
  tOfficial.threadId = 'host-thr-official'
  tOfficial.customProvider = false
  tOfficial.quotaCwd = '/tmp/host-official'
  shared.lastCustomProvider = false
  shared.lastQuotaCwd = '/tmp/host-official'

  shared.onNotice('account/rateLimits/updated', exhaustedCodexPayload())
  const list = await rt.localAgentsEndpoint('local-agents', {})
  const codex = list.detected.find(entry => entry.route === 'local-codex-cli')
  assert.equal(codex.quota, null, 'mixed-thread threadless notification must never enter official quotaProbes')
  assert.equal(codex.cooldown, null, 'mixed-thread threadless notification must never arm official passive cooldown')
})

test('onQuotaHealthy on global-custom + project-official route preserves projectOfficialCooldownRoutes while passive quotaProbes cooldown is active', async (t) => {
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-passive-off-'))
  const customRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-passive-cust-'))
  t.after(() => {
    rmSync(officialRepo, { recursive: true, force: true })
    rmSync(customRepo, { recursive: true, force: true })
  })
  mkdirSync(join(officialRepo, '.git'), { recursive: true })
  mkdirSync(join(officialRepo, '.claude'), { recursive: true })
  writeFresh(join(officialRepo, '.claude', 'settings.local.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: '' },
  }))
  mkdirSync(join(customRepo, '.git'), { recursive: true })

  const cwdBySession = { 'off-a': officialRepo, 'off-b': officialRepo, 'cust-c': customRepo }
  let releaseTurnA
  let officialCalls = 0
  const turnAStarted = new Promise((resolve) => {
    patchPrototypeEngine(t, ClaudeEngine.prototype, {
      async onPrompt(engine, session, blocks) {
        const promptText = blocks?.[0]?.text ?? ''
        if (session.quotaCwd === officialRepo) officialCalls += 1
        if (promptText.includes('turn-a')) {
          resolve()
          await new Promise((done) => { releaseTurnA = done })
          session.push({ type: 'text', text: 'turn-a-ok' })
          session.push({ type: 'done' })
          return
        }
        if (promptText.includes('turn-b')) {
          // Concurrent Turn B receives a live depleted official rate-limit event (passive cooldown, no runtime cooldown/generation bump).
          engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent(), { customProvider: false, cwd: officialRepo })
          session.push({ type: 'text', text: 'turn-b-ok' })
          session.push({ type: 'done' })
          return
        }
        session.push({ type: 'text', text: 'custom-ok' })
        session.push({ type: 'done' })
      },
    })
  })

  const { adapter, rt } = await setupHost(t, {
    claudeSettings: CUSTOM_CLAUDE_SETTINGS,
    engineKey: 'local-claude-code',
  })
  rt.sessionFolder = session => cwdBySession[session?.id] ?? customRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? customRepo } } })

  // 1) Start Turn A on project-official workspace (quotaEpoch = 0) and hold it in flight.
  const turnAPromise = collectText(adapter.stream({
    provider: 'local-claude-code',
    model: 'default',
    sessionId: 'off-a',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'turn-a' }] }],
  }))
  await turnAStarted

  // 2) Concurrent Turn B receives depleted live official rate-limit telemetry -> arms passive cooldown in quotaProbes
  // and protects route in projectOfficialCooldownRoutes.
  assert.equal(
    await collectText(adapter.stream({
      provider: 'local-claude-code',
      model: 'default',
      sessionId: 'off-b',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'turn-b' }] }],
    })),
    'turn-b-ok',
  )

  // 3) Earlier Turn A now finishes cleanly and triggers onQuotaHealthy(route, { generation: 0, customProvider: false, cwd: officialRepo }).
  // Passive quotaProbes cooldown is still active, so projectOfficialCooldownRoutes must NOT be cleared.
  releaseTurnA()
  assert.equal(await turnAPromise, 'turn-a-ok')
  assert.equal(officialCalls, 2)

  // 4) Both readRouteQuota() and a custom-cwd turn check projectOfficialCooldownRoutes; neither may wipe the passive cooldown.
  const quotaRes = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-claude-code' })
  assert.equal(quotaRes.unsupportedReason, 'custom-provider')
  assert.equal(
    await collectText(adapter.stream({
      provider: 'local-claude-code',
      model: 'default',
      sessionId: 'cust-c',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'custom-turn' }] }],
    })),
    'custom-ok',
  )

  // 5) Next project-official turn must remain pre-blocked by the passive cooldown without dispatching another CLI turn.
  await assert.rejects(
    () => collectText(adapter.stream({
      provider: 'local-claude-code',
      model: 'default',
      sessionId: 'off-a',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'turn-after' }] }],
    })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(officialCalls, 2, 'passive official cooldown must remain intact after Turn A onQuotaHealthy + readRouteQuota + custom turn')
})

test('Running or suspended live keeps customProvider pinned to engine.open() across subsequent stream() after hot-flip to official', async (t) => {
  await t.test('suspended on approval', async (st) => {
    const promptRoutes = []
    const opens = []
    let currentSession
    let replySawLiveCustom
    let adapterRef
    patchPrototypeEngine(st, ClaudeEngine.prototype, {
      onOpen(_engine, session) {
        opens.push({ id: session.acpSessionId, customProvider: session.customProvider })
        currentSession = session
      },
      async onPrompt(engine, session, blocks) {
        promptRoutes.push(engine.route)
        const promptText = blocks?.[0]?.text ?? ''
        if (promptText.includes('first-custom')) {
          session.running = true
          session.push({
            type: 'permission',
            id: 'perm-1',
            action: 'run shell command',
            changes: true,
            options: [
              { optionId: 'allow', kind: 'allow_once' },
              { optionId: 'reject', kind: 'reject_once' },
            ],
            reply: () => {
              // Emit after _openLiveSession() finishes on the resumed stream() call,
              // matching a real CLI that receives the approval over stdin and later hits 429.
              setTimeout(() => {
                replySawLiveCustom = adapterRef.live.get('s-susp')?.customProvider
                session.running = false
                // Emit both stale telemetry and HTTP 429 from the still-running custom process.
                engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent(), { customProvider: session.customProvider })
                session.push({ type: 'error', error: Object.assign(new Error('HTTP 429 proxy limit'), { status: 429 }) })
              }, 10)
            },
          })
          return
        }
        session.push({ type: 'text', text: 'official-after-recycle' })
        session.push({ type: 'done' })
      },
    })

    const bots = { bSusp: { id: 'bSusp', name: 'SuspBot', permission: 'workspace-write' } }
    const { root, claudeHome, adapter, rt } = await setupHost(st, {
      claudeSettings: CUSTOM_CLAUDE_SETTINGS,
      engineKey: 'local-claude-code',
      bots,
    })
    rt.selfOf = () => 'bSusp'
    adapterRef = adapter
    const workDir = join(root, 'claude-work-susp')
    mkdirSync(workDir, { recursive: true })
    writeFresh(join(workDir, 'settings.json'), OFFICIAL_CLAUDE_SETTINGS)
    rt.state.localAgents.profiles.push({ id: 'work', baseRoute: 'local-claude-code', name: 'Work', configDir: workDir })
    await rt.localAgentsEndpoint('local-agents', {})

    // 1) Start turn under custom provider -> suspends on approve_agent_action.
    const u1 = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'first-custom' }] }
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'local-claude-code',
      model: 'default',
      sessionId: 's-susp',
      messages: [u1],
    })) {
      chunks.push(chunk)
    }
    const live = adapter.live.get('s-susp')
    assert.equal(live.state, 'suspended')
    assert.equal(live.pending.size, 1)
    assert.equal(live.customProvider, true)
    assert.equal(currentSession.customProvider, true)

    // 2) Hot-edit ~/.claude/settings.json back to official while live is suspended.
    writeFresh(join(claudeHome, 'settings.json'), OFFICIAL_CLAUDE_SETTINGS)

    // 3) Approval result resumes the suspended live via a subsequent stream() call.
    // _openLiveSession must NOT overwrite live.customProvider on the already-open custom process.
    const t1 = {
      id: 't1',
      role: 'tool',
      toolCallId: 'perm-1',
      content: [{ type: 'text', text: '{"decision":"allow"}' }],
    }
    await assert.rejects(
      () => collectText(adapter.stream({
        provider: 'local-claude-code',
        model: 'default',
        sessionId: 's-susp',
        messages: [u1, t1],
      })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(replySawLiveCustom, true, 'suspended live.customProvider must stay true (matching session.customProvider) across stream()')
    assert.deepEqual(promptRoutes, ['local-claude-code'], '429 from custom-started suspended process must not fail over to official sibling')

    const list = await rt.localAgentsEndpoint('local-agents', {})
    const claude = list.detected.find(entry => entry.route === 'local-claude-code')
    assert.equal(claude.supportsQuota, true)
    assert.equal(claude.cooldown, null, '429 from custom-started suspended process must not arm official cooldown')
    assert.equal(claude.quota, null, 'stale telemetry from custom-started process must not enter official quota cache')

    // 4) Now that live is idle, the next turn recycles onto a fresh official session.
    const u2 = { id: 'u2', role: 'user', content: [{ type: 'text', text: 'next-official' }] }
    const ok = await collectText(adapter.stream({
      provider: 'local-claude-code',
      model: 'default',
      sessionId: 's-susp',
      messages: [u1, t1, u2],
    }))
    assert.equal(ok, 'official-after-recycle')
    assert.equal(opens.length, 2)
    assert.deepEqual(opens.map(o => o.customProvider), [true, false])
  })

  await t.test('running with steered follow-up stream()', async (st) => {
    const promptRoutes = []
    let steeredCustomProvider
    let adapterRef
    let sessionRef
    const firstRunning = new Promise((resolve) => {
      patchPrototypeEngine(st, ClaudeEngine.prototype, {
        async onPrompt(engine, session, blocks) {
          promptRoutes.push(engine.route)
          const text = blocks?.[0]?.text ?? ''
          if (text.includes('turn-1')) {
            session.running = true
            sessionRef = session
            resolve()
          }
        },
        async onSteer(engine, session) {
          promptRoutes.push(engine.route)
          steeredCustomProvider = adapterRef.live.get('s-run')?.customProvider
          engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent(), { customProvider: session.customProvider })
          session.running = false
          // Conclude Turn 1 cleanly (waking p1 in drain) and deliver the proxy 429 to the steered stream() consumer.
          session.push({ type: 'done' })
          session.push({ type: 'error', error: Object.assign(new Error('HTTP 429 custom endpoint'), { status: 429 }) })
        },
      })
    })

    const { root, claudeHome, adapter, rt } = await setupHost(st, {
      claudeSettings: CUSTOM_CLAUDE_SETTINGS,
      engineKey: 'local-claude-code',
    })
    adapterRef = adapter
    const workDir = join(root, 'claude-work-run')
    mkdirSync(workDir, { recursive: true })
    writeFresh(join(workDir, 'settings.json'), OFFICIAL_CLAUDE_SETTINGS)
    rt.state.localAgents.profiles.push({ id: 'work', baseRoute: 'local-claude-code', name: 'Work', configDir: workDir })
    await rt.localAgentsEndpoint('local-agents', {})

    const u1 = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'turn-1' }] }
    const p1 = collectText(adapter.stream({
      provider: 'local-claude-code',
      model: 'default',
      sessionId: 's-run',
      messages: [u1],
    }))
    await firstRunning
    assert.equal(adapter.live.get('s-run')?.state, 'running')
    assert.equal(sessionRef.customProvider, true)

    // Flip config back to official while Turn 1 is still running, then send a steered stream().
    writeFresh(join(claudeHome, 'settings.json'), OFFICIAL_CLAUDE_SETTINGS)
    const u2 = { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer-2' }] }
    const p2 = collectText(adapter.stream({
      provider: 'local-claude-code',
      model: 'default',
      sessionId: 's-run',
      messages: [u1, u2],
    }))
    await p1
    await assert.rejects(() => p2, err => err.code === 'LOCAL_AGENT_QUOTA')
    assert.equal(steeredCustomProvider, true, 'running live.customProvider must remain true across steered stream()')
    assert.equal(promptRoutes.every(r => r === 'local-claude-code'), true, 'running custom 429 must not fail over to official sibling')

    const list = await rt.localAgentsEndpoint('local-agents', {})
    const claude = list.detected.find(entry => entry.route === 'local-claude-code')
    assert.equal(claude.supportsQuota, true)
    assert.equal(claude.cooldown, null, '429 from custom-started running process must not arm official cooldown')
  })
})

test('Custom-route turn unblocks exact-route LOCAL_AGENT_QUOTA bot.blocked even while projectOfficialCooldownRoutes preserves official failover cooldown', async (t) => {
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-unblock-off-'))
  const customRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-unblock-cust-'))
  t.after(() => {
    rmSync(officialRepo, { recursive: true, force: true })
    rmSync(customRepo, { recursive: true, force: true })
  })
  mkdirSync(join(officialRepo, '.git'), { recursive: true })
  mkdirSync(join(officialRepo, '.codex'), { recursive: true })
  writeFresh(join(officialRepo, '.codex', 'config.toml'), OFFICIAL_CODEX_TOML)
  mkdirSync(join(customRepo, '.git'), { recursive: true })

  const cwdBySession = { 'ub-off': officialRepo, 'ub-cust': customRepo, 'ub-cust-inflight': customRepo }
  let officialCalls = 0
  let releaseInflightCustom
  const inflightCustomStarted = new Promise((resolve) => {
    patchPrototypeEngine(t, CodexEngine.prototype, {
      async onPrompt(_engine, session, blocks) {
        const text = blocks?.[0]?.text ?? ''
        if (session.quotaCwd === officialRepo) officialCalls += 1
        if (text.includes('off-429')) {
          session.push({ type: 'error', error: Object.assign(new Error('429 official limit; resets in 5h'), { status: 429 }) })
          return
        }
        if (text.includes('cust-inflight')) {
          resolve()
          await new Promise((done) => { releaseInflightCustom = done })
        }
        session.push({ type: 'text', text: 'custom-ok' })
        session.push({ type: 'done' })
      },
    })
  })

  const bots = {
    bMain: { id: 'bMain', name: 'MainBot' },
    bSibling: { id: 'bSibling', name: 'WorkBot', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli@work', at: Date.now() } },
  }
  const userToml = `${CUSTOM_CODEX_TOML}
[projects.${JSON.stringify(officialRepo)}]
trust_level = "trusted"
`
  const { root, adapter, rt } = await setupHost(t, {
    codexConfig: userToml,
    bots,
    version: 'codex-cli 0.128.0',
  })
  const workDir = join(root, 'codex-work-ub')
  mkdirSync(workDir, { recursive: true })
  writeFresh(join(workDir, 'config.toml'), OFFICIAL_CODEX_TOML)
  rt.state.localAgents.profiles.push({ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: workDir })
  await rt.localAgentsEndpoint('local-agents', {})
  rt.sessionFolder = session => cwdBySession[session?.id] ?? customRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? customRepo } } })

  // Start an in-flight custom turn before the official 429 lands so we also test the onQuotaHealthy path.
  const inflightPromise = collectText(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 'ub-cust-inflight',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'cust-inflight' }] }],
  }))
  await inflightCustomStarted

  // 1) Official project-dir turn hits 429 -> arms official cooldown + projectOfficialCooldownRoutes,
  // and turns.js records persisted bot.blocked for the exact route.
  await assert.rejects(
    () => collectText(adapter.stream({
      provider: 'local-codex-cli',
      model: 'default',
      sessionId: 'ub-off',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'off-429' }] }],
    })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  bots.bMain.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', at: Date.now() }

  // 2) Subsequent custom-dir turn succeeds -> must lift bMain.blocked immediately via releaseCustomRouteCooldown
  // while keeping sibling @work blocked and keeping official project-dir failover cooldown active.
  assert.equal(
    await collectText(adapter.stream({
      provider: 'local-codex-cli',
      model: 'default',
      sessionId: 'ub-cust',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'cust-after-429' }] }],
    })),
    'custom-ok',
  )
  assert.equal(bots.bMain.blocked, undefined, 'custom-dir turn must unblock exact-route LOCAL_AGENT_QUOTA bot')
  assert.equal(bots.bSibling.blocked?.provider, 'local-codex-cli@work', 'sibling official route block must stay untouched')

  // 3) Re-arm bMain.blocked and let the already-in-flight custom turn finish (exercising onQuotaHealthy directly).
  bots.bMain.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', at: Date.now() }
  releaseInflightCustom()
  assert.equal(await inflightPromise, 'custom-ok')
  assert.equal(bots.bMain.blocked, undefined, 'custom turn completing via onQuotaHealthy must unblock exact-route bot')
  assert.equal(bots.bSibling.blocked?.provider, 'local-codex-cli@work', 'sibling block must remain untouched')

  // 4) Official project-dir cooldown must still pre-block the next official turn without dispatching a CLI turn.
  const callsBefore = officialCalls
  await assert.rejects(
    () => collectText(adapter.stream({
      provider: 'local-codex-cli',
      model: 'default',
      sessionId: 'ub-off',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'off-second' }] }],
    })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(officialCalls, callsBefore, 'official project-dir failover cooldown must remain intact')
})

test('First readRouteQuota after project-official cooldown expires immediately drops stale official lastGood snapshot', async (t) => {
  await t.test('pre-probe custom check (readRouteQuota entry)', async (st) => {
    const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-exp-off-'))
    t.after(() => rmSync(officialRepo, { recursive: true, force: true }))
    mkdirSync(join(officialRepo, '.git'), { recursive: true })
    mkdirSync(join(officialRepo, '.claude'), { recursive: true })
    writeFresh(join(officialRepo, '.claude', 'settings.local.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: '' },
    }))

    let clock = 1_760_000_000_000
    patchPrototypeEngine(st, ClaudeEngine.prototype, {
      async onPrompt(engine, session) {
        engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent(clock + 60_000), { customProvider: false, cwd: officialRepo })
        session.push({ type: 'text', text: 'off-seeded' })
        session.push({ type: 'done' })
      },
    })

    const { claudeHome, adapter, rt } = await setupHost(st, {
      claudeSettings: CUSTOM_CLAUDE_SETTINGS,
      engineKey: 'local-claude-code',
      now: () => clock,
    })
    rt.sessionFolder = () => officialRepo
    rt.isFolder = async () => true
    rt.resolveAgent = async id => ({ session: { id, header: { cwd: officialRepo } } })

    // 1) Official project-dir turn ingests live exhausted official telemetry -> seeds lastGood + passive cooldown
    // and registers route in projectOfficialCooldownRoutes.
    assert.equal(
      await collectText(adapter.stream({
        provider: 'local-claude-code',
        model: 'default',
        sessionId: 'exp-off-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'seed' }] }],
      })),
      'off-seeded',
    )

    // 2) While cooldown is still active, local-agent-quota returns custom-provider and preserves passive cooldown.
    clock += 10_000
    const duringCooldown = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-claude-code' })
    assert.equal(duringCooldown.unsupportedReason, 'custom-provider')
    await assert.rejects(
      () => collectText(adapter.stream({
        provider: 'local-claude-code',
        model: 'default',
        sessionId: 'exp-off-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'still-cooling' }] }],
      })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )

    // 3) Remove project override and advance clock past resetAt so the official cooldown naturally expires.
    rmSync(join(officialRepo, '.claude', 'settings.local.json'), { force: true })
    clock += 120_000

    // 4) FIRST non-refresh local-agent-quota call after cooldown expiry must both clear the expired marker
    // AND invalidate quotaProbes (dropping lastGood) on this exact call.
    const firstAfterExpiry = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-claude-code' })
    assert.equal(firstAfterExpiry.unsupportedReason, 'custom-provider')

    // 5) Flip back to official with a failing probe (test shim exits 0 with empty output -> error):
    // must NOT resurrect the stale pre-expiry official lastGood snapshot as status:'ok'.
    writeFresh(join(claudeHome, 'settings.json'), OFFICIAL_CLAUDE_SETTINGS)
    const backOfficial = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-claude-code', refresh: true })
    assert.notEqual(backOfficial.status, 'ok', 'stale official lastGood must have been dropped on the first quota read after cooldown expiry')
  })

  await t.test('post-probe re-check after mid-probe hot-flip with expired projectOfficialCooldownRoutes marker', async (st) => {
    const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-postprobe-off-'))
    st.after(() => rmSync(officialRepo, { recursive: true, force: true }))
    mkdirSync(join(officialRepo, '.git'), { recursive: true })
    mkdirSync(join(officialRepo, '.codex'), { recursive: true })
    writeFresh(join(officialRepo, '.codex', 'config.toml'), OFFICIAL_CODEX_TOML)

    let clock = 1_760_000_000_000
    let failReads = false
    let releaseLiveProbe
    const liveProbeStarted = new Promise((resolve) => {
      patchPrototypeEngine(st, CodexEngine.prototype, {
        async onPrompt(_engine, session) {
          session.push({ type: 'error', error: Object.assign(new Error('429 official limit; resets in 1m'), { status: 429 }) })
        },
        async onReadRateLimits() {
          if (failReads) throw new Error('probe failed')
          resolve()
          await new Promise((done) => { releaseLiveProbe = done })
          return {
            rateLimits: {
              limitId: 'codex',
              planType: 'plus',
              primary: { usedPercent: 10, resetsAt: Math.floor((clock + 3_600_000) / 1000), windowDurationMins: 300 },
            },
          }
        },
      })
    })

    const { codexHome, adapter, rt } = await setupHost(st, {
      codexConfig: OFFICIAL_CODEX_TOML,
      version: 'codex-cli 0.128.0',
      now: () => clock,
    })
    rt.sessionFolder = () => officialRepo
    rt.isFolder = async () => true
    rt.resolveAgent = async id => ({ session: { id, header: { cwd: officialRepo } } })

    // 1) Seed warm official driver so readRouteQuota awaits onReadRateLimits().
    assert.ok(adapter.engine('local-codex-cli'))
    const inflight = rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli', refresh: true })
    await liveProbeStarted

    // 2) Mid-probe: flip global config to custom with trusted project official override,
    // arm a short project-official cooldown (adds route to projectOfficialCooldownRoutes),
    // then advance clock past expiry so the marker is stale when the probe resolves.
    writeFresh(join(codexHome, 'config.toml'), `${CUSTOM_CODEX_TOML}\n[projects.${JSON.stringify(officialRepo)}]\ntrust_level = "trusted"\n`)
    await assert.rejects(
      () => collectText(adapter.stream({
        provider: 'local-codex-cli',
        model: 'default',
        sessionId: 'postprobe-off',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'off-429' }] }],
      })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    rmSync(join(officialRepo, '.codex', 'config.toml'), { force: true })
    clock += 120_000

    // 3) Resolve the in-flight probe (populates lastGood); post-probe re-check must clear
    // the expired projectOfficialCooldownRoutes marker AND drop lastGood immediately.
    releaseLiveProbe()
    const afterFlip = await inflight
    assert.equal(afterFlip.status, 'unsupported')
    assert.equal(afterFlip.unsupportedReason, 'custom-provider')

    // 4) Flip back to official with failing probe: stale lastGood must not resurrect.
    failReads = true
    writeFresh(join(codexHome, 'config.toml'), OFFICIAL_CODEX_TOML)
    const backOfficial = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli', refresh: true })
    assert.notEqual(backOfficial.status, 'ok', 'post-probe custom check must drop lastGood when projectOfficialCooldownRoutes cooldown already expired')
  })
})

test('readLiveQuota busy-retire, drainRetiredDrivers closure on unrelated closeLive, and dispose cleanup', async (t) => {
  await t.test('readLiveQuota retires in-use driver without closing until probe releases', async (st) => {
    const closedDrivers = []
    let readRateLimitCalls = 0
    let releaseListModels
    const listModelsStarted = new Promise((resolve) => {
      patchPrototypeEngine(st, CodexEngine.prototype, {
        async onPrompt(_engine, session) {
          session.push({ type: 'text', text: 'ok' })
          session.push({ type: 'done' })
        },
        async onListModels() {
          resolve()
          await new Promise((done) => { releaseListModels = done })
          return [{ id: 'gpt-5' }]
        },
        onReadRateLimits() {
          readRateLimitCalls += 1
          return exhaustedCodexPayload()
        },
        onClose(engine) {
          closedDrivers.push(engine)
        },
      })
    })

    const { codexHome, adapter } = await setupHost(st, { codexConfig: OFFICIAL_CODEX_TOML })
    const driverA = adapter.engine('local-codex-cli')
    assert.ok(driverA)

    // Hold driverA via an in-flight model probe (activeProbes), then flip config and call readLiveQuota.
    const probePromise = adapter.probeModels('local-codex-cli')
    await listModelsStarted

    writeFresh(join(codexHome, 'config.toml'), CUSTOM_CODEX_TOML)
    assert.equal(await adapter.readLiveQuota('local-codex-cli'), undefined)
    assert.equal(readRateLimitCalls, 0)
    assert.equal(adapter.engines.has('local-codex-cli'), false, 'readLiveQuota must evict drifted driver from engines')
    assert.equal(adapter.retiredDrivers.has(driverA), true, 'readLiveQuota must add in-use driver to retiredDrivers')
    assert.equal(closedDrivers.includes(driverA), false, 'in-use driver must stay open while probe holds it')

    // Calling drainRetiredDrivers while probe still holds driverA must leave it open and retired.
    adapter.drainRetiredDrivers()
    assert.equal(adapter.retiredDrivers.has(driverA), true)
    assert.equal(closedDrivers.includes(driverA), false)

    releaseListModels()
    await probePromise
    assert.equal(closedDrivers.includes(driverA), true, 'retired driverA must close once activeProbe exits')
    assert.equal(adapter.retiredDrivers.size, 0, 'retiredDrivers must be emptied once driverA closes')
  })

  await t.test('drainRetiredDrivers closes retired driver on unrelated closeLive when closeLive !engineInUse(live.engine) targets a different driver', async (st) => {
    const closedDrivers = []
    patchPrototypeEngine(st, CodexEngine.prototype, {
      async onPrompt(_engine, session) {
        session.push({ type: 'text', text: 'codex-ok' })
        session.push({ type: 'done' })
      },
      onReadRateLimits() {
        return exhaustedCodexPayload()
      },
      onClose(engine) {
        closedDrivers.push(engine)
      },
    })
    patchPrototypeEngine(st, ClaudeEngine.prototype, {
      async onPrompt(_engine, session) {
        session.push({ type: 'text', text: 'claude-ok' })
        session.push({ type: 'done' })
      },
      onClose(engine) {
        closedDrivers.push(engine)
      },
    })

    const { codexHome, adapter } = await setupHost(st, {
      codexConfig: OFFICIAL_CODEX_TOML,
      claudeSettings: OFFICIAL_CLAUDE_SETTINGS,
      engineKey: ['local-codex-cli', 'local-claude-code'],
    })

    // 1) Retire driverA via readLiveQuota while held by an active holder token (no live session points to driverA).
    const driverA = adapter.engine('local-codex-cli')
    const holderToken = { route: 'local-codex-cli', engine: driverA, epoch: 0 }
    adapter.activeProbes.add(holderToken)
    writeFresh(join(codexHome, 'config.toml'), CUSTOM_CODEX_TOML)
    assert.equal(await adapter.readLiveQuota('local-codex-cli'), undefined)
    assert.equal(adapter.retiredDrivers.has(driverA), true)
    assert.equal(closedDrivers.includes(driverA), false)

    // 2) Open an unrelated Claude session backed by a completely different driverB.
    assert.equal(
      await collectText(adapter.stream({
        provider: 'local-claude-code',
        model: 'default',
        sessionId: 'sess-unrelated-claude',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })),
      'claude-ok',
    )
    const driverB = adapter.live.get('sess-unrelated-claude')?.engine
    assert.ok(driverB && driverB !== driverA)

    // 3) Release driverA's holder without calling close directly; closing sess-unrelated-claude has
    // live.engine === driverB (!== driverA), so ONLY closeLive -> drainRetiredDrivers() can close driverA.
    adapter.activeProbes.delete(holderToken)
    assert.equal(closedDrivers.includes(driverA), false)
    await adapter.closeSession('sess-unrelated-claude', 'test-done')
    assert.equal(closedDrivers.includes(driverA), true, 'drainRetiredDrivers() must close idle retired driverA')
    assert.equal(adapter.retiredDrivers.has(driverA), false, 'drainRetiredDrivers() must remove driverA from retiredDrivers')
  })

  await t.test('adapter.dispose() closes and clears remaining retiredDrivers', async (st) => {
    const closedDrivers = []
    let releaseListModels
    const listModelsStarted = new Promise((resolve) => {
      patchPrototypeEngine(st, CodexEngine.prototype, {
        async onPrompt(_engine, session) {
          session.push({ type: 'text', text: 'ok' })
          session.push({ type: 'done' })
        },
        async onListModels() {
          resolve()
          await new Promise((done) => { releaseListModels = done })
          return []
        },
        onReadRateLimits() {
          return exhaustedCodexPayload()
        },
        onClose(engine) {
          closedDrivers.push(engine)
        },
      })
    })

    const { codexHome, adapter } = await setupHost(st, { codexConfig: OFFICIAL_CODEX_TOML })
    const driverA = adapter.engine('local-codex-cli')
    const probePromise = adapter.probeModels('local-codex-cli')
    await listModelsStarted

    // Retire driverA via readLiveQuota while held by activeProbes (not in adapter.engines, adapter.live, or adapter.sideRequests).
    writeFresh(join(codexHome, 'config.toml'), CUSTOM_CODEX_TOML)
    assert.equal(await adapter.readLiveQuota('local-codex-cli'), undefined)
    assert.equal(adapter.engines.has('local-codex-cli'), false)
    assert.equal(adapter.retiredDrivers.has(driverA), true)
    assert.equal(closedDrivers.includes(driverA), false)

    await adapter.dispose()
    assert.equal(closedDrivers.includes(driverA), true, 'dispose() must close retired drivers not referenced by engines or live')
    assert.equal(adapter.retiredDrivers.size, 0, 'dispose() must clear retiredDrivers')

    releaseListModels()
    await probePromise
  })
})

test('Cold-start Codex >= 0.129.0 probes CLI version before failover when only a sibling profile trusts cwd', async (t) => {
  await t.test('keeps custom sibling excluded when project config sets model_provider = openai', async (st) => {
    const repoDir = mkdtempSync(join(tmpdir(), 'dsb-4081-cold-proxy-'))
    const proxyDir = mkdtempSync(join(tmpdir(), 'dsb-4081-cold-proxy-home-'))
    st.after(() => {
      rmSync(repoDir, { recursive: true, force: true })
      rmSync(proxyDir, { recursive: true, force: true })
    })
    mkdirSync(join(repoDir, '.git'), { recursive: true })
    mkdirSync(join(repoDir, '.codex'), { recursive: true })
    writeFresh(join(repoDir, '.codex', 'config.toml'), OFFICIAL_CODEX_TOML)
    writeFresh(join(proxyDir, 'config.toml'), `${CUSTOM_CODEX_TOML}\n[projects.${JSON.stringify(repoDir)}]\ntrust_level = "trusted"\n`)

    const promptRoutes = []
    patchPrototypeEngine(st, CodexEngine.prototype, {
      async onPrompt(engine, session) {
        promptRoutes.push(engine.route)
        if (engine.route === 'local-codex-cli') {
          session.push({ type: 'error', error: Object.assign(new Error('429 official limit; resets in 5h'), { status: 429 }) })
          return
        }
        session.push({ type: 'text', text: 'unexpected-proxy-failover' })
        session.push({ type: 'done' })
      },
    })

    let versionProbes = 0
    const { adapter, rt } = await setupHost(st, {
      codexConfig: OFFICIAL_CODEX_TOML,
      profiles: [{ id: 'proxy', baseRoute: 'local-codex-cli', name: 'Proxy', configDir: proxyDir }],
      version: 'codex-cli 0.179.0',
      skipFreshList: true,
      onProbeVersion: () => { versionProbes += 1 },
    })
    rt.sessionFolder = () => repoDir
    rt.isFolder = async () => true
    rt.resolveAgent = async id => ({ session: { id, header: { cwd: repoDir } } })
    assert.equal(versionProbes, 0, 'cold start must have version unprobed before first turn')

    // Reactive failover on cold start: sibling @proxy trusts repoDir (which sets model_provider = openai),
    // so ensureVersionForBase must probe 0.179.0 before resolveQuotaRoute filters candidates.
    await assert.rejects(
      () => collectText(adapter.stream({
        provider: 'local-codex-cli',
        model: 'default',
        sessionId: 'cold-proxy-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }],
      })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(versionProbes, 1, 'cold-start turn must probe Codex CLI version when sibling profile trusts cwd')
    assert.deepEqual(promptRoutes, ['local-codex-cli'], 'official Codex must never fail over into custom @proxy on >= 0.129.0')

    // Subsequent proactive failover must also keep @proxy excluded and pre-block cleanly.
    await assert.rejects(
      () => collectText(adapter.stream({
        provider: 'local-codex-cli',
        model: 'default',
        sessionId: 'cold-proxy-2',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'second' }] }],
      })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.deepEqual(promptRoutes, ['local-codex-cli'], 'proactive failover must stay blocked rather than routing to custom @proxy')
  })

  await t.test('mirror: keeps healthy official sibling eligible when project config sets custom provider', async (st) => {
    const repoDir = mkdtempSync(join(tmpdir(), 'dsb-4081-cold-off2-'))
    const off2Dir = mkdtempSync(join(tmpdir(), 'dsb-4081-cold-off2-home-'))
    st.after(() => {
      rmSync(repoDir, { recursive: true, force: true })
      rmSync(off2Dir, { recursive: true, force: true })
    })
    mkdirSync(join(repoDir, '.git'), { recursive: true })
    mkdirSync(join(repoDir, '.codex'), { recursive: true })
    writeFresh(join(repoDir, '.codex', 'config.toml'), CUSTOM_CODEX_TOML)
    writeFresh(join(off2Dir, 'config.toml'), `${OFFICIAL_CODEX_TOML}\n[projects.${JSON.stringify(repoDir)}]\ntrust_level = "trusted"\n`)

    const promptRoutes = []
    patchPrototypeEngine(st, CodexEngine.prototype, {
      async onPrompt(engine, session) {
        promptRoutes.push(engine.route)
        if (engine.route === 'local-codex-cli') {
          session.push({ type: 'error', error: Object.assign(new Error('429 official limit; resets in 5h'), { status: 429 }) })
          return
        }
        assert.equal(session.customProvider, false, 'failed-over official sibling must pin customProvider=false on >= 0.129.0')
        session.push({ type: 'text', text: 'official2-ok' })
        session.push({ type: 'done' })
      },
    })

    let versionProbes = 0
    const { adapter, rt } = await setupHost(st, {
      codexConfig: OFFICIAL_CODEX_TOML,
      profiles: [{ id: 'official2', baseRoute: 'local-codex-cli', name: 'Official2', configDir: off2Dir }],
      version: 'codex-cli 0.179.0',
      skipFreshList: true,
      onProbeVersion: () => { versionProbes += 1 },
    })
    rt.sessionFolder = () => repoDir
    rt.isFolder = async () => true
    rt.resolveAgent = async id => ({ session: { id, header: { cwd: repoDir } } })
    assert.equal(versionProbes, 0, 'cold start must have version unprobed before first turn')

    const reactiveOut = await collectText(adapter.stream({
      provider: 'local-codex-cli',
      model: 'default',
      sessionId: 'cold-off2-1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'first' }] }],
    }))
    assert.equal(reactiveOut, 'official2-ok')
    assert.equal(versionProbes, 1, 'cold-start turn must probe Codex CLI version for trusting official sibling')
    assert.deepEqual(promptRoutes, ['local-codex-cli', 'local-codex-cli@official2'])

    // Proactive failover on a new session must also pick @official2 directly.
    const proactiveOut = await collectText(adapter.stream({
      provider: 'local-codex-cli',
      model: 'default',
      sessionId: 'cold-off2-2',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'second' }] }],
    }))
    assert.equal(proactiveOut, 'official2-ok')
    assert.deepEqual(promptRoutes, ['local-codex-cli', 'local-codex-cli@official2', 'local-codex-cli@official2'])
  })
})

test('projectOfficialCooldownRoutes keeps official-override bots blocked while unblocking custom-cwd bots across readRouteQuota, custom turns, and onQuotaHealthy', async (t) => {
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-p1-2-off-'))
  const customRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-p1-2-cust-'))
  t.after(() => {
    rmSync(officialRepo, { recursive: true, force: true })
    rmSync(customRepo, { recursive: true, force: true })
  })
  mkdirSync(join(officialRepo, '.git'), { recursive: true })
  mkdirSync(join(officialRepo, '.codex'), { recursive: true })
  writeFresh(join(officialRepo, '.codex', 'config.toml'), OFFICIAL_CODEX_TOML)
  mkdirSync(join(customRepo, '.git'), { recursive: true })

  let clock = 1_760_000_000_000
  const cwdBySession = { 'off-sess': officialRepo, 'cust-sess': customRepo, 'cust-inflight': customRepo }
  let releaseInflightCustom
  const inflightCustomStarted = new Promise((resolve) => {
    patchPrototypeEngine(t, CodexEngine.prototype, {
      async onPrompt(_engine, session, blocks) {
        const text = blocks?.[0]?.text ?? ''
        if (text.includes('off-429')) {
          session.push({ type: 'error', error: Object.assign(new Error('429 official limit; resets in 1m'), { status: 429 }) })
          return
        }
        if (text.includes('cust-inflight')) {
          resolve()
          await new Promise((done) => { releaseInflightCustom = done })
        }
        session.push({ type: 'text', text: 'custom-ok' })
        session.push({ type: 'done' })
      },
    })
  })

  const kickoffs = []
  const bots = {
    bOfficial: { id: 'bOfficial', name: 'OfficialSessionBot' },
    bOfficialDir: { id: 'bOfficialDir', name: 'OfficialWorkDirBot', workDir: officialRepo },
    bCustom: { id: 'bCustom', name: 'CustomBot', workDir: customRepo },
    bSibling: { id: 'bSibling', name: 'SiblingBot', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli@work', at: clock } },
  }
  const userToml = `${CUSTOM_CODEX_TOML}
[projects.${JSON.stringify(officialRepo)}]
trust_level = "trusted"
`
  const { root, adapter, rt } = await setupHost(t, {
    codexConfig: userToml,
    bots,
    version: 'codex-cli 0.128.0',
    now: () => clock,
    releaseKickoff: async (bot) => { kickoffs.push(bot.id) },
  })
  const workDir = join(root, 'codex-work-p1-2')
  mkdirSync(workDir, { recursive: true })
  writeFresh(join(workDir, 'config.toml'), OFFICIAL_CODEX_TOML)
  rt.state.localAgents.profiles.push({ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: workDir })
  await rt.localAgentsEndpoint('local-agents', {})
  rt.sessionFolder = session => cwdBySession[session?.id] ?? customRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? customRepo } } })

  // Start an in-flight custom turn to exercise onQuotaHealthy later.
  const inflightPromise = collectText(adapter.stream({
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: 'cust-inflight',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'cust-inflight' }] }],
  }))
  await inflightCustomStarted

  // 1) Official override turn hits 429 -> arms official cooldown + projectOfficialCooldownRoutes.
  await assert.rejects(
    () => collectText(adapter.stream({
      provider: 'local-codex-cli',
      model: 'default',
      sessionId: 'off-sess',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'off-429' }] }],
    })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  bots.bOfficial.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', sessionId: 'off-sess', at: clock }
  bots.bOfficialDir.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', at: clock }
  bots.bCustom.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', sessionId: 'cust-sess', at: clock }

  // 2) Settings reads local-agent-quota (readRouteQuota -> releaseCustomRouteCooldown):
  // custom-cwd bot unblocks, while BOTH official-override bots and sibling stay blocked.
  const quotaRes = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli' })
  assert.equal(quotaRes.unsupportedReason, 'custom-provider')
  assert.equal(bots.bCustom.blocked, undefined, 'custom-cwd bot must unblock on readRouteQuota')
  assert.deepEqual(kickoffs, ['bCustom'])
  assert.equal(bots.bOfficial.blocked?.sessionId, 'off-sess', 'official-override session bot must stay blocked on readRouteQuota')
  assert.equal(bots.bOfficialDir.blocked?.provider, 'local-codex-cli', 'official-override workDir bot must stay blocked on readRouteQuota')
  assert.equal(bots.bSibling.blocked?.provider, 'local-codex-cli@work')

  // 3) Custom-cwd turn runs (resolveQuotaRoute -> releaseCustomRouteCooldown + onQuotaHealthy):
  // re-armed custom bot unblocks, while official-override bots remain blocked.
  bots.bCustom.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', sessionId: 'cust-sess', at: clock }
  kickoffs.length = 0
  assert.equal(
    await collectText(adapter.stream({
      provider: 'local-codex-cli',
      model: 'default',
      sessionId: 'cust-sess',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'cust-run' }] }],
    })),
    'custom-ok',
  )
  assert.equal(bots.bCustom.blocked, undefined, 'custom-cwd bot must unblock on custom turn')
  assert.deepEqual(kickoffs, ['bCustom'])
  assert.equal(bots.bOfficial.blocked?.sessionId, 'off-sess', 'official-override session bot must stay blocked after custom turn')
  assert.equal(bots.bOfficialDir.blocked?.provider, 'local-codex-cli', 'official-override workDir bot must stay blocked after custom turn')

  // 4) Already-in-flight custom turn finishes (onQuotaHealthy directly):
  // re-armed custom bot unblocks, while official-override bots STILL stay blocked.
  bots.bCustom.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', sessionId: 'cust-inflight', at: clock }
  kickoffs.length = 0
  releaseInflightCustom()
  assert.equal(await inflightPromise, 'custom-ok')
  assert.equal(bots.bCustom.blocked, undefined, 'custom-cwd bot must unblock on onQuotaHealthy')
  assert.deepEqual(kickoffs, ['bCustom'])
  assert.equal(bots.bOfficial.blocked?.sessionId, 'off-sess', 'official-override session bot must stay blocked on onQuotaHealthy')
  assert.equal(bots.bOfficialDir.blocked?.provider, 'local-codex-cli', 'official-override workDir bot must stay blocked on onQuotaHealthy')

  // 5) Removing project override flips officialRepo to custom -> next release unblocks official bots immediately.
  rmSync(join(officialRepo, '.codex', 'config.toml'), { force: true })
  kickoffs.length = 0
  await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli' })
  assert.equal(bots.bOfficial.blocked, undefined, 'bot must unblock once project official override is removed')
  assert.equal(bots.bOfficialDir.blocked, undefined, 'workDir bot must unblock once project official override is removed')
  assert.deepEqual(kickoffs.sort(), ['bOfficial', 'bOfficialDir'])

  // 6) Restore override, re-arm bOfficial.blocked, then let official cooldown expire -> unblocks cleanly.
  writeFresh(join(officialRepo, '.codex', 'config.toml'), OFFICIAL_CODEX_TOML)
  bots.bOfficial.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', sessionId: 'off-sess', at: clock }
  clock += 120_000
  kickoffs.length = 0
  await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli' })
  assert.equal(bots.bOfficial.blocked, undefined, 'official-override bot must unblock once official cooldown expires')
  assert.deepEqual(kickoffs, ['bOfficial'])
  assert.equal(bots.bSibling.blocked?.provider, 'local-codex-cli@work', 'sibling block must remain untouched')
})

test('adapter.ask() passes cwd: probeDir to resolveQuotaRoute and formatQuotaExhausted on reactive quota exhaustion', async (t) => {
  const probeRoot = mkdtempSync(join(tmpdir(), 'dsb-4081-ask-probe-'))
  t.after(() => rmSync(probeRoot, { recursive: true, force: true }))
  mkdirSync(join(probeRoot, '.git'), { recursive: true })
  mkdirSync(join(probeRoot, '.claude'), { recursive: true })

  patchPrototypeEngine(t, ClaudeEngine.prototype, {
    async onPrompt(_engine, session) {
      session.push({ type: 'error', error: Object.assign(new Error('429 official limit; resets in 5h'), { status: 429 }) })
    },
  })

  const { root, adapter, rt } = await setupHost(t, {
    claudeSettings: OFFICIAL_CLAUDE_SETTINGS,
    engineKey: 'local-claude-code',
  })
  const workDir = join(root, 'claude-work-ask')
  mkdirSync(workDir, { recursive: true })
  writeFresh(join(workDir, 'settings.json'), OFFICIAL_CLAUDE_SETTINGS)
  rt.state.localAgents.profiles.push({ id: 'work', baseRoute: 'local-claude-code', name: 'Work', configDir: workDir })
  await rt.localAgentsEndpoint('local-agents', {})

  const resolveCalls = []
  const formatCalls = []
  const origResolve = adapter.deps.resolveQuotaRoute
  const origFormat = adapter.deps.formatQuotaExhausted
  adapter.deps.probeCwd = () => probeRoot
  adapter.deps.resolveQuotaRoute = (route, opts) => {
    resolveCalls.push({ route, opts })
    return origResolve(route, opts)
  }
  adapter.deps.formatQuotaExhausted = (route, opts) => {
    formatCalls.push({ route, opts })
    return origFormat(route, opts)
  }

  await assert.rejects(
    () => adapter.ask('ask-cwd-1', {
      route: 'local-claude-code',
      model: 'default',
      system: 'sys',
      prompt: 'hi',
    }),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )

  const preflightResolves = resolveCalls.filter(call => (call.opts?.exclude?.size ?? 0) === 0)
  assert.equal(preflightResolves.length, 1, 'ask() should run pre-flight resolveQuotaRoute once')
  assert.equal(preflightResolves[0].opts?.cwd, probeRoot, 'ask() pre-flight resolveQuotaRoute must receive cwd: probeDir')
  const reactiveResolves = resolveCalls.filter(call => call.opts?.exclude?.size > 0)
  assert.ok(reactiveResolves.length >= 2, 'ask() should attempt reactive failover across both routes')
  for (const call of reactiveResolves) {
    assert.equal(call.opts?.cwd, probeRoot, 'ask() reactive resolveQuotaRoute must receive cwd: probeDir')
  }
  assert.equal(formatCalls.length, 1, 'ask() all-exhausted reactive path must call formatQuotaExhausted')
  assert.equal(formatCalls[0].opts?.cwd, probeRoot, 'ask() formatQuotaExhausted must receive cwd: probeDir')
})

test('local-agent-refresh preserves active projectOfficialCooldownRoutes and keeps official-override bots blocked (even when signed out)', async (t) => {
  await t.test('Codex base route and profile preserve active 429 cooldown across refresh', async (st) => {
    const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-ref-off-'))
    const customRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-ref-cust-'))
    st.after(() => {
      rmSync(officialRepo, { recursive: true, force: true })
      rmSync(customRepo, { recursive: true, force: true })
    })
    mkdirSync(join(officialRepo, '.git'), { recursive: true })
    mkdirSync(join(officialRepo, '.codex'), { recursive: true })
    writeFresh(join(officialRepo, '.codex', 'config.toml'), OFFICIAL_CODEX_TOML)
    mkdirSync(join(customRepo, '.git'), { recursive: true })

    let clock = 1_760_000_000_000
    let officialCalls = 0
    const cwdBySession = { 'ref-off': officialRepo, 'ref-prof-off': officialRepo, 'ref-cust': customRepo }
    patchPrototypeEngine(st, CodexEngine.prototype, {
      async onPrompt(_engine, session, blocks) {
        const text = blocks?.[0]?.text ?? ''
        if (session.quotaCwd === officialRepo) officialCalls += 1
        if (text.includes('off-429')) {
          session.push({ type: 'error', error: Object.assign(new Error('429 official limit; resets in 5m'), { status: 429 }) })
          return
        }
        session.push({ type: 'text', text: 'ok' })
        session.push({ type: 'done' })
      },
    })

    const kickoffs = []
    const bots = {
      bOffBase: { id: 'bOffBase', name: 'OffBase', workDir: officialRepo },
      bCustBase: { id: 'bCustBase', name: 'CustBase', workDir: customRepo },
      bOffProf: { id: 'bOffProf', name: 'OffProf', workDir: officialRepo },
      bCustProf: { id: 'bCustProf', name: 'CustProf', workDir: customRepo },
    }
    const userToml = `${CUSTOM_CODEX_TOML}
[projects.${JSON.stringify(officialRepo)}]
trust_level = "trusted"
`
    const profileDir = mkdtempSync(join(tmpdir(), 'dsb-4081-ref-prof-'))
    st.after(() => rmSync(profileDir, { recursive: true, force: true }))
    writeFresh(join(profileDir, 'config.toml'), userToml)

    let signedInState = true
    const { codexHome, adapter, rt } = await setupHost(st, {
      codexConfig: userToml,
      profiles: [{ id: 'proxy', baseRoute: 'local-codex-cli', name: 'Proxy', configDir: profileDir }],
      bots,
      version: 'codex-cli 0.128.0',
      now: () => clock,
      probeSignIn: async () => signedInState,
      releaseKickoff: async (bot) => { kickoffs.push(bot.id) },
    })
    rt.sessionFolder = session => cwdBySession[session?.id] ?? customRepo
    rt.isFolder = async () => true
    rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? customRepo } } })

    // 1) Arm project-official 429 cooldowns on BOTH base route and named profile while signed in.
    // A single stream from base route hits 429 on base, fails over to @proxy, and hits 429 on @proxy too,
    // arming projectOfficialCooldownRoutes on BOTH routes!
    await assert.rejects(
      () => collectText(adapter.stream({
        provider: 'local-codex-cli',
        model: 'default',
        sessionId: 'ref-off',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'off-429' }] }],
      })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(officialCalls, 2, 'both base route and @proxy must have run and hit 429 to arm cooldowns')
    bots.bOffBase.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', sessionId: 'ref-off', at: clock }
    bots.bCustBase.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', sessionId: 'ref-cust', at: clock }
    bots.bOffProf.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli@proxy', sessionId: 'ref-prof-off', at: clock }
    bots.bCustProf.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli@proxy', sessionId: 'ref-cust', at: clock }

    // 2) Flip both routes to signed out (and sign-in unknown) and click Refresh in Settings -> Local agents:
    // custom-cwd bots unblock, while official-override bots stay blocked and official 429 cooldowns stay active!
    signedInState = false
    const refreshedOut = await rt.localAgentsEndpoint('local-agent-refresh', {})
    assert.equal(refreshedOut.detected.find(a => a.route === 'local-codex-cli')?.signedIn, false)
    assert.equal(refreshedOut.profiles.find(p => p.route === 'local-codex-cli@proxy')?.signedIn, false)
    assert.equal(bots.bCustBase.blocked, undefined, 'custom-cwd base bot should unblock on refresh')
    assert.equal(bots.bCustProf.blocked, undefined, 'custom-cwd profile bot should unblock on refresh')
    assert.deepEqual(kickoffs.sort(), ['bCustBase', 'bCustProf'])
    assert.equal(bots.bOffBase.blocked?.provider, 'local-codex-cli', 'official-override base bot must stay blocked on refresh when signed out')
    assert.equal(bots.bOffProf.blocked?.provider, 'local-codex-cli@proxy', 'official-override profile bot must stay blocked on refresh when signed out')

    // With sign-in unknown (null), candidates remain eligible in failover, so rejecting with zero new CLI calls
    // proves the 429 cooldown itself survived refresh while not verified signed in.
    signedInState = null
    kickoffs.length = 0
    await rt.localAgentsEndpoint('local-agent-refresh', {})
    assert.deepEqual(kickoffs, [])
    assert.equal(bots.bOffBase.blocked?.provider, 'local-codex-cli')
    assert.equal(bots.bOffProf.blocked?.provider, 'local-codex-cli@proxy')

    const callsBefore = officialCalls
    await assert.rejects(
      () => collectText(adapter.stream({
        provider: 'local-codex-cli',
        model: 'default',
        sessionId: 'ref-off',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'still-cooling' }] }],
      })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    await assert.rejects(
      () => collectText(adapter.stream({
        provider: 'local-codex-cli@proxy',
        model: 'default',
        sessionId: 'ref-prof-off',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'still-cooling' }] }],
      })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(officialCalls, callsBefore, 'refresh when signed out/unknown must not clear active projectOfficialCooldownRoutes cooldowns')

    // 3) Manual refresh while verified signed in (signedIn === true) clears active projectOfficialCooldownRoutes
    // and unblocks official-override bots, allowing subsequent official turns to run immediately.
    signedInState = true
    kickoffs.length = 0
    const refreshedIn = await rt.localAgentsEndpoint('local-agent-refresh', {})
    assert.equal(refreshedIn.detected.find(a => a.route === 'local-codex-cli')?.signedIn, true)
    assert.equal(refreshedIn.profiles.find(p => p.route === 'local-codex-cli@proxy')?.signedIn, true)
    assert.equal(bots.bOffBase.blocked, undefined, 'manual refresh while signed in must unblock official-override base bot')
    assert.equal(bots.bOffProf.blocked, undefined, 'manual refresh while signed in must unblock official-override profile bot')
    assert.deepEqual(kickoffs.sort(), ['bOffBase', 'bOffProf'])
    assert.equal(
      await collectText(adapter.stream({
        provider: 'local-codex-cli',
        model: 'default',
        sessionId: 'ref-off',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'after-manual-refresh' }] }],
      })),
      'ok',
    )
    assert.equal(officialCalls, callsBefore + 1, 'official-override turn must proceed after signed-in manual refresh clears cooldown')

    // 4) Re-arm active 429 cooldown, stay signed out, and advance past expiry: refresh cleans up expired cooldown cleanly.
    await assert.rejects(
      () => collectText(adapter.stream({
        provider: 'local-codex-cli',
        model: 'default',
        sessionId: 'ref-off',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'off-429' }] }],
      })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    bots.bOffBase.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', sessionId: 'ref-off', at: clock }
    bots.bOffProf.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli@proxy', sessionId: 'ref-prof-off', at: clock }
    signedInState = false
    clock += 10 * 60_000
    kickoffs.length = 0
    await rt.localAgentsEndpoint('local-agent-refresh', {})
    assert.equal(bots.bOffBase.blocked, undefined, 'expired base official cooldown should clear on refresh even when signed out')
    assert.equal(bots.bOffProf.blocked, undefined, 'expired profile official cooldown should clear on refresh even when signed out')
    assert.deepEqual(kickoffs.sort(), ['bOffBase', 'bOffProf'])
    assert.ok(codexHome)
  })

  await t.test('Claude globally-custom route preserves active passive project-official meter across refresh when signed out', async (st) => {
    const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-ref-cl-off-'))
    st.after(() => rmSync(officialRepo, { recursive: true, force: true }))
    mkdirSync(join(officialRepo, '.git'), { recursive: true })
    mkdirSync(join(officialRepo, '.claude'), { recursive: true })
    writeFresh(join(officialRepo, '.claude', 'settings.local.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: '' },
    }))

    let clock = 1_760_000_000_000
    let promptCalls = 0
    patchPrototypeEngine(st, ClaudeEngine.prototype, {
      async onPrompt(engine, session) {
        promptCalls += 1
        engine.onQuotaUpdate?.(engine.route, exhaustedClaudeEvent(clock + 60_000), { customProvider: false, cwd: officialRepo })
        session.push({ type: 'text', text: 'seeded' })
        session.push({ type: 'done' })
      },
    })

    const bots = {
      bOff: { id: 'bOff', name: 'ClaudeOffBot', workDir: officialRepo },
    }
    let signedInState = true
    const { claudeHome, adapter, rt } = await setupHost(st, {
      claudeSettings: CUSTOM_CLAUDE_SETTINGS,
      engineKey: 'local-claude-code',
      bots,
      now: () => clock,
      probeSignIn: async () => signedInState,
    })
    rt.sessionFolder = () => officialRepo
    rt.isFolder = async () => true
    rt.resolveAgent = async id => ({ session: { id, header: { cwd: officialRepo } } })

    assert.equal(
      await collectText(adapter.stream({
        provider: 'local-claude-code',
        model: 'default',
        sessionId: 'cl-ref-off',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'seed' }] }],
      })),
      'seeded',
    )
    bots.bOff.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-claude-code', sessionId: 'cl-ref-off', at: clock }

    // Refresh while signed out must preserve the passive exhausted meter and keep bOff blocked.
    signedInState = false
    clock += 10_000
    const refreshed = await rt.localAgentsEndpoint('local-agent-refresh', {})
    assert.equal(refreshed.detected.find(a => a.route === 'local-claude-code')?.signedIn, false)
    assert.equal(bots.bOff.blocked?.provider, 'local-claude-code', 'passive project-official cooldown must keep official bot blocked on refresh')
    const callsBefore = promptCalls
    await assert.rejects(
      () => collectText(adapter.stream({
        provider: 'local-claude-code',
        model: 'default',
        sessionId: 'cl-ref-off',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'still-exhausted' }] }],
      })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(promptCalls, callsBefore, 'refresh must not wipe passive quotaProbes cooldown while projectOfficialCooldownRoutes is active')

    // Once passive resetAt passes, refresh cleans up and unblocks bOff.
    signedInState = true
    clock += 120_000
    await rt.localAgentsEndpoint('local-agent-refresh', {})
    assert.equal(bots.bOff.blocked, undefined, 'expired passive cooldown should unblock on refresh')
    assert.ok(claudeHome)
  })
})

test('adapter.ask() pre-flight quota routing, allExhaustedMessage, and cold-start Codex version check agree with probeDir', async (t) => {
  await t.test('project-custom probeDir bypasses official cooldown on pre-flight and matches post-open customProvider', async (st) => {
    const customProbe = mkdtempSync(join(tmpdir(), 'dsb-4081-ask-custom-'))
    const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-ask-off-'))
    st.after(() => {
      rmSync(customProbe, { recursive: true, force: true })
      rmSync(officialRepo, { recursive: true, force: true })
    })
    mkdirSync(join(customProbe, '.git'), { recursive: true })
    mkdirSync(join(customProbe, '.claude'), { recursive: true })
    writeFresh(join(customProbe, '.claude', 'settings.json'), CUSTOM_CLAUDE_SETTINGS)
    mkdirSync(join(officialRepo, '.git'), { recursive: true })

    const openedCustomFlags = []
    patchPrototypeEngine(st, ClaudeEngine.prototype, {
      onOpen(_engine, _session, opts) {
        openedCustomFlags.push(opts?.customProvider)
      },
      async onPrompt(_engine, session, blocks) {
        const text = blocks?.[0]?.text ?? ''
        if (text.includes('cool-official')) {
          session.push({ type: 'error', error: Object.assign(new Error('429 official limit; resets in 5h'), { status: 429 }) })
          return
        }
        session.push({ type: 'text', text: 'ask-custom-ok' })
        session.push({ type: 'done' })
      },
    })

    const { adapter, rt } = await setupHost(st, {
      claudeSettings: OFFICIAL_CLAUDE_SETTINGS,
      engineKey: 'local-claude-code',
    })
    rt.sessionFolder = () => officialRepo
    rt.isFolder = async () => true
    rt.resolveAgent = async id => ({ session: { id, header: { cwd: officialRepo } } })
    adapter.deps.probeCwd = () => customProbe

    // Arm official cooldown on the global official Claude route.
    await assert.rejects(
      () => collectText(adapter.stream({
        provider: 'local-claude-code',
        model: 'default',
        sessionId: 'ask-preflight-off',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'cool-official' }] }],
      })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )

    // Pre-flight ask() sees cwd=customProbe -> bypasses official cooldown and opens with customProvider:true.
    const out = await adapter.ask('ask-preflight-custom', {
      route: 'local-claude-code',
      model: 'default',
      system: 'sys',
      prompt: 'hi',
    })
    assert.equal(out, 'ask-custom-ok')
    assert.equal(openedCustomFlags.at(-1), true)

    // With a fresh ephemeral dsb-probe-* dir (no custom override), pre-flight throws LOCAL_AGENT_QUOTA and cleans up the dir.
    let ephemeralDir
    adapter.deps.probeCwd = () => {
      ephemeralDir = mkdtempSync(join(tmpdir(), 'dsb-probe-'))
      return ephemeralDir
    }
    await assert.rejects(
      () => adapter.ask('ask-preflight-clean', {
        route: 'local-claude-code',
        model: 'default',
        system: 'sys',
        prompt: 'hi',
      }),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.ok(ephemeralDir)
    assert.equal(existsSync(ephemeralDir), false, 'pre-flight allExhausted must clean up its ephemeral probeDir')
  })

  await t.test('project-official probeDir enforces pre-flight allExhausted with cwd and cleans up probeDir on early throw', async (st) => {
    const officialParent = mkdtempSync(join(tmpdir(), 'dsb-4081-ask-parent-'))
    st.after(() => rmSync(officialParent, { recursive: true, force: true }))
    mkdirSync(join(officialParent, '.git'), { recursive: true })
    mkdirSync(join(officialParent, '.claude'), { recursive: true })
    writeFresh(join(officialParent, '.claude', 'settings.local.json'), JSON.stringify({
      env: { ANTHROPIC_BASE_URL: '', ANTHROPIC_AUTH_TOKEN: '' },
    }))

    let promptCalls = 0
    patchPrototypeEngine(st, ClaudeEngine.prototype, {
      async onPrompt(_engine, session) {
        promptCalls += 1
        session.push({ type: 'error', error: Object.assign(new Error('429 official limit; resets in 5h'), { status: 429 }) })
      },
    })

    const { adapter, rt } = await setupHost(st, {
      claudeSettings: CUSTOM_CLAUDE_SETTINGS,
      engineKey: 'local-claude-code',
    })
    rt.sessionFolder = () => officialParent
    rt.isFolder = async () => true
    rt.resolveAgent = async id => ({ session: { id, header: { cwd: officialParent } } })
    adapter.deps.probeCwd = () => officialParent

    const formatCalls = []
    const origFormat = adapter.deps.formatQuotaExhausted
    adapter.deps.formatQuotaExhausted = (route, opts) => {
      formatCalls.push({ route, opts })
      return origFormat(route, opts)
    }

    // First ask() hits official 429 in officialParent and arms projectOfficialCooldownRoutes.
    await assert.rejects(
      () => adapter.ask('ask-off-1', { route: 'local-claude-code', model: 'default', system: 'sys', prompt: 'first' }),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(promptCalls, 1)

    // Second ask() must fail fast in pre-flight (without calling engine.open/prompt) and pass cwd: probeDir to formatQuotaExhausted.
    await assert.rejects(
      () => adapter.ask('ask-off-2', { route: 'local-claude-code', model: 'default', system: 'sys', prompt: 'second' }),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(promptCalls, 1, 'pre-flight resolveQuotaRoute must pre-block official-override probeDir')
    assert.equal(formatCalls.at(-1)?.opts?.cwd, officialParent, 'pre-flight allExhaustedMessage must pass cwd: probeDir')
  })

  await t.test('cold-start Codex >= 0.129.0 probes CLI version before ask() pre-flight resolveQuotaRoute', async (st) => {
    const trustedProbe = mkdtempSync(join(tmpdir(), 'dsb-4081-ask-codex-'))
    st.after(() => rmSync(trustedProbe, { recursive: true, force: true }))
    mkdirSync(join(trustedProbe, '.git'), { recursive: true })
    mkdirSync(join(trustedProbe, '.codex'), { recursive: true })
    writeFresh(join(trustedProbe, '.codex', 'config.toml'), CUSTOM_CODEX_TOML)

    const openCustomFlags = []
    patchPrototypeEngine(st, CodexEngine.prototype, {
      onOpen(_engine, _session, opts) {
        openCustomFlags.push(opts?.customProvider)
      },
      async onPrompt(_engine, session) {
        session.push({ type: 'text', text: 'codex-ask-ok' })
        session.push({ type: 'done' })
      },
    })

    let versionProbes = 0
    const userToml = `${OFFICIAL_CODEX_TOML}
[projects.${JSON.stringify(trustedProbe)}]
trust_level = "trusted"
`
    const { adapter } = await setupHost(st, {
      codexConfig: userToml,
      version: 'codex-cli 0.179.0',
      skipFreshList: true,
      onProbeVersion: () => { versionProbes += 1 },
    })
    adapter.deps.probeCwd = () => trustedProbe
    assert.equal(versionProbes, 0)

    let probesAtResolve = -1
    const origResolve = adapter.deps.resolveQuotaRoute
    adapter.deps.resolveQuotaRoute = (route, opts) => {
      probesAtResolve = versionProbes
      return origResolve(route, opts)
    }

    const out = await adapter.ask('ask-codex-cold', {
      route: 'local-codex-cli',
      model: 'default',
      system: 'sys',
      prompt: 'hi',
    })
    assert.equal(out, 'codex-ask-ok')
    assert.equal(probesAtResolve, 1, 'ask() must probe Codex version before pre-flight resolveQuotaRoute')
    assert.equal(openCustomFlags.at(-1), false, 'Codex >= 0.129.0 denylist must classify trusted project custom override as official')
  })
})

test('Temporary global-official toggle does not erase active projectOfficialCooldownRoutes', async (t) => {
  const officialRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-toggle-off-'))
  const customRepo = mkdtempSync(join(tmpdir(), 'dsb-4081-toggle-cust-'))
  t.after(() => {
    rmSync(officialRepo, { recursive: true, force: true })
    rmSync(customRepo, { recursive: true, force: true })
  })
  mkdirSync(join(officialRepo, '.git'), { recursive: true })
  mkdirSync(join(officialRepo, '.codex'), { recursive: true })
  writeFresh(join(officialRepo, '.codex', 'config.toml'), OFFICIAL_CODEX_TOML)
  mkdirSync(join(customRepo, '.git'), { recursive: true })

  let clock = 1_760_000_000_000
  let officialCalls = 0
  let capturedOnQuotaUpdate
  const cwdBySession = { 'tog-off': officialRepo, 'tog-cust': customRepo }
  patchPrototypeEngine(t, CodexEngine.prototype, {
    onOpen(engine) {
      capturedOnQuotaUpdate = engine.onQuotaUpdate
    },
    async onPrompt(_engine, session, blocks) {
      const text = blocks?.[0]?.text ?? ''
      if (session.quotaCwd === officialRepo) officialCalls += 1
      if (text.includes('off-429')) {
        session.push({ type: 'error', error: Object.assign(new Error('429 official limit; resets in 5m'), { status: 429 }) })
        return
      }
      session.push({ type: 'text', text: 'custom-ok' })
      session.push({ type: 'done' })
    },
    onReadRateLimits() {
      return exhaustedCodexPayload(Math.floor((clock + 5 * 60_000) / 1000))
    },
  })

  const customUserToml = `${CUSTOM_CODEX_TOML}
[projects.${JSON.stringify(officialRepo)}]
trust_level = "trusted"
`
  const bots = {
    bOfficial: { id: 'bOfficial', name: 'OfficialBot', workDir: officialRepo },
  }
  let signedInState = true
  const { codexHome, adapter, rt } = await setupHost(t, {
    codexConfig: customUserToml,
    bots,
    version: 'codex-cli 0.128.0',
    now: () => clock,
    probeSignIn: async () => signedInState,
  })
  rt.sessionFolder = session => cwdBySession[session?.id] ?? customRepo
  rt.isFolder = async () => true
  rt.resolveAgent = async id => ({ session: { id, header: { cwd: cwdBySession[id] ?? customRepo } } })

  // 1) Official project-override turn hits 429 -> arms projectOfficialCooldownRoutes.
  await assert.rejects(
    () => collectText(adapter.stream({
      provider: 'local-codex-cli',
      model: 'default',
      sessionId: 'tog-off',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'off-429' }] }],
    })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(officialCalls, 1)
  bots.bOfficial.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', sessionId: 'tog-off', at: clock }

  // 2) Temporarily toggle global config to official and run readRouteQuota, onQuotaUpdate,
  // and signed-out refresh — none may erase projectOfficialCooldownRoutes while cooling down.
  writeFresh(join(codexHome, 'config.toml'), OFFICIAL_CODEX_TOML)
  await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli' })
  capturedOnQuotaUpdate?.('local-codex-cli', exhaustedCodexPayload(Math.floor((clock + 5 * 60_000) / 1000)), { customProvider: false, cwd: officialRepo })
  signedInState = false
  await rt.localAgentsEndpoint('local-agent-refresh', {})

  // 3) Toggle global config back to custom -> custom turn runs, while official bot and cooldown remain intact!
  signedInState = true
  writeFresh(join(codexHome, 'config.toml'), customUserToml)
  assert.equal(
    await collectText(adapter.stream({
      provider: 'local-codex-cli',
      model: 'default',
      sessionId: 'tog-cust',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'cust-run' }] }],
    })),
    'custom-ok',
  )
  await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli' })
  assert.equal(bots.bOfficial.blocked?.provider, 'local-codex-cli', 'temporary global-official toggle must not let custom turns unblock official bot')
  await assert.rejects(
    () => collectText(adapter.stream({
      provider: 'local-codex-cli',
      model: 'default',
      sessionId: 'tog-off',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'still-cooling' }] }],
    })),
    err => err.code === 'LOCAL_AGENT_QUOTA',
  )
  assert.equal(officialCalls, 1, 'official cooldown must remain active after temporary global-official toggle')
})

test('readLiveQuota and cold forkSession protect in-flight Codex drivers in engineInUse across hot config flips', async (t) => {
  await t.test('readLiveQuota retires driver on hot-flip and closes only after RPC settles', async (st) => {
    const closedDrivers = []
    let releaseRead
    const readStarted = new Promise((resolve) => {
      patchPrototypeEngine(st, CodexEngine.prototype, {
        async onPrompt(_engine, session) {
          session.push({ type: 'text', text: 'ok' })
          session.push({ type: 'done' })
        },
        async onReadRateLimits() {
          resolve()
          await new Promise((done) => { releaseRead = done })
          return exhaustedCodexPayload()
        },
        onClose(engine) {
          closedDrivers.push(engine)
        },
      })
    })

    const { codexHome, adapter } = await setupHost(st, { codexConfig: OFFICIAL_CODEX_TOML })
    const driverA = adapter.engine('local-codex-cli')
    const reading = adapter.readLiveQuota('local-codex-cli')
    await readStarted

    // Hot-flip config and request engine -> driverA must retire, NOT close mid-RPC.
    writeFresh(join(codexHome, 'config.toml'), CUSTOM_CODEX_TOML)
    const driverB = adapter.engine('local-codex-cli')
    assert.notEqual(driverB, driverA)
    assert.equal(adapter.retiredDrivers.has(driverA), true, 'readLiveQuota must keep driverA in engineInUse so hot-flip retires it')
    assert.equal(closedDrivers.includes(driverA), false, 'driverA must stay open while readRateLimits RPC is in flight')

    releaseRead()
    const out = await reading
    assert.ok(out?.rateLimits)
    assert.equal(closedDrivers.includes(driverA), true, 'retired driverA must close once readLiveQuota settles')
    assert.equal(adapter.retiredDrivers.has(driverA), false)
  })

  await t.test('cold forkSession isolates its temporary driver in engineInUse across hot-flip and closes it once fork RPC settles', async (st) => {
    const closedDrivers = []
    let forkDriver
    let releaseFork
    const forkStarted = new Promise((resolve) => {
      patchPrototypeEngine(st, CodexEngine.prototype, {
        async onPrompt(_engine, session) {
          session.push({ type: 'text', text: 'ok' })
          session.push({ type: 'done' })
        },
        async onFork(engine) {
          forkDriver = engine
          resolve()
          await new Promise((done) => { releaseFork = done })
          return { cliSessionId: 'forked-cli-1' }
        },
        onClose(engine) {
          closedDrivers.push(engine)
        },
      })
    })

    const { root, codexHome, adapter, rt } = await setupHost(st, { codexConfig: OFFICIAL_CODEX_TOML })
    const driverA = adapter.engine('local-codex-cli')
    rt.state.localAgents.sessions['parent-cold'] = {
      route: 'local-codex-cli',
      cliSessionId: 'parent-cli-1',
      cwd: root,
      model: 'default',
    }

    const forking = adapter.forkSession('parent-cold', 'child-fork', { cwd: root, model: 'default' })
    await forkStarted
    assert.ok(forkDriver, 'cold forkSession must invoke fork() on its spawned Codex driver')
    assert.notEqual(forkDriver, driverA, 'cold forkSession must use an isolated temporary driver rather than reusing cached driverA')
    assert.equal(adapter.engineInUse(forkDriver), true, 'cold forkSession must keep forkDriver in engineInUse while RPC is in flight')

    // Hot-flip config and request engine -> unused cached driverA replaces cleanly with driverB
    // while isolated forkDriver remains open and undisturbed mid-fork.
    writeFresh(join(codexHome, 'config.toml'), CUSTOM_CODEX_TOML)
    const driverB = adapter.engine('local-codex-cli')
    assert.notEqual(driverB, driverA)
    assert.notEqual(driverB, forkDriver)
    assert.equal(closedDrivers.includes(driverA), true, 'unused cached driverA must close on hot-flip')
    assert.equal(closedDrivers.includes(forkDriver), false, 'isolated forkDriver must stay open while fork RPC is in flight')
    assert.equal(adapter.engineInUse(forkDriver), true, 'isolated forkDriver must stay tracked in engineInUse across hot-flip')

    releaseFork()
    const result = await forking
    assert.equal(result?.cliSessionId, 'forked-cli-1')
    assert.equal(closedDrivers.includes(forkDriver), true, 'isolated forkDriver must close once cold forkSession settles')
    assert.equal(adapter.engineInUse(forkDriver), false)
    assert.equal(adapter.sideRequests.size, 0)
    assert.equal(adapter.retiredDrivers.has(driverA), false)
    assert.equal(adapter.retiredDrivers.has(forkDriver), false)
  })
})

test('local-agent-profile-update only calls releaseCustomRouteCooldown after rt.save() succeeds', async (t) => {
  const kickoffs = []
  const bots = {
    bWork: { id: 'bWork', name: 'WorkBot', blocked: { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli@work', at: Date.now() } },
  }
  const officialDir = mkdtempSync(join(tmpdir(), 'dsb-4081-upd-off-'))
  const customDir = mkdtempSync(join(tmpdir(), 'dsb-4081-upd-cust-'))
  t.after(() => {
    rmSync(officialDir, { recursive: true, force: true })
    rmSync(customDir, { recursive: true, force: true })
  })
  writeFresh(join(officialDir, 'config.toml'), OFFICIAL_CODEX_TOML)
  writeFresh(join(customDir, 'config.toml'), CUSTOM_CODEX_TOML)

  const { rt } = await setupHost(t, {
    codexConfig: OFFICIAL_CODEX_TOML,
    profiles: [{ id: 'work', baseRoute: 'local-codex-cli', name: 'Work', configDir: officialDir }],
    bots,
    releaseKickoff: async (bot) => { kickoffs.push(bot.id) },
  })

  // 1) When rt.save() fails during profile update, rollback must leave bWork blocked and never fire kickoff.
  const origSave = rt.save
  let failSave = true
  rt.save = async () => {
    if (failSave) throw new Error('disk full')
    return origSave()
  }
  await assert.rejects(
    () => rt.localAgentsEndpoint('local-agent-profile-update', {
      route: 'local-codex-cli@work',
      configDir: customDir,
    }),
    /disk full/,
  )
  assert.equal(bots.bWork.blocked?.provider, 'local-codex-cli@work', 'failed save must not unblock bot before persistence')
  assert.deepEqual(kickoffs, [], 'failed save must not trigger releaseKickoff')

  // 2) Once rt.save() succeeds, profile update unblocks bWork and triggers kickoff cleanly.
  failSave = false
  await rt.localAgentsEndpoint('local-agent-profile-update', {
    route: 'local-codex-cli@work',
    configDir: customDir,
  })
  assert.equal(bots.bWork.blocked, undefined, 'successful profile update to custom provider must unblock bot')
  assert.deepEqual(kickoffs, ['bWork'])
})

test('Official route cooldown expiry preserves runtime entry until observeQuota unblocks blocked Bots', async (t) => {
  await t.test('readRouteQuota after runtime cooldown expiry still triggers observeQuota and unblocks Bot', async (st) => {
    let clock = 1_760_000_000_000
    let returnHealthy = false
    let readCount = 0
    let firstReadDone
    const waitFirstRead = new Promise((resolve) => { firstReadDone = resolve })
    patchPrototypeEngine(st, CodexEngine.prototype, {
      async onPrompt(_engine, session) {
        session.push({ type: 'error', error: Object.assign(new Error('429 official limit; resets in 1m'), { status: 429 }) })
      },
      onReadRateLimits() {
        readCount += 1
        if (!returnHealthy) {
          firstReadDone()
          return exhaustedCodexPayload(Math.floor((clock + 60_000) / 1000))
        }
        return {
          rateLimits: {
            limitId: 'codex',
            planType: 'plus',
            primary: { usedPercent: 10, resetsAt: Math.floor((clock + 3_600_000) / 1000), windowDurationMins: 300 },
          },
        }
      },
    })

    const kickoffs = []
    const bots = {
      bOfficial: { id: 'bOfficial', name: 'OfficialBot' },
    }
    const { adapter, rt } = await setupHost(st, {
      codexConfig: OFFICIAL_CODEX_TOML,
      bots,
      now: () => clock,
      releaseKickoff: async (bot) => { kickoffs.push(bot.id) },
    })
    // Seed warm official driver so readRouteQuota reads via live peer.
    assert.ok(adapter.engine('local-codex-cli'))

    // 1) Official route hits 429 -> arms 1m runtime cooldown and Bot is blocked.
    await assert.rejects(
      () => collectText(adapter.stream({
        provider: 'local-codex-cli',
        model: 'default',
        sessionId: 'exp-unblock-1',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hit-429' }] }],
      })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    // Wait for onQuotaExhausted's background refresh probe (exhausted snapshot) to settle out of inFlight.
    await waitFirstRead
    await new Promise(resolve => setImmediate(resolve))
    bots.bOfficial.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', sessionId: 'exp-unblock-1', at: clock }

    // 2) Advance clock past cooldownUntil; readRouteQuota returns healthy snapshot.
    // Entry check must NOT prune this.cooldowns before observeQuota(route, view) sees recovery!
    clock += 120_000
    returnHealthy = true
    const view = await rt.localAgentsEndpoint('local-agent-quota', { route: 'local-codex-cli', refresh: true })
    assert.equal(view.status, 'ok')
    assert.ok(readCount >= 2, 'must run a fresh healthy probe after cooldown expiry')
    assert.ok((view.groups?.[0]?.windows?.[0]?.remainingFraction ?? 0) > 0, 'fresh probe must return healthy remaining quota')
    assert.equal(bots.bOfficial.blocked, undefined, 'readRouteQuota must unblock Bot when healthy quota arrives after cooldown expiry')
    assert.deepEqual(kickoffs, ['bOfficial'])
  })

  await t.test('onQuotaUpdate non-recovering reading after expiry does not erase cooldown before healthy reading unblocks Bot', async (st) => {
    let clock = 1_760_000_000_000
    let capturedOnQuotaUpdate
    patchPrototypeEngine(st, CodexEngine.prototype, {
      onOpen(engine) {
        capturedOnQuotaUpdate = engine.onQuotaUpdate
      },
      async onPrompt(_engine, session) {
        session.push({ type: 'error', error: Object.assign(new Error('429 official limit; resets in 1m'), { status: 429 }) })
      },
    })

    const kickoffs = []
    const bots = {
      bOfficial: { id: 'bOfficial', name: 'OfficialBot' },
    }
    const { adapter } = await setupHost(st, {
      codexConfig: OFFICIAL_CODEX_TOML,
      bots,
      now: () => clock,
      releaseKickoff: async (bot) => { kickoffs.push(bot.id) },
    })

    // 1) Official route hits 429 -> arms 1m runtime cooldown and Bot is blocked.
    await assert.rejects(
      () => collectText(adapter.stream({
        provider: 'local-codex-cli',
        model: 'default',
        sessionId: 'exp-unblock-2',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hit-429' }] }],
      })),
      err => err.code === 'LOCAL_AGENT_QUOTA',
    )
    assert.equal(typeof capturedOnQuotaUpdate, 'function')
    bots.bOfficial.blocked = { code: 'LOCAL_AGENT_QUOTA', provider: 'local-codex-cli', sessionId: 'exp-unblock-2', at: clock }

    // 2) Advance clock past cooldownUntil; intermediate non-recovering reading (100% used, past resetAt)
    // must NOT delete the runtime cooldown entry from quotaFailover.
    clock += 120_000
    capturedOnQuotaUpdate('local-codex-cli', exhaustedCodexPayload(Math.floor((clock - 10_000) / 1000)))
    assert.equal(bots.bOfficial.blocked?.provider, 'local-codex-cli', 'non-recovering reading must leave Bot blocked')
    assert.deepEqual(kickoffs, [])

    // 3) Subsequent healthy reading must still observe the runtime cooldown entry and unblock Bot!
    clock += 5_000
    capturedOnQuotaUpdate('local-codex-cli', {
      rateLimits: {
        limitId: 'codex',
        planType: 'plus',
        primary: { usedPercent: 15, resetsAt: Math.floor((clock + 3_600_000) / 1000), windowDurationMins: 300 },
      },
    })
    assert.equal(bots.bOfficial.blocked, undefined, 'healthy live quota update after expired cooldown must unblock Bot')
    assert.deepEqual(kickoffs, ['bOfficial'])
  })
})
