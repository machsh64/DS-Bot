import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { ENGINES, engineOf, supportsSecretEnv, validateCustom } from '../src/host/local-agents/engines.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const tempDirs = []
const trackTempDir = (dir) => {
  tempDirs.push(dir)
  return dir
}
after(() => {
  // Remove temp directories after all per-test `t.after()` hooks have closed child
  // processes and SQLite handles (`t.after()` runs FIFO, so early `rmSync` hooks race
  // with later `engine.close()` / `adapter.dispose()` / `ctx.dispose()` on Windows).
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
  }
})
const FIXTURES = {
  acp: FIXTURE('fake-acp.mjs'),
  codex: FIXTURE('fake-codex.mjs'),
  claude: FIXTURE('fake-claude.mjs'),
}

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const system = (id, text) => ({ id, role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } })
const toolResult = (id, callId, text, isError = false) => ({
  id, role: 'tool', content: [{ type: 'text', text }], toolCallId: callId, isError, source: { kind: 'tool', callId },
})

const options = (sessionId, messages, extra = {}) => ({
  provider: 'local-antigravity',
  model: 'default',
  sessionId,
  messages,
  tools: [{ name: 'message_bot' }],
  signal: AbortSignal.timeout(30_000),
  ...extra,
})

async function collect(stream) {
  const out = { text: '', thinking: '', calls: [], textBlocks: [], blockStartIndices: [], finish: undefined }
  for await (const chunk of stream) {
    if (chunk.type === 'block-start') out.blockStartIndices.push(chunk.index)
    else if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'reasoning-delta') out.thinking += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'text') out.textBlocks.push(chunk.block.text)
    else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

async function waitForChildExit(child, timeoutMs = 5_000) {
  if (child === undefined || child === null) return
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve, reject) => {
    const onDone = () => {
      clearTimeout(timer)
      child.off?.('exit', onDone)
      child.off?.('close', onDone)
      resolve()
    }
    const timer = setTimeout(() => {
      child.off?.('exit', onDone)
      child.off?.('close', onDone)
      reject(new Error(`child pid ${child.pid} did not exit within ${timeoutMs}ms`))
    }, timeoutMs)
    child.once?.('exit', onDone)
    child.once?.('close', onDone)
    if (child.exitCode !== null || child.signalCode !== null) onDone()
  })
}

function withHostProbeEnv(t) {
  const saved = {
    DSH_SECRET_ENV_PROBE: process.env.DSH_SECRET_ENV_PROBE,
    DSH_SECRET_OTHER_PROBE: process.env.DSH_SECRET_OTHER_PROBE,
    DSH_INTERNAL_PROBE: process.env.DSH_INTERNAL_PROBE,
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.DSH_SECRET_ENV_PROBE = 'unscoped-test-value'
  process.env.DSH_SECRET_OTHER_PROBE = 'unscoped-other-value'
  process.env.DSH_INTERNAL_PROBE = 'host-test-value'
}

function makeAdapter({
  records = {},
  preset = 'workspace-write',
  acpArgs = [],
  claudeArgs = [],
  codexArgs = [],
  customAgents = [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [], supportsSecretEnv: true }],
  secretEnvForSession,
  prepareSecretEnvForSession,
  extraDirsFor,
  isGroupSession,
  rt,
  specPatch,
  acpOptions,
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-3755-cwd-'))
  const probeDir = mkdtempSync(join(tmpdir(), 'dsb-3755-probe-'))
  const adapter = new LocalAgentAdapter({
    rt: rt ?? { warn: () => {} },
    customAgents: () => customAgents,
    findExecutable: path => path,
    prepareSecretEnvForSession,
    secretEnvForSession,
    extraDirsFor,
    isGroupSession,
    spawnEngine: (kind, route, spec) => {
      const merged = specPatch ? { ...spec, ...specPatch(spec, route) } : spec
      if (kind === 'acp') {
        const { commands: _ignoredCommands, ...acpSpec } = merged
        return new AcpEngine(route, { ...acpSpec, command: process.execPath, args: [FIXTURES.acp, ...acpArgs] }, { findExecutable: path => path, ...acpOptions })
      }
      if (kind === 'codex') {
        return new CodexEngine(route, { ...merged, command: process.execPath, args: [FIXTURES.codex, ...codexArgs] }, { findExecutable: path => path })
      }
      return new ClaudeEngine(route, { ...merged, command: process.execPath, args: [FIXTURES.claude, ...claudeArgs] }, { findExecutable: path => path })
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => preset,
    reviewFor: () => false,
    cwdFor: async () => cwd,
    probeCwd: () => probeDir,
    toolsFor: () => [{ name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: {} } }],
  })
  const origDispose = adapter.dispose.bind(adapter)
  adapter.dispose = async () => {
    try { await origDispose() } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
      rmSync(probeDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
    }
  }
  return adapter
}

test('supportsSecretEnv declares explicit per-engine capability, disables shared external daemons and unauthenticated local HTTP ACP servers, and fails closed for unknown custom ACP', () => {
  const failClosedRoutes = new Set(['local-grok-cli', 'local-factory-droid', 'local-opencode', 'local-kilo'])
  for (const [route, spec] of Object.entries(ENGINES)) {
    assert.equal(typeof spec.supportsSecretEnv, 'boolean', `${route} must declare supportsSecretEnv explicitly`)
    assert.equal(supportsSecretEnv(spec), !failClosedRoutes.has(route), `${route} supportsSecretEnv matches isolation model`)
  }
  assert.equal(supportsSecretEnv(ENGINES['local-codex-cli']), true)
  assert.equal(supportsSecretEnv(ENGINES['local-claude-code']), true)
  assert.equal(supportsSecretEnv(ENGINES['local-antigravity']), true)
  assert.equal(supportsSecretEnv(ENGINES['local-devin-cli']), true)
  assert.equal(supportsSecretEnv(ENGINES['local-cursor-cli']), true)
  // Engines delegating to external shared daemons or unauthenticated local HTTP servers fail closed.
  assert.equal(supportsSecretEnv(ENGINES['local-grok-cli']), false)
  assert.equal(supportsSecretEnv(ENGINES['local-factory-droid']), false)
  assert.equal(supportsSecretEnv(ENGINES['local-opencode']), false)
  assert.equal(supportsSecretEnv(ENGINES['local-kilo']), false)
  const grokProfile = engineOf('local-grok-cli@work', [], [{ id: 'work', baseRoute: 'local-grok-cli', name: 'Work' }], { home: '/tmp/dsb-home' })
  assert.equal(supportsSecretEnv(grokProfile), false)
  const agyProfile = engineOf('local-antigravity@work', [], [{ id: 'work', baseRoute: 'local-antigravity', name: 'Work' }], { home: '/tmp/dsb-home' })
  assert.equal(supportsSecretEnv(agyProfile), true)
  // Unknown custom ACP fails closed by default unless explicitly opted in with boolean `true`.
  const unknownClean = validateCustom({ name: 'Unknown ACP', command: 'foo', args: ['acp'] })
  assert.equal(Object.hasOwn(unknownClean, 'supportsSecretEnv'), false)
  const unknownSpec = engineOf('local-acp-unknown', [{ id: 'unknown', ...unknownClean }])
  assert.equal(unknownSpec.supportsSecretEnv, false)
  assert.equal(supportsSecretEnv(unknownSpec), false)
  const coercedClean = validateCustom({ name: 'Coerced ACP', command: 'foo', args: ['acp'], supportsSecretEnv: 'true' })
  assert.equal(Object.hasOwn(coercedClean, 'supportsSecretEnv'), false)
  assert.equal(supportsSecretEnv(engineOf('local-acp-coerced', [{ id: 'coerced', ...coercedClean }])), false)
  const falseClean = validateCustom({ name: 'Daemon ACP', command: 'foo', args: ['acp'], supportsSecretEnv: false })
  assert.equal(Object.hasOwn(falseClean, 'supportsSecretEnv'), false)
  const falseSpec = engineOf('local-acp-daemon', [{ id: 'daemon', ...falseClean }])
  assert.equal(falseSpec.supportsSecretEnv, false)
  assert.equal(supportsSecretEnv(falseSpec), false)
  // Explicit supportsSecretEnv: true is preserved through validateCustom and engineOf.
  const optInClean = validateCustom({ name: 'Isolated ACP', command: 'foo', args: ['acp'], supportsSecretEnv: true })
  assert.equal(optInClean.supportsSecretEnv, true)
  const optInSpec = engineOf('local-acp-isolated', [{ id: 'isolated', ...optInClean }])
  assert.equal(optInSpec.supportsSecretEnv, true)
  assert.equal(supportsSecretEnv(optInSpec), true)
  // Raw ACP specs without explicit true fail closed; unknown kinds fail closed too.
  assert.equal(supportsSecretEnv({ kind: 'acp', name: 'Custom ACP' }), false)
  assert.equal(supportsSecretEnv({ kind: 'acp', name: 'Custom ACP', supportsSecretEnv: true }), true)
  assert.equal(supportsSecretEnv({ kind: 'unknown', supportsSecretEnv: true }), false)
  assert.equal(supportsSecretEnv(undefined), false)
})

test('Antigravity ACP injects scoped secrets per session, blocks host leaks, isolates cross-Bot, and refreshes on grant/rotate/revoke (#3755)', async (t) => {
  withHostProbeEnv(t)
  const secretDir = mkdtempSync(join(tmpdir(), 'dsb-3755-sf-'))
  trackTempDir(secretDir)
  const secretFile = join(secretDir, 'env.secret')
  writeFileSync(secretFile, 'scoped-file-value', { mode: 0o600 })

  const records = {}
  const prepared = []
  const envBySession = {
    'bot-a': {},
    'bot-b': { DSH_SECRET_OTHER_PROBE: 'other-bot-value' },
    denied: {},
  }
  const adapter = makeAdapter({
    records,
    acpArgs: ['--agy-modes'],
    prepareSecretEnvForSession: async (sessionId) => { prepared.push(sessionId) },
    secretEnvForSession: sessionId => ({ ...envBySession[sessionId] }),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-antigravity' })))
    return JSON.parse(out.text)
  }

  // Starts unauthorized: no secret granted and host DSH_SECRET_* / DSH_* never leak.
  const deniedInitial = await probe('denied', 'm1')
  assert.equal(deniedInitial.granted, false)
  assert.equal(deniedInitial.inherited, false)
  assert.equal(deniedInitial.internal, false)
  assert.equal(deniedInitial.otherBot, false)

  const aBefore = await probe('bot-a', 'm1')
  assert.equal(aBefore.granted, false)
  assert.equal(aBefore.inherited, false)
  assert.equal(aBefore.internal, false)
  assert.equal(aBefore.otherBot, false)
  assert.ok(prepared.includes('bot-a'), 'prepareSecretEnvForSession ran for Antigravity ACP')

  // Cross-Bot isolation: Bot B gets ONLY Bot B's secret, never Bot A's or host's.
  const bProbe = await probe('bot-b', 'm1')
  assert.equal(bProbe.granted, false)
  assert.equal(bProbe.otherBot, true)
  assert.equal(bProbe.inherited, false)
  assert.equal(bProbe.internal, false)
  assert.notEqual(bProbe.pid, aBefore.pid, 'Bot A and Bot B run in distinct Antigravity processes')

  // Mid-conversation grant (no restart): Bot A sees its new env secret and file-mode secret immediately.
  envBySession['bot-a'] = {
    DSH_SECRET_ENV_PROBE: 'scoped-test-value',
    DSH_SECRET_FILE_ENV_PROBE: secretFile,
  }
  const aGranted = await probe('bot-a', 'm2')
  assert.equal(aGranted.granted, true)
  assert.equal(aGranted.fileGranted, true)
  assert.equal(aGranted.inherited, false)
  assert.equal(aGranted.internal, false)
  assert.equal(aGranted.otherBot, false)
  assert.notEqual(aGranted.pid, aBefore.pid, 'process recycled on mid-conversation grant')

  // Secrets must never leak into persisted session records.
  const serializedRecords = JSON.stringify(records)
  assert.equal(serializedRecords.includes('scoped-test-value'), false)
  assert.equal(serializedRecords.includes('other-bot-value'), false)

  // Rotation: Bot A picks up rotated value without restart.
  envBySession['bot-a'] = { DSH_SECRET_ENV_PROBE: 'rotated-test-value' }
  const aRotated = await probe('bot-a', 'm3')
  assert.equal(aRotated.granted, false)
  assert.equal(aRotated.rotated, true)
  assert.equal(aRotated.inherited, false)
  assert.notEqual(aRotated.pid, aGranted.pid)

  // Revocation + secretsChanged(): idle Bot A child exits immediately; unaffected Bot B stays alive.
  const agyEngine = adapter.live.get('bot-a').engine
  const aWorker = agyEngine.workerOf(adapter.live.get('bot-a').engineSession)
  const bWorker = agyEngine.workerOf(adapter.live.get('bot-b').engineSession)
  const aChild = aWorker.child
  const bChild = bWorker.child

  envBySession['bot-a'] = {}
  await adapter.secretsChanged()
  assert.equal(adapter.live.has('bot-a'), false, 'revoked idle Antigravity live was removed')
  await waitForChildExit(aChild)
  assert.equal(adapter.live.has('bot-b'), true, 'unaffected Bot B stayed live')
  assert.equal(bChild.exitCode, null, 'unaffected Bot B child stayed running')

  // Next note() and stream() on Bot A both observe revoked state.
  const note = JSON.parse(await adapter.note('bot-a', 'show-shell-env', AbortSignal.timeout(30_000)))
  assert.equal(note.granted, false)
  assert.equal(note.rotated, false)
  assert.equal(note.inherited, false)
  const aAfterRevoke = await probe('bot-a', 'm4')
  assert.equal(aAfterRevoke.granted, false)
  assert.equal(aAfterRevoke.rotated, false)
  assert.equal(aAfterRevoke.inherited, false)
  assert.equal(aAfterRevoke.otherBot, false)
})

test('shared-process ACP isolates secret-bearing sessions away from shared peer, preserves sibling peer, and handles grant/revoke cleanly (#3755)', async (t) => {
  withHostProbeEnv(t)
  const records = {}
  const envBySession = {
    'bot-a': {},
    'bot-b': { DSH_SECRET_OTHER_PROBE: 'other-bot-value' },
    'sibling-nosecret': {},
  }
  const adapter = makeAdapter({
    records,
    secretEnvForSession: sessionId => ({ ...envBySession[sessionId] }),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-acp-fake' })))
    return JSON.parse(out.text)
  }

  // Two non-secret sessions share the route's shared ACP peer as before.
  const sibling1 = await probe('sibling-nosecret', 'm1')
  const aInitial = await probe('bot-a', 'm1')
  assert.equal(sibling1.granted, false)
  assert.equal(sibling1.inherited, false)
  assert.equal(sibling1.internal, false)
  assert.equal(aInitial.pid, sibling1.pid, 'non-secret sessions still share the route peer')
  const sharedPid = sibling1.pid

  // Bot B has a secret -> isolated in its own worker process, NEVER polluting the shared peer.
  const bProbe = await probe('bot-b', 'm1')
  assert.equal(bProbe.otherBot, true)
  assert.equal(bProbe.granted, false)
  assert.equal(bProbe.inherited, false)
  assert.notEqual(bProbe.pid, sharedPid, 'secret-bearing session must not share the route peer')

  // Sibling on shared peer still sees zero secrets.
  const sibling2 = await probe('sibling-nosecret', 'm2')
  assert.equal(sibling2.pid, sharedPid)
  assert.equal(sibling2.otherBot, false)
  assert.equal(sibling2.granted, false)

  // Mid-conversation grant to Bot A: Bot A leaves shared peer into its own isolated worker; sibling stays on shared peer!
  envBySession['bot-a'] = { DSH_SECRET_ENV_PROBE: 'scoped-test-value' }
  const aGranted = await probe('bot-a', 'm2')
  assert.equal(aGranted.granted, true)
  assert.equal(aGranted.otherBot, false)
  assert.equal(aGranted.inherited, false)
  assert.equal(aGranted.internal, false)
  assert.notEqual(aGranted.pid, sharedPid)
  assert.notEqual(aGranted.pid, bProbe.pid, 'Bot A and Bot B have separate isolated workers')

  const sharedEngine = adapter.live.get('bot-a').engine
  const aSecretWorker = sharedEngine.workerOf(adapter.live.get('bot-a').engineSession)
  const aSecretChild = aSecretWorker.child
  assert.ok(aSecretChild, 'secret worker owns its own child process')

  // Revoking Bot A's secret closes Bot A's secret worker via secretsChanged() without disturbing sibling or Bot B.
  envBySession['bot-a'] = {}
  await adapter.secretsChanged()
  assert.equal(adapter.live.has('bot-a'), false)
  await waitForChildExit(aSecretChild)
  assert.equal(adapter.live.has('sibling-nosecret'), true)
  assert.equal(adapter.live.has('bot-b'), true)

  // note() on Bot A sees revoked env; next stream() on Bot A sees revoked env; sibling still on original sharedPid.
  const note = JSON.parse(await adapter.note('bot-a', 'show-shell-env', AbortSignal.timeout(30_000)))
  assert.equal(note.granted, false)
  assert.equal(note.inherited, false)

  const aAfter = await probe('bot-a', 'm3')
  assert.equal(aAfter.granted, false)
  assert.equal(aAfter.otherBot, false)
  assert.equal(aAfter.inherited, false)

  const sibling3 = await probe('sibling-nosecret', 'm3')
  assert.equal(sibling3.pid, sharedPid, 'sibling on shared peer stayed undisturbed across grant and revoke')
  assert.equal(sibling3.granted, false)
  assert.equal(sibling3.otherBot, false)
})

test('shared-process ACP without session/close transitions cleanly between shared peer and isolated secret worker (#3755)', async (t) => {
  withHostProbeEnv(t)
  const records = {}
  let granted = false
  const adapter = makeAdapter({
    records,
    acpArgs: ['--no-session-close'],
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-acp-fake' })))
    return JSON.parse(out.text)
  }

  const keepAlive = await probe('keeper', 'm1')
  const before = await probe('s1', 'm1')
  assert.equal(before.pid, keepAlive.pid)
  assert.equal(before.granted, false)

  granted = true
  const during = await probe('s1', 'm2')
  assert.equal(during.granted, true)
  assert.notEqual(during.pid, keepAlive.pid)

  granted = false
  const after = await probe('s1', 'm3')
  assert.equal(after.granted, false)
  assert.equal(after.inherited, false)
  // Shared peer could not unload s1, so s1 must recover in a clean worker rather than reusing stale shared state.
  assert.notEqual(after.pid, during.pid)
  assert.notEqual(after.pid, keepAlive.pid)
})

test('ACP replaces its process cleanly when secrets change while suspended on a bridged call (#3755)', async (t) => {
  withHostProbeEnv(t)
  let granted = true
  const records = {}
  const adapter = makeAdapter({
    records,
    acpArgs: ['--agy-modes'],
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const messages = [user('m1', 'ask-permission')]
  const first = await collect(adapter.stream(options('s1', messages, { provider: 'local-antigravity' })))
  const call = first.calls.find(entry => entry.name === 'approve_agent_action')
  assert.ok(call, 'approval came as a card')
  const firstLive = adapter.live.get('s1')
  const firstWorker = firstLive.engine.workerOf(firstLive.engineSession)
  const firstChild = firstWorker.child
  assert.equal(firstLive.state, 'suspended')

  // Revoke secret while suspended, then settle the tool call.
  granted = false
  const resumed = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false)],
    { provider: 'local-antigravity' },
  )))
  assert.equal(resumed.finish?.kind, 'stop')
  await waitForChildExit(firstChild)

  const envCheck = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false), user('m2', 'show-shell-env')],
    { provider: 'local-antigravity' },
  )))
  const parsed = JSON.parse(envCheck.text)
  assert.equal(parsed.granted, false)
  assert.equal(parsed.inherited, false)
  assert.equal(parsed.internal, false)
})

test('Claude Code injects scoped secrets per session, blocks host leaks, isolates cross-Bot, and refreshes on grant/rotate/revoke (#3755)', async (t) => {
  withHostProbeEnv(t)
  const secretDir = mkdtempSync(join(tmpdir(), 'dsb-3755-claude-sf-'))
  trackTempDir(secretDir)
  const secretFile = join(secretDir, 'env.secret')
  writeFileSync(secretFile, 'scoped-file-value', { mode: 0o600 })

  const records = {}
  const prepared = []
  const envBySession = {
    'bot-a': {},
    'bot-b': { DSH_SECRET_OTHER_PROBE: 'other-bot-value' },
    denied: {},
  }
  const adapter = makeAdapter({
    records,
    prepareSecretEnvForSession: async (sessionId) => { prepared.push(sessionId) },
    secretEnvForSession: sessionId => ({ ...envBySession[sessionId] }),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-claude-code' })))
    return JSON.parse(out.text)
  }

  const deniedInitial = await probe('denied', 'm1')
  assert.equal(deniedInitial.granted, false)
  assert.equal(deniedInitial.inherited, false)
  assert.equal(deniedInitial.internal, false)

  const aBefore = await probe('bot-a', 'm1')
  assert.equal(aBefore.granted, false)
  assert.equal(aBefore.inherited, false)
  assert.equal(aBefore.otherBot, false)
  assert.ok(prepared.includes('bot-a'), 'prepareSecretEnvForSession ran for Claude Code')

  const bProbe = await probe('bot-b', 'm1')
  assert.equal(bProbe.granted, false)
  assert.equal(bProbe.otherBot, true)
  assert.equal(bProbe.inherited, false)
  assert.notEqual(bProbe.pid, aBefore.pid)

  // Mid-conversation grant (env + file mode).
  envBySession['bot-a'] = {
    DSH_SECRET_ENV_PROBE: 'scoped-test-value',
    DSH_SECRET_FILE_ENV_PROBE: secretFile,
  }
  const aGranted = await probe('bot-a', 'm2')
  assert.equal(aGranted.granted, true)
  assert.equal(aGranted.fileGranted, true)
  assert.equal(aGranted.inherited, false)
  assert.equal(aGranted.internal, false)
  assert.equal(aGranted.otherBot, false)
  assert.notEqual(aGranted.pid, aBefore.pid)

  // Rotation.
  envBySession['bot-a'] = { DSH_SECRET_ENV_PROBE: 'rotated-test-value' }
  const aRotated = await probe('bot-a', 'm3')
  assert.equal(aRotated.granted, false)
  assert.equal(aRotated.rotated, true)
  assert.notEqual(aRotated.pid, aGranted.pid)

  // Revocation + secretsChanged(): closes idle Bot A process immediately without disturbing Bot B.
  const aChild = adapter.live.get('bot-a').engineSession.child
  const bChild = adapter.live.get('bot-b').engineSession.child
  envBySession['bot-a'] = {}
  await adapter.secretsChanged()
  assert.equal(adapter.live.has('bot-a'), false)
  await waitForChildExit(aChild)
  assert.equal(adapter.live.has('bot-b'), true)
  assert.equal(bChild.exitCode, null)

  // note() and subsequent turn on Bot A see revoked state.
  const note = JSON.parse(await adapter.note('bot-a', 'show-shell-env', AbortSignal.timeout(30_000)))
  assert.equal(note.granted, false)
  assert.equal(note.rotated, false)
  assert.equal(note.inherited, false)
  const aAfter = await probe('bot-a', 'm4')
  assert.equal(aAfter.granted, false)
  assert.equal(aAfter.rotated, false)
  assert.equal(aAfter.inherited, false)
  assert.equal(aAfter.otherBot, false)
})

test('Claude Code replaces its process cleanly when secrets change while suspended on a bridged call (#3755)', async (t) => {
  withHostProbeEnv(t)
  let granted = true
  const records = {}
  const adapter = makeAdapter({
    records,
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const messages = [user('m1', 'ask-claude-perm')]
  const first = await collect(adapter.stream(options('s1', messages, { provider: 'local-claude-code' })))
  const call = first.calls.find(entry => entry.name === 'approve_agent_action')
  assert.ok(call, 'Claude permission came as a card')
  const firstLive = adapter.live.get('s1')
  const firstChild = firstLive.engineSession.child
  assert.equal(firstLive.state, 'suspended')

  granted = false
  const resumed = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false)],
    { provider: 'local-claude-code' },
  )))
  assert.equal(resumed.finish?.kind, 'stop')
  await waitForChildExit(firstChild)

  const envCheck = await collect(adapter.stream(options(
    's1',
    [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false), user('m2', 'show-shell-env')],
    { provider: 'local-claude-code' },
  )))
  const parsed = JSON.parse(envCheck.text)
  assert.equal(parsed.granted, false)
  assert.equal(parsed.inherited, false)
  assert.equal(parsed.internal, false)
})

test('an engine opting out with supportsSecretEnv: false never receives secret env and list_secrets reports unavailability truthfully', async (t) => {
  withHostProbeEnv(t)
  const recDir = mkdtempSync(join(tmpdir(), 'dsb-3755-rec-'))
  trackTempDir(recDir)
  const recordPath = join(recDir, 'acp.jsonl')
  const records = {}
  const adapter = makeAdapter({
    records,
    acpArgs: ['--record', recordPath],
    customAgents: [{ id: 'noshare', name: 'No Secret Env ACP', command: 'x', args: [] }],
    specPatch: (spec) => ({ ...spec, supportsSecretEnv: false }),
    secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: 'scoped-test-value' }),
  })
  t.after(() => adapter.dispose())

  // Override specOf so adapter itself sees supportsSecretEnv: false.
  const origSpecOf = adapter.specOf.bind(adapter)
  adapter.specOf = (route) => {
    const spec = origSpecOf(route)
    return spec === undefined ? undefined : { ...spec, supportsSecretEnv: false }
  }

  const out = await collect(adapter.stream(options(
    's1',
    [system('sys', 'Base instructions'), user('m1', 'show-shell-env')],
    { provider: 'local-acp-noshare' },
  )))
  const parsed = JSON.parse(out.text)
  assert.equal(parsed.granted, false, 'opted-out engine must never receive secret env')
  assert.equal(parsed.inherited, false)

  const rpcLog = readFileSync(recordPath, 'utf8')
  assert.match(rpcLog, /Shell environment injection for DS Bot Secrets.*unavailable on this local agent/i)

  // list_secrets must truthfully state shell env injection is unavailable when capability says supportsSecretEnv: false.
  const home = mkdtempSync(join(tmpdir(), 'dsb-3755-secrets-'))
  trackTempDir(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', lab: 'deepseek', instructions: '', createdAt: 1 },
      b1: { id: 'b1', sessionId: 'b1', name: 'Worker', role: 'Dev', lab: 'deepseek', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const saved = await rt.secretEndpoint('secret-set', { name: 'MY_TOKEN', value: 'real-secret-value-1234', scope: ['b1'], purpose: 'API access' })
  assert.equal(saved.name, 'MY_TOKEN')
  const listTool = rt.teamTools.find(tool => tool.name === 'list_secrets')

  rt.localAgentCapability = () => ({ isLocalAgent: true, engineKind: 'acp', supportsSecretEnv: false })
  const listed = await listTool.execute({}, { agent: { id: 'b1', session: { id: 'b1' } } })
  assert.match(listed, /unavailable on this local agent/i)
  assert.doesNotMatch(listed, /you may use it as \$DSH_SECRET_MY_TOKEN/)
  assert.equal(listed.includes('real-secret-value-1234'), false)

  // Flip capability to supported -> list_secrets promises $DSH_SECRET_MY_TOKEN again.
  rt.localAgentCapability = () => ({ isLocalAgent: true, engineKind: 'acp', supportsSecretEnv: true })
  const listedSupported = await listTool.execute({}, { agent: { id: 'b1', session: { id: 'b1' } } })
  assert.match(listedSupported, /you may use it as \$DSH_SECRET_MY_TOKEN/)
})

test('ephemeral ask() and cwdPerProcess ACP never borrow secret-isolated workers or leak session secrets (#3755)', async (t) => {
  withHostProbeEnv(t)
  const records = {}
  const adapter = makeAdapter({
    records,
    customAgents: [
      { id: 'fake', name: 'Fake ACP', command: 'x', args: [], supportsSecretEnv: true },
      { id: 'cwdshared', name: 'Cwd Shared ACP', command: 'x', args: [], supportsSecretEnv: true },
    ],
    specPatch: (spec, route) => (route === 'local-acp-cwdshared' ? { ...spec, cwdPerProcess: true, sessionPerProcess: false } : spec),
    secretEnvForSession: sessionId => (sessionId === 'authorized' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const origSpecOf = adapter.specOf.bind(adapter)
  adapter.specOf = (route) => {
    const spec = origSpecOf(route)
    if (spec !== undefined && route === 'local-acp-cwdshared') return { ...spec, cwdPerProcess: true, sessionPerProcess: false }
    return spec
  }

  for (const provider of ['local-antigravity', 'local-acp-fake', 'local-acp-cwdshared', 'local-claude-code']) {
    const out = await collect(adapter.stream(options('authorized', [user('m1', 'show-shell-env')], { provider })))
    const liveProbe = JSON.parse(out.text)
    assert.equal(liveProbe.granted, true, `${provider}: authorized session receives secret`)
    assert.equal(liveProbe.inherited, false, `${provider}: host env never leaks`)

    const sideText = await adapter.ask('authorized', { system: 'System prompt', prompt: 'show-shell-env', signal: AbortSignal.timeout(30_000) })
    const sideProbe = JSON.parse(sideText)
    assert.equal(sideProbe.granted, false, `${provider}: ephemeral ask() must never receive Bot secrets`)
    assert.equal(sideProbe.inherited, false, `${provider}: ephemeral ask() must never inherit host secrets`)
    assert.notEqual(sideProbe.pid, liveProbe.pid, `${provider}: ephemeral ask() must not share secret-bearing process`)

    await adapter.closeSession('authorized')
  }
})

test('idle-closed shared-process ACP session with retained MCP cleanly evicts retained entry when granted a secret (#3755)', async (t) => {
  withHostProbeEnv(t)
  const records = {}
  let granted = false
  const adapter = makeAdapter({
    records,
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-acp-fake' })))
    return JSON.parse(out.text)
  }

  const keeper = await probe('keeper', 'm1')
  const before = await probe('s1', 'm1')
  assert.equal(before.pid, keeper.pid)
  assert.equal(before.granted, false)

  // Idle-close s1 while keeper keeps the shared peer warm -> s1 retains its MCP on the shared peer.
  const liveS1 = adapter.live.get('s1')
  const sharedEngine = liveS1.engine
  await adapter.closeLive(liveS1, { idle: true })
  assert.equal(adapter.live.has('s1'), false)
  assert.equal(sharedEngine.retainedMcps.has('s1'), true, 's1 retained its MCP while idle on shared peer')
  const oldRetainedMcp = sharedEngine.retainedMcps.get('s1').mcp

  // Grant secret while s1 is idle-closed; next turn must evict the retained MCP and spawn an isolated secret worker.
  granted = true
  const after = await probe('s1', 'm2')
  assert.equal(after.granted, true)
  assert.equal(after.inherited, false)
  assert.notEqual(after.pid, keeper.pid)
  assert.equal(sharedEngine.retainedMcps.has('s1'), false, 'old retained MCP entry was evicted')
  assert.equal(oldRetainedMcp.closed, true, 'old retained MCP server was closed')
})

test('P1-1a: secretsChanged() immediately terminates suspended secret sessions without waiting for a future stream()', async (t) => {
  withHostProbeEnv(t)
  for (const { provider, promptText, acpArgs = [] } of [
    { provider: 'local-antigravity', promptText: 'ask-permission', acpArgs: ['--agy-modes'] },
    { provider: 'local-acp-fake', promptText: 'ask-permission' },
    { provider: 'local-claude-code', promptText: 'ask-claude-perm' },
  ]) {
    let granted = true
    const records = {}
    const adapter = makeAdapter({
      records,
      acpArgs,
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const messages = [user('m1', promptText)]
    const first = await collect(adapter.stream(options('s1', messages, { provider })))
    const call = first.calls.find(entry => entry.name === 'approve_agent_action')
    assert.ok(call, `${provider}: approval came as a card`)
    const suspendedLive = adapter.live.get('s1')
    assert.equal(suspendedLive.state, 'suspended', `${provider}: live is suspended`)
    const child = provider === 'local-claude-code'
      ? suspendedLive.engineSession.child
      : suspendedLive.engine.workerOf(suspendedLive.engineSession).child
    assert.ok(child, `${provider}: suspended child exists`)
    assert.equal(child.exitCode, null)
    assert.equal(child.signalCode, null)

    // Revoke secret and notify adapter WITHOUT calling stream().
    granted = false
    await adapter.secretsChanged()

    assert.equal(adapter.live.has('s1'), false, `${provider}: suspended live removed immediately on secretsChanged()`)
    assert.ok(child.exitCode !== null || child.signalCode !== null, `${provider}: suspended secret child exited immediately on secretsChanged()`)

    // Later settling the approval card still works on a fresh process with revoked secrets.
    const settled = await collect(adapter.stream(options(
      's1',
      [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false)],
      { provider },
    )))
    assert.equal(settled.finish?.kind, 'stop', `${provider}: settled approval completed on fresh process`)

    const envCheck = await collect(adapter.stream(options(
      's1',
      [...messages, toolResult('t1', call.id, '{"decision":"allow"}', false), user('m2', 'show-shell-env')],
      { provider },
    )))
    const parsed = JSON.parse(envCheck.text)
    assert.equal(parsed.granted, false, `${provider}: fresh process has no revoked secret`)
    assert.equal(parsed.inherited, false, `${provider}: host env never leaked`)
  }
})

test('P1-1b: secretsChanged() during a running turn recycles before queued Turn 2 and closes immediately when queue is empty', async (t) => {
  withHostProbeEnv(t)
  const gateDir = mkdtempSync(join(tmpdir(), 'dsb-3755-gate-'))
  trackTempDir(gateDir)

  // Sub-case 1: running turn WITH queued follow-up message -> Turn 2 MUST run on a fresh process with updated secrets.
  for (const { provider, extraArgs } of [
    { provider: 'local-antigravity', extraArgs: ['--agy-modes'] },
    { provider: 'local-acp-fake', extraArgs: [] },
  ]) {
    const gateFile = join(gateDir, `perm-gate-${provider}`)
    let granted = true
    const records = {}
    const adapter = makeAdapter({
      records,
      acpArgs: [...extraArgs, `--wait-file-after-permission=${gateFile}`],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const first = user('m1', 'ask-permission')
    const ask = await collect(adapter.stream(options('s1', [first], { provider })))
    const call = ask.calls.find(entry => entry.name === 'approve_agent_action')
    assert.ok(call, `${provider}: permission card emitted`)

    const live1 = adapter.live.get('s1')
    const turn1Worker = live1.engine.workerOf(live1.engineSession)
    const turn1Child = turn1Worker.child
    const turn1Pid = turn1Child.pid
    assert.ok(turn1Pid > 0)

    const approval = toolResult('m2', call.id, JSON.stringify({ decision: 'allow' }), false)
    const followup = user('m3', 'show-shell-env')
    const runningStream = collect(adapter.stream(options('s1', [first, approval, followup], { provider })))

    for (let i = 0; (live1.state !== 'running' || live1.queue.length !== 1) && i < 200; i += 1) await delay(10)
    assert.equal(live1.state, 'running', `${provider}: Turn 1 is running`)
    assert.equal(live1.queue.length, 1, `${provider}: Turn 2 is queued`)

    // Revoke secret while Turn 1 is running.
    granted = false
    await adapter.secretsChanged()
    assert.equal(live1.secretsStale, true, `${provider}: running live marked secretsStale`)
    assert.equal(live1.dead, false, `${provider}: running Turn 1 allowed to complete`)
    assert.equal(turn1Child.exitCode, null)

    // Release Turn 1; drain must close stale live1 and execute queued Turn 2 on a fresh process.
    writeFileSync(gateFile, 'go')
    const combined = await runningStream
    assert.equal(combined.finish?.kind, 'stop')
    assert.ok(turn1Child.exitCode !== null || turn1Child.signalCode !== null, `${provider}: stale Turn 1 child exited`)

    // Verify monotonic block indices (no duplicate index 0) and both Turn 1 + Turn 2 outputs present.
    for (let i = 1; i < combined.blockStartIndices.length; i += 1) {
      assert.ok(combined.blockStartIndices[i] > combined.blockStartIndices[i - 1], `${provider}: block indices strictly increase`)
    }
    const turn2Block = combined.textBlocks.find(block => block.trim().startsWith('{'))
    assert.ok(turn2Block, `${provider}: queued Turn 2 executed and produced output`)
    assert.match(combined.text, /allowed via allow-once/, `${provider}: Turn 1 output preserved`)
    const turn2Probe = JSON.parse(turn2Block)
    assert.notEqual(turn2Probe.pid, turn1Pid, `${provider}: queued Turn 2 ran on a NEW process, not stale Turn 1 process`)
    assert.equal(turn2Probe.granted, false, `${provider}: queued Turn 2 did NOT receive revoked secret`)
    assert.equal(turn2Probe.inherited, false, `${provider}: host env never leaked`)
    assert.equal(records.s1.handedId, 'm3', `${provider}: handed cursor advanced cleanly to queued message`)
  }

  // Sub-case 2: running turn with EMPTY queue -> old secret process exits immediately upon Turn 1 completion.
  {
    const gateFile = join(gateDir, 'empty-queue-gate')
    let granted = true
    const adapter = makeAdapter({
      acpArgs: ['--agy-modes'],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const pending = collect(adapter.stream(options('s1', [user('m1', `wait-file:${gateFile}`)], { provider: 'local-antigravity' })))
    for (let i = 0; adapter.live.get('s1')?.state !== 'running' && i < 200; i += 1) await delay(10)
    const live = adapter.live.get('s1')
    assert.equal(live.state, 'running')
    const child = live.engine.workerOf(live.engineSession).child
    assert.ok(child)

    granted = false
    await adapter.secretsChanged()
    assert.equal(live.secretsStale, true)
    assert.equal(live.dead, false)

    writeFileSync(gateFile, 'go')
    const out = await pending
    assert.equal(out.finish?.kind, 'stop')
    assert.match(out.text, /waited-ok/)
    assert.equal(adapter.live.has('s1'), false, 'stale live closed immediately on Turn 1 completion instead of lingering idle')
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'revoked-secret child exited immediately after Turn 1')
  }

  // Sub-case 3: running turn aborted while secretsStale -> stale child closes immediately upon abort.
  {
    const gateFile = join(gateDir, 'abort-gate')
    let granted = true
    const adapter = makeAdapter({
      acpArgs: ['--agy-modes'],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const controller = new AbortController()
    const pending = collect(adapter.stream(options('s1', [user('m1', `wait-file:${gateFile}`)], { provider: 'local-antigravity', signal: controller.signal })))
    for (let i = 0; adapter.live.get('s1')?.state !== 'running' && i < 200; i += 1) await delay(10)
    const live = adapter.live.get('s1')
    const child = live.engine.workerOf(live.engineSession).child
    assert.ok(child)

    granted = false
    await adapter.secretsChanged()
    assert.equal(live.secretsStale, true)

    controller.abort(new Error('user stopped'))
    const out = await pending
    assert.equal(out.finish?.kind, 'aborted')
    assert.equal(adapter.live.has('s1'), false, 'stale live closed immediately on abort')
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'revoked-secret child exited immediately on abort')
  }
})

test('P1-2: closeRetainedSession honors forceRelease during concurrent closing, stale generation, and fires onUnloaded once', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-3755-p12-'))
  trackTempDir(cwd)

  // Case 1: concurrent non-force + forceRelease while session/close is slow (times out, then later succeeds).
  {
    const engine = new AcpEngine(
      'local-acp-fake',
      { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [FIXTURES.acp, '--delay-session-close=250'] },
      { findExecutable: path => path, closeTimeoutMs: 60 },
    )
    t.after(() => engine.close())

    const mcp = new LoopbackMcp(() => [], async () => ({ text: 'ok' }))
    await mcp.listen()
    t.after(() => mcp.close())

    const session = await engine.open('s1', { cwd, mcp, preset: 'workspace-write', model: 'default' })
    assert.equal(engine.retainMcp('s1', session, mcp, { cliSessionId: session.acpSessionId }), true)

    let cb1 = 0
    let cb2 = 0
    const p1 = engine.closeRetainedSession('s1', { forceRelease: false, onUnloaded: () => { cb1 += 1 } })
    // Second call arrives while entry.closing is in flight.
    assert.notEqual(engine.retainedMcps.get('s1')?.closing, undefined)
    const p2 = engine.closeRetainedSession('s1', { forceRelease: true, onUnloaded: () => { cb2 += 1 } })

    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1, false, 'non-force timed out as expected')
    assert.equal(r2, true, 'concurrent forceRelease evicted retained entry')
    assert.equal(engine.retainedMcps.has('s1'), false, 'retained entry removed')
    assert.equal(mcp.closed, true, 'retained MCP server closed')
    assert.equal(engine.isUnloadWedged(engine.peer, session.acpSessionId), true, 'current generation marked wedged')
    assert.equal(cb1, 1, 'cb1 fired once on eviction')
    assert.equal(cb2, 1, 'cb2 fired once on eviction')

    // Wait past delayed session/close completion -> onUnloaded MUST NOT double-fire and wedged clears.
    await delay(320)
    assert.equal(cb1, 1, 'cb1 did not double-fire on late session/close')
    assert.equal(cb2, 1, 'cb2 did not double-fire on late session/close')
    assert.equal(engine.isUnloadWedged(engine.peer, session.acpSessionId), false, 'late session/close cleared wedged marker')
  }

  // Case 2: stale generation with forceRelease: true evicts cleanly without poisoning newer generation.
  {
    const engine = new AcpEngine(
      'local-acp-fake',
      { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [FIXTURES.acp] },
      { findExecutable: path => path },
    )
    t.after(() => engine.close())

    const mcp = new LoopbackMcp(() => [], async () => ({ text: 'ok' }))
    await mcp.listen()
    t.after(() => mcp.close())

    const session = await engine.open('s1', { cwd, mcp, preset: 'workspace-write', model: 'default' })
    assert.equal(engine.retainMcp('s1', session, mcp, { cliSessionId: session.acpSessionId }), true)

    // Advance generation to make the retained entry stale.
    engine.bumpSessionGeneration(engine.peer, session.acpSessionId)

    let cbNonForce = 0
    assert.equal(await engine.closeRetainedSession('s1', { forceRelease: false, onUnloaded: () => { cbNonForce += 1 } }), false)
    assert.equal(cbNonForce, 0)
    assert.equal(engine.retainedMcps.has('s1'), true)

    let cbForce = 0
    assert.equal(await engine.closeRetainedSession('s1', { forceRelease: true, onUnloaded: () => { cbForce += 1 } }), true)
    assert.equal(cbForce, 1, 'onUnloaded fired once on stale-generation forceRelease')
    assert.equal(engine.retainedMcps.has('s1'), false, 'stale retained entry evicted')
    assert.equal(mcp.closed, true, 'stale retained MCP closed')
    assert.equal(engine.isUnloadWedged(engine.peer, session.acpSessionId), false, 'stale generation did NOT poison newer session with wedged flag')
  }
})

test('P1-3: late forget(id, { expectedSession }) never poisons a concurrent in-flight secret open', async (t) => {
  withHostProbeEnv(t)
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-3755-p13-'))
  trackTempDir(cwd)

  for (const { label, spec } of [
    {
      label: 'shared-process ACP (openInSecretWorker)',
      spec: { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [FIXTURES.acp, '--delay-new=180'] },
    },
    {
      label: 'sessionPerProcess ACP (openInWorker)',
      spec: { name: 'Fake Agy', kind: 'acp', sessionPerProcess: true, cwdPerProcess: true, command: process.execPath, args: [FIXTURES.acp, '--delay-new=180'] },
    },
  ]) {
    const engine = new AcpEngine('local-acp-fake', spec, { findExecutable: path => path })
    t.after(() => engine.close())

    // Simulate an earlier slow open that already completed with lateSession.
    const lateSession = await engine.open('s1', { cwd, preset: 'workspace-write', model: 'default' })

    // Immediately start a second secret-bearing open on the same sessionId.
    const secondOpen = engine.open('s1', {
      cwd,
      preset: 'workspace-write',
      model: 'default',
      env: { DSH_SECRET_ENV_PROBE: 'scoped-test-value' },
    })
    for (let i = 0; !engine.pendingOpens.has('s1') && i < 100; i += 1) await delay(5)
    assert.equal(engine.pendingOpens.has('s1'), true, `${label}: second open registered in pendingOpens`)

    // Late abort cleanup for the first open calls forget with expectedSession: lateSession.
    await engine.forget('s1', { expectedSession: lateSession })

    // Second open MUST succeed unaffected and hold its scoped secret env.
    const freshSession = await secondOpen
    assert.ok(freshSession, `${label}: concurrent second secret open completed cleanly`)
    assert.notEqual(freshSession, lateSession)
    await engine.prompt(freshSession, [{ type: 'text', text: 'show-shell-env' }])
    let text = ''
    for (;;) {
      const event = await freshSession.next()
      if (event.type === 'text') text += event.text
      if (event.type === 'done') break
      if (event.type === 'error') throw event.error
    }
    const probe = JSON.parse(text)
    assert.equal(probe.granted, true, `${label}: second secret open retained scoped secret env`)
    assert.equal(probe.inherited, false)
  }
})

test('P1-4: revoking secrets mid-open immediately kills hanging dedicated secret child and dispose() awaits closingWorkers', async (t) => {
  withHostProbeEnv(t)

  for (const { provider, hangArg, extraArgs = [] } of [
    { provider: 'local-acp-fake', hangArg: '--hang-init' },
    { provider: 'local-acp-fake', hangArg: '--hang-new' },
    { provider: 'local-antigravity', hangArg: '--hang-new', extraArgs: ['--agy-modes'] },
  ]) {
    let granted = true
    const adapter = makeAdapter({
      acpArgs: [...extraArgs, hangArg],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const streamAttempt = collect(adapter.stream(options('s1', [user('m1', 'hello')], { provider }))).catch(error => ({ error }))

    let secretChild
    for (let i = 0; i < 300; i += 1) {
      const engine = adapter.engines.get(provider)
      const workers = engine === undefined ? [] : [...engine.secretWorkers, ...engine.workers.values()]
      secretChild = workers.find(w => w.child !== undefined)?.child
      if (secretChild !== undefined) break
      await delay(10)
    }
    assert.ok(secretChild, `${provider} (${hangArg}): dedicated secret child spawned`)
    assert.equal(secretChild.exitCode, null)

    const startedAt = Date.now()
    granted = false
    await adapter.secretsChanged()
    const elapsedMs = Date.now() - startedAt

    assert.ok(elapsedMs < 5_000, `${provider} (${hangArg}): mid-open revocation completed quickly (${elapsedMs}ms), not waiting for 30s/60s RPC timeout`)
    assert.ok(secretChild.exitCode !== null || secretChild.signalCode !== null, `${provider} (${hangArg}): hanging secret child exited before secretsChanged() resolved`)
    const engineAfter = adapter.engines.get(provider)
    assert.equal(engineAfter?.secretWorkers?.size ?? 0, 0, `${provider} (${hangArg}): revoked secret worker was not respawned on retry`)

    // Because openLiveSession() retries on mid-open secretsChanged(), dispose the
    // adapter to stop the non-secret retry that also hits the fixture's hang flag.
    await adapter.dispose()
    const outcome = await streamAttempt
    assert.ok(outcome.error, `${provider} (${hangArg}): aborted mid-open stream rejected cleanly`)
  }

  // Verify AcpEngine.close() / adapter.dispose() waits for previously retired closingWorkers.
  {
    const adapter = makeAdapter({
      secretEnvForSession: sessionId => (sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    const out = await collect(adapter.stream(options('s1', [user('m1', 'show-shell-env')], { provider: 'local-acp-fake' })))
    assert.equal(JSON.parse(out.text).granted, true)

    const engine = adapter.engines.get('local-acp-fake')
    let slowCloseFinished = false
    let releaseSlowClose
    const slowPromise = new Promise((resolve) => {
      releaseSlowClose = () => {
        slowCloseFinished = true
        resolve()
      }
    })
    engine.trackClosing(slowPromise)

    const disposing = adapter.dispose()
    await delay(30)
    assert.equal(slowCloseFinished, false)
    releaseSlowClose()
    await disposing
    assert.equal(slowCloseFinished, true, 'dispose() waited for tracked closingWorkers before resolving')
  }
})

test('P2-2: openInSecretWorker drains and automatically retires a superseded recovery worker with active session or in-flight open', async (t) => {
  withHostProbeEnv(t)
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-3755-p22-'))
  trackTempDir(cwd)

  // Sub-case A: recovery worker has an active session (sessions.size === 1) + retained MCP when superseded.
  {
    const engine = new AcpEngine(
      'local-acp-fake',
      { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [FIXTURES.acp] },
      { findExecutable: path => path },
    )
    t.after(() => engine.close())

    const s1Shared = await engine.open('s1', { cwd, preset: 'workspace-write', model: 'default' })
    engine.markUnloadWedged(engine.peer, s1Shared.acpSessionId)

    const mcp = new LoopbackMcp(() => [], async () => ({ text: 'ok' }))
    await mcp.listen()
    t.after(() => mcp.close())

    const s1Recovery = await engine.open('s1', { cwd, mcp, resumeId: s1Shared.acpSessionId, preset: 'workspace-write', model: 'default' })
    const recoveryWorker = engine.sessionWorkers.get('s1')
    assert.ok(recoveryWorker && engine.recoveryWorkers.has(recoveryWorker), 's1 opened in recoveryWorker')
    assert.equal(recoveryWorker.sessions.size, 1, 'recoveryWorker holds active session')
    assert.equal(recoveryWorker.keepWarm, true)
    assert.equal(engine.retainMcp('s1', s1Recovery, mcp, { cliSessionId: s1Recovery.acpSessionId }), true)
    assert.equal(recoveryWorker.retainedMcps.size, 1)
    const recoveryChild = recoveryWorker.child
    assert.ok(recoveryChild && recoveryChild.exitCode === null)

    // Supersede recoveryWorker with a secret-isolated worker while s1Recovery is still active.
    const s1Secret = await engine.open('s1', {
      cwd,
      preset: 'workspace-write',
      model: 'default',
      env: { DSH_SECRET_ENV_PROBE: 'scoped-test-value' },
    })
    assert.ok(s1Secret)
    assert.equal(s1Recovery._aborted, true, 'active recovery session was aborted on supersession')
    assert.equal(recoveryWorker.keepWarm, false, 'superseded recoveryWorker had keepWarm cleared')
    assert.equal(recoveryWorker.sessions.size, 0, 'superseded recoveryWorker forgot active sessions')
    assert.equal(recoveryWorker.retainedMcps.size, 0, 'superseded recoveryWorker closed retained MCPs')
    assert.equal(mcp.closed, true, 'retained MCP on superseded recoveryWorker was closed')
    assert.equal(engine.recoveryWorkers.has(recoveryWorker), false, 'superseded recoveryWorker retired without engine.close()')
    await waitForChildExit(recoveryChild)
  }

  // Sub-case B: real in-flight openInRecoveryWorker racing with openInSecretWorker.
  {
    const engine = new AcpEngine(
      'local-acp-fake',
      { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [FIXTURES.acp, '--delay-load=300'] },
      { findExecutable: path => path },
    )
    t.after(() => engine.close())

    const s1Shared = await engine.open('s1', { cwd, preset: 'workspace-write', model: 'default' })
    engine.markUnloadWedged(engine.peer, s1Shared.acpSessionId)

    // Start a real slow recovery open (session/load delayed by 300ms).
    const recoveryOpen = engine.open('s1', { cwd, resumeId: s1Shared.acpSessionId, preset: 'workspace-write', model: 'default' })
    let recoveryWorker
    for (let i = 0; i < 200; i += 1) {
      const candidate = engine.sessionWorkers.get('s1')
      if (candidate !== undefined && engine.recoveryWorkers.has(candidate) && candidate.inFlight > 0 && candidate.child !== undefined) {
        recoveryWorker = candidate
        break
      }
      await delay(5)
    }
    assert.ok(recoveryWorker, 'in-flight recoveryWorker spawned and waiting on session/load')
    const recoveryChild = recoveryWorker.child
    assert.equal(recoveryChild.exitCode, null)

    // Supersede with openInSecretWorker while recoveryOpen is still in flight.
    const s1Secret = await engine.open('s1', {
      cwd,
      preset: 'workspace-write',
      model: 'default',
      env: { DSH_SECRET_ENV_PROBE: 'scoped-test-value' },
    })
    assert.ok(s1Secret)
    assert.equal(recoveryWorker.superseded, true)
    assert.equal(recoveryWorker.keepWarm, false)

    // In-flight recoveryOpen must reject with LOCAL_AGENT_EXIT and auto-retire recoveryWorker without engine.close().
    await assert.rejects(recoveryOpen, err => err?.code === 'LOCAL_AGENT_EXIT')
    assert.equal(recoveryWorker.inFlight, 0)
    assert.equal(recoveryWorker.sessions.size, 0)
    assert.equal(engine.recoveryWorkers.has(recoveryWorker), false, 'in-flight superseded recoveryWorker auto-retired')
    await waitForChildExit(recoveryChild)

    // Secret worker session remains intact and holds its scoped secret.
    await engine.prompt(s1Secret, [{ type: 'text', text: 'show-shell-env' }])
    let text = ''
    for (;;) {
      const event = await s1Secret.next()
      if (event.type === 'text') text += event.text
      if (event.type === 'done') break
      if (event.type === 'error') throw event.error
    }
    const probe = JSON.parse(text)
    assert.equal(probe.granted, true)
    assert.equal(probe.inherited, false)
  }
})

test('createRuntime end-to-end secret-set, file-mode 0600 creation, onSecretPrefsChanged, and secret-delete cleanup', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3755-e2e-'))
  trackTempDir(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', lab: 'deepseek', instructions: '', createdAt: 1 },
      b1: { id: 'b1', sessionId: 'b1', name: 'Worker', role: 'Dev', lab: 'deepseek', model: 'local-antigravity/default', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home })
  await rt.load()

  let secretChangeNotifications = 0
  const origSecretsChanged = rt.secretsChanged
  rt.secretsChanged = () => {
    secretChangeNotifications += 1
    return origSecretsChanged?.()
  }

  // Env mode: secret-set exposes $DSH_SECRET_ENV_PROBE to b1 and triggers secretsChanged.
  await rt.secretEndpoint('secret-set', { name: 'ENV_PROBE', value: 'scoped-test-value', scope: ['b1'], purpose: 'API key' })
  assert.ok(secretChangeNotifications >= 1)
  assert.deepEqual(rt.secretEnvForSession('b1'), { DSH_SECRET_ENV_PROBE: 'scoped-test-value' })
  assert.deepEqual(rt.secretEnvForSession('m1'), {})

  // Switch to file mode via onSecretPrefsChanged({ shellModeChanged: true }).
  const beforeSwitch = secretChangeNotifications
  rt.state.prefs = { ...rt.state.prefs, secretShellMode: 'file' }
  rt.onSecretPrefsChanged({ shellModeChanged: true })
  assert.ok(secretChangeNotifications > beforeSwitch, 'shellModeChanged notified secretsChanged')

  const fileEnv = rt.secretEnvForSession('b1')
  const filePath = fileEnv.DSH_SECRET_FILE_ENV_PROBE
  assert.equal(typeof filePath, 'string')
  assert.ok(filePath.startsWith(join(home, 'secret-files')), 'secret file lives under <home>/secret-files/')
  assert.equal(existsSync(filePath), true)
  if (process.platform !== 'win32') {
    assert.equal(statSync(filePath).mode & 0o777, 0o600, 'secret file permissions are 0600')
  }
  assert.equal(readFileSync(filePath, 'utf8'), 'scoped-test-value')

  // Revoking via secret-delete removes the 0600 file and clears secretEnvForSession.
  const beforeDelete = secretChangeNotifications
  await rt.secretEndpoint('secret-delete', { name: 'ENV_PROBE' })
  assert.ok(secretChangeNotifications > beforeDelete, 'secret-delete notified secretsChanged')
  assert.equal(existsSync(filePath), false, 'revoked 0600 secret file was cleaned up from disk')
  assert.deepEqual(rt.secretEnvForSession('b1'), {})
})

test('probeModels() / listModels() never borrow secret-isolated workers or receive secret env', async (t) => {
  withHostProbeEnv(t)
  const logDir = mkdtempSync(join(tmpdir(), 'dsb-3755-probe-env-'))
  trackTempDir(logDir)

  for (const { provider, isCwdShared } of [
    { provider: 'local-acp-fake', isCwdShared: false },
    { provider: 'local-acp-cwdshared', isCwdShared: true },
  ]) {
    const envLog = join(logDir, `env-${provider}.jsonl`)
    const adapter = makeAdapter({
      acpArgs: [`--record-env=${envLog}`],
      customAgents: [
        { id: 'fake', name: 'Fake ACP', command: 'x', args: [], supportsSecretEnv: true },
        { id: 'cwdshared', name: 'Cwd Shared ACP', command: 'x', args: [], supportsSecretEnv: true },
      ],
      specPatch: (spec, route) => (route === 'local-acp-cwdshared' ? { ...spec, cwdPerProcess: true, sessionPerProcess: false } : spec),
      secretEnvForSession: sessionId => (sessionId === 'authorized' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    if (isCwdShared) {
      const origSpecOf = adapter.specOf.bind(adapter)
      adapter.specOf = (route) => {
        const spec = origSpecOf(route)
        return spec !== undefined && route === 'local-acp-cwdshared' ? { ...spec, cwdPerProcess: true, sessionPerProcess: false } : spec
      }
    }

    // Activate ONLY a secret-isolated session on this route.
    const out = await collect(adapter.stream(options('authorized', [user('m1', 'show-shell-env')], { provider })))
    const liveProbe = JSON.parse(out.text)
    assert.equal(liveProbe.granted, true)

    // Probe models while ONLY the secret-isolated worker is active.
    adapter.dropModelCache(provider)
    const probed = await adapter.probeModels(provider)
    assert.ok(probed.some(model => model.id === 'fake-large'), `${provider}: probeModels discovered models`)
    const listed = await adapter.listModels(provider)
    assert.ok(listed.some(model => model.id === 'fake-large'))

    const entries = readFileSync(envLog, 'utf8').trim().split('\n').map(JSON.parse)
    const probeEntries = entries.filter(entry => entry.pid !== liveProbe.pid)
    assert.ok(probeEntries.length >= 1, `${provider}: probe spawned its own isolated process instead of borrowing secret worker`)
    for (const entry of probeEntries) {
      assert.equal(entry.granted, false, `${provider}: probe process must never receive session secret`)
      assert.equal(entry.inherited, false, `${provider}: probe process must never inherit host secret`)
      assert.equal(entry.otherBot, false)
    }
  }
})

test('P2-1: list_secrets, request_secret, savedNote, and adapter instructions stay truthful for supportsSecretEnv: false and group local-agent sessions', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3755-p21-'))
  trackTempDir(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', lab: 'deepseek', instructions: '', createdAt: 1 },
      b1: { id: 'b1', sessionId: 'b1', name: 'Worker', role: 'Dev', lab: 'deepseek', instructions: '', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Room', customName: true, members: ['m1', 'b1'], sessions: { m1: 'g-m1', b1: 'g-b1' } },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home })
  await rt.load()
  rt.chatOwners.set('b1', 'b1')
  rt.groupOwners.set('g-b1', { botId: 'b1', roomId: 'r1' })
  rt.groupOwners.set('g-m1', { botId: 'm1', roomId: 'r1' })

  const deliveredNotes = []
  rt.deliver = async (payload) => { deliveredNotes.push(payload) }

  await rt.secretEndpoint('secret-set', { name: 'ALREADY_TOKEN', value: 'secret-value-already', scope: ['b1', 'm1'], purpose: 'API' })
  await rt.secretEndpoint('secret-set', { name: 'ALLOW_TOKEN', value: 'secret-value-allow', scope: ['m1'], purpose: 'Allow me' })

  const listTool = rt.teamTools.find(tool => tool.name === 'list_secrets')
  const reqTool = rt.teamTools.find(tool => tool.name === 'request_secret')

  // 1) Engine with supportsSecretEnv: false -> list_secrets, request_secret (already-granted), and savedNote all stay honest.
  rt.localAgentCapability = (botId) => (botId === 'b1'
    ? { isLocalAgent: true, engineKind: 'acp', supportsSecretEnv: false }
    : { isLocalAgent: false, engineKind: null, supportsSecretEnv: true })

  const listedNoEnv = await listTool.execute({}, { agent: { id: 'b1', session: { id: 'b1' } } })
  assert.match(listedNoEnv, /unavailable on this local agent/i)
  assert.doesNotMatch(listedNoEnv, /you may use it as \$DSH_SECRET_ALREADY_TOKEN/)

  const alreadyNoEnv = await reqTool.execute({ name: 'ALREADY_TOKEN', purpose: 'use it' }, { agent: { id: 'b1', session: { id: 'b1' } } })
  assert.match(alreadyNoEnv, /unavailable on this local agent/i)
  assert.doesNotMatch(alreadyNoEnv, /may use it: \$DSH_SECRET_ALREADY_TOKEN/)

  // Pending fill card -> secret-set -> savedNote must NOT promise $DSH_SECRET_NEW_TOKEN.
  await reqTool.execute({ name: 'NEW_TOKEN', purpose: 'need new token' }, { agent: { id: 'b1', session: { id: 'b1' } } })
  const fillReq = rt.state.secretRequests.b1.find(req => req.name === 'NEW_TOKEN' && req.status === 'pending')
  assert.ok(fillReq)
  await rt.secretEndpoint('secret-set', { requestId: fillReq.id, value: 'brand-new-secret-val', scope: 'bot' })
  const fillNote = deliveredNotes.at(-1)?.text ?? ''
  assert.match(fillNote, /unavailable on this local agent/i)
  assert.doesNotMatch(fillNote, /Use it as \$DSH_SECRET_NEW_TOKEN/)

  // Pending allow card -> secret-allow -> savedNote must NOT promise $DSH_SECRET_ALLOW_TOKEN.
  await reqTool.execute({ name: 'ALLOW_TOKEN', purpose: 'need allow token' }, { agent: { id: 'b1', session: { id: 'b1' } } })
  const allowReq = rt.state.secretRequests.b1.find(req => req.name === 'ALLOW_TOKEN' && req.status === 'pending')
  assert.ok(allowReq)
  await rt.secretEndpoint('secret-allow', { requestId: allowReq.id })
  const allowNote = deliveredNotes.at(-1)?.text ?? ''
  assert.match(allowNote, /unavailable on this local agent/i)
  assert.doesNotMatch(allowNote, /Use it as \$DSH_SECRET_ALLOW_TOKEN/)

  // 2) Group local-agent session (even when engine supportsSecretEnv: true) must NOT promise $DSH_SECRET_*.
  rt.localAgentCapability = (botId) => (botId === 'b1'
    ? { isLocalAgent: true, engineKind: 'acp', supportsSecretEnv: true }
    : { isLocalAgent: false, engineKind: null, supportsSecretEnv: true })

  const groupLocalListed = await listTool.execute({}, { agent: { id: 'g-b1', session: { id: 'g-b1' } } })
  assert.match(groupLocalListed, /unavailable for local agents in group sessions/i)
  assert.doesNotMatch(groupLocalListed, /you may use it as \$DSH_SECRET_ALREADY_TOKEN/)

  // Model-backed Bot in the same group receives opaque group references usable via vault_shell,
  // keeping raw secret names and purposes masked.
  const groupModelListed = await listTool.execute({}, { agent: { id: 'g-m1', session: { id: 'g-m1' } } })
  assert.match(groupModelListed, process.platform === 'win32'
    ? /you may use it as \$env:DSH_SECRET_0REF_[0-9A-F]{16} via vault_shell/
    : /you may use it as \$DSH_SECRET_0REF_[0-9A-F]{16} via vault_shell/)
  assert.doesNotMatch(groupModelListed, /ALREADY_TOKEN/)

  // 2b) Group background task calling request_secret on an already-saved key must respect group local-agent status.
  rt.taskOwners.set('task-g-b1', { botId: 'b1', taskId: 'task-1', roomId: 'r1' })
  rt.chatOwners.set('task-g-b1', 'b1')
  rt.taskOwners.set('task-g-m1', { botId: 'm1', taskId: 'task-2', roomId: 'r1' })
  rt.chatOwners.set('task-g-m1', 'm1')

  const groupTaskLocalReq = await reqTool.execute(
    { name: 'ALREADY_TOKEN', purpose: 'use in group task' },
    { agent: { id: 'task-g-b1', session: { id: 'task-g-b1' } } },
  )
  assert.match(groupTaskLocalReq, /unavailable for local agents in group sessions/i)
  assert.doesNotMatch(groupTaskLocalReq, /may use it: \$DSH_SECRET_ALREADY_TOKEN/)

  const groupTaskModelReq = await reqTool.execute(
    { name: 'ALREADY_TOKEN', purpose: 'use in group task' },
    { agent: { id: 'task-g-m1', session: { id: 'task-g-m1' } } },
  )
  assert.match(groupTaskModelReq, /may use it: \$DSH_SECRET_ALREADY_TOKEN/)

  // 3) Adapter instructions for a group local-agent session explicitly append group no-secret-env rule.
  const recDir = mkdtempSync(join(tmpdir(), 'dsb-3755-grp-rec-'))
  trackTempDir(recDir)
  const recordPath = join(recDir, 'acp.jsonl')
  const adapter = makeAdapter({
    acpArgs: ['--record', recordPath],
    isGroupSession: sid => sid === 'g-b1',
    secretEnvForSession: () => ({}),
  })
  t.after(() => adapter.dispose())

  await collect(adapter.stream(options(
    'g-b1',
    [system('sys', 'Base team instructions'), user('m1', 'hello')],
    { provider: 'local-acp-fake' },
  )))
  const rpcLog = readFileSync(recordPath, 'utf8')
  assert.match(rpcLog, /Shell environment injection for DS Bot Secrets.*unavailable for local agents in group sessions/i)
})

test('secretsChangedPending re-entrancy processes mutations arriving during an in-flight secretsChanged() pass', async (t) => {
  withHostProbeEnv(t)
  const envBySession = {
    s1: { DSH_SECRET_ENV_PROBE: 'scoped-test-value' },
    s2: { DSH_SECRET_OTHER_PROBE: 'other-bot-value' },
  }
  const adapter = makeAdapter({
    acpArgs: ['--agy-modes'],
    secretEnvForSession: sessionId => ({ ...envBySession[sessionId] }),
  })
  t.after(() => adapter.dispose())

  await collect(adapter.stream(options('s1', [user('m1', 'show-shell-env')], { provider: 'local-antigravity' })))
  await collect(adapter.stream(options('s2', [user('m1', 'show-shell-env')], { provider: 'local-antigravity' })))
  const s1Child = adapter.live.get('s1').engine.workerOf(adapter.live.get('s1').engineSession).child
  const s2Child = adapter.live.get('s2').engine.workerOf(adapter.live.get('s2').engineSession).child

  // Hold the first closeLive briefly so a second secretsChanged() call lands re-entrantly.
  let releaseFirstClose
  const origCloseLive = adapter.closeLive.bind(adapter)
  let heldOnce = false
  adapter.closeLive = async (live, opts) => {
    if (!heldOnce && live.sessionId === 's1') {
      heldOnce = true
      await new Promise((resolve) => { releaseFirstClose = resolve })
    }
    return origCloseLive(live, opts)
  }

  envBySession.s1 = {}
  const p1 = adapter.secretsChanged()
  for (let i = 0; releaseFirstClose === undefined && i < 100; i += 1) await delay(5)
  assert.equal(adapter.syncingSecrets, true)

  // While pass 1 is awaiting s1 close, revoke s2 and call secretsChanged() re-entrantly.
  envBySession.s2 = {}
  const p2 = adapter.secretsChanged()
  assert.equal(adapter.secretsChangedPending, true, 're-entrant secretsChanged() armed secretsChangedPending')

  releaseFirstClose()
  await Promise.all([p1, p2])

  assert.equal(adapter.live.has('s1'), false, 's1 closed in pass 1')
  assert.equal(adapter.live.has('s2'), false, 's2 closed in re-entrant pass 2 before p2 resolved')
  assert.ok(s1Child.exitCode !== null || s1Child.signalCode !== null)
  assert.ok(s2Child.exitCode !== null || s2Child.signalCode !== null)
})

test('R2 P1-2: aborting during slow openEngineSession or before sendInput inside reopenStaleLive preserves queued m3 and retries cleanly', async (t) => {
  withHostProbeEnv(t)
  const gateDir = mkdtempSync(join(tmpdir(), 'dsb-3755-r2-p12-'))
  trackTempDir(gateDir)

  // Sub-case 1: abort options.signal while openEngineSession() is slow inside reopenStaleLive().
  {
    const gateFile = join(gateDir, 'perm-gate-slow-open')
    let granted = true
    const records = {}
    const adapter = makeAdapter({
      records,
      acpArgs: ['--agy-modes', `--wait-file-after-permission=${gateFile}`],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const first = user('m1', 'ask-permission')
    const ask = await collect(adapter.stream(options('s1', [first], { provider: 'local-antigravity' })))
    const call = ask.calls.find(entry => entry.name === 'approve_agent_action')
    assert.ok(call)
    const live1 = adapter.live.get('s1')
    const turn1Child = live1.engine.workerOf(live1.engineSession).child
    const turn1Pid = turn1Child.pid

    // Intercept the second engine.open() call (inside reopenStaleLive) with a slow gate.
    const agyEngine = live1.engine
    const origEngineOpen = agyEngine.open.bind(agyEngine)
    let holdReopen = true
    let reopenEntered
    let reopenOpenArgs
    let releaseSlowOpen
    const slowOpenReady = new Promise((resolve) => { reopenEntered = resolve })
    agyEngine.open = (sid, openArgs) => {
      if (holdReopen) {
        holdReopen = false
        reopenOpenArgs = openArgs
        reopenEntered()
        return new Promise((resolve) => { releaseSlowOpen = resolve }).then(() => origEngineOpen(sid, openArgs))
      }
      return origEngineOpen(sid, openArgs)
    }

    const controller = new AbortController()
    const approval = toolResult('m2', call.id, JSON.stringify({ decision: 'allow' }), false)
    const followup = user('m3', 'show-shell-env')
    const runningStream = collect(adapter.stream(options('s1', [first, approval, followup], {
      provider: 'local-antigravity',
      signal: controller.signal,
    })))

    for (let i = 0; (live1.state !== 'running' || live1.queue.length !== 1) && i < 200; i += 1) await delay(10)
    assert.equal(live1.state, 'running')
    assert.equal(live1.queue.length, 1)

    // Revoke secret while Turn 1 runs, then release Turn 1 so drain() enters reopenStaleLive().
    granted = false
    await adapter.secretsChanged()
    assert.equal(live1.secretsStale, true)
    writeFileSync(gateFile, 'go')

    await slowOpenReady
    assert.equal(reopenOpenArgs?.signal, controller.signal, 'reopenStaleLive forwarded options.signal into openEngineSession')

    // Abort while slow openEngineSession() is pending -> must finish aborted immediately without advancing handedId.
    const abortStart = Date.now()
    controller.abort(new Error('user stopped during reopen'))
    const aborted = await runningStream
    assert.ok(Date.now() - abortStart < 3_000, 'abort during slow openEngineSession returned promptly')
    assert.equal(aborted.finish?.kind, 'aborted')
    assert.notEqual(records.s1?.handedId, 'm3', 'records.s1.handedId must NOT advance to m3 when aborted before dispatch')
    await waitForChildExit(turn1Child)

    // Release the orphaned slow open promise so late cleanup can finish cleanly.
    releaseSlowOpen?.()
    await delay(30)

    // Retrying with the same message list must deliver m3 on a fresh process with revoked secrets.
    const retried = await collect(adapter.stream(options('s1', [first, approval, followup], {
      provider: 'local-antigravity',
    })))
    assert.equal(retried.finish?.kind, 'stop')
    const probe = JSON.parse(retried.text)
    assert.notEqual(probe.pid, turn1Pid)
    assert.equal(probe.granted, false)
    assert.equal(probe.inherited, false)
    assert.equal(records.s1?.handedId, 'm3', 'retrying delivered m3 and advanced handedId')
  }

  // Sub-case 2: abort right before sendInput() inside reopenStaleLive() leaves no bogus dispatched/turnConfirmed flags and preserves m3.
  {
    const gateFile = join(gateDir, 'perm-gate-pre-send')
    let granted = true
    const records = {}
    const adapter = makeAdapter({
      records,
      acpArgs: ['--agy-modes', `--wait-file-after-permission=${gateFile}`],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const first = user('m1', 'ask-permission')
    const ask = await collect(adapter.stream(options('s1', [first], { provider: 'local-antigravity' })))
    const call = ask.calls.find(entry => entry.name === 'approve_agent_action')
    assert.ok(call)
    const live1 = adapter.live.get('s1')

    const controller = new AbortController()
    const origOpenEngineSession = adapter.openEngineSession.bind(adapter)
    let intercepted = false
    let sendInputCallsAfterAbort = 0
    const origSendInput = adapter.sendInput.bind(adapter)
    adapter.sendInput = (...args) => {
      if (controller.signal.aborted) sendInputCallsAfterAbort += 1
      return origSendInput(...args)
    }
    adapter.openEngineSession = async (...args) => {
      const result = await origOpenEngineSession(...args)
      if (!intercepted) {
        intercepted = true
        controller.abort(new Error('aborted right before sendInput'))
      }
      return result
    }

    const approval = toolResult('m2', call.id, JSON.stringify({ decision: 'allow' }), false)
    const followup = user('m3', 'show-shell-env')
    const runningStream = collect(adapter.stream(options('s1', [first, approval, followup], {
      provider: 'local-antigravity',
      signal: controller.signal,
    })))

    for (let i = 0; (live1.state !== 'running' || live1.queue.length !== 1) && i < 200; i += 1) await delay(10)
    granted = false
    await adapter.secretsChanged()
    writeFileSync(gateFile, 'go')

    const aborted = await runningStream
    assert.equal(aborted.finish?.kind, 'aborted')
    assert.equal(sendInputCallsAfterAbort, 0, 'sendInput must not be called when already aborted')
    assert.notEqual(records.s1?.handedId, 'm3', 'handedId must not advance when aborted before sendInput')
    const freshLive = adapter.live.get('s1')
    if (freshLive !== undefined) {
      assert.equal(freshLive.dispatched, false, 'freshLive must not retain bogus dispatched: true')
      assert.equal(freshLive.turnConfirmed, false, 'freshLive must not retain bogus turnConfirmed: true')
    }

    const retried = await collect(adapter.stream(options('s1', [first, approval, followup], {
      provider: 'local-antigravity',
    })))
    assert.equal(retried.finish?.kind, 'stop')
    const probe = JSON.parse(retried.text)
    assert.equal(probe.granted, false)
    assert.equal(records.s1?.handedId, 'm3')
  }
})

test('R2 P1-3: non-fatal prompt error on a secretsStale live with pending calls still closes stale process immediately', async (t) => {
  withHostProbeEnv(t)
  const gateDir = mkdtempSync(join(tmpdir(), 'dsb-3755-r2-p13-'))
  trackTempDir(gateDir)
  const gateFile = join(gateDir, 'error-pending-gate')

  let granted = true
  const records = {}
  const adapter = makeAdapter({
    records,
    acpArgs: ['--agy-modes'],
    secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  const pendingStream = collect(adapter.stream(options('s1', [user('m1', `wait-file:${gateFile}`)], { provider: 'local-antigravity' })))
  for (let i = 0; adapter.live.get('s1')?.state !== 'running' && i < 200; i += 1) await delay(10)
  const live = adapter.live.get('s1')
  assert.equal(live.state, 'running')
  const child = live.engine.workerOf(live.engineSession).child
  assert.ok(child && child.exitCode === null)

  // Attach an active pending bridged call while the turn is running.
  let pendingResolution
  live.pending.set('call-stale-1', {
    name: 'message_bot',
    resolve: (result) => { pendingResolution = result },
  })
  assert.equal(live.pending.size, 1)

  // Revoke secret while running -> marked secretsStale, allowed to finish current turn.
  granted = false
  await adapter.secretsChanged()
  assert.equal(live.secretsStale, true)
  assert.equal(live.dead, false)

  // Inject a non-fatal prompt error while live.pending.size > 0.
  live.push({ type: 'error', error: Object.assign(new Error('non-fatal prompt failure'), { code: 'LOCAL_AGENT_ERROR' }) })

  await assert.rejects(pendingStream, err => err?.code === 'LOCAL_AGENT_ERROR')
  assert.equal(adapter.live.has('s1'), false, 'stale live with pending.size > 0 must be closed immediately on error')
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'old secret-bearing process exited immediately on error')
  assert.deepEqual(pendingResolution, { text: 'secret access changed for this conversation', isError: true })
  assert.equal(adapter.carriedSessionState.get('s1')?.orphanedPending?.has('call-stale-1'), true, 'pending call was stashed into carriedSessionState before stopTurn')
  assert.equal(records.s1?.handedId, undefined, 'unread turn rolled back on error')

  // Next turn opens a fresh process without the revoked secret.
  const next = await collect(adapter.stream(options('s1', [user('m2', 'show-shell-env')], { provider: 'local-antigravity' })))
  assert.equal(next.finish?.kind, 'stop')
  const probe = JSON.parse(next.text)
  assert.equal(probe.granted, false)
  assert.equal(probe.inherited, false)
})

test('R2 P2-2: synchronous re-entrant secretsChanged() during secretEnvForSession() awaits full completion', async (t) => {
  withHostProbeEnv(t)
  const envBySession = {
    s1: { DSH_SECRET_ENV_PROBE: 'scoped-test-value' },
    s2: { DSH_SECRET_OTHER_PROBE: 'other-bot-value' },
  }
  let triggerReentrant = false
  let reentrantPromise
  const adapter = makeAdapter({
    acpArgs: ['--agy-modes'],
    secretEnvForSession: (sessionId) => {
      if (triggerReentrant && sessionId === 's1') {
        triggerReentrant = false
        // Mutate s2 and re-enter secretsChanged() SYNCHRONOUSLY during pass 1.
        envBySession.s2 = {}
        reentrantPromise = adapter.secretsChanged()
      }
      return { ...envBySession[sessionId] }
    },
  })
  t.after(() => adapter.dispose())

  await collect(adapter.stream(options('s1', [user('m1', 'show-shell-env')], { provider: 'local-antigravity' })))
  await collect(adapter.stream(options('s2', [user('m1', 'show-shell-env')], { provider: 'local-antigravity' })))
  const s1Child = adapter.live.get('s1').engine.workerOf(adapter.live.get('s1').engineSession).child
  const s2Child = adapter.live.get('s2').engine.workerOf(adapter.live.get('s2').engineSession).child

  let releaseClose
  const origCloseLive = adapter.closeLive.bind(adapter)
  let held = false
  adapter.closeLive = async (live, opts) => {
    if (!held && live.sessionId === 's1') {
      held = true
      await new Promise((resolve) => { releaseClose = resolve })
    }
    return origCloseLive(live, opts)
  }

  envBySession.s1 = {}
  triggerReentrant = true
  const outerPromise = adapter.secretsChanged()
  assert.ok(reentrantPromise && typeof reentrantPromise.then === 'function', 'synchronous re-entrant secretsChanged() returned a real completion promise')

  let reentrantSettled = false
  void reentrantPromise.then(() => { reentrantSettled = true })
  for (let i = 0; releaseClose === undefined && i < 100; i += 1) await delay(5)
  await delay(30)
  assert.equal(reentrantSettled, false, 'synchronous re-entrant caller must not resolve before in-flight passes complete')

  releaseClose()
  await Promise.all([outerPromise, reentrantPromise])
  assert.equal(reentrantSettled, true)
  assert.equal(adapter.live.has('s1'), false)
  assert.equal(adapter.live.has('s2'), false)
  assert.ok(s1Child.exitCode !== null || s1Child.signalCode !== null)
  assert.ok(s2Child.exitCode !== null || s2Child.signalCode !== null)
})

test('closeLive rechecks engineInUse after awaiting worker exit so a sibling turn on the same cached route survives', async (t) => {
  withHostProbeEnv(t)
  const gateDir = mkdtempSync(join(tmpdir(), 'dsb-3755-sibling-'))
  trackTempDir(gateDir)
  const siblingGate = join(gateDir, 'sibling-gate')

  let grantedA = true
  const adapter = makeAdapter({
    acpArgs: ['--agy-modes'],
    secretEnvForSession: sessionId => (grantedA && sessionId === 'bot-a' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
  })
  t.after(() => adapter.dispose())

  // Bot A is the sole active session on the cached local-antigravity route.
  const firstA = await collect(adapter.stream(options('bot-a', [user('a1', 'show-shell-env')], { provider: 'local-antigravity' })))
  assert.equal(firstA.finish?.kind, 'stop')
  assert.equal(JSON.parse(firstA.text).granted, true)

  const engine = adapter.live.get('bot-a').engine
  let releaseForget
  let engineCloseCalls = 0
  const origForget = engine.forget.bind(engine)
  engine.forget = (sessionId, opts) => {
    const inner = origForget(sessionId, opts)
    if (sessionId !== 'bot-a') return inner
    return new Promise((resolve) => {
      releaseForget = async () => {
        await Promise.resolve(inner)
        resolve()
      }
    })
  }
  const origClose = engine.close.bind(engine)
  engine.close = async (...args) => {
    engineCloseCalls += 1
    return origClose(...args)
  }

  // Revoke Bot A's secret: closeLive deletes bot-a from adapter.live, sees engineInUse === false,
  // and suspends on awaiting engine.forget().
  grantedA = false
  const revokePromise = adapter.secretsChanged()
  for (let i = 0; releaseForget === undefined && i < 100; i += 1) await delay(5)
  assert.ok(releaseForget, 'closeLive must reach and await engine.forget()')

  // While Bot A's worker exit is still pending, Bot B starts an active turn on the same cached route.
  const botBStream = collect(adapter.stream(options('bot-b', [user('b1', `wait-file:${siblingGate}`)], { provider: 'local-antigravity' })))
  for (let i = 0; adapter.live.get('bot-b')?.state !== 'running' && i < 200; i += 1) await delay(10)
  assert.equal(adapter.live.get('bot-b')?.state, 'running', 'Bot B started on the cached route while Bot A was closing')
  assert.equal(adapter.live.get('bot-b')?.engine, engine, 'Bot B shares the same cached engine instance')

  // Now let Bot A's worker exit finish. closeLive must recheck engineInUse() and NOT close the engine.
  await releaseForget()
  await revokePromise
  assert.equal(engineCloseCalls, 0, 'closeLive must not call engine.close() once a sibling Bot has acquired the engine')

  // Release Bot B's gate and confirm Bot B finishes its turn cleanly.
  writeFileSync(siblingGate, 'go')
  const botBOut = await botBStream
  assert.equal(botBOut.finish?.kind, 'stop')
  assert.match(botBOut.text, /^waited-ok: pid=\d+$/)
})

test('unknown custom ACP fails closed by default: refuses secret env injection, skips secret prep, and injects NO_SECRET_ENV_RULE', async (t) => {
  withHostProbeEnv(t)
  const recDir = mkdtempSync(join(tmpdir(), 'dsb-3755-unknown-acp-'))
  t.after(() => rmSync(recDir, { recursive: true, force: true }))
  const recordPath = join(recDir, 'acp.jsonl')
  const secretFile = join(recDir, 'env.secret')
  writeFileSync(secretFile, 'scoped-file-value', { mode: 0o600 })

  const prepared = []
  const adapter = makeAdapter({
    acpArgs: ['--record', recordPath],
    customAgents: [{ id: 'unknown', name: 'Unknown Custom ACP', command: 'x', args: [] }],
    prepareSecretEnvForSession: async (sessionId) => { prepared.push(sessionId) },
    secretEnvForSession: () => ({
      DSH_SECRET_ENV_PROBE: 'scoped-test-value',
      DSH_SECRET_FILE_ENV_PROBE: secretFile,
    }),
  })
  t.after(() => adapter.dispose())

  const out = await collect(adapter.stream(options(
    's1',
    [system('sys', 'Base instructions'), user('m1', 'show-shell-env')],
    { provider: 'local-acp-unknown' },
  )))
  const probe = JSON.parse(out.text)
  assert.equal(probe.granted, false, 'unknown custom ACP must fail closed and never receive env secrets')
  assert.equal(probe.fileGranted, false, 'unknown custom ACP must never receive file-mode secrets')
  assert.equal(probe.inherited, false, 'host secret env must never leak')
  assert.equal(probe.internal, false)
  assert.deepEqual(prepared, [], 'prepareSecretEnvForSession must not run for unsupported custom ACP')

  const rpcLog = readFileSync(recordPath, 'utf8')
  assert.match(rpcLog, /Shell environment injection for DS Bot Secrets.*unavailable on this local agent/i)

  // End-to-end runtime capability & local-agent-add/update fail-closed behavior.
  const home = mkdtempSync(join(tmpdir(), 'dsb-3755-custom-rt-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', lab: 'deepseek', instructions: '', createdAt: 1 },
      b1: { id: 'b1', sessionId: 'b1', name: 'Worker', role: 'Dev', lab: 'deepseek', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const added = await rt.localAgentsEndpoint('local-agent-add', {
    name: 'Unknown Custom ACP',
    command: process.execPath,
    args: [FIXTURES.acp],
  })
  assert.equal(Object.hasOwn(added, 'supportsSecretEnv'), false)
  rt.state.bots.b1.model = `${added.route}/default`
  assert.equal(rt.localAgentCapability('b1').supportsSecretEnv, false)

  await rt.secretEndpoint('secret-set', { name: 'CUSTOM_TOKEN', value: 'real-custom-secret-val', scope: ['b1'], purpose: 'API' })
  const listTool = rt.teamTools.find(tool => tool.name === 'list_secrets')
  const listed = await listTool.execute({}, { agent: { id: 'b1', session: { id: 'b1' } } })
  assert.match(listed, /unavailable on this local agent/i)
  assert.doesNotMatch(listed, /you may use it as \$DSH_SECRET_CUSTOM_TOKEN/)

  // Opting in via local-agent-update enables secret env capability; flipping back clears it to fail-closed.
  const optedIn = await rt.localAgentsEndpoint('local-agent-update', { id: added.id, supportsSecretEnv: true })
  assert.equal(optedIn.supportsSecretEnv, true)
  assert.equal(rt.localAgentCapability('b1').supportsSecretEnv, true)
  const listedOptIn = await listTool.execute({}, { agent: { id: 'b1', session: { id: 'b1' } } })
  assert.match(listedOptIn, /you may use it as \$DSH_SECRET_CUSTOM_TOKEN/)

  const optedOut = await rt.localAgentsEndpoint('local-agent-update', { id: added.id, supportsSecretEnv: false })
  assert.equal(Object.hasOwn(optedOut, 'supportsSecretEnv'), false)
  assert.equal(rt.localAgentCapability('b1').supportsSecretEnv, false)
})

test('custom ACP with explicit supportsSecretEnv: true isolates secrets, omits NO_SECRET_ENV_RULE, and revokes on downgrade', async (t) => {
  withHostProbeEnv(t)
  const recDir = mkdtempSync(join(tmpdir(), 'dsb-3755-optin-acp-'))
  t.after(() => rmSync(recDir, { recursive: true, force: true }))
  const recordPath = join(recDir, 'acp.jsonl')
  const secretFile = join(recDir, 'env.secret')
  writeFileSync(secretFile, 'scoped-file-value', { mode: 0o600 })

  const customList = [{
    id: 'optin',
    ...validateCustom({ name: 'Opt-In ACP', command: 'x', args: [], supportsSecretEnv: true }),
  }]
  const prepared = []
  const envBySession = {
    'bot-secret': {
      DSH_SECRET_ENV_PROBE: 'scoped-test-value',
      DSH_SECRET_FILE_ENV_PROBE: secretFile,
    },
    'bot-plain': {},
  }
  const adapter = makeAdapter({
    acpArgs: ['--record', recordPath, `--state-file=${join(recDir, 'acp-state.json')}`],
    customAgents: customList,
    prepareSecretEnvForSession: async (sessionId) => { prepared.push(sessionId) },
    secretEnvForSession: sessionId => ({ ...envBySession[sessionId] }),
  })
  t.after(() => adapter.dispose())

  const plainOut = await collect(adapter.stream(options(
    'bot-plain',
    [system('sys', 'Base instructions'), user('m1', 'show-shell-env')],
    { provider: 'local-acp-optin' },
  )))
  const plainProbe = JSON.parse(plainOut.text)
  assert.equal(plainProbe.granted, false)
  assert.equal(plainProbe.fileGranted, false)
  assert.equal(plainProbe.inherited, false)

  const secretOut = await collect(adapter.stream(options(
    'bot-secret',
    [system('sys', 'Base instructions'), user('m1', 'show-shell-env')],
    { provider: 'local-acp-optin' },
  )))
  const secretProbe = JSON.parse(secretOut.text)
  assert.equal(secretProbe.granted, true, 'explicitly opted-in custom ACP receives scoped env secret')
  assert.equal(secretProbe.fileGranted, true, 'explicitly opted-in custom ACP receives scoped file secret')
  assert.equal(secretProbe.inherited, false)
  assert.equal(secretProbe.internal, false)
  assert.notEqual(secretProbe.pid, plainProbe.pid, 'secret-bearing custom ACP session runs in an isolated worker')
  assert.ok(prepared.includes('bot-secret'))

  const rpcLog = readFileSync(recordPath, 'utf8')
  assert.doesNotMatch(rpcLog, /Shell environment injection for DS Bot Secrets.*unavailable on this local agent/i)

  // Downgrading the custom agent back to fail-closed revokes the secret worker on secretsChanged().
  const secretWorker = adapter.live.get('bot-secret').engine.workerOf(adapter.live.get('bot-secret').engineSession)
  const secretChild = secretWorker.child
  delete customList[0].supportsSecretEnv
  await adapter.secretsChanged()
  assert.equal(adapter.live.has('bot-secret'), false)
  await waitForChildExit(secretChild)

  const afterDowngrade = await collect(adapter.stream(options(
    'bot-secret',
    [system('sys', 'Base instructions'), user('m2', 'show-shell-env')],
    { provider: 'local-acp-optin' },
  )))
  const afterProbe = JSON.parse(afterDowngrade.text)
  assert.equal(afterProbe.granted, false, 'downgraded custom ACP no longer injects secrets')
  assert.equal(afterProbe.fileGranted, false)
  const rpcLogAfter = readFileSync(recordPath, 'utf8')
  assert.match(rpcLogAfter, /Shell environment injection for DS Bot Secrets.*unavailable on this local agent/i)
})

test('running-turn rotate and revoke trigger secretsStale -> reopenStaleLive() with stream()-identical openArgs, MCP assembly, and dropped-resume handling', async (t) => {
  withHostProbeEnv(t)
  const gateDir = mkdtempSync(join(tmpdir(), 'dsb-3755-reopen-lifecycle-'))
  t.after(() => rmSync(gateDir, { recursive: true, force: true }))
  const extraDir = join(gateDir, 'extra-root')
  const gateFile1 = join(gateDir, 'gate-rotate')
  const gateFile2 = join(gateDir, 'gate-revoke')

  // Sub-case 1: rotate during running turn -> reopenStaleLive() matches stream() openArgs/MCP,
  // then revoke during next running turn -> reopenStaleLive() serves live bridged MCP call without secrets.
  {
    let currentSecrets = { DSH_SECRET_ENV_PROBE: 'scoped-test-value' }
    const records = {}
    const openCalls = []
    const adapter = makeAdapter({
      records,
      acpArgs: ['--agy-modes', `--wait-file-after-permission=${gateFile1}`],
      extraDirsFor: () => [extraDir],
      secretEnvForSession: () => ({ ...currentSecrets }),
    })
    t.after(() => adapter.dispose())

    // Wrap engine.open after initial engine creation to inspect openArgs from stream() vs reopenStaleLive().
    const agyEngine = adapter.engine('local-antigravity')
    const origOpen = agyEngine.open.bind(agyEngine)
    agyEngine.open = (sid, openArgs) => {
      openCalls.push({
        sid,
        cwd: openArgs.cwd,
        extraDirs: openArgs.extraDirs,
        model: openArgs.model,
        preset: openArgs.preset,
        mode: openArgs.mode,
        review: openArgs.review,
        resumeId: openArgs.resumeId,
        forkSession: openArgs.forkSession,
        resumeOnly: openArgs.resumeOnly,
        env: openArgs.env ? { ...openArgs.env } : undefined,
        mcp: openArgs.mcp,
      })
      return origOpen(sid, openArgs)
    }

    const sysMsg = system('sys', 'Team instructions for lifecycle test')
    const m1 = user('m1', 'ask-permission')
    const ask1 = await collect(adapter.stream(options('s1', [sysMsg, m1], { provider: 'local-antigravity' })))
    const perm1 = ask1.calls.find(entry => entry.name === 'approve_agent_action')
    assert.ok(perm1)
    assert.equal(openCalls.length, 1, 'stream() opened initial session')

    const live1 = adapter.live.get('s1')
    const priorCliId = live1.cliSessionId
    assert.ok(priorCliId, 'initial CLI session id recorded')
    const turn1Child = live1.engine.workerOf(live1.engineSession).child
    const turn1Pid = turn1Child.pid

    // Start running Turn 1 with queued Turn 2 (`show-shell-env`), then ROTATE secret mid-turn.
    const approval1 = toolResult('m2', perm1.id, JSON.stringify({ decision: 'allow' }), false)
    const m3 = user('m3', 'show-shell-env')
    const rotatedStream = collect(adapter.stream(options('s1', [sysMsg, m1, approval1, m3], { provider: 'local-antigravity' })))
    for (let i = 0; (live1.state !== 'running' || live1.queue.length !== 1) && i < 200; i += 1) await delay(10)
    assert.equal(live1.state, 'running')
    assert.equal(live1.queue.length, 1)

    currentSecrets = { DSH_SECRET_ENV_PROBE: 'rotated-test-value' }
    await adapter.secretsChanged()
    assert.equal(live1.secretsStale, true)
    assert.equal(live1.dead, false)

    writeFileSync(gateFile1, 'go')
    const rotatedOut = await rotatedStream
    assert.equal(rotatedOut.finish?.kind, 'stop')
    await waitForChildExit(turn1Child)

    assert.equal(openCalls.length, 2, 'reopenStaleLive() opened fresh session for queued Turn 2')
    const [streamOpen, rotateOpen] = openCalls
    assert.equal(rotateOpen.cwd, streamOpen.cwd, 'reopenStaleLive preserves cwd parity with stream()')
    assert.deepEqual(rotateOpen.extraDirs, [extraDir], 'reopenStaleLive preserves extraDirs parity with stream()')
    assert.deepEqual(rotateOpen.extraDirs, streamOpen.extraDirs)
    assert.equal(rotateOpen.model, streamOpen.model)
    assert.equal(rotateOpen.preset, streamOpen.preset)
    assert.equal(rotateOpen.mode, streamOpen.mode)
    assert.equal(rotateOpen.review, streamOpen.review)
    assert.equal(rotateOpen.resumeId, priorCliId)
    assert.equal(rotateOpen.forkSession, false)
    assert.equal(rotateOpen.resumeOnly, streamOpen.resumeOnly)
    assert.ok(rotateOpen.mcp && rotateOpen.mcp !== streamOpen.mcp, 'reopenStaleLive binds a fresh LoopbackMcp')
    assert.equal(rotateOpen.mcp.server.listening, true, 'fresh LoopbackMcp is listening')
    assert.deepEqual(rotateOpen.env, { DSH_SECRET_ENV_PROBE: 'rotated-test-value' }, 'reopenStaleLive injects rotated secret env')

    const turn2Block = rotatedOut.textBlocks.find(block => block.trim().startsWith('{'))
    assert.ok(turn2Block, 'queued Turn 2 ran after rotate')
    const turn2Probe = JSON.parse(turn2Block)
    assert.notEqual(turn2Probe.pid, turn1Pid)
    assert.equal(turn2Probe.rotated, true, 'Turn 2 received rotated secret')
    assert.equal(turn2Probe.granted, false, 'Turn 2 did not receive old secret')
    assert.equal(turn2Probe.inherited, false)
    assert.equal(records.s1.handedId, 'm3')

    // Now test REVOKE during a running turn whose queued Turn 3 calls a bridged MCP tool (`call-tool`).
    // Remove gateFile1 so the next ask-permission pauses cleanly on the same gate flag.
    rmSync(gateFile1, { force: true })
    const m4 = user('m4', 'ask-permission')
    const ask2 = await collect(adapter.stream(options('s1', [sysMsg, m1, approval1, m3, m4], { provider: 'local-antigravity' })))
    const perm2 = ask2.calls.find(entry => entry.name === 'approve_agent_action')
    assert.ok(perm2)
    const live2 = adapter.live.get('s1')
    const turn2Child = live2.engine.workerOf(live2.engineSession).child
    const turn2Pid = turn2Child.pid

    const approval2 = toolResult('m5', perm2.id, JSON.stringify({ decision: 'allow' }), false)
    const m6 = user('m6', 'call-tool')
    const revokeStream = collect(adapter.stream(options('s1', [sysMsg, m1, approval1, m3, m4, approval2, m6], { provider: 'local-antigravity' })))
    for (let i = 0; (live2.state !== 'running' || live2.queue.length !== 1) && i < 200; i += 1) await delay(10)

    currentSecrets = {}
    await adapter.secretsChanged()
    assert.equal(live2.secretsStale, true)

    writeFileSync(gateFile1, 'go')
    const bridged = await revokeStream
    await waitForChildExit(turn2Child)
    assert.equal(bridged.finish?.kind, 'tool-calls', 'reopened MCP server bridged queued call-tool cleanly')
    const toolCall = bridged.calls.find(entry => entry.name === 'message_bot')
    assert.ok(toolCall, 'queued call-tool reached message_bot through LoopbackMcp assembled by reopenStaleLive()')

    assert.equal(openCalls.length, 3, 'reopenStaleLive() opened fresh session for queued Turn 3')
    const revokeOpen = openCalls[2]
    assert.equal(revokeOpen.cwd, streamOpen.cwd)
    assert.deepEqual(revokeOpen.extraDirs, [extraDir])
    assert.equal(revokeOpen.env, undefined, 'revoked session reopens with no secret env')
    assert.equal(revokeOpen.mcp.server.listening, true)

    const m7 = toolResult('m7', toolCall.id, 'mcp-reopened-ok', false)
    const afterTool = await collect(adapter.stream(options(
      's1',
      [sysMsg, m1, approval1, m3, m4, approval2, m6, m7],
      { provider: 'local-antigravity' },
    )))
    assert.equal(afterTool.finish?.kind, 'stop')
    assert.match(afterTool.text, /tool said: mcp-reopened-ok/)

    const m8 = user('m8', 'show-shell-env')
    const afterRevoke = await collect(adapter.stream(options(
      's1',
      [sysMsg, m1, approval1, m3, m4, approval2, m6, m7, m8],
      { provider: 'local-antigravity' },
    )))
    const finalProbe = JSON.parse(afterRevoke.text)
    assert.notEqual(finalProbe.pid, turn2Pid)
    assert.equal(finalProbe.granted, false)
    assert.equal(finalProbe.rotated, false)
    assert.equal(finalProbe.inherited, false)
    assert.equal(records.s1.handedId, 'm8')
  }

  // Sub-case 2: dropped resume inside reopenStaleLive() re-injects scoped ACP instructions and preserves promptHash parity.
  {
    const recordPath = join(gateDir, 'dropped-resume.jsonl')
    let currentSecrets = { DSH_SECRET_ENV_PROBE: 'scoped-test-value' }
    const records = {}
    const adapter = makeAdapter({
      records,
      acpArgs: ['--agy-modes', '--fail-load', '--record', recordPath, `--wait-file-after-permission=${gateFile2}`],
      secretEnvForSession: () => ({ ...currentSecrets }),
    })
    t.after(() => adapter.dispose())

    const sysMsg = system('sys', 'Keep answers concise.')
    const m1 = user('m1', 'ask-permission')
    const ask = await collect(adapter.stream(options('s1', [sysMsg, m1], { provider: 'local-antigravity' })))
    const perm = ask.calls.find(entry => entry.name === 'approve_agent_action')
    assert.ok(perm)
    const initialHash = records.s1.promptHash
    assert.ok(initialHash)
    const live1 = adapter.live.get('s1')

    const approval = toolResult('m2', perm.id, JSON.stringify({ decision: 'allow' }), false)
    const m3 = user('m3', 'show-shell-env')
    const streamPromise = collect(adapter.stream(options('s1', [sysMsg, m1, approval, m3], { provider: 'local-antigravity' })))
    for (let i = 0; (live1.state !== 'running' || live1.queue.length !== 1) && i < 200; i += 1) await delay(10)

    currentSecrets = { DSH_SECRET_ENV_PROBE: 'rotated-test-value' }
    await adapter.secretsChanged()
    writeFileSync(gateFile2, 'go')
    const out = await streamPromise
    assert.equal(out.finish?.kind, 'stop')

    const turn2Block = out.textBlocks.find(block => block.trim().startsWith('{'))
    const probe = JSON.parse(turn2Block)
    assert.equal(probe.rotated, true)
    assert.equal(probe.granted, false)
    assert.equal(records.s1.promptHash, initialHash, 'dropped-resume reopenStaleLive preserves identical scoped promptHash')
    const rpcEntries = readFileSync(recordPath, 'utf8').trim().split('\n').map(JSON.parse)
    const lastPrompt = rpcEntries.filter(entry => entry.method === 'session/prompt').at(-1)
    const lastPromptText = lastPrompt.params.prompt.map(block => block.text ?? '').join('\n')
    assert.match(lastPromptText, /Follow these instructions from the user's team/)
    assert.match(lastPromptText, /Keep answers concise\./)
    assert.match(lastPromptText, /## Working inside DS Bot/)
  }
})

test('R3 P1-1: opencode and kilo fail closed on secret env injection, skip secret prep, and inject NO_SECRET_ENV_RULE', async (t) => {
  withHostProbeEnv(t)
  const recDir = mkdtempSync(join(tmpdir(), 'dsb-3755-opencode-kilo-'))
  t.after(() => rmSync(recDir, { recursive: true, force: true }))
  const secretFile = join(recDir, 'env.secret')
  writeFileSync(secretFile, 'scoped-file-value', { mode: 0o600 })

  for (const provider of ['local-opencode', 'local-kilo']) {
    const recordPath = join(recDir, `${provider}.jsonl`)
    const prepared = []
    const adapter = makeAdapter({
      acpArgs: ['--record', recordPath],
      prepareSecretEnvForSession: async (sessionId) => { prepared.push(sessionId) },
      secretEnvForSession: () => ({
        DSH_SECRET_ENV_PROBE: 'scoped-test-value',
        DSH_SECRET_FILE_ENV_PROBE: secretFile,
      }),
    })
    t.after(() => adapter.dispose())

    const out = await collect(adapter.stream(options(
      's1',
      [system('sys', 'Base instructions'), user('m1', 'show-shell-env')],
      { provider },
    )))
    const probe = JSON.parse(out.text)
    assert.equal(probe.granted, false, `${provider}: must never receive env secrets`)
    assert.equal(probe.fileGranted, false, `${provider}: must never receive file secrets`)
    assert.equal(probe.inherited, false, `${provider}: host secret env must never leak`)
    assert.equal(probe.internal, false)
    assert.deepEqual(prepared, [], `${provider}: prepareSecretEnvForSession must not run`)
    const rpcLog = readFileSync(recordPath, 'utf8')
    assert.match(rpcLog, /Shell environment injection for DS Bot Secrets.*unavailable on this local agent/i)
  }
})

test('R3 P1-2: local-agent-update revokes supportsSecretEnv when command or args change unless explicitly re-opted in', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3755-r3-p12-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', lab: 'deepseek', instructions: '', createdAt: 1 },
      b1: { id: 'b1', sessionId: 'b1', name: 'Worker', role: 'Dev', lab: 'deepseek', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home })
  await rt.load()

  const added = await rt.localAgentsEndpoint('local-agent-add', {
    name: 'Custom ACP',
    command: process.execPath,
    args: [FIXTURES.acp],
    supportsSecretEnv: true,
  })
  assert.equal(added.supportsSecretEnv, true)
  rt.state.bots.b1.model = `${added.route}/default`
  assert.equal(rt.localAgentCapability('b1').supportsSecretEnv, true)

  // Name-only edit (command and args unchanged, supportsSecretEnv omitted) preserves opt-in.
  const renamed = await rt.localAgentsEndpoint('local-agent-update', { id: added.id, name: 'Renamed Custom ACP' })
  assert.equal(renamed.supportsSecretEnv, true)
  assert.equal(rt.localAgentCapability('b1').supportsSecretEnv, true)

  // Re-submitting identical command and args without supportsSecretEnv also preserves opt-in.
  const sameLaunch = await rt.localAgentsEndpoint('local-agent-update', {
    id: added.id,
    command: process.execPath,
    args: [FIXTURES.acp],
  })
  assert.equal(sameLaunch.supportsSecretEnv, true)
  assert.equal(rt.localAgentCapability('b1').supportsSecretEnv, true)

  // Changing args without explicit supportsSecretEnv: true MUST reset to fail-closed.
  const argsChanged = await rt.localAgentsEndpoint('local-agent-update', {
    id: added.id,
    args: [FIXTURES.acp, '--no-compact'],
  })
  assert.equal(Object.hasOwn(argsChanged, 'supportsSecretEnv'), false)
  assert.equal(rt.localAgentCapability('b1').supportsSecretEnv, false)

  // Re-opt in, then change command without explicit supportsSecretEnv: true -> resets to fail-closed.
  await rt.localAgentsEndpoint('local-agent-update', { id: added.id, supportsSecretEnv: true })
  assert.equal(rt.localAgentCapability('b1').supportsSecretEnv, true)
  const commandChanged = await rt.localAgentsEndpoint('local-agent-update', {
    id: added.id,
    command: '/usr/bin/env',
  })
  assert.equal(Object.hasOwn(commandChanged, 'supportsSecretEnv'), false)
  assert.equal(rt.localAgentCapability('b1').supportsSecretEnv, false)

  // Changing command WITH explicit supportsSecretEnv: true honors explicit opt-in.
  const explicitOptIn = await rt.localAgentsEndpoint('local-agent-update', {
    id: added.id,
    command: process.execPath,
    supportsSecretEnv: true,
  })
  assert.equal(explicitOptIn.supportsSecretEnv, true)
  assert.equal(rt.localAgentCapability('b1').supportsSecretEnv, true)

  // Changing args with non-boolean truthy value still fails closed.
  const coerced = await rt.localAgentsEndpoint('local-agent-update', {
    id: added.id,
    args: [FIXTURES.acp],
    supportsSecretEnv: 'true',
  })
  assert.equal(Object.hasOwn(coerced, 'supportsSecretEnv'), false)
  assert.equal(rt.localAgentCapability('b1').supportsSecretEnv, false)
})

test('R3 P1-3: local-agent-update -> closeRoute() synchronously revokes all sibling sessions before awaiting slow worker exit', async (t) => {
  withHostProbeEnv(t)
  const recDir = mkdtempSync(join(tmpdir(), 'dsb-3755-r3-p13-'))
  t.after(() => rmSync(recDir, { recursive: true, force: true }))
  const recordPath = join(recDir, 'acp.jsonl')
  const home = mkdtempSync(join(tmpdir(), 'dsb-3755-r3-p13-home-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', lab: 'deepseek', instructions: '', createdAt: 1 },
      b1: { id: 'b1', sessionId: 's1', name: 'Worker 1', role: 'Dev', lab: 'deepseek', instructions: '', createdAt: 2 },
      b2: { id: 'b2', sessionId: 's2', name: 'Worker 2', role: 'Dev', lab: 'deepseek', instructions: '', createdAt: 3 },
      b3: { id: 'b3', sessionId: 's3', name: 'Worker 3', role: 'Dev', lab: 'deepseek', instructions: '', createdAt: 4 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const adapters = new Map()
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: {
      listProviders: () => [...adapters.keys()].map(id => ({ id })),
      listModels: async () => [],
      resolveModelInfo: async () => ({}),
      registerAdapter: (routes, adapter) => {
        for (const r of routes) adapters.set(r, adapter)
        return Object.assign(() => { for (const r of routes) adapters.delete(r) }, {
          replace(next) {
            adapters.clear()
            for (const r of next) adapters.set(r, adapter)
          },
        })
      },
    },
  })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: 'ENV_PROBE', value: 'scoped-test-value', scope: ['b1', 'b2', 'b3'], purpose: 'API' })

  const added = await rt.localAgentsEndpoint('local-agent-add', {
    name: 'Slow Exit ACP',
    command: process.execPath,
    args: [FIXTURES.acp, '--record', recordPath],
    supportsSecretEnv: true,
  })
  const route = added.route
  rt.state.bots.b1.model = `${route}/default`
  rt.state.bots.b2.model = `${route}/default`
  rt.state.bots.b3.model = `${route}/default`
  const adapter = adapters.get(route)
  assert.ok(adapter, 'runtime registered custom route adapter')

  // Warm two independent secret-bearing sessions on the same custom route.
  const p1 = JSON.parse((await collect(adapter.stream(options('s1', [user('m1', 'show-shell-env')], { provider: route })))).text)
  const p2 = JSON.parse((await collect(adapter.stream(options('s2', [user('m1', 'show-shell-env')], { provider: route })))).text)
  assert.equal(p1.granted, true)
  assert.equal(p2.granted, true)
  assert.notEqual(p1.pid, p2.pid)

  const live1 = adapter.live.get('s1')
  const live2 = adapter.live.get('s2')
  const child1 = live1.engine.workerOf(live1.engineSession).child
  const child2 = live2.engine.workerOf(live2.engineSession).child

  // Hold s2's next stream inside ensureMcp() AFTER it has already acquired live2.
  let releaseS2Pause
  let s2Paused
  const s2AtPause = new Promise((resolve) => { s2Paused = resolve })
  const origEnsureMcp = adapter.ensureMcp.bind(adapter)
  let pauseS2Once = true
  adapter.ensureMcp = async (live, tools, cwd, signal) => {
    if (pauseS2Once && live.sessionId === 's2') {
      pauseS2Once = false
      s2Paused()
      await new Promise((resolve) => { releaseS2Pause = resolve })
    }
    return origEnsureMcp(live, tools, cwd, signal)
  }

  // Start s2's stream so it acquires live2 and pauses inside ensureMcp().
  const s2Race = collect(adapter.stream(options('s2', [user('m1', 'show-shell-env'), user('m2', 'show-shell-env')], { provider: route }))).catch(error => ({ error }))
  await s2AtPause
  assert.equal(live2.activeStreams, 1, 's2 already holds live2 before closeRoute begins')

  // Delay s1's worker teardown so closeRoute() stays in-flight on s1's slow exit.
  let releaseSlowS1
  let s1CloseStarted
  const s1Closing = new Promise((resolve) => { s1CloseStarted = resolve })
  const origForget = live1.engine.forget.bind(live1.engine)
  let delayS1Once = true
  live1.engine.forget = (sessionId, opts) => {
    const inner = origForget(sessionId, opts)
    if (delayS1Once && sessionId === 's1') {
      delayS1Once = false
      s1CloseStarted()
      return new Promise((resolve) => {
        releaseSlowS1 = async () => {
          await Promise.resolve(inner)
          resolve()
        }
      })
    }
    return inner
  }

  const promptsBeforeUpdate = readFileSync(recordPath, 'utf8')
    .trim().split('\n').filter(Boolean).map(JSON.parse)
    .filter(entry => entry.method === 'session/prompt')
  assert.equal(promptsBeforeUpdate.length, 2)

  // Trigger local-agent-update changing args -> revokes supportsSecretEnv and calls closeRoute().
  const updatePromise = rt.localAgentsEndpoint('local-agent-update', {
    id: added.id,
    args: [FIXTURES.acp, '--record', recordPath, '--no-compact'],
  })
  await s1Closing

  // While s1 is STILL slowly closing, s2 must ALREADY be synchronously revoked and detached.
  assert.equal(adapter.live.has('s1'), false, 's1 detached synchronously at closeRoute start')
  assert.equal(adapter.live.has('s2'), false, 's2 detached synchronously at closeRoute start')
  assert.equal(live2.dead, true, 's2 marked dead synchronously before awaiting s1 exit')
  assert.equal(live2.secretsStale, true, 's2 marked secretsStale synchronously before awaiting s1 exit')

  // Direct dispatch on stale live2 reference AND resuming s2's paused stream must both refuse to prompt pid2.
  await adapter.sendInput(live2, 'show-shell-env', AbortSignal.timeout(5_000))
  releaseS2Pause()
  const s2Outcome = await s2Race
  assert.ok(s2Outcome.error, 'paused sibling stream holding old live2 failed cleanly instead of dispatching on old worker')

  // A new session s3 started during closeRoute waits behind the route barrier and opens fail-closed.
  const s3Promise = collect(adapter.stream(options('s3', [user('m1', 'show-shell-env')], { provider: route })))
  await delay(40)
  assert.equal(adapter.live.has('s3'), false, 's3 stays blocked behind in-flight closeRoute')

  await releaseSlowS1()
  const updated = await updatePromise
  assert.equal(Object.hasOwn(updated, 'supportsSecretEnv'), false)

  await waitForChildExit(child1)
  await waitForChildExit(child2)

  const s3Out = await s3Promise
  const p3 = JSON.parse(s3Out.text)
  assert.equal(p3.granted, false, 'post-update session fails closed without secrets')
  assert.notEqual(p3.pid, p1.pid)
  assert.notEqual(p3.pid, p2.pid)

  // Verify ZERO extra session/prompt RPCs ever reached old pid1 or pid2 after update started.
  const allPrompts = readFileSync(recordPath, 'utf8')
    .trim().split('\n').filter(Boolean).map(JSON.parse)
    .filter(entry => entry.method === 'session/prompt')
  const oldPidPrompts = allPrompts.filter(entry => entry.pid === p1.pid || entry.pid === p2.pid)
  assert.equal(oldPidPrompts.length, 2, 'neither old worker received any new session/prompt after closeRoute began')
})

test('R3 P1-4: secretsChanged() during pre-wire thought_level RPC aborts before wire and reopens on fresh worker (Turn 1 and queued Turn 2)', async (t) => {
  withHostProbeEnv(t)
  const dir = mkdtempSync(join(tmpdir(), 'dsb-3755-r3-p14-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // Sub-case A: Turn 2 on a warm session stalls in session/set_config_option(thought_level) before session/prompt.
  {
    const recordPath = join(dir, 'prewire-turn1.jsonl')
    const thoughtGate = join(dir, 'thought-gate-a')
    let granted = true
    const records = {}
    const adapter = makeAdapter({
      records,
      acpArgs: ['--agy-modes', '--thought-levels', '--record', recordPath, `--wait-file-on-thought=${thoughtGate}`],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    // Establish warm secret session at default thought_level (medium) without hitting thought_level RPC.
    const m1 = user('m1', 'show-shell-env')
    const first = JSON.parse((await collect(adapter.stream(options('s1', [m1], { provider: 'local-antigravity' })))).text)
    assert.equal(first.granted, true)
    const oldLive = adapter.live.get('s1')
    const oldChild = oldLive.engine.workerOf(oldLive.engineSession).child
    const oldPid = first.pid

    // Next turn requests reasoningEffort: 'high' -> triggers thought_level RPC before session/prompt.
    const m2 = user('m2', 'show-shell-env')
    const turn2Promise = collect(adapter.stream(options('s1', [m1, m2], {
      provider: 'local-antigravity',
      reasoningEffort: 'high',
    })))

    // Wait until oldPid has received session/set_config_option(thought_level) and live.state === 'running'.
    const readRpcLog = () => (existsSync(recordPath)
      ? readFileSync(recordPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [])
    for (let i = 0; i < 200; i += 1) {
      const entries = readRpcLog()
      if (oldLive.state === 'running' && entries.some(entry => entry.pid === oldPid && entry.method === 'session/set_config_option' && entry.params?.configId === 'thought_level')) {
        break
      }
      await delay(10)
    }
    assert.equal(oldLive.state, 'running', 'startTurn marked live running before pre-wire RPC completed')
    assert.equal(oldLive.dispatched, false, 'prompt has not hit the wire yet')

    // Revoke secret while pre-wire thought_level RPC is still blocked on thoughtGate.
    const startedAt = Date.now()
    granted = false
    await adapter.secretsChanged()
    assert.ok(Date.now() - startedAt < 5_000, 'secretsChanged() aborted pre-wire RPC promptly without waiting for thoughtGate')
    await waitForChildExit(oldChild)

    // Verify oldPid NEVER received a second session/prompt!
    const oldPidPromptsBeforeRelease = readRpcLog().filter(entry => entry.pid === oldPid && entry.method === 'session/prompt')
    assert.equal(oldPidPromptsBeforeRelease.length, 1, 'old worker must NEVER receive session/prompt for the stale pre-wire turn')

    // Unblock thoughtGate so the automatically reopened fresh worker finishes Turn 2.
    writeFileSync(thoughtGate, 'go')
    const turn2Out = await turn2Promise
    assert.equal(turn2Out.finish?.kind, 'stop')
    const second = JSON.parse(turn2Out.text)
    assert.notEqual(second.pid, oldPid, 'Turn 2 reopened on a new worker process')
    assert.equal(second.granted, false, 'reopened worker does NOT see revoked secret')
    assert.equal(second.inherited, false)
    assert.equal(records.s1?.handedId, 'm2')

    const oldPidPromptsAfter = readRpcLog().filter(entry => entry.pid === oldPid && entry.method === 'session/prompt')
    assert.equal(oldPidPromptsAfter.length, 1, 'old worker still received only Turn 1 prompt')
  }

  // Sub-case B: Direct beforeDispatch checkpoint refuses wire write even if setOption already resolved when secretsStale flipped.
  {
    const recordPath = join(dir, 'prewire-checkpoint.jsonl')
    let granted = true
    const records = {}
    const adapter = makeAdapter({
      records,
      acpArgs: ['--agy-modes', '--thought-levels', '--record', recordPath],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const m1 = user('m1', 'show-shell-env')
    const first = JSON.parse((await collect(adapter.stream(options('s1', [m1], { provider: 'local-antigravity' })))).text)
    assert.equal(first.granted, true)
    const oldLive = adapter.live.get('s1')
    const oldWorker = oldLive.engine.workerOf(oldLive.engineSession)
    const oldPid = first.pid

    // Flip secretsStale right as thought_level setOption resolves, right before session/prompt is written.
    const origSetOption = oldWorker.setOption.bind(oldWorker)
    let flipped = false
    oldWorker.setOption = async (session, configId, value, opts) => {
      const res = await origSetOption(session, configId, value, opts)
      if (!flipped && configId === 'thought_level') {
        flipped = true
        granted = false
        oldLive.secretsStale = true
      }
      return res
    }

    const m2 = user('m2', 'show-shell-env')
    const out = await collect(adapter.stream(options('s1', [m1, m2], {
      provider: 'local-antigravity',
      reasoningEffort: 'high',
    })))
    assert.equal(out.finish?.kind, 'stop')
    const second = JSON.parse(out.text)
    assert.notEqual(second.pid, oldPid, 'beforeDispatch checkpoint prevented prompt on stale worker and reopened fresh worker')
    assert.equal(second.granted, false)

    const entries = readFileSync(recordPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    const oldPidPrompts = entries.filter(entry => entry.pid === oldPid && entry.method === 'session/prompt')
    assert.equal(oldPidPrompts.length, 1, 'old worker never received Turn 2 prompt after secretsStale flipped')
  }

  // Sub-case C: Queued Turn 2 inside drain() (after Turn 1 already yielded) hits pre-wire thought_level RPC when secretsChanged() fires.
  {
    const recordPath = join(dir, 'prewire-queued-turn2.jsonl')
    const permGate = join(dir, 'perm-gate-c')
    const thoughtGate = join(dir, 'thought-gate-c')
    let granted = true
    const records = {}
    const adapter = makeAdapter({
      records,
      acpArgs: ['--agy-modes', '--thought-levels', '--record', recordPath, `--wait-file-after-permission=${permGate}`, `--wait-file-on-thought=${thoughtGate}`],
      secretEnvForSession: sessionId => (granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}),
    })
    t.after(() => adapter.dispose())

    const m1 = user('m1', 'ask-permission')
    const ask = await collect(adapter.stream(options('s1', [m1], { provider: 'local-antigravity' })))
    const perm = ask.calls.find(entry => entry.name === 'approve_agent_action')
    assert.ok(perm)
    const oldLive = adapter.live.get('s1')
    const oldChild = oldLive.engine.workerOf(oldLive.engineSession).child
    const oldPid = oldChild.pid

    // Approve Turn 1 and queue Turn 2 with reasoningEffort: 'high'. Turn 1 completes BEFORE secrets change.
    const m2 = toolResult('m2', perm.id, JSON.stringify({ decision: 'allow' }), false)
    const m3 = user('m3', 'show-shell-env')
    const combinedPromise = collect(adapter.stream(options('s1', [m1, m2, m3], {
      provider: 'local-antigravity',
      reasoningEffort: 'high',
    })))
    for (let i = 0; (oldLive.state !== 'running' || oldLive.queue.length !== 1) && i < 200; i += 1) await delay(10)

    // Release Turn 1 so drain() finishes Turn 1 and begins Turn 2's pre-wire thought_level RPC.
    writeFileSync(permGate, 'go')
    const readRpcLog = () => (existsSync(recordPath)
      ? readFileSync(recordPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [])
    for (let i = 0; i < 200; i += 1) {
      if (readRpcLog().some(entry => entry.pid === oldPid && entry.method === 'session/set_config_option' && entry.params?.configId === 'thought_level')) {
        break
      }
      await delay(10)
    }
    assert.equal(oldLive.queue.length, 0, 'drain dequeued Turn 2 and started its pre-wire RPC')

    // Revoke secret while queued Turn 2 is blocked in pre-wire thought_level RPC.
    granted = false
    await adapter.secretsChanged()
    await waitForChildExit(oldChild)

    const oldPidPrompts = readRpcLog().filter(entry => entry.pid === oldPid && entry.method === 'session/prompt')
    assert.equal(oldPidPrompts.length, 1, 'old worker never received queued Turn 2 prompt')

    // Release thoughtGate so drain() reopens Turn 2 on a fresh worker with revoked secrets.
    writeFileSync(thoughtGate, 'go')
    const combined = await combinedPromise
    assert.equal(combined.finish?.kind, 'stop')
    const turn2Block = combined.textBlocks.find(block => block.trim().startsWith('{'))
    assert.ok(turn2Block, 'queued Turn 2 completed on fresh worker')
    const probe = JSON.parse(turn2Block)
    assert.notEqual(probe.pid, oldPid)
    assert.equal(probe.granted, false)
    assert.equal(probe.inherited, false)
    assert.equal(records.s1?.handedId, 'm3')
  }
})

test('R3 P2-1: openFor() preserves explicit defaultEffort: undefined when model changed instead of falling back to live.defaultEffort', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())

  const openCalls = []
  const fakeEngine = {
    open: async (sessionId, openArgs) => {
      openCalls.push({ sessionId, defaultEffort: openArgs.defaultEffort, hasDefaultEffort: Object.hasOwn(openArgs, 'defaultEffort'), model: openArgs.model })
      return {
        acpSessionId: 'cli-1',
        resumed: true,
        next: () => new Promise(() => {}),
      }
    },
    close: async () => {},
    closeSession: async () => {},
    forget: () => {},
  }

  // Case 1: live.record.model !== live.model -> openFor() explicitly passes defaultEffort: undefined.
  const liveChanged = adapter.createLive({
    sessionId: 's-changed',
    route: 'local-antigravity',
    spec: ENGINES['local-antigravity'],
    engine: fakeEngine,
    record: { route: 'local-antigravity', cliSessionId: 'cli-1', model: 'model-old', defaultEffort: 'medium' },
    effectivePreset: 'workspace-write',
    model: 'model-new',
  })
  liveChanged.defaultEffort = 'medium'
  await adapter.openFor(liveChanged, 's-changed')
  assert.equal(openCalls.length, 1)
  assert.equal(openCalls[0].model, 'model-new')
  assert.equal(openCalls[0].defaultEffort, undefined, 'explicit defaultEffort: undefined must NOT be overwritten by live.defaultEffort')

  // Case 2: live.record.model === live.model -> openFor() forwards live.defaultEffort.
  const liveSame = adapter.createLive({
    sessionId: 's-same',
    route: 'local-antigravity',
    spec: ENGINES['local-antigravity'],
    engine: fakeEngine,
    record: { route: 'local-antigravity', cliSessionId: 'cli-1', model: 'model-same', defaultEffort: 'high' },
    effectivePreset: 'workspace-write',
    model: 'model-same',
  })
  await adapter.openFor(liveSame, 's-same')
  assert.equal(openCalls.length, 2)
  assert.equal(openCalls[1].defaultEffort, 'high')

  // Direct unit check on buildSessionOpenOptions: omitted uses live.defaultEffort, explicit undefined stays undefined.
  const omitted = adapter.buildSessionOpenOptions(liveChanged, { cwd: '/tmp', extraDirs: [], model: 'model-new' })({})
  assert.equal(omitted.defaultEffort, 'medium')
  const explicit = adapter.buildSessionOpenOptions(liveChanged, { cwd: '/tmp', extraDirs: [], model: 'model-new', defaultEffort: undefined })({})
  assert.equal(explicit.defaultEffort, undefined)
})

test('R3 P2-2: ACP cold-start engine.open() failure closes and clears newly created LoopbackMcp without closing reusable live.mcp', async (t) => {
  // Sub-case A: cold start failure closes newly created LoopbackMcp and subsequent retry creates a healthy new one.
  for (const provider of ['local-antigravity', 'local-acp-fake']) {
    const adapter = makeAdapter()
    t.after(() => adapter.dispose())

    const engine = adapter.engine(provider)
    const origOpen = engine.open.bind(engine)
    let failOnce = true
    let capturedMcp
    engine.open = (sid, openArgs) => {
      if (failOnce) {
        failOnce = false
        capturedMcp = openArgs.mcp
        return Promise.reject(new Error('cold start failed'))
      }
      return origOpen(sid, openArgs)
    }

    await assert.rejects(
      collect(adapter.stream(options('s1', [user('m1', 'call-tool')], { provider }))),
      /cold start failed/,
    )
    assert.ok(capturedMcp, `${provider}: cold start created a LoopbackMcp`)
    assert.equal(capturedMcp.closed, true, `${provider}: failed cold start closed newly created LoopbackMcp`)
    assert.equal(capturedMcp.server.listening, false, `${provider}: failed cold start stopped listening on LoopbackMcp`)
    assert.equal(adapter.live.get('s1')?.mcp, undefined, `${provider}: live.mcp cleared after closing fresh failed MCP`)

    // Retry on the same session must spin up a fresh listening LoopbackMcp and complete cleanly.
    const retryOut = await collect(adapter.stream(options('s1', [user('m1', 'call-tool')], { provider })))
    assert.equal(retryOut.finish?.kind, 'tool-calls', `${provider}: retry opened fresh LoopbackMcp and bridged call-tool`)
    const liveAfter = adapter.live.get('s1')
    assert.ok(liveAfter.mcp && liveAfter.mcp !== capturedMcp)
    assert.equal(liveAfter.mcp.server.listening, true)
  }

  // Sub-case B: failure when live.mcp already existed beforehand MUST NOT close the reusable existing LoopbackMcp.
  {
    const adapter = makeAdapter()
    t.after(() => adapter.dispose())

    const warm = await collect(adapter.stream(options('s1', [user('m1', 'hello')], { provider: 'local-acp-fake' })))
    assert.equal(warm.finish?.kind, 'stop')
    const live = adapter.live.get('s1')
    const existingMcp = live.mcp
    assert.ok(existingMcp && existingMcp.server.listening === true)

    // Simulate dead engineSession while live.mcp remains reusable on live.
    live.engineSession.dead = true
    const engine = live.engine
    const origOpen = engine.open.bind(engine)
    engine.open = () => Promise.reject(new Error('reopen failed'))

    await assert.rejects(
      collect(adapter.stream(options('s1', [user('m1', 'hello'), user('m2', 'hello again')], { provider: 'local-acp-fake' }))),
      /reopen failed/,
    )
    assert.equal(existingMcp.closed, false, 'pre-existing reusable live.mcp must NOT be closed on reopen failure')
    assert.equal(existingMcp.server.listening, true)
    assert.equal(adapter.live.get('s1')?.mcp, existingMcp)
    engine.open = origOpen
  }

  // Sub-case C: shared-peer ACP where engine.open() already attached fresh MCP via onAttach() before failing MUST NOT close it prematurely.
  {
    const adapter = makeAdapter()
    t.after(() => adapter.dispose())

    const engine = adapter.engine('local-acp-fake')
    let attachedMcp
    engine.open = (sid, openArgs) => {
      attachedMcp = openArgs.mcp
      openArgs.onAttach?.({
        dshSessionId: String(sid),
        peer: { closeError: undefined },
        worker: engine,
        cliSessionId: 'cli-attached',
        mcp: openArgs.mcp,
        generation: 1,
      })
      return Promise.reject(Object.assign(new Error('model rejected after attach'), { code: 'LOCAL_AGENT_MODEL' }))
    }

    await assert.rejects(
      collect(adapter.stream(options('s1', [user('m1', 'hello')], { provider: 'local-acp-fake' }))),
      /model rejected after attach/,
    )
    assert.ok(attachedMcp)
    assert.equal(attachedMcp.closed, false, 'MCP already attached to shared peer via onAttach must not be closed prematurely')
    assert.equal(attachedMcp.server.listening, true)
    assert.equal(adapter.live.get('s1')?.mcp, attachedMcp)
  }
})

test('R4 Auto-Review P1: re-entrant secretsChanged() synchronously revokes session B while session A teardown is still awaiting exit', async (t) => {
  withHostProbeEnv(t)
  const gateDir = mkdtempSync(join(tmpdir(), 'dsb-3755-r4-p1-'))
  t.after(() => rmSync(gateDir, { recursive: true, force: true }))
  const recordPath = join(gateDir, 'acp.jsonl')

  let grantA = true
  let grantB = true
  const records = {}
  const adapter = makeAdapter({
    records,
    acpArgs: ['--record', recordPath, '--agy-modes'],
    secretEnvForSession: (sessionId) => {
      if (sessionId === 'sA' && grantA) return { DSH_SECRET_ENV_PROBE: 'scoped-test-value' }
      if (sessionId === 'sB' && grantB) return { DSH_SECRET_ENV_PROBE: 'scoped-test-value' }
      return {}
    },
  })
  t.after(() => adapter.dispose())

  // Warm two independent secret sessions sA (idle) and sB (idle).
  const pA = JSON.parse((await collect(adapter.stream(options('sA', [user('a1', 'show-shell-env')], { provider: 'local-antigravity' })))).text)
  const pB = JSON.parse((await collect(adapter.stream(options('sB', [user('b1', 'show-shell-env')], { provider: 'local-antigravity' })))).text)
  assert.equal(pA.granted, true)
  assert.equal(pB.granted, true)

  const liveA = adapter.live.get('sA')
  const liveB = adapter.live.get('sB')

  // Block sA's closeLive so the first secretsChanged() stays inside syncingSecrets=true.
  let releaseCloseA
  let closeAEntered
  const closeAStarted = new Promise((resolve) => { closeAEntered = resolve })
  const origForgetA = liveA.engine.forget.bind(liveA.engine)
  let blockAOnce = true
  liveA.engine.forget = (sessionId, opts) => {
    const inner = origForgetA(sessionId, opts)
    if (blockAOnce && sessionId === 'sA') {
      blockAOnce = false
      closeAEntered()
      return new Promise((resolve) => {
        releaseCloseA = async () => {
          await Promise.resolve(inner)
          resolve()
        }
      })
    }
    return inner
  }

  // Trigger first secretsChanged() for sA only; it blocks awaiting sA's exit.
  grantA = false
  const firstSync = adapter.secretsChanged()
  await closeAStarted
  assert.equal(adapter.syncingSecrets, true, 'first secretsChanged() is in flight awaiting sA teardown')

  // Start sB's Turn 2 and pause it in pre-wire RPC (before beforeDispatch(true) / session/prompt).
  let releaseBPreWire
  let bPreWireEntered
  const bAtPreWire = new Promise((resolve) => { bPreWireEntered = resolve })
  const origPromptB = liveB.engine.prompt.bind(liveB.engine)
  let wirePromptsOnOldB = 0
  liveB.engine.prompt = async (session, blocks, promptOpts) => {
    if (session === liveB.engineSession) {
      bPreWireEntered()
      await new Promise((resolve) => { releaseBPreWire = resolve })
      promptOpts.beforeDispatch?.(true)
      wirePromptsOnOldB += 1
      return origPromptB(session, blocks, promptOpts)
    }
    return origPromptB(session, blocks, promptOpts)
  }

  const bTurn2Promise = collect(adapter.stream(options('sB', [user('b1', 'show-shell-env'), user('b2', 'show-shell-env')], { provider: 'local-antigravity' })))
  await bAtPreWire

  // While sA is STILL closing, revoke sB's secret and call secretsChanged() re-entrantly (without awaiting).
  grantB = false
  const secondSync = adapter.secretsChanged()
  assert.equal(liveB.secretsStale, true, 're-entrant secretsChanged() synchronously marks sB secretsStale before sA finishes closing')

  // Release sB's pre-wire RPC BEFORE sA finishes closing -> must NOT send session/prompt to old sB worker!
  releaseBPreWire()
  await delay(30)
  assert.equal(wirePromptsOnOldB, 0, 'old sB worker never received session/prompt after re-entrant revocation')

  // Finish sA's close and verify sB transparently retried on a fresh worker without the revoked secret.
  releaseCloseA()
  await Promise.all([firstSync, secondSync])
  const bTurn2 = await bTurn2Promise
  assert.equal(bTurn2.finish?.kind, 'stop')
  const parsedB2 = JSON.parse(bTurn2.text)
  assert.notEqual(parsedB2.pid, pB.pid, 'sB Turn 2 ran on a replacement process')
  assert.equal(parsedB2.granted, false, 'sB Turn 2 ran without the revoked secret')
  assert.equal(wirePromptsOnOldB, 0, 'old sB worker never dispatched Turn 2')
})

test('R4 Devin P1: local-agent-update preserves open approval call IDs so settling the card continues on the replacement process', async (t) => {
  withHostProbeEnv(t)
  const recDir = mkdtempSync(join(tmpdir(), 'dsb-3755-r4-devin-'))
  t.after(() => rmSync(recDir, { recursive: true, force: true }))
  const recordPath = join(recDir, 'acp.jsonl')
  const home = mkdtempSync(join(tmpdir(), 'dsb-3755-r4-devin-home-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', lab: 'deepseek', instructions: '', createdAt: 1 },
      b1: { id: 'b1', sessionId: 's1', name: 'Worker 1', role: 'Dev', lab: 'deepseek', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const adapters = new Map()
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: {
      listProviders: () => [...adapters.keys()].map(id => ({ id })),
      listModels: async () => [],
      resolveModelInfo: async () => ({}),
      registerAdapter: (routes, adapter) => {
        for (const r of routes) adapters.set(r, adapter)
        return Object.assign(() => { for (const r of routes) adapters.delete(r) }, {
          replace(next) {
            adapters.clear()
            for (const r of next) adapters.set(r, adapter)
          },
        })
      },
    },
  })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: 'ENV_PROBE', value: 'scoped-test-value', scope: ['b1'], purpose: 'API' })

  const added = await rt.localAgentsEndpoint('local-agent-add', {
    name: 'Editable ACP',
    command: process.execPath,
    args: [FIXTURES.acp, '--record', recordPath],
    supportsSecretEnv: true,
  })
  const route = added.route
  rt.state.bots.b1.model = `${route}/default`
  const adapter = adapters.get(route)
  assert.ok(adapter)

  // Step 1: Turn 1 requests approval and leaves an open approval card (suspended live).
  const firstMsg = user('m1', 'ask-permission')
  const ask = await collect(adapter.stream(options('s1', [firstMsg], { provider: route })))
  const call = ask.calls.find(entry => entry.name === 'approve_agent_action')
  assert.ok(call, 'custom ACP emitted approval card')
  const oldLive = adapter.live.get('s1')
  assert.equal(oldLive.state, 'suspended')
  const oldChild = oldLive.engine.workerOf(oldLive.engineSession).child
  const oldPid = oldChild.pid

  // Step 2: While the approval card is open, edit launch args via local-agent-update.
  await rt.localAgentsEndpoint('local-agent-update', {
    id: added.id,
    args: [FIXTURES.acp, '--record', recordPath, '--no-compact'],
  })
  assert.equal(adapter.live.has('s1'), false, 'old live closed on local-agent-update')
  assert.ok(oldChild.exitCode !== null || oldChild.signalCode !== null, 'old process exited on local-agent-update')
  assert.equal(adapter.carriedSessionState.get('s1')?.orphanedPending?.has(call.id), true, 'pending approval call ID preserved as orphanedPending')

  // Step 3: User clicks Allow -> tool-only continuation MUST dispatch to the NEW replacement process.
  const approvalMsg = toolResult('t1', call.id, JSON.stringify({ decision: 'allow' }), false)
  const promptsBefore = readFileSync(recordPath, 'utf8')
    .trim().split('\n').filter(Boolean).map(JSON.parse)
    .filter(entry => entry.method === 'session/prompt').length

  const settled = await collect(adapter.stream(options('s1', [firstMsg, approvalMsg], { provider: route })))
  assert.equal(settled.finish?.kind, 'stop', 'approval continuation completed cleanly')
  assert.ok(settled.text.trim().length > 0, 'replacement process returned continuation output instead of silently dropping the tool result')

  const promptsAfter = readFileSync(recordPath, 'utf8')
    .trim().split('\n').filter(Boolean).map(JSON.parse)
    .filter(entry => entry.method === 'session/prompt')
  assert.ok(promptsAfter.length > promptsBefore, 'replacement process actually received a continuation prompt')

  // Confirm replacement process has a new PID and respects revoked supportsSecretEnv.
  const check = await collect(adapter.stream(options('s1', [firstMsg, approvalMsg, user('m2', 'show-shell-env')], { provider: route })))
  const parsed = JSON.parse(check.text)
  assert.notEqual(parsed.pid, oldPid, 'continuation ran on replacement process, never the old one')
  assert.equal(parsed.granted, false, 'replacement process dropped secret env after args change')
})

test('R4 Auto-Review P2-1 & P2-2: openLiveSession coalesces concurrent cold opens on the same live and toLlmError preserves secretsStaleRetry', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())

  let openCount = 0
  let pumpStarts = 0
  let releaseOpen
  let openEntered
  const openGate = new Promise((resolve) => { openEntered = resolve })
  const fakeEngine = {
    open: async () => {
      openCount += 1
      openEntered()
      await new Promise((resolve) => { releaseOpen = resolve })
      return {
        threadId: 'thread-single',
        resumed: false,
        next: () => new Promise(() => {}),
      }
    },
    close: async () => {},
    closeSession: async () => {},
    forget: () => {},
  }
  const origStartPump = adapter.startEventPump.bind(adapter)
  adapter.startEventPump = (live) => {
    pumpStarts += 1
    return origStartPump(live)
  }

  const live = adapter.createLive({
    sessionId: 's-concurrent',
    route: 'local-codex-cli',
    spec: ENGINES['local-codex-cli'],
    engine: fakeEngine,
    record: undefined,
    effectivePreset: 'workspace-write',
    model: 'default',
  })

  const p1 = adapter.openLiveSession(live, 's-concurrent', { model: 'default' })
  await openGate
  const p2 = adapter.openLiveSession(live, 's-concurrent', { model: 'default' })
  releaseOpen()
  await Promise.all([p1, p2])

  assert.equal(openCount, 1, 'concurrent openLiveSession calls invoke engine.open() exactly once')
  assert.equal(pumpStarts, 1, 'concurrent openLiveSession calls start exactly one event pump')
  assert.equal(live.openingSession, undefined, 'openingSession cleared after completion')

  // P2-2: plain Error carrying secretsStaleRetry retains the flag through drain's error conversion.
  const stalePlain = Object.assign(new Error('secret access changed before prompt dispatch'), { secretsStaleRetry: true })
  const liveErr = adapter.createLive({
    sessionId: 's-err',
    route: 'local-antigravity',
    spec: ENGINES['local-antigravity'],
    engine: fakeEngine,
    record: undefined,
    effectivePreset: 'workspace-write',
    model: 'default',
  })
  liveErr.push({ type: 'error', error: stalePlain })
  await assert.rejects(
    adapter.collect(liveErr, () => adapter.take(liveErr)),
    err => err?.secretsStaleRetry === true,
    'toLlmError preserves secretsStaleRetry without manual caller copying',
  )
})

test('R4 Devin P0: synchronous re-entrant secretsChanged() inside secretEnvForSession() never overflows the stack', async (t) => {
  withHostProbeEnv(t)
  let granted = true
  let triggerReentrant = false
  let reentrantCalls = 0
  let adapter
  adapter = makeAdapter({
    acpArgs: ['--agy-modes'],
    secretEnvForSession: (sessionId) => {
      if (triggerReentrant) {
        reentrantCalls += 1
        // Simulate secrets.js resolveEnv() synchronously reloading and notifying adapter.secretsChanged().
        if (reentrantCalls <= 3) void adapter.secretsChanged()
      }
      return granted && sessionId === 's1' ? { DSH_SECRET_ENV_PROBE: 'scoped-test-value' } : {}
    },
  })
  t.after(() => adapter.dispose())

  const warm = JSON.parse((await collect(adapter.stream(options('s1', [user('m1', 'show-shell-env')], { provider: 'local-antigravity' })))).text)
  assert.equal(warm.granted, true)
  assert.equal(adapter.live.has('s1'), true)

  granted = false
  triggerReentrant = true
  await adapter.secretsChanged()
  assert.ok(reentrantCalls >= 1, 're-entrant notification fired during secretEnvForSession()')
  assert.equal(adapter.live.has('s1'), false, 'stale live closed cleanly without stack overflow')
})

test('R5 P2: concurrent openLiveSession waiter refreshes authorized memory when CLI resume drops', async (t) => {
  const previousMem = '# Your memory\nStale deleted memory'
  const freshMem = '# Your memory\nFresh authorized memory'
  const adapter = makeAdapter()
  adapter.deps.freshMemoryView = () => ({ previous: previousMem, own: freshMem })
  t.after(() => adapter.dispose())

  let releaseOpen
  let openEntered
  const openGate = new Promise((resolve) => { openEntered = resolve })
  const fakeEngine = {
    open: async () => {
      openEntered()
      await new Promise((resolve) => { releaseOpen = resolve })
      return {
        threadId: 'thread-replacement',
        resumed: false,
        next: () => new Promise(() => {}),
      }
    },
    close: async () => {},
    closeSession: async () => {},
    forget: () => {},
  }

  const live = adapter.createLive({
    sessionId: 's-concurrent-resume-drop',
    route: 'local-codex-cli',
    spec: ENGINES['local-codex-cli'],
    engine: fakeEngine,
    record: { route: 'local-codex-cli', cliSessionId: 'thread-prior' },
    effectivePreset: 'workspace-write',
    model: 'default',
  })
  const sysMsg = {
    role: 'system',
    content: [{ type: 'text', text: `System intro\n\n${previousMem}\n` }],
  }
  const openOpts = { model: 'default', messages: [sysMsg] }

  const p1 = adapter.openLiveSession(live, 's-concurrent-resume-drop', openOpts)
  await openGate
  const p2 = adapter.openLiveSession(live, 's-concurrent-resume-drop', openOpts)
  // Let p2 finish openCwdFor/ensureMcp and attach to live.openingSession before p1 resolves.
  await delay(20)
  releaseOpen()
  const [r1, r2] = await Promise.all([p1, p2])

  assert.equal(r1.resumeDropped, true)
  assert.equal(r2.resumeDropped, true)
  assert.deepEqual(r2.freshMemory, r1.freshMemory, 'waiter receives refreshed authorized memory view')
  assert.equal(r2.system, r1.system, 'waiter system prompt matches refreshed authorized view')
  assert.equal(r2.instructions, r1.instructions)
  assert.equal(r2.promptHash, r1.promptHash)
  assert.match(r2.system, /Fresh authorized memory/)
  assert.doesNotMatch(r2.system, /Stale deleted memory/)

  // Even when a concurrent waiter enters the loop after engineSession is assigned but while
  // openingSession is still active, it must await openingSession and receive resumeDropped + refreshed memory.
  live.engineSession = { threadId: 'thread-replacement', resumed: false, next: () => new Promise(() => {}) }
  const barrier = Promise.withResolvers()
  live.openingSession = { promise: barrier.promise, callerAborted: false, resumeDropped: false }
  const p3 = adapter.openLiveSession(live, 's-concurrent-resume-drop', openOpts)
  await delay(20)
  live.openingSession.resumeDropped = true
  live.openingSession = undefined
  barrier.resolve()
  const r3 = await p3
  assert.equal(r3.resumeDropped, true, 'waiter after early engineSession publish still awaits openingSession barrier')
  assert.match(r3.system, /Fresh authorized memory/)
  assert.doesNotMatch(r3.system, /Stale deleted memory/)
})

test('R6 P2: sendInput checks hasStaleSecrets live before steering and preserves queue on rejected stale retry', async (t) => {
  let granted = true
  const adapter = makeAdapter({
    secretEnvForSession: sessionId => (granted && sessionId === 's-steer-stale' ? { DSH_SECRET_ENV_PROBE: 'v1' } : {}),
  })
  t.after(() => adapter.dispose())
  assert.equal(adapter.revokingSecretsSync, false, 'revokingSecretsSync is initialized in constructor')

  let steered = 0
  const live = adapter.createLive({
    sessionId: 's-steer-stale',
    route: 'local-claude-code',
    spec: ENGINES['local-claude-code'],
    engine: {
      canSteer: () => true,
      steer: () => { steered += 1 },
      close: async () => {},
      closeSession: async () => {},
      forget: () => {},
    },
    secrets: { DSH_SECRET_ENV_PROBE: 'v1' },
    record: undefined,
    effectivePreset: 'workspace-write',
    model: 'default',
  })
  live.state = 'running'
  live.engineSession = {}
  // Revoke secret in store WITHOUT calling secretsChanged() yet.
  granted = false
  await adapter.sendInput(live, 'new input after revoke', undefined, undefined, undefined, undefined)
  assert.equal(steered, 0, 'sendInput must not steer a process whose secrets are already stale')
  assert.equal(live.secretsStale, true)
  assert.equal(live.queue.length, 1)

  // Removed custom route is immediately treated as stale by hasStaleSecrets and blocked by compact().
  let custom = [{ id: 'rem', name: 'Rem', command: 'echo', args: [], supportsSecretEnv: true }]
  const remAdapter = makeAdapter({
    secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: 'v1' }),
  })
  remAdapter.deps.customAgents = () => custom
  t.after(() => remAdapter.dispose())
  const remRoute = 'local-acp-rem'
  const remLive = remAdapter.createLive({
    sessionId: 's-rem',
    route: remRoute,
    spec: remAdapter.specOf(remRoute),
    engine: { compact: () => true, close: async () => {}, closeSession: async () => {}, forget: () => {} },
    secrets: { DSH_SECRET_ENV_PROBE: 'v1' },
    record: undefined,
    effectivePreset: 'workspace-write',
    model: 'default',
  })
  assert.equal(remAdapter.hasStaleSecrets(remLive), false)
  custom = []
  assert.equal(remAdapter.hasStaleSecrets(remLive), true, 'removed custom route is treated as stale')
})

test('PR4188 P1-1: cold shared-ACP sessions with DS Bot secrets succeed for note() and compact() in isolated workers', async (t) => {
  withHostProbeEnv(t)
  const records = {}
  const prepared = []
  const envBySession = {
    keeper: {},
    's-retained': {},
    's-cold-only': { DSH_SECRET_ENV_PROBE: 'scoped-test-value' },
  }
  const adapter = makeAdapter({
    records,
    prepareSecretEnvForSession: async (sessionId) => { prepared.push(sessionId) },
    secretEnvForSession: sessionId => ({ ...envBySession[sessionId] }),
  })
  t.after(() => adapter.dispose())

  const probe = async (sessionId, messageId) => {
    const out = await collect(adapter.stream(options(sessionId, [user(messageId, 'show-shell-env')], { provider: 'local-acp-fake' })))
    return JSON.parse(out.text)
  }

  // Warm keeper + s-retained on the shared ACP peer, then idle-close s-retained.
  const keeper = await probe('keeper', 'm1')
  const before = await probe('s-retained', 'm1')
  assert.equal(before.pid, keeper.pid)
  assert.equal(before.granted, false)
  const sharedEngine = adapter.live.get('s-retained').engine
  await adapter.closeLive(adapter.live.get('s-retained'), { idle: true })
  assert.equal(adapter.live.has('s-retained'), false)
  assert.equal(sharedEngine.retainedMcps.has('s-retained'), true)
  const oldRetainedMcp = sharedEngine.retainedMcps.get('s-retained').mcp

  // Grant secret while s-retained is cold -> note() and compact() must prepare secrets,
  // evict retained MCP, run in an isolated secret worker, and clean up afterwards.
  envBySession['s-retained'] = { DSH_SECRET_ENV_PROBE: 'scoped-test-value' }
  prepared.length = 0
  const noteJson = JSON.parse(await adapter.note('s-retained', 'show-shell-env', AbortSignal.timeout(30_000)))
  assert.equal(noteJson.granted, true, 'cold shared-ACP note() receives granted secret')
  assert.equal(noteJson.inherited, false)
  assert.notEqual(noteJson.pid, keeper.pid, 'note() ran in an isolated worker, never the shared peer')
  assert.ok(prepared.includes('s-retained'), 'prepareSecretEnvForSession ran for cold shared-ACP note()')
  assert.equal(sharedEngine.retainedMcps.has('s-retained'), false, 'stale retained MCP entry was evicted')
  assert.equal(oldRetainedMcp.closed, true, 'stale retained MCP server was closed')
  assert.equal(adapter.live.has('s-retained'), false, 'isolated maintenance live was cleaned up after note()')

  prepared.length = 0
  const compacted = await adapter.compact('s-retained', AbortSignal.timeout(30_000))
  assert.equal(compacted, 'done', 'cold shared-ACP compact() succeeds instead of returning unsupported')
  assert.ok(prepared.includes('s-retained'), 'prepareSecretEnvForSession ran for cold shared-ACP compact()')
  assert.equal(adapter.live.has('s-retained'), false, 'isolated maintenance live was cleaned up after compact()')

  // Cold session with persisted cliSessionId and zero retained MCP entry on shared peer.
  records['s-cold-only'] = {
    route: 'local-acp-fake',
    cliSessionId: records['s-retained'].cliSessionId,
    cwd: records['s-retained'].cwd,
    model: 'default',
  }
  const coldNote = JSON.parse(await adapter.note('s-cold-only', 'show-shell-env', AbortSignal.timeout(30_000)))
  assert.equal(coldNote.granted, true)
  assert.equal(coldNote.inherited, false)
  assert.notEqual(coldNote.pid, keeper.pid)
  assert.equal(await adapter.compact('s-cold-only', AbortSignal.timeout(30_000)), 'done')
  assert.equal(adapter.live.has('s-cold-only'), false)

  // Shared-peer sibling remained undisturbed throughout.
  const keeperAfter = await probe('keeper', 'm2')
  assert.equal(keeperAfter.pid, keeper.pid)
  assert.equal(keeperAfter.granted, false)
})

test('PR4188 P1-2: reopenStaleLive() preserves all remaining queued prompts and skips duplicate context stashing on back-to-back secret changes', async (t) => {
  for (const kind of ['claude', 'codex']) {
    const route = kind === 'claude' ? 'local-claude-code' : 'local-codex-cli'
    let version = 'v1'
    let attempt = 0
    const dispatched = []
    let releaseFirstPrompt
    const firstPromptPaused = Promise.withResolvers()
    const savedRecords = {}
    const adapter = new LocalAgentAdapter({
      rt: { warn: () => {} },
      customAgents: () => [],
      findExecutable: p => p,
      secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: version }),
      spawnEngine: () => ({
        open: async (_sid, args) => {
          const openVersion = kind === 'codex' ? version : (args.env?.DSH_SECRET_ENV_PROBE ?? 'none')
          return {
            cliSessionId: `cli-${kind}-${++attempt}`,
            threadId: `cli-${kind}-${attempt}`,
            resumed: true,
            openVersion,
            next: () => new Promise(() => {}),
          }
        },
        prompt: async (session, blocks, opts) => {
          const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
          if (session.openVersion === 'v2') {
            firstPromptPaused.resolve()
            await new Promise((resolve) => { releaseFirstPrompt = resolve })
            opts.signal?.throwIfAborted()
          }
          opts.beforeDispatch?.(true)
          opts.onDispatch?.()
          dispatched.push({ version: session.openVersion, text })
          queueMicrotask(() => {
            const live = adapter.live.get('s-reopen')
            if (live?.engineSession === session && !live.dead) {
              live.push({ type: 'text', text: `ok:${text}` })
              live.push({ type: 'done', reason: 'stop' })
            }
          })
          return `turn-${dispatched.length}`
        },
        cancel: () => {},
        closeSession: async () => {},
        forget: () => {},
        close: async () => {},
      }),
      record: sid => savedRecords[sid],
      saveRecord: (sid, rec) => { savedRecords[sid] = rec },
      presetFor: () => 'workspace-write',
      reviewFor: () => false,
      cwdFor: async () => tmpdir(),
      probeCwd: () => tmpdir(),
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const oldEngine = adapter.deps.spawnEngine(kind, route, ENGINES[route])
    const staleLive = adapter.createLive({
      sessionId: 's-reopen',
      route,
      spec: ENGINES[route],
      engine: oldEngine,
      secrets: { DSH_SECRET_ENV_PROBE: 'v1' },
      record: { route, cliSessionId: `cli-${kind}-0` },
      effectivePreset: 'workspace-write',
      model: 'default',
    })
    staleLive._registered = true
    staleLive.state = 'running'
    staleLive.secretsStale = true
    staleLive.engineSession = { cliSessionId: `cli-${kind}-0`, threadId: `cli-${kind}-0`, openVersion: 'v1', next: () => new Promise(() => {}) }
    staleLive.queue.push(
      { blocks: [{ type: 'text', text: 'item-1' }], flushedContext: [{ id: 'ctx-1', text: 'Context 1' }], delivery: { id: 'd1' } },
      { blocks: [{ type: 'text', text: 'item-2' }], flushedContext: [{ id: 'ctx-2', text: 'Context 2' }], delivery: { id: 'd2' } },
      { blocks: [{ type: 'text', text: 'item-3' }], delivery: { id: 'd3' } },
    )
    adapter.live.set('s-reopen', staleLive)
    savedRecords['s-reopen'] = { route, cliSessionId: `cli-${kind}-0` }

    // Rotate v1 -> v2 and end the stale running turn so drain() invokes reopenStaleLive().
    version = 'v2'
    staleLive.push({ type: 'done', reason: 'stop' })
    const drainPromise = collect(adapter.drain(staleLive, options('s-reopen', [], { provider: route })))
    await firstPromptPaused.promise

    const v2Live = adapter.live.get('s-reopen')
    assert.ok(v2Live && v2Live !== staleLive, `${kind}: fresh v2 live opened`)

    // Fire a second secret change (v2 -> v3) BEFORE v2 wire dispatch completes.
    version = 'v3'
    const syncPromise = adapter.secretsChanged()
    assert.equal(v2Live.staleRecovery?.queue?.length, 2, `${kind}: staleRecovery captured both remaining queued prompts`)
    assert.equal((v2Live.pendingContext ?? []).some(e => e.id === 'ctx-1'), false, `${kind}: ctx-1 was not duplicated into pendingContext`)
    releaseFirstPrompt()
    await syncPromise
    const out = await drainPromise
    assert.equal(out.finish?.kind, 'stop', `${kind}: drain finished cleanly after back-to-back rotation`)
    assert.deepEqual(
      dispatched,
      [
        { version: 'v3', text: 'item-1' },
        { version: 'v3', text: 'item-2' },
        { version: 'v3', text: 'item-3' },
      ],
      `${kind}: all three queued prompts dispatched on v3 in exact order`,
    )
    assert.equal(adapter.carriedSessionState.get('s-reopen')?.pendingContext?.some(e => e.id === 'ctx-1') ?? false, false, `${kind}: ctx-1 not left duplicated in carriedSessionState`)
  }
})

test('PR4188 P1-2b: reopenStaleLive() skips markHanded and preserves rest when revokeStaleSecretsSync() fires before closeLive()', async (t) => {
  let version = 'v2'
  let releasePrompt
  const promptEntered = Promise.withResolvers()
  const savedRecords = {}
  const handedIds = []
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: p => p,
    secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: version }),
    spawnEngine: () => ({
      open: async () => ({ cliSessionId: 'cli-1', resumed: true, next: () => new Promise(() => {}) }),
      prompt: async (_session, _blocks, opts) => {
        promptEntered.resolve()
        await new Promise((resolve) => { releasePrompt = resolve })
        opts.signal?.throwIfAborted()
      },
      cancel: () => {},
      closeSession: async () => {},
      forget: () => {},
      close: async () => {},
    }),
    record: sid => savedRecords[sid],
    saveRecord: (sid, rec) => {
      savedRecords[sid] = rec
      if (rec.handedId !== undefined) handedIds.push(rec.handedId)
    },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const queuedItems = [
    { blocks: [{ type: 'text', text: 'item-1' }], flushedContext: [{ id: 'ctx-1', text: 'C1' }], delivery: { id: 'd1' } },
    { blocks: [{ type: 'text', text: 'item-2' }], delivery: { id: 'd2' } },
  ]
  const reopenPromise = adapter.reopenStaleLive('s-race', options('s-race', [], { provider: 'local-claude-code' }), queuedItems)
  await promptEntered.promise
  const freshLive = adapter.live.get('s-race')
  version = 'v3'
  // Trigger synchronous revoke WITHOUT closeLive yet (simulates re-entrant secretsChanged()).
  adapter.revokeStaleSecretsSync()
  releasePrompt()
  const returned = await reopenPromise
  assert.equal(returned, freshLive)
  assert.deepEqual(handedIds, [], 'must not mark first.delivery handed when pendingStaleCloseError/staleRecovery is set')
  assert.equal(freshLive.staleRecovery?.queue?.length, 1, 'rest item preserved in staleRecovery.queue')
  assert.equal(freshLive.staleRecovery?.queue?.[0]?.blocks?.[0]?.text, 'item-2')
  assert.equal((freshLive.pendingContext ?? []).some(e => e.id === 'ctx-1'), false, 'ctx-1 not duplicated before retry')
})

test('PR4188 P1-3: secretsChanged() during openLiveSession() and openFor() retries with fresh secrets instead of aborting', async (t) => {
  // Sub-case A: stream() with engine.open() resolving after closeLive AND rejecting after closeLive.
  for (const rejectOnClose of [false, true]) {
    let version = 'v1'
    let openCalls = 0
    const openedVersions = []
    let releaseFirstOpen
    const firstOpenEntered = Promise.withResolvers()
    const savedRecords = {}
    const adapter = new LocalAgentAdapter({
      rt: { warn: () => {} },
      customAgents: () => [],
      findExecutable: p => p,
      secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: version }),
      spawnEngine: () => ({
        open: async (_sid, args) => {
          const callNo = ++openCalls
          const openVersion = args.env?.DSH_SECRET_ENV_PROBE ?? 'none'
          openedVersions.push(openVersion)
          if (callNo === 1) {
            firstOpenEntered.resolve()
            await new Promise((resolve) => { releaseFirstOpen = resolve })
            if (rejectOnClose) throw new Error('session closed while opening')
          }
          return { cliSessionId: `cli-${callNo}`, resumed: true, openVersion, next: () => new Promise(() => {}) }
        },
        prompt: async (session, _blocks, opts) => {
          opts.beforeDispatch?.(true)
          opts.onDispatch?.()
          queueMicrotask(() => {
            const live = adapter.live.get('s-open-stream')
            if (live?.engineSession === session && !live.dead) {
              live.push({ type: 'text', text: `version:${session.openVersion}` })
              live.push({ type: 'done', reason: 'stop' })
            }
          })
        },
        cancel: () => {},
        closeSession: async () => {},
        forget: () => {},
        close: async () => {},
      }),
      record: sid => savedRecords[sid],
      saveRecord: (sid, rec) => { savedRecords[sid] = rec },
      presetFor: () => 'workspace-write',
      reviewFor: () => false,
      cwdFor: async () => tmpdir(),
      probeCwd: () => tmpdir(),
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const streamPromise = collect(adapter.stream(options('s-open-stream', [user('m1', 'hello')], { provider: 'local-claude-code' })))
    await firstOpenEntered.promise
    const firstLive = adapter.live.get('s-open-stream')
    version = 'v2'
    const syncPromise = adapter.secretsChanged()
    assert.equal(firstLive.closeFailure?.error?.secretsStaleRetry, true, `rejectOnClose=${rejectOnClose}: closeFailure tagged with secretsStaleRetry`)
    releaseFirstOpen()
    await syncPromise
    const out = await streamPromise
    assert.equal(out.finish?.kind, 'stop', `rejectOnClose=${rejectOnClose}: stream retried and succeeded`)
    assert.equal(out.text, 'version:v2', `rejectOnClose=${rejectOnClose}: stream ran on v2`)
    assert.deepEqual(openedVersions, ['v1', 'v2'])
  }

  // Sub-case B: reopenStaleLive() hits secretsChanged() during openCwdFor (before openingSession is set).
  {
    let version = 'v2'
    let cwdCalls = 0
    let releaseFirstCwd
    const firstCwdEntered = Promise.withResolvers()
    const dispatched = []
    const savedRecords = { 's-open-reopen': { route: 'local-claude-code', cliSessionId: 'cli-0' } }
    const adapter = new LocalAgentAdapter({
      rt: { warn: () => {} },
      customAgents: () => [],
      findExecutable: p => p,
      secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: version }),
      spawnEngine: () => ({
        open: async (_sid, args) => ({ cliSessionId: 'cli-new', resumed: true, openVersion: args.env?.DSH_SECRET_ENV_PROBE ?? 'none', next: () => new Promise(() => {}) }),
        prompt: async (session, blocks, opts) => {
          opts.beforeDispatch?.(true)
          opts.onDispatch?.()
          dispatched.push({ version: session.openVersion, text: blocks.filter(b => b.type === 'text').map(b => b.text).join('\n') })
          queueMicrotask(() => {
            const live = adapter.live.get('s-open-reopen')
            if (live?.engineSession === session && !live.dead) {
              live.push({ type: 'text', text: 'done' })
              live.push({ type: 'done', reason: 'stop' })
            }
          })
        },
        cancel: () => {},
        closeSession: async () => {},
        forget: () => {},
        close: async () => {},
      }),
      record: sid => savedRecords[sid],
      saveRecord: (sid, rec) => { savedRecords[sid] = rec },
      presetFor: () => 'workspace-write',
      reviewFor: () => false,
      cwdFor: async () => {
        if (++cwdCalls === 1) {
          firstCwdEntered.resolve()
          await new Promise((resolve) => { releaseFirstCwd = resolve })
        }
        return tmpdir()
      },
      probeCwd: () => tmpdir(),
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const staleLive = adapter.createLive({
      sessionId: 's-open-reopen',
      route: 'local-claude-code',
      spec: ENGINES['local-claude-code'],
      engine: adapter.deps.spawnEngine('claude', 'local-claude-code', ENGINES['local-claude-code']),
      secrets: { DSH_SECRET_ENV_PROBE: 'v1' },
      record: { route: 'local-claude-code', cliSessionId: 'cli-0' },
      effectivePreset: 'workspace-write',
      model: 'default',
    })
    staleLive._registered = true
    staleLive.state = 'running'
    staleLive.secretsStale = true
    staleLive.engineSession = { cliSessionId: 'cli-0', next: () => new Promise(() => {}) }
    staleLive.queue.push(
      { blocks: [{ type: 'text', text: 'q1' }], flushedContext: [{ id: 'c1', text: 'ctx' }] },
      { blocks: [{ type: 'text', text: 'q2' }] },
    )
    adapter.live.set('s-open-reopen', staleLive)

    staleLive.push({ type: 'done', reason: 'stop' })
    const drainPromise = collect(adapter.drain(staleLive, options('s-open-reopen', [], { provider: 'local-claude-code' })))
    await firstCwdEntered.promise
    const openingLive = adapter.live.get('s-open-reopen')
    assert.equal(openingLive.openingSession, undefined, 'openingSession not yet assigned during openCwdFor')
    assert.equal(openingLive.openingCount, 1, 'openingCount tracks in-flight openCwdFor')
    version = 'v3'
    const syncPromise = adapter.secretsChanged()
    assert.equal(openingLive.closeFailure?.error?.secretsStaleRetry, true)
    releaseFirstCwd()
    await syncPromise
    const out = await drainPromise
    assert.equal(out.finish?.kind, 'stop')
    assert.deepEqual(dispatched, [
      { version: 'v3', text: 'q1' },
      { version: 'v3', text: 'q2' },
    ])
  }

  // Sub-case C: maintain() note() hits secretsChanged() during openFor().
  {
    let version = 'v1'
    let cwdCalls = 0
    let releaseFirstCwd
    const firstCwdEntered = Promise.withResolvers()
    const savedRecords = { 's-open-maintain': { route: 'local-acp-fake', cliSessionId: 'cli-0' } }
    const adapter = new LocalAgentAdapter({
      rt: { warn: () => {} },
      customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [], supportsSecretEnv: true }],
      findExecutable: p => p,
      secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: version }),
      spawnEngine: () => ({
        open: async (_sid, args) => ({ acpSessionId: 'cli-0', resumed: true, openVersion: args.env?.DSH_SECRET_ENV_PROBE ?? 'none', next: () => new Promise(() => {}) }),
        prompt: async (session, _blocks, opts) => {
          opts.beforeDispatch?.(true)
          opts.onDispatch?.()
          queueMicrotask(() => {
            const live = adapter.live.get('s-open-maintain')
            if (live?.engineSession === session && !live.dead) {
              live.push({ type: 'text', text: `note:${session.openVersion}` })
              live.push({ type: 'done', reason: 'stop' })
            }
          })
        },
        cancel: () => {},
        closeSession: async () => true,
        forget: () => {},
        close: async () => {},
      }),
      record: sid => savedRecords[sid],
      saveRecord: (sid, rec) => { savedRecords[sid] = rec },
      presetFor: () => 'workspace-write',
      reviewFor: () => false,
      cwdFor: async () => {
        if (++cwdCalls === 1) {
          firstCwdEntered.resolve()
          await new Promise((resolve) => { releaseFirstCwd = resolve })
        }
        return tmpdir()
      },
      probeCwd: () => tmpdir(),
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const notePromise = adapter.note('s-open-maintain', 'check env', AbortSignal.timeout(30_000))
    await firstCwdEntered.promise
    const openingLive = adapter.live.get('s-open-maintain')
    assert.ok(openingLive, 'cold secret shared-ACP session registered via liveFor() during maintain()')
    version = 'v2'
    const syncPromise = adapter.secretsChanged()
    assert.equal(openingLive.closeFailure?.error?.secretsStaleRetry, true)
    releaseFirstCwd()
    await syncPromise
    assert.equal(await notePromise, 'note:v2')
  }
})

test('PR4188 P2-1: openLiveSession() releaseFreshMcp() does not throw TypeError when ensureMcp() returns undefined', async (t) => {
  const adapter = makeAdapter()
  t.after(() => adapter.dispose())
  adapter.ensureMcp = async () => undefined
  const realError = Object.assign(new Error('engine open boom'), { code: 'LOCAL_AGENT_EXIT' })
  const live = adapter.createLive({
    sessionId: 's-no-mcp',
    route: 'local-claude-code',
    spec: ENGINES['local-claude-code'],
    engine: {
      open: async () => { throw realError },
      closeSession: async () => {},
      forget: () => {},
      close: async () => {},
    },
    record: undefined,
    effectivePreset: 'workspace-write',
    model: 'default',
  })
  await assert.rejects(
    adapter.openLiveSession(live, 's-no-mcp', { model: 'default', messages: [] }),
    err => !(err instanceof TypeError) && err?.code === 'LOCAL_AGENT_EXIT' && /engine open boom/.test(err.message),
    'real openEngineSession error must propagate instead of TypeError reading close of undefined',
  )
})

test('PR4188 R2 P1-1: revokeStaleSecretsSync() closes idle opening sessions immediately and openEngineSession() never spawns or returns with stale secrets', async (t) => {
  // Sub-case A: Session A holds syncingSecrets while Session B is awaiting openCwdFor().
  // Re-entrant secretsChanged() on Session B must synchronously close liveB with secretsStaleRetry
  // so Session B never calls engine.open() with revoked secrets, then retry cleanly on new secrets.
  {
    let grantA = true
    let versionB = 'v1'
    let cwdCallsB = 0
    let releaseCwdB
    const cwdBEntered = Promise.withResolvers()
    let releaseCloseA
    const closeAEntered = Promise.withResolvers()
    const openedB = []
    const savedRecords = {}
    const adapter = new LocalAgentAdapter({
      rt: { warn: () => {} },
      customAgents: () => [],
      findExecutable: p => p,
      secretEnvForSession: (sid) => {
        if (sid === 'sA') return grantA ? { DSH_SECRET_ENV_PROBE: 'a1' } : {}
        return { DSH_SECRET_ENV_PROBE: versionB }
      },
      spawnEngine: () => ({
        open: async (sid, args) => {
          const ver = args.env?.DSH_SECRET_ENV_PROBE ?? 'none'
          if (sid === 'sB') openedB.push(ver)
          return { cliSessionId: `cli-${sid}-${ver}`, resumed: true, ver, next: () => new Promise(() => {}) }
        },
        prompt: async (session, _blocks, opts) => {
          opts.beforeDispatch?.(true)
          opts.onDispatch?.()
          queueMicrotask(() => {
            const sid = session.cliSessionId.startsWith('cli-sA-') ? 'sA' : 'sB'
            const live = adapter.live.get(sid)
            if (live?.engineSession === session && !live.dead) {
              live.push({ type: 'text', text: `ok:${session.ver}` })
              live.push({ type: 'done', reason: 'stop' })
            }
          })
        },
        cancel: () => {},
        closeSession: async () => {},
        forget: (sid) => {
          if (sid === 'sA') {
            closeAEntered.resolve()
            return new Promise((resolve) => { releaseCloseA = resolve })
          }
        },
        close: async () => {},
      }),
      record: sid => savedRecords[sid],
      saveRecord: (sid, rec) => { savedRecords[sid] = rec },
      presetFor: () => 'workspace-write',
      reviewFor: () => false,
      cwdFor: async (sid) => {
        if (sid === 'sB' && ++cwdCallsB === 1) {
          cwdBEntered.resolve()
          await new Promise((resolve) => { releaseCwdB = resolve })
        }
        return tmpdir()
      },
      probeCwd: () => tmpdir(),
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    // Warm sA so secretsChanged() enters syncingSecrets and blocks on sA's forget().
    await collect(adapter.stream(options('sA', [user('a1', 'hi')], { provider: 'local-claude-code' })))
    grantA = false
    const syncA = adapter.secretsChanged()
    await closeAEntered.promise
    assert.equal(adapter.syncingSecrets, true)

    // Start sB and pause in openCwdFor() (idle, openingCount === 1).
    const streamB = collect(adapter.stream(options('sB', [user('b1', 'hi')], { provider: 'local-claude-code' })))
    await cwdBEntered.promise
    const liveB = adapter.live.get('sB')
    assert.equal(liveB.state, 'idle')
    assert.equal(liveB.openingCount, 1)

    // Rotate sB secret and call secretsChanged() re-entrantly while sA is still closing.
    versionB = 'v2'
    const syncB = adapter.secretsChanged()
    assert.equal(liveB.dead, true, 'revokeStaleSecretsSync synchronously closed opening liveB')
    assert.equal(liveB.closeFailure?.error?.secretsStaleRetry, true, 'liveB closeFailure carries secretsStaleRetry')

    releaseCwdB()
    const outB = await streamB
    assert.equal(outB.finish?.kind, 'stop')
    assert.equal(outB.text, 'ok:v2')
    assert.deepEqual(openedB, ['v2'], 'engine.open() was never called with stale v1 secrets')

    releaseCloseA()
    await Promise.all([syncA, syncB])
  }

  // Sub-case B: openEngineSession() guards both immediately before open() and immediately after open() resolves.
  {
    let secret = 'v1'
    let openCalls = 0
    let closedSessions = 0
    let forgottenSessions = 0
    const adapter = new LocalAgentAdapter({
      rt: { warn: () => {} },
      customAgents: () => [],
      findExecutable: p => p,
      secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: secret }),
      spawnEngine: () => ({}),
      record: () => undefined,
      saveRecord: () => {},
      presetFor: () => 'workspace-write',
      reviewFor: () => false,
      cwdFor: async () => tmpdir(),
      probeCwd: () => tmpdir(),
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const fakeEngine = {
      open: async () => {
        openCalls += 1
        // Rotate secret mid-open WITHOUT calling secretsChanged().
        secret = 'v2'
        return { cliSessionId: 'stale-opened', next: () => new Promise(() => {}) }
      },
      closeSession: async () => { closedSessions += 1 },
      forget: () => { forgottenSessions += 1 },
      close: async () => {},
    }
    const buildOpenArgs = p => ({ cwd: tmpdir(), ...p, model: 'default' })

    // Guard 1: stale BEFORE open() -> never calls engine.open().
    const liveBefore = adapter.createLive({
      sessionId: 's-guard-before',
      route: 'local-claude-code',
      spec: ENGINES['local-claude-code'],
      engine: fakeEngine,
      secrets: { DSH_SECRET_ENV_PROBE: 'v1' },
      record: undefined,
      effectivePreset: 'workspace-write',
      model: 'default',
    })
    secret = 'v2'
    await assert.rejects(
      adapter.openEngineSession(liveBefore, 's-guard-before', buildOpenArgs),
      err => err?.code === 'LOCAL_AGENT_EXIT' && err?.secretsStaleRetry === true,
    )
    assert.equal(openCalls, 0, 'openEngineSession refused to call engine.open() with stale secrets')

    // Guard 2: stale DURING open() -> closes/forgets opened session and throws secretsStaleRetry.
    secret = 'v1'
    const liveAfter = adapter.createLive({
      sessionId: 's-guard-after',
      route: 'local-claude-code',
      spec: ENGINES['local-claude-code'],
      engine: fakeEngine,
      secrets: { DSH_SECRET_ENV_PROBE: 'v1' },
      record: undefined,
      effectivePreset: 'workspace-write',
      model: 'default',
    })
    await assert.rejects(
      adapter.openEngineSession(liveAfter, 's-guard-after', buildOpenArgs),
      err => err?.code === 'LOCAL_AGENT_EXIT' && err?.secretsStaleRetry === true,
    )
    assert.equal(openCalls, 1)
    assert.equal(closedSessions, 1, 'newly opened stale session was closed')
    assert.equal(forgottenSessions, 1, 'newly opened stale session was forgotten')
    assert.equal(liveAfter.engineSession, undefined)
  }
})

test('PR4188 R2 P1-2: reopenStaleLive() does not persist ACP promptHash before wire dispatch and re-prepends instructions on retry', async (t) => {
  let version = 'v2'
  let openCalls = 0
  const prompts = []
  const savedRecords = { 's-acp-hash': { route: 'local-antigravity', cliSessionId: undefined } }
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: p => p,
    secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: version }),
    spawnEngine: () => ({
      open: async (_sid, args) => {
        const callNo = ++openCalls
        const ver = args.env?.DSH_SECRET_ENV_PROBE ?? 'none'
        // First open creates fresh 'acp-2'; retry resumes 'acp-2' (resumed: true, same id).
        return {
          acpSessionId: 'acp-2',
          resumed: callNo > 1,
          ver,
          promptSeq: 0,
          next: () => new Promise(() => {}),
        }
      },
      prompt: async (session, blocks, opts) => {
        const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
        if (session.ver === 'v2') {
          // Rotate secret BEFORE wire dispatch (before beforeDispatch(true) / onDispatch()).
          version = 'v3'
          opts.beforeDispatch?.()
          opts.beforeDispatch?.(true)
          throw new Error('must not reach wire on v2')
        }
        opts.beforeDispatch?.(true)
        assert.equal(savedRecords['s-acp-hash']?.promptHash, undefined, 'promptHash must not be persisted before onDispatch()')
        session.promptSeq += 1
        opts.onDispatch?.()
        assert.ok(savedRecords['s-acp-hash']?.promptHash, 'promptHash persisted once onDispatch() fires')
        prompts.push({ ver: session.ver, text })
        queueMicrotask(() => {
          const live = adapter.live.get('s-acp-hash')
          if (live?.engineSession === session && !live.dead) {
            live.push({ type: 'text', text: 'acp-ok' })
            live.push({ type: 'done', reason: 'end_turn' })
          }
        })
      },
      cancel: () => {},
      closeSession: async () => true,
      forget: () => {},
      close: async () => {},
    }),
    record: sid => savedRecords[sid],
    saveRecord: (sid, rec) => { savedRecords[sid] = rec },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const staleLive = adapter.createLive({
    sessionId: 's-acp-hash',
    route: 'local-antigravity',
    spec: ENGINES['local-antigravity'],
    engine: adapter.deps.spawnEngine('acp', 'local-antigravity', ENGINES['local-antigravity']),
    secrets: { DSH_SECRET_ENV_PROBE: 'v1' },
    record: { route: 'local-antigravity' },
    effectivePreset: 'workspace-write',
    model: 'default',
  })
  staleLive._registered = true
  staleLive.state = 'running'
  staleLive.secretsStale = true
  staleLive.engineSession = { acpSessionId: 'acp-1', promptSeq: 1, next: () => new Promise(() => {}) }
  // Card/read-only continuation with delivery === undefined.
  staleLive.queue.push({ blocks: [{ type: 'text', text: 'continuation-body' }] })
  adapter.live.set('s-acp-hash', staleLive)

  staleLive.push({ type: 'done', reason: 'end_turn' })
  const out = await collect(adapter.drain(staleLive, options('s-acp-hash', [
    system('sys', 'Secret team rule ALPHA'),
    user('m1', 'hi'),
  ], { provider: 'local-antigravity' })))
  assert.equal(out.finish?.kind, 'stop')
  assert.equal(out.text, 'acp-ok')
  assert.equal(openCalls, 2)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].ver, 'v3')
  assert.match(prompts[0].text, /Secret team rule ALPHA/, 'team instructions re-prepended when retry resumed acp-2 after pre-dispatch abort')
  assert.match(prompts[0].text, /continuation-body/)
})

test('PR4188 R2 P1-3: reopenStaleLive() joining an already-running ACP live keeps delivery on queue until drain dispatches it', async (t) => {
  const dispatched = []
  const savedRecords = { 's-queue-handoff': { route: 'local-antigravity', cliSessionId: 'acp-running', handedId: 't2-msg' } }
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: p => p,
    secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: 'v2' }),
    spawnEngine: () => ({
      open: async () => ({ acpSessionId: 'acp-running', resumed: true, promptSeq: 1, next: () => new Promise(() => {}) }),
      prompt: async (session, blocks, opts) => {
        const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
        opts.beforeDispatch?.(true)
        session.promptSeq += 1
        opts.onDispatch?.()
        dispatched.push(text)
      },
      cancel: () => {},
      closeSession: async () => true,
      forget: () => {},
      close: async () => {},
    }),
    record: sid => savedRecords[sid],
    saveRecord: (sid, rec) => { savedRecords[sid] = rec },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  // Pre-seed already-running fresh live F owned by concurrent turn T2.
  const runningF = adapter.createLive({
    sessionId: 's-queue-handoff',
    route: 'local-antigravity',
    spec: ENGINES['local-antigravity'],
    engine: adapter.deps.spawnEngine('acp', 'local-antigravity', ENGINES['local-antigravity']),
    secrets: { DSH_SECRET_ENV_PROBE: 'v2' },
    record: savedRecords['s-queue-handoff'],
    effectivePreset: 'workspace-write',
    model: 'default',
  })
  runningF._registered = true
  runningF.state = 'running'
  runningF.turnConfirmed = true
  runningF.handed = 't2-msg'
  runningF.engineSession = { acpSessionId: 'acp-running', resumed: true, promptSeq: 1, next: () => new Promise(() => {}) }
  adapter.live.set('s-queue-handoff', runningF)

  const queuedItems = [
    { blocks: [{ type: 'text', text: 'q1' }], delivery: { id: 'd-q1' } },
    { blocks: [{ type: 'text', text: 'q2' }], delivery: { id: 'd-q2' } },
  ]
  const returned = await adapter.reopenStaleLive(
    's-queue-handoff',
    options('s-queue-handoff', [user('t2-msg', 'active')], { provider: 'local-antigravity' }),
    queuedItems,
  )
  assert.equal(returned, runningF)
  assert.equal(runningF.handed, 't2-msg', 'q1 must NOT be marked handed when merely queued behind T2')
  assert.equal(savedRecords['s-queue-handoff'].handedId, 't2-msg')
  assert.equal(runningF.queue.length, 2, 'both q1 and q2 are queued behind T2')
  assert.equal(runningF.queue[0].delivery?.id, 'd-q1', 'delivery preserved on queued q1')
  assert.equal(runningF.queue[1].delivery?.id, 'd-q2', 'delivery preserved on queued q2')

  // If T2 is stopped before q1 dequeues, queue clears and d-q1 was never falsely marked handed.
  adapter.stopTurn(runningF, 'cancelled T2')
  assert.equal(runningF.queue.length, 0)
  assert.equal(runningF.handed, 't2-msg')
  assert.equal(savedRecords['s-queue-handoff'].handedId, 't2-msg')
  assert.deepEqual(dispatched, [], 'q1 was never dispatched while T2 owned the turn')

  // Happy path: when T2 finishes done normally, drain() dequeues q1 and marks d-q1 handed only on dispatch.
  runningF.stopped = false
  runningF.state = 'running'
  await adapter.reopenStaleLive(
    's-queue-handoff',
    options('s-queue-handoff', [user('t2-msg', 'active')], { provider: 'local-antigravity' }),
    [{ blocks: [{ type: 'text', text: 'q1' }], delivery: { id: 'd-q1' } }],
  )
  assert.equal(runningF.handed, 't2-msg')
  runningF.push({ type: 'done', reason: 'end_turn' })
  // Second turn finishes after q1 dispatches.
  const drainP = collect(adapter.drain(runningF, options('s-queue-handoff', [], { provider: 'local-antigravity' })))
  await delay(10)
  assert.deepEqual(dispatched, ['q1'])
  assert.equal(runningF.handed, 'd-q1', 'drain marked d-q1 handed once dequeued and dispatched')
  runningF.push({ type: 'done', reason: 'end_turn' })
  await drainP
})

test('PR4188 R3 P1-1: reopenStaleLive() keeps rest queued and marks first handed when secretsChanged() fires AFTER wire dispatch', async (t) => {
  let version = 'v2'
  let releaseAfterWire
  const wireSent = Promise.withResolvers()
  const dispatched = []
  const savedRecords = { 's-post-wire': { route: 'local-claude-code', cliSessionId: 'cli-0' } }
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: p => p,
    secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: version }),
    spawnEngine: () => ({
      open: async (_sid, args) => ({
        cliSessionId: `cli-${args.env?.DSH_SECRET_ENV_PROBE ?? 'none'}`,
        resumed: true,
        ver: args.env?.DSH_SECRET_ENV_PROBE ?? 'none',
        next: () => new Promise(() => {}),
      }),
      prompt: async (session, blocks, opts) => {
        const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
        opts.beforeDispatch?.(true)
        opts.onDispatch?.()
        dispatched.push({ ver: session.ver, text })
        if (session.ver === 'v2') {
          // Pause AFTER wire dispatch so secretsChanged() marks freshLive.secretsStale = true
          // before sendInput() resolves.
          wireSent.resolve()
          await new Promise((resolve) => { releaseAfterWire = resolve })
        }
        queueMicrotask(() => {
          const live = adapter.live.get('s-post-wire')
          if (live?.engineSession === session && !live.dead) {
            live.push({ type: 'text', text: `ok:${text}` })
            live.push({ type: 'done', reason: 'stop' })
          }
        })
        return `turn-${dispatched.length}`
      },
      cancel: () => {},
      closeSession: async () => {},
      forget: () => {},
      close: async () => {},
    }),
    record: sid => savedRecords[sid],
    saveRecord: (sid, rec) => { savedRecords[sid] = rec },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const staleLive = adapter.createLive({
    sessionId: 's-post-wire',
    route: 'local-claude-code',
    spec: ENGINES['local-claude-code'],
    engine: adapter.deps.spawnEngine('claude', 'local-claude-code', ENGINES['local-claude-code']),
    secrets: { DSH_SECRET_ENV_PROBE: 'v1' },
    record: { route: 'local-claude-code', cliSessionId: 'cli-0' },
    effectivePreset: 'workspace-write',
    model: 'default',
  })
  staleLive._registered = true
  staleLive.state = 'running'
  staleLive.secretsStale = true
  staleLive.engineSession = { cliSessionId: 'cli-0', ver: 'v1', next: () => new Promise(() => {}) }
  staleLive.queue.push(
    { blocks: [{ type: 'text', text: 'item-1' }], delivery: { id: 'd1' } },
    { blocks: [{ type: 'text', text: 'item-2' }], delivery: { id: 'd2' } },
    { blocks: [{ type: 'text', text: 'item-3' }], delivery: { id: 'd3' } },
  )
  adapter.live.set('s-post-wire', staleLive)

  staleLive.push({ type: 'done', reason: 'stop' })
  const drainP = collect(adapter.drain(staleLive, options('s-post-wire', [], { provider: 'local-claude-code' })))
  await wireSent.promise

  const v2Live = adapter.live.get('s-post-wire')
  version = 'v3'
  const syncP = adapter.secretsChanged()
  assert.equal(v2Live.secretsStale, true, 'v2 marked stale after wire dispatch')
  assert.equal(v2Live.dead, false, 'already-dispatched v2 turn stays alive until done')
  releaseAfterWire()

  const out = await drainP
  await syncP
  assert.equal(out.finish?.kind, 'stop')
  assert.deepEqual(
    dispatched,
    [
      { ver: 'v2', text: 'item-1' },
      { ver: 'v3', text: 'item-2' },
      { ver: 'v3', text: 'item-3' },
    ],
    'item-1 ran once on v2 and item-2/item-3 were preserved and replayed on v3',
  )
  assert.equal(savedRecords['s-post-wire'].handedId, 'd3')
})

test('PR4188 R3 P1-2: secretsChanged() during renderReplay/renderDelta/instruct retries with secretsStaleRetry and guards instruct()', async (t) => {
  // Sub-case A: secretsChanged() during async renderDelta image read (even while another session holds syncingSecrets)
  // synchronously closes live with secretsStaleRetry and retries stream() cleanly.
  {
    let grantA = true
    let versionB = 'v1'
    let readCallsB = 0
    let releaseReadB
    const readBEntered = Promise.withResolvers()
    let releaseCloseA
    const closeAEntered = Promise.withResolvers()
    const openedB = []
    const savedRecords = {}
    const adapter = new LocalAgentAdapter({
      rt: { warn: () => {} },
      customAgents: () => [],
      findExecutable: p => p,
      secretEnvForSession: (sid) => {
        if (sid === 'sA') return grantA ? { DSH_SECRET_ENV_PROBE: 'a1' } : {}
        return { DSH_SECRET_ENV_PROBE: versionB }
      },
      attachments: {
        readImage: async () => {
          if (++readCallsB === 1) {
            readBEntered.resolve()
            await new Promise((resolve) => { releaseReadB = resolve })
          }
          return { ref: { attachmentId: 'img-1', mediaType: 'image/png' }, data: Buffer.from([1, 2, 3, 4]) }
        },
      },
      spawnEngine: () => ({
        open: async (sid, args) => {
          const ver = args.env?.DSH_SECRET_ENV_PROBE ?? 'none'
          if (sid === 'sB') openedB.push(ver)
          return { cliSessionId: `cli-${sid}-${ver}`, resumed: true, ver, next: () => new Promise(() => {}) }
        },
        prompt: async (session, _blocks, opts) => {
          opts.beforeDispatch?.(true)
          opts.onDispatch?.()
          queueMicrotask(() => {
            const sid = session.cliSessionId.startsWith('cli-sA-') ? 'sA' : 'sB'
            const live = adapter.live.get(sid)
            if (live?.engineSession === session && !live.dead) {
              live.push({ type: 'text', text: `ver:${session.ver}` })
              live.push({ type: 'done', reason: 'stop' })
            }
          })
        },
        cancel: () => {},
        closeSession: async () => {},
        forget: (sid) => {
          if (sid === 'sA') {
            closeAEntered.resolve()
            return new Promise((resolve) => { releaseCloseA = resolve })
          }
        },
        close: async () => {},
      }),
      record: sid => savedRecords[sid],
      saveRecord: (sid, rec) => { savedRecords[sid] = rec },
      presetFor: () => 'workspace-write',
      reviewFor: () => false,
      cwdFor: async () => tmpdir(),
      probeCwd: () => tmpdir(),
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    await collect(adapter.stream(options('sA', [user('a1', 'hi')], { provider: 'local-claude-code' })))
    await collect(adapter.stream(options('sB', [user('b1', 'hi')], { provider: 'local-claude-code' })))

    grantA = false
    const syncA = adapter.secretsChanged()
    await closeAEntered.promise

    const imgMsg = {
      id: 'b2',
      role: 'user',
      content: [{ type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', bytes: 4 } }],
      source: { kind: 'user' },
    }
    const streamB = collect(adapter.stream(options('sB', [user('b1', 'hi'), imgMsg], { provider: 'local-claude-code' })))
    await readBEntered.promise
    const liveB = adapter.live.get('sB')
    assert.equal(liveB.openingCount, 0)
    assert.equal(liveB.activeStreams, 1)

    versionB = 'v2'
    const syncB = adapter.secretsChanged()
    assert.equal(liveB.dead, true, 'revokeStaleSecretsSync closed idle liveB with activeStreams > 0')
    assert.equal(liveB.closeFailure?.error?.secretsStaleRetry, true)

    releaseReadB()
    const outB = await streamB
    assert.equal(outB.finish?.kind, 'stop')
    assert.equal(outB.text, 'ver:v2')
    assert.deepEqual(openedB, ['v1', 'v2'])

    releaseCloseA()
    await Promise.all([syncA, syncB])
  }

  // Sub-case B: stale secrets detected right before Codex engine.instruct() skip instruct() and retry cleanly.
  {
    let version = 'v1'
    const instructVersions = []
    const savedRecords = {}
    const adapter = new LocalAgentAdapter({
      rt: { warn: () => {} },
      customAgents: () => [],
      findExecutable: p => p,
      secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: version }),
      spawnEngine: () => ({
        open: async () => ({
          threadId: 't-1',
          resumed: true,
          ver: version,
          next: () => new Promise(() => {}),
        }),
        instruct: async (session) => {
          instructVersions.push(session.ver)
          return { ok: true }
        },
        prompt: async (session, _blocks, opts) => {
          opts.beforeDispatch?.(true)
          opts.onDispatch?.()
          queueMicrotask(() => {
            const live = adapter.live.get('s-codex-inst')
            if (live?.engineSession === session && !live.dead) {
              live.push({ type: 'text', text: `ver:${session.ver}` })
              live.push({ type: 'done', reason: 'stop' })
            }
          })
          return 'turn-1'
        },
        cancel: () => {},
        closeSession: async () => {},
        forget: () => {},
        close: async () => {},
      }),
      record: sid => savedRecords[sid],
      saveRecord: (sid, rec) => { savedRecords[sid] = rec },
      presetFor: () => 'workspace-write',
      reviewFor: () => false,
      cwdFor: async () => tmpdir(),
      probeCwd: () => tmpdir(),
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    await collect(adapter.stream(options('s-codex-inst', [system('s1', 'Rule 1'), user('m1', 'hi')], { provider: 'local-codex-cli' })))
    // Flip secret and update instructions WITHOUT calling secretsChanged(); openLiveSession on warm live
    // proceeds to instruct(), which must refuse to call instruct() on the stale process and retry on v2.
    const origOpen = adapter.openLiveSession.bind(adapter)
    let flipped = false
    adapter.openLiveSession = async (...args) => {
      const res = await origOpen(...args)
      if (!flipped) {
        flipped = true
        version = 'v2'
      }
      return res
    }
    const out = await collect(adapter.stream(options('s-codex-inst', [system('s1', 'Rule 2'), user('m1', 'hi'), user('m2', 'next')], { provider: 'local-codex-cli' })))
    assert.equal(out.finish?.kind, 'stop')
    assert.equal(out.text, 'ver:v2')
    assert.deepEqual(instructVersions, ['v2'], 'instruct() must never be invoked on the stale v1 Codex session')
  }
})

test('PR4188 R3 P1-3: confirming a turn clears handedBefore/promptHashBefore so a later continuation abort never rolls back handedId', async (t) => {
  let version = 'v1'
  const savedRecords = {}
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: p => p,
    secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: version }),
    spawnEngine: () => ({
      open: async () => ({ acpSessionId: 'acp-c', resumed: true, promptSeq: 0, next: () => new Promise(() => {}) }),
      prompt: async (session, _blocks, opts) => {
        opts.beforeDispatch?.(true)
        session.promptSeq += 1
        opts.onDispatch?.()
      },
      cancel: () => {},
      closeSession: async () => true,
      forget: () => {},
      close: async () => {},
    }),
    record: sid => savedRecords[sid],
    saveRecord: (sid, rec) => { savedRecords[sid] = rec },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const live = adapter.createLive({
    sessionId: 's-confirm-cursor',
    route: 'local-antigravity',
    spec: ENGINES['local-antigravity'],
    engine: adapter.deps.spawnEngine('acp', 'local-antigravity', ENGINES['local-antigravity']),
    secrets: { DSH_SECRET_ENV_PROBE: 'v1' },
    record: { route: 'local-antigravity', handedId: 'msg-0', promptHash: 'hash-0' },
    effectivePreset: 'workspace-write',
    model: 'default',
  })
  live.engineSession = { acpSessionId: 'acp-c', resumed: true, promptSeq: 1, next: () => new Promise(() => {}) }
  live.state = 'running'
  live.dispatched = true
  live.promptHash = 'hash-1'
  adapter.markHanded(live, 'msg-1', 'hash-1', 'hash-0')
  assert.equal(live.handedBefore, 'msg-0')
  assert.equal(live.promptHashBefore, 'hash-0')

  // Confirm turn via live.push -> handedBefore and promptHashBefore must be cleared immediately.
  live.push({ type: 'text', text: 'confirmed output' })
  assert.equal(live.turnConfirmed, true)
  assert.equal(Object.hasOwn(live, 'handedBefore'), false)
  assert.equal(Object.hasOwn(live, 'promptHashBefore'), false)

  // Simulate a later fromDrain continuation starting with no delivery and hitting pre-wire secretsChanged().
  live.state = 'idle'
  version = 'v2'
  await adapter.startTurn(live, 'continuation', undefined, undefined, { fromDrain: true })
  assert.equal(live.turnConfirmed, false)
  adapter.rollbackUnread(live, 's-confirm-cursor')
  assert.equal(live.handed, 'msg-1', 'pre-wire continuation abort must NOT roll back already-confirmed msg-1')
  assert.equal(live.promptHash, 'hash-1', 'pre-wire continuation abort must NOT roll back already-confirmed hash-1')
  assert.equal(savedRecords['s-confirm-cursor'].handedId, 'msg-1')
})

test('PR4188 R4 P1-1: secretsChanged() closes active suspended stream with secretsStaleRetry and take() never hangs on dead live', async (t) => {
  let version = 'v1'
  let readCalls = 0
  let releaseRead
  const readEntered = Promise.withResolvers()
  const savedRecords = {}
  const openedVersions = []
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: p => p,
    secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: version }),
    attachments: {
      readImage: async () => {
        if (++readCalls === 1) {
          readEntered.resolve()
          await new Promise((resolve) => { releaseRead = resolve })
        }
        return { ref: { attachmentId: 'img-susp', mediaType: 'image/png' }, data: Buffer.from([1, 2, 3]) }
      },
    },
    spawnEngine: () => ({
      open: async (_sid, args) => {
        const ver = args.env?.DSH_SECRET_ENV_PROBE ?? 'none'
        openedVersions.push(ver)
        return { cliSessionId: `cli-${ver}`, resumed: true, ver, next: () => new Promise(() => {}) }
      },
      prompt: async (session, _blocks, opts) => {
        opts.beforeDispatch?.(true)
        opts.onDispatch?.()
        queueMicrotask(() => {
          const live = adapter.live.get('s-susp-active')
          if (live?.engineSession === session && !live.dead) {
            live.push({ type: 'text', text: `res:${session.ver}` })
            live.push({ type: 'done', reason: 'stop' })
          }
        })
      },
      cancel: () => {},
      closeSession: async () => {},
      forget: () => {},
      close: async () => {},
    }),
    record: sid => savedRecords[sid],
    saveRecord: (sid, rec) => { savedRecords[sid] = rec },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  // Warm suspended live with an open pending call, then trigger stream() that settles it
  // and pauses in renderDelta image read while live.state is still 'suspended'.
  const warmLive = adapter.createLive({
    sessionId: 's-susp-active',
    route: 'local-claude-code',
    spec: ENGINES['local-claude-code'],
    engine: adapter.deps.spawnEngine('claude', 'local-claude-code', ENGINES['local-claude-code']),
    secrets: { DSH_SECRET_ENV_PROBE: 'v1' },
    record: { route: 'local-claude-code', cliSessionId: 'cli-v1', handedId: 'm1' },
    effectivePreset: 'workspace-write',
    model: 'default',
  })
  warmLive._registered = true
  warmLive.state = 'suspended'
  warmLive.engineSession = { cliSessionId: 'cli-v1', ver: 'v1', next: () => new Promise(() => {}) }
  warmLive.pending.set('call-1', { name: 'approve_agent_action', resolve: () => {} })
  adapter.live.set('s-susp-active', warmLive)

  const imgMsg = {
    id: 'm2',
    role: 'user',
    content: [{ type: 'image', attachment: { attachmentId: 'img-susp', mediaType: 'image/png', bytes: 3 } }],
    source: { kind: 'user' },
  }
  const streamP = collect(adapter.stream(options('s-susp-active', [
    user('m1', 'hi'),
    toolResult('t1', 'call-1', '{"decision":"allow"}', false),
    imgMsg,
  ], { provider: 'local-claude-code' })))
  await readEntered.promise
  assert.equal(warmLive.state, 'suspended')
  assert.equal(warmLive.activeStreams, 1)

  version = 'v2'
  const syncP = adapter.secretsChanged()
  assert.equal(warmLive.dead, true)
  assert.equal(warmLive.closeFailure?.error?.secretsStaleRetry, true)
  releaseRead()
  await syncP
  const out = await streamP
  assert.equal(out.finish?.kind, 'stop')
  assert.equal(out.text, 'res:v2')
  assert.deepEqual(openedVersions, ['v2'])
  assert.equal(savedRecords['s-susp-active'].handedId, 'm2')

  // take() on a dead live with closeFailure === undefined resolves immediately instead of hanging.
  const deadLive = adapter.createLive({
    sessionId: 's-dead-take',
    route: 'local-claude-code',
    spec: ENGINES['local-claude-code'],
    engine: adapter.deps.spawnEngine('claude', 'local-claude-code', ENGINES['local-claude-code']),
    record: undefined,
    effectivePreset: 'workspace-write',
    model: 'default',
  })
  deadLive.dead = true
  const ev = await adapter.take(deadLive).event
  assert.deepEqual(ev, { type: 'done', reason: 'stop' })
})

test('PR4188 R4 P1-2: closeLive() awaits in-flight openPromise and cleans up lateSession for non-shared-ACP engines when engineInUse is true', async (t) => {
  const events = []
  let releaseOpen
  const openEntered = Promise.withResolvers()
  const sharedClaudeEngine = {
    open: async (sid) => {
      events.push(`open-start:${sid}`)
      if (sid === 'sA') {
        openEntered.resolve()
        await new Promise((resolve) => { releaseOpen = resolve })
      }
      events.push(`open-end:${sid}`)
      return { cliSessionId: `cli-${sid}`, resumed: true, next: () => new Promise(() => {}) }
    },
    abortSession: (session) => { events.push(`abort:${session.cliSessionId}`) },
    closeSession: async (session) => { events.push(`closeSession:${session.cliSessionId}`) },
    forget: (sid, opts) => { events.push(`forget:${sid}:${opts?.expectedSession?.cliSessionId ?? 'all'}`) },
    close: async () => { events.push('engine-close') },
  }
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: p => p,
    secretEnvForSession: () => ({}),
    spawnEngine: () => sharedClaudeEngine,
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  // Keep sibling sB alive on the same Claude engine so engineInUse(sharedClaudeEngine) is true.
  const liveB = adapter.createLive({
    sessionId: 'sB',
    route: 'local-claude-code',
    spec: ENGINES['local-claude-code'],
    engine: sharedClaudeEngine,
    record: undefined,
    effectivePreset: 'workspace-write',
    model: 'default',
  })
  liveB._registered = true
  liveB.engineSession = { cliSessionId: 'cli-sB', next: () => new Promise(() => {}) }
  adapter.live.set('sB', liveB)

  const liveA = adapter.createLive({
    sessionId: 'sA',
    route: 'local-claude-code',
    spec: ENGINES['local-claude-code'],
    engine: sharedClaudeEngine,
    record: undefined,
    effectivePreset: 'workspace-write',
    model: 'default',
  })
  liveA._registered = true
  adapter.live.set('sA', liveA)
  const openPromise = sharedClaudeEngine.open('sA')
  liveA.openPromise = openPromise
  await openEntered.promise

  let closeResolved = false
  const closingA = adapter.closeLive(liveA, { idle: true }).then(() => { closeResolved = true })
  await delay(20)
  assert.equal(closeResolved, false, 'closeLive must wait for in-flight openPromise even for non-shared-ACP')
  assert.ok(events.includes('forget:sA:all'), 'closeLive synchronously called forget() before awaiting openPromise')

  releaseOpen()
  await closingA
  assert.equal(closeResolved, true)
  assert.ok(events.includes('abort:cli-sA'))
  assert.ok(events.includes('closeSession:cli-sA'))
  assert.ok(events.includes('forget:sA:cli-sA'))
  assert.equal(events.includes('engine-close'), false, 'sibling sB stays alive')
})

test('PR4188 R4 P1-3: mid-turn steer() on Claude and Codex aborts pre-wire on secretsChanged() without killing Turn 1 or writing to stale stdin', async (t) => {
  for (const kind of ['claude', 'codex']) {
    let version = 'v1'
    const route = kind === 'claude' ? 'local-claude-code' : 'local-codex-cli'
    let releaseSteerWait
    const steerEntered = Promise.withResolvers()
    let staleSteerWrites = 0
    const v2Dispatched = []
    const adapter = new LocalAgentAdapter({
      rt: { warn: () => {} },
      customAgents: () => [],
      findExecutable: p => p,
      secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: version }),
      spawnEngine: () => ({
        open: async (_sid, args) => ({
          cliSessionId: `cli-${kind}-${version}`,
          threadId: `cli-${kind}-${version}`,
          resumed: true,
          ver: kind === 'codex' ? version : (args.env?.DSH_SECRET_ENV_PROBE ?? 'none'),
          next: () => new Promise(() => {}),
        }),
        canSteer: () => true,
        steer: async (session, _input, opts) => {
          opts?.beforeDispatch?.()
          steerEntered.resolve()
          await new Promise((resolve) => { releaseSteerWait = resolve })
          opts?.signal?.throwIfAborted()
          opts?.beforeDispatch?.(true)
          staleSteerWrites += 1
        },
        prompt: async (session, blocks, opts) => {
          opts?.beforeDispatch?.(true)
          opts?.onDispatch?.()
          v2Dispatched.push({ ver: session.ver, text: blocks.filter(b => b.type === 'text').map(b => b.text).join('\n') })
          queueMicrotask(() => {
            const live = adapter.live.get('s-steer-guard')
            if (live?.engineSession === session && !live.dead) {
              live.push({ type: 'text', text: `ok:${session.ver}` })
              live.push({ type: 'done', reason: 'stop' })
            }
          })
          return 'turn-v2'
        },
        cancel: () => {},
        closeSession: async () => {},
        forget: () => {},
        close: async () => {},
      }),
      record: () => ({ route, cliSessionId: `cli-${kind}-v1` }),
      saveRecord: () => {},
      presetFor: () => 'workspace-write',
      reviewFor: () => false,
      cwdFor: async () => tmpdir(),
      probeCwd: () => tmpdir(),
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const live = adapter.createLive({
      sessionId: 's-steer-guard',
      route,
      spec: ENGINES[route],
      engine: adapter.deps.spawnEngine(kind, route, ENGINES[route]),
      secrets: { DSH_SECRET_ENV_PROBE: 'v1' },
      record: { route, cliSessionId: `cli-${kind}-v1` },
      effectivePreset: 'workspace-write',
      model: 'default',
    })
    live._registered = true
    live.state = 'running'
    live.turnConfirmed = true
    live.dispatched = true
    live.engineSession = { cliSessionId: `cli-${kind}-v1`, threadId: `cli-${kind}-v1`, turnId: 'turn-v1', ver: 'v1', next: () => new Promise(() => {}) }
    adapter.live.set('s-steer-guard', live)

    const steerP = adapter.sendInput(live, 'follow-up-steer', undefined, undefined, undefined, undefined)
    await steerEntered.promise
    assert.ok(live.steerPreDispatchAbort, `${kind}: steer registered steerPreDispatchAbort`)

    // Rotate secrets before steer reaches wire: must abort steer WITHOUT killing Turn 1!
    version = 'v2'
    adapter.revokeStaleSecretsSync()
    assert.equal(live.secretsStale, true)
    assert.equal(live.dead, false, `${kind}: active Turn 1 stays alive`)
    assert.equal(live.pendingStaleCloseError, undefined, `${kind}: must not queue stale close error for running Turn 1`)
    releaseSteerWait()
    const outcome = await steerP
    assert.deepEqual(outcome, { started: false, queued: true }, `${kind}: aborted steer queued cleanly behind Turn 1`)
    assert.equal(staleSteerWrites, 0, `${kind}: nothing written to stale stdin/RPC`)
    assert.equal(live.turnConfirmed, true, `${kind}: Turn 1 confirmed state preserved`)
    assert.equal(live.dispatched, true, `${kind}: Turn 1 dispatched state preserved`)
    assert.equal(live.queue.length, 1)

    // When Turn 1 ends, drain() reopens on v2 and delivers the steered message.
    live.push({ type: 'done', reason: 'stop' })
    const out = await collect(adapter.drain(live, options('s-steer-guard', [], { provider: route })))
    assert.equal(out.finish?.kind, 'stop')
    assert.deepEqual(v2Dispatched, [{ ver: 'v2', text: 'follow-up-steer' }])
  }
})

test('PR4188 R4 P2-1: maintain() retries when maintainIsolatedAcp() fails with secretsStaleRetry', async (t) => {
  let version
  let isoAttempts = 0
  let secretWorkerAttempts = 0
  const savedRecords = { 's-iso-retry': { route: 'local-acp-fake', cliSessionId: 'cli-0', cwd: tmpdir() } }
  const makeFakeEngine = () => ({
    retainedMcpEntry: () => undefined,
    spawnIsolatedWorker: () => ({
      open: async () => {
        isoAttempts += 1
        // Grant secret mid-open while running inside maintainIsolatedAcp (secrets: {}).
        version = 'v2'
        return { acpSessionId: 'cli-0', resumed: true, next: () => new Promise(() => {}) }
      },
      prompt: async () => {},
      cancel: () => {},
      closeSession: async () => true,
      forget: () => {},
      close: async () => {},
    }),
    open: async (_sid, args) => {
      secretWorkerAttempts += 1
      return { acpSessionId: 'cli-0', resumed: true, ver: args.env?.DSH_SECRET_ENV_PROBE ?? 'none', next: () => new Promise(() => {}) }
    },
    prompt: async (session, _blocks, opts) => {
      opts.beforeDispatch?.(true)
      opts.onDispatch?.()
      queueMicrotask(() => {
        const live = adapter.live.get('s-iso-retry')
        if (live?.engineSession === session && !live.dead) {
          live.push({ type: 'text', text: `note:${session.ver}` })
          live.push({ type: 'done', reason: 'end_turn' })
        }
      })
    },
    cancel: () => {},
    closeSession: async () => true,
    forget: () => {},
    close: async () => {},
  })
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [], supportsSecretEnv: true }],
    findExecutable: p => p,
    secretEnvForSession: () => (version === undefined ? {} : { DSH_SECRET_ENV_PROBE: version }),
    spawnEngine: makeFakeEngine,
    record: sid => savedRecords[sid],
    saveRecord: (sid, rec) => { savedRecords[sid] = rec },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const text = await adapter.note('s-iso-retry', 'check env', AbortSignal.timeout(30_000))
  assert.equal(text, 'note:v2')
  assert.equal(isoAttempts, 1, 'initial cold non-secret attempt ran in maintainIsolatedAcp')
  assert.equal(secretWorkerAttempts, 1, 'retry after secretsStaleRetry routed through liveFor() with v2 secret')
})

test('PR4188 R5 P1-1 & P2: leader abort in _openLiveSession serializes follower open and closes fresh LoopbackMcp on follower failure', async (t) => {
  let concurrentOpens = 0
  let maxConcurrentOpens = 0
  let openCalls = 0
  let releaseOpen1
  let closedLateSessions = 0
  let forgottenLateSessions = 0
  let failSecondOpen = false
  const open1Started = Promise.withResolvers()
  const open2Started = Promise.withResolvers()

  const engine = {
    open: async () => {
      openCalls += 1
      const callNo = openCalls
      concurrentOpens += 1
      maxConcurrentOpens = Math.max(maxConcurrentOpens, concurrentOpens)
      try {
        if (callNo === 1) {
          open1Started.resolve()
          await new Promise(resolve => { releaseOpen1 = resolve })
          return { acpSessionId: 'acp-late-1', resumed: false, next: () => new Promise(() => {}) }
        }
        open2Started.resolve()
        if (failSecondOpen) throw new Error('second open failed')
        return { acpSessionId: 'acp-2', resumed: false, next: () => new Promise(() => {}) }
      } finally {
        concurrentOpens -= 1
      }
    },
    closeSession: async (sess) => {
      if (sess?.acpSessionId === 'acp-late-1') closedLateSessions += 1
      return true
    },
    forget: (_sid, opts) => {
      if (opts?.expectedSession?.acpSessionId === 'acp-late-1') forgottenLateSessions += 1
    },
    close: async () => {},
  }

  let mcpCreates = 0
  let mcpCloses = 0
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'perproc', name: 'PerProc ACP', command: 'x', args: [], sessionPerProcess: true, supportsSecretEnv: true }],
    findExecutable: p => p,
    secretEnvForSession: () => ({}),
    spawnEngine: () => engine,
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [{ name: 'dummy_tool', description: 'd', parameters: {} }],
  })
  t.after(() => adapter.dispose())
  // Intercept ensureMcp so we can assert fresh LoopbackMcp cleanup deterministically.
  adapter.ensureMcp = async (live) => {
    if (live.mcp !== undefined) return live.mcp
    mcpCreates += 1
    const fakeMcp = {
      url: 'http://127.0.0.1:1/mcp',
      close() { mcpCloses += 1 },
    }
    live.mcp = fakeMcp
    return fakeMcp
  }

  // Case A (P1-1): Leader aborts mid-open -> follower MUST wait for open1 + lateSession teardown before calling engine.open() again.
  const live = await adapter.liveFor({ sessionId: 's-r5-p1', provider: 'local-acp-perproc', model: 'default' }, 'workspace-write')
  const leaderAbort = new AbortController()
  const pLeader = adapter.openLiveSession(live, 's-r5-p1', { messages: [] }, { signal: leaderAbort.signal })
  await open1Started.promise
  const pFollower = adapter.openLiveSession(live, 's-r5-p1', { messages: [] }, {})
  await delay(10)
  leaderAbort.abort(new Error('leader cancelled'))
  await assert.rejects(pLeader, /leader cancelled/)
  await delay(30)
  assert.equal(openCalls, 1, 'follower must NOT launch a duplicate engine.open() while aborted leader openAttempt is still in flight')
  assert.equal(maxConcurrentOpens, 1)

  // Now fail the second open (P2) to prove follower cleans up the leader-created fresh LoopbackMcp!
  failSecondOpen = true
  releaseOpen1()
  await open2Started.promise
  await assert.rejects(pFollower, /second open failed/)
  assert.equal(openCalls, 2)
  assert.equal(maxConcurrentOpens, 1, 'engine.open() calls never overlapped')
  assert.equal(closedLateSessions, 1, 'aborted leader lateSession was closed before follower opened')
  assert.equal(forgottenLateSessions, 1, 'aborted leader lateSession was forgotten before follower opened')
  assert.equal(mcpCreates, 1)
  assert.equal(mcpCloses, 1, 'fresh LoopbackMcp created by aborted leader was closed when follower open failed (no leak)')
  assert.equal(live.mcp, undefined)
})

test('PR4188 R5 P1-2: closeLive() / secretsChanged() awaits in-flight openPromise for single non-shared-ACP session (stillUsed === false)', async (t) => {
  let granted = true
  let releaseOpen
  const openEntered = Promise.withResolvers()
  const events = []
  const engine = {
    open: async () => {
      events.push('open-start')
      openEntered.resolve()
      await new Promise(resolve => { releaseOpen = resolve })
      events.push('open-resolved')
      return { acpSessionId: 'late-single', resumed: false, next: () => new Promise(() => {}) }
    },
    abortSession: () => { events.push('abortSession') },
    closeSession: async () => { events.push('closeSession'); return true },
    forget: (_sid, opts) => { events.push(opts?.expectedSession ? 'forget-late' : 'forget-pre') },
    close: async () => { events.push('engine-close') },
  }
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'single', name: 'Single ACP', command: 'x', args: [], sessionPerProcess: true, supportsSecretEnv: true }],
    findExecutable: p => p,
    secretEnvForSession: () => (granted ? { DSH_SECRET_ENV_PROBE: 'v1' } : {}),
    spawnEngine: () => engine,
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  // Single active session on engine -> stillUsed is FALSE inside closeLive().
  const live = await adapter.liveFor({ sessionId: 's-single', provider: 'local-acp-single', model: 'default' }, 'workspace-write')
  const openP = adapter.openLiveSession(live, 's-single', { messages: [] }, {})
  await openEntered.promise

  // Revoke secret while single session is mid-open: secretsChanged() MUST NOT resolve before openPromise settles and lateSession tears down!
  granted = false
  let secretsChangedDone = false
  const scP = adapter.secretsChanged().then(() => {
    secretsChangedDone = true
    events.push('secretsChanged-resolved')
  })
  await delay(40)
  assert.equal(secretsChangedDone, false, 'secretsChanged() must wait for single-session non-shared-ACP openPromise')
  assert.equal(live._closeLiveAwaitsOpen, true)

  releaseOpen()
  await scP
  await assert.rejects(openP)
  assert.ok(events.indexOf('closeSession') !== -1, 'lateSession was closed')
  assert.ok(events.indexOf('closeSession') < events.indexOf('secretsChanged-resolved'), 'lateSession teardown completed BEFORE secretsChanged() resolved')
})

test('PR4188 R5 P1-3: ACP compact() blocked in waitForPrompt() aborts pre-wire on secret revocation and never dispatches /compact to old worker', async (t) => {
  let version = 'v1'
  const acpMod = await import('../src/host/local-agents/acp.js')
  const { AcpEngine } = acpMod
  const compactPrompts = []

  // Build an AcpEngine backed by fake peers where worker 1 has a pending cancelled prompt
  // holding waitForPrompt() when compact() is called.
  const releaseCancelAck = Promise.withResolvers()
  const compactEnteredWait = Promise.withResolvers()
  const makeFakePeer = (tag, getSession) => ({
    closeError: undefined,
    notify: () => {},
    request: async (method, params) => {
      if (method === 'session/prompt') {
        compactPrompts.push({ tag, prompt: params.prompt })
        const sess = getSession()
        sess?.push({ type: 'compaction', status: 'started' })
        sess?.push({ type: 'compaction', status: 'completed' })
        return { stopReason: 'end_turn' }
      }
      return {}
    },
    close: async () => {},
  })

  let openCount = 0
  const savedRecords = { 's-compact-r5': { route: 'local-acp-comp', cliSessionId: 'cli-c1', cwd: tmpdir() } }
  const makeEngine = () => {
    const eng = new AcpEngine({ id: 'comp', name: 'Comp ACP', command: 'x', args: [], sessionPerProcess: true, supportsSecretEnv: true }, { warn: () => {} })
    eng.catalog.commands = ['compact']
    eng.ensure = async () => eng.peer
    eng.open = async (_sid, args) => {
      openCount += 1
      const ver = args.env?.DSH_SECRET_ENV_PROBE ?? 'none'
      let session
      const peer = makeFakePeer(`${openCount}:${ver}`, () => session)
      eng.peer = peer
      const queue = []
      const waiters = []
      session = {
        acpSessionId: 'cli-c1',
        dshSessionId: 's-compact-r5',
        resumed: true,
        _peer: peer,
        requiredPreset: () => 'workspace-write',
        push(ev) {
          if (waiters.length > 0) waiters.shift()(ev)
          else queue.push(ev)
        },
        next() {
          if (queue.length > 0) return Promise.resolve(queue.shift())
          return new Promise(resolve => waiters.push(resolve))
        },
      }
      if (openCount === 1) {
        // Hold waitForPrompt() on a cancelled previous prompt so compact() pauses pre-wire.
        session.promptTurn = { cancelled: true, controller: new AbortController() }
        session.pendingPrompt = releaseCancelAck.promise
      }
      eng.sessions.set('s-compact-r5', session)
      return session
    }
    const origWait = eng.waitForPrompt.bind(eng)
    eng.waitForPrompt = async (session, sig) => {
      if (session.pendingPrompt === releaseCancelAck.promise) compactEnteredWait.resolve()
      return origWait(session, sig)
    }
    eng.holdMode = async () => {}
    eng.modeHeld = () => true
    eng.closeSession = async () => true
    eng.forget = () => {}
    eng.close = async () => {}
    return eng
  }

  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'comp', name: 'Comp ACP', command: 'x', args: [], sessionPerProcess: true, supportsSecretEnv: true }],
    findExecutable: p => p,
    secretEnvForSession: () => ({ DSH_SECRET_ENV_PROBE: version }),
    spawnEngine: makeEngine,
    record: sid => savedRecords[sid],
    saveRecord: (sid, rec) => { savedRecords[sid] = rec },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  // Warm the session on v1 first, then start compact() which pauses in waitForPrompt().
  const live1 = await adapter.liveFor({ sessionId: 's-compact-r5', provider: 'local-acp-comp', model: 'default' }, 'workspace-write')
  await adapter.openFor(live1, 's-compact-r5')
  assert.equal(openCount, 1)

  const compactP = adapter.compact('s-compact-r5', AbortSignal.timeout(10_000))
  await compactEnteredWait.promise
  assert.ok(live1.preDispatchAbort, 'compact() installed live.preDispatchAbort before waitForPrompt()')

  // Rotate secret v1 -> v2 while compact() is waiting for cancel ack, then release cancel ack.
  version = 'v2'
  const scP = adapter.secretsChanged()
  releaseCancelAck.resolve()

  const result = await compactP
  await scP
  assert.equal(result, 'done', 'compact() transparently retried on replacement v2 worker')
  assert.equal(compactPrompts.some(p => p.tag === '1:v1'), false, 'old v1 worker MUST NEVER receive /compact session/prompt after secret revocation')
  assert.equal(compactPrompts.some(p => p.tag === '2:v2'), true, 'replacement v2 worker received /compact session/prompt')
})
