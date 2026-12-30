import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-registry-native'
import * as PtcToolExecutor from '@deepseek-ai/dsh-tool-registry-ptc'
import { createTestAgent, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LAZY_MCP_CATALOG_SECTION, install as installMcpLazy } from '../src/host/mcp-lazy.js'
import { install as installTools } from '../src/host/tools.js'

const makeSeed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Coder', role: 'Worker', sessionId: 'b', createdAt: 2 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

function provideStubPtcRuntime(ctx) {
  ctx.provide('ptcRuntime', {
    language: 'typescript',
    programFormat: 'function-body',
    retainsState: false,
    async execute() {
      return { output: [], value: null }
    },
    async release() {},
  })
}

async function createRealHarness(t, { rootMode = 'native', connectorOffFor } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mcp-lazy-ptc-'))
  const root = new Context()
  provideStubPtcRuntime(root)
  await mountAgentLoopTestDependencies(root, { tools: { mode: rootMode } })

  const seenRequests = []
  class CaptureAdapter extends LlmAdapter {
    async *stream(options) {
      const systemMessageTexts = (options.messages ?? [])
        .filter(msg => msg?.role === 'system')
        .map(msg => (typeof msg.content === 'string'
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.map(block => (typeof block?.text === 'string' ? block.text : '')).join('\n')
            : ''))
      const systemMessages = systemMessageTexts.join('\n')
      seenRequests.push({
        sessionId: options.sessionId,
        system: [typeof options.system === 'string' ? options.system : '', systemMessages].filter(Boolean).join('\n'),
        latestSystem: [typeof options.system === 'string' ? options.system : '', systemMessageTexts.at(-1) ?? ''].filter(Boolean).join('\n'),
        promptText: [typeof options.system === 'string' ? options.system : '', JSON.stringify(options.messages ?? [])].filter(Boolean).join('\n'),
        toolNames: (options.tools ?? []).map(tool => tool.name),
      })
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  root.llm.registerAdapter(['ptc-test'], new CaptureAdapter())
  await mountAgentLoopTestHarness(root)

  const state = makeSeed()
  const rt = {
    ctx: root,
    config: { home, diagnosticsFile: false, browserPlugin: false, github: false },
    state,
    teamTools: [],
    installed: true,
    chatOwners: new Map([['a', 'a'], ['b', 'b']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    isMain: id => state.mainBotIds.includes(id),
    selfOf: id => id,
    isBotSession: id => Object.hasOwn(state.bots, id),
    hiddenBuiltinTools: () => [],
    // Mirrors default `cordis.patch.yml` (`codeMode.enabled: false`): DS Bot's
    // QuickJS code-mode is off while the Bot uses DSH's built-in `ptc` preset.
    codeModeFor: () => 'off',
    ...(connectorOffFor ? { connectorOffFor } : {}),
    warn() {},
  }

  installTools(rt)
  installMcpLazy(rt)
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  root.tools.register(defineTool({
    name: 'mcp__github__get_issue',
    description: 'Fetch a GitHub issue by repository and number.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      number: { type: 'integer', required: true, description: 'Issue number' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      return args
    },
  }))

  root.tools.register(defineTool({
    name: 'mcp__github__list_prs',
    description: 'List pull requests in a GitHub repository.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
    },
    output: {
      schema: { type: 'array', items: { type: 'object', additionalProperties: true } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute() {
      return []
    },
  }))

  root.tools.register(defineTool({
    name: 'mcp__secret__read',
    description: 'Secret connector tool that must stay masked when disabled.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute() {
      return 'secret'
    },
  }))

  return { root, rt, seenRequests }
}

test('DSH PtcExecutor (preset-ptc) keeps mcp__* in tools:sdk, omits mcp_search/mcp_call, and injects no lazy catalog', async (t) => {
  const { root, rt, seenRequests } = await createRealHarness(t, {
    rootMode: 'ptc',
    connectorOffFor: botId => (botId === 'a' ? ['mcp__secret__'] : []),
  })

  const agent = await createTestAgent(root, SessionId('a'), { provider: 'ptc-test', model: 'test' })
  assert.equal(rt.isLazyMcpEnabled('a', agent), false, 'PTC agent disables lazy MCP with explicit scope')
  assert.equal(rt.isLazyMcpEnabled('a'), false, 'PTC agent disables lazy MCP via agent registry lookup')
  assert.equal(root.tools.get('mcp_search', agent), undefined, 'shareBotTools does not register mcp_search on PTC agent')
  assert.equal(root.tools.get('mcp_call', agent), undefined, 'shareBotTools does not register mcp_call on PTC agent')

  // Direct SystemPrompt.assemble contract check (real DSH 0.3 assemble flow).
  const toolStep = ToolStep.capture(root.tools, agent)
  const assembled = await root.systemPrompt.assemble({ agent, scope: agent, toolStep })
  const sdkSection = assembled.sections.find(section => section.name === 'tools:sdk')
  const ptcOnlySection = assembled.sections.find(section => section.name === 'tools:ptc-only')
  assert.ok(ptcOnlySection?.text?.includes('run_code'), 'tools:ptc-only section is active')
  assert.ok(sdkSection, 'tools:sdk section is present')
  assert.match(sdkSection.text, /mcp__github__get_issue/, 'tools:sdk keeps mcp__github__get_issue')
  assert.match(sdkSection.text, /mcp__github__list_prs/, 'tools:sdk keeps mcp__github__list_prs')
  assert.doesNotMatch(sdkSection.text, /\bmcp_search\b/, 'tools:sdk omits mcp_search')
  assert.doesNotMatch(sdkSection.text, /\bmcp_call\b/, 'tools:sdk omits mcp_call')
  // On DSH 0.3, a PTC root exposes only `[run_code]` via `getAll()`, so prefix masking
  // cannot enumerate arbitrary inherited MCP tool names; `ctx.tools.guard` still blocks execution.
  assert.match(
    root.tools.checkGuards({ agent, name: 'mcp__secret__read', arguments: {}, callId: 'c-secret', signal: new AbortController().signal })?.reason ?? '',
    /disabled for this Bot/,
    'per-Bot disabled connector stays blocked by tools.guard under PTC root',
  )
  assert.equal(
    assembled.sections.some(section => section.name === LAZY_MCP_CATALOG_SECTION),
    false,
    'mcp:__dsbot_catalog__ is not injected for PTC agent',
  )
  assert.deepEqual(
    assembled.tools.map(tool => tool.name),
    ['run_code'],
    'assembled provider tools expose only run_code',
  )

  // End-to-end turn through real AgentLoop.
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect GitHub issue' }] }))
  await agent.whenIdle()

  assert.equal(seenRequests.length, 1)
  assert.deepEqual(seenRequests[0].toolNames, ['run_code'])
  assert.match(seenRequests[0].system, /mcp__github__get_issue/, 'LLM system prompt retains mcp__github__get_issue in SDK')
  assert.doesNotMatch(seenRequests[0].system, /\bmcp_search\b/, 'LLM system prompt does not advertise mcp_search')
  assert.doesNotMatch(seenRequests[0].system, /\bmcp_call\b/, 'LLM system prompt does not advertise mcp_call')
  assert.doesNotMatch(seenRequests[0].system, /# Available MCP tools \(on-demand\)/, 'no contradictory on-demand MCP catalog')
})

test('mixed team: native root with per-agent PtcExecutor keeps lazy MCP on native Bot and full SDK on PTC Bot', async (t) => {
  const { root, rt, seenRequests } = await createRealHarness(t, { rootMode: 'native' })

  const nativeAgent = await createTestAgent(root, SessionId('a'), { provider: 'ptc-test', model: 'test' })
  const ptcAgent = await createTestAgent(root, SessionId('b'), { provider: 'ptc-test', model: 'test' })
  // Mount PtcExecutor only on Bot `b` (also exercises hot-switching after agent/created).
  await ptcAgent.ctx.plugin(PtcToolExecutor)

  assert.equal(rt.isLazyMcpEnabled('a', nativeAgent), true, 'native Bot keeps lazy MCP enabled')
  assert.equal(rt.isLazyMcpEnabled('b', ptcAgent), false, 'scoped PTC Bot disables lazy MCP')

  nativeAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Native turn' }] }))
  await nativeAgent.whenIdle()

  ptcAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'PTC turn' }] }))
  await ptcAgent.whenIdle()

  assert.equal(seenRequests.length, 2)
  const nativeReq = seenRequests[0]
  const ptcReq = seenRequests[1]

  assert.equal(nativeReq.toolNames.some(name => name.startsWith('mcp__')), false, 'native Bot still folds raw mcp__* schemas')
  assert.ok(nativeReq.toolNames.includes('mcp_search'), 'native Bot exposes mcp_search')
  assert.ok(nativeReq.toolNames.includes('mcp_call'), 'native Bot exposes mcp_call')
  assert.match(nativeReq.system, /# Available MCP tools \(on-demand\)/, 'native Bot receives on-demand MCP catalog')

  assert.deepEqual(ptcReq.toolNames, ['run_code'], 'PTC Bot exposes only run_code')
  assert.match(ptcReq.system, /mcp__github__get_issue/, 'PTC Bot SDK keeps mcp__github__get_issue')
  assert.doesNotMatch(ptcReq.system, /\bmcp_search\b/, 'PTC Bot strips stale mcp_search from tools:sdk on transition step')
  assert.doesNotMatch(ptcReq.system, /\bmcp_call\b/, 'PTC Bot strips stale mcp_call from tools:sdk on transition step')
  assert.doesNotMatch(ptcReq.system, /# Available MCP tools \(on-demand\)/, 'PTC Bot injects no lazy catalog')
  assert.equal(root.tools.get('mcp_search', ptcAgent), undefined, 'scopeTeamTools unregisters stale mcp_search on PTC Bot')
  assert.equal(root.tools.get('mcp_call', ptcAgent), undefined, 'scopeTeamTools unregisters stale mcp_call on PTC Bot')
})

test('mixed team reverse: PTC root with per-agent NativeToolExecutor still folds MCP on native Bot despite empty inherited PTC sections', async (t) => {
  const { root, rt, seenRequests } = await createRealHarness(t, { rootMode: 'ptc' })

  const nativeAgent = await createTestAgent(root, SessionId('a'), { provider: 'ptc-test', model: 'test' })
  await nativeAgent.ctx.plugin(NativeToolExecutor)
  // Re-sync scoped tools after executor override on `a` (native Bot now wants mcp_search/mcp_call).
  const ptcAgent = await createTestAgent(root, SessionId('b'), { provider: 'ptc-test', model: 'test' })

  assert.equal(rt.isLazyMcpEnabled('a', nativeAgent), true, 'native override under PTC root enables lazy MCP')
  assert.equal(rt.isLazyMcpEnabled('b', ptcAgent), false, 'PTC root Bot disables lazy MCP')

  // First turn triggers scopeTeamTools -> hideBotUnusedTools so mcp_search/mcp_call register;
  // second turn exercises full steady-state lazy folding under PTC root with empty inherited sections.
  nativeAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Warm native override' }] }))
  await nativeAgent.whenIdle()
  nativeAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Steady native override' }] }))
  await nativeAgent.whenIdle()

  ptcAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'PTC root turn' }] }))
  await ptcAgent.whenIdle()

  const steadyNativeReq = seenRequests[1]
  const ptcReq = seenRequests[2]

  assert.equal(steadyNativeReq.toolNames.some(name => name.startsWith('mcp__')), false, 'native override folds raw mcp__* tools')
  assert.ok(steadyNativeReq.toolNames.includes('mcp_search'), 'native override exposes mcp_search')
  assert.ok(steadyNativeReq.toolNames.includes('mcp_call'), 'native override exposes mcp_call')
  assert.match(steadyNativeReq.promptText, /# Available MCP tools \(on-demand\)/, 'empty inherited tools:ptc-only/tools:sdk sections do not block native lazy catalog')

  assert.deepEqual(ptcReq.toolNames, ['run_code'])
  assert.match(ptcReq.system, /mcp__github__get_issue/)
  assert.doesNotMatch(ptcReq.promptText, /# Available MCP tools \(on-demand\)/)
})

test('defense-in-depth: live latched native session switching to PtcExecutor retires latch/catalog, and section fallback handles mocks without selectExecutor', async (t) => {
  const { root, seenRequests } = await createRealHarness(t, { rootMode: 'native' })

  // Turn 1: native Bot latches lazy MCP catalog.
  const agent = await createTestAgent(root, SessionId('a'), { provider: 'ptc-test', model: 'test' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 1 native' }] }))
  await agent.whenIdle()
  assert.match(seenRequests[0].system, /# Available MCP tools \(on-demand\)/, 'Turn 1 latches lazy catalog')

  // Switch live agent to PtcExecutor before Turn 2.
  // DSH 0.3 keeps Turn 1's committed node-0 system message immutable and appends
  // Turn 2's updated sections as the latest system message; check both the latest
  // system update and a fresh `systemPrompt.assemble()` snapshot.
  await agent.ctx.plugin(PtcToolExecutor)
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 2 PTC' }] }))
  await agent.whenIdle()
  assert.deepEqual(seenRequests[1].toolNames, ['run_code'])
  assert.match(seenRequests[1].latestSystem, /mcp__github__get_issue/, 'Turn 2 restores mcp__github__get_issue in tools:sdk')
  assert.doesNotMatch(seenRequests[1].latestSystem, /\bmcp_search\b/, 'Turn 2 omits mcp_search from tools:sdk')
  assert.doesNotMatch(seenRequests[1].latestSystem, /\bmcp_call\b/, 'Turn 2 omits mcp_call from tools:sdk')
  assert.doesNotMatch(seenRequests[1].latestSystem, /# Available MCP tools \(on-demand\)/, 'Turn 2 clears previously pinned lazy catalog from system prompt')
  const postSwitchAssembled = await root.systemPrompt.assemble({ agent, scope: agent, toolStep: ToolStep.capture(root.tools, agent) })
  assert.equal(
    postSwitchAssembled.sections.some(section => section.name === LAZY_MCP_CATALOG_SECTION && section.text.trim() !== ''),
    false,
    'freshly assembled Turn 2 prompt carries no non-empty lazy catalog section',
  )

  // Lightweight mock host without `ctx.tools.selectExecutor`: `foldLazyMcpAssembly`
  // treats non-empty `tools:ptc-only`/`tools:sdk` sections as PTC even when `assembled.tools` is omitted,
  // while ignoring empty inherited section placeholders.
  const mockRt = {
    ctx: {
      tools: {},
      effect: () => () => {},
    },
    config: {},
    state: makeSeed(),
    teamTools: [],
    isBotSession: id => id === 'a',
    selfOf: id => id,
    botOf: () => ({ id: 'a' }),
    codeModeFor: () => 'off',
  }
  installMcpLazy(mockRt)

  const ptcFolded = mockRt.foldLazyMcpAssembly(
    { id: 'a' },
    'a',
    {
      sections: [
        { name: 'tools:ptc-only', text: '`run_code` is the only tool you can call directly.' },
        { name: 'tools:sdk', text: 'declare const tools: { mcp__github__get_issue(): Promise<unknown> }' },
      ],
    },
    undefined,
    { active: true, mcpTools: [{ name: 'mcp__github__get_issue', description: 'Fetch issue' }] },
  )
  assert.equal(
    ptcFolded.sections.some(section => section.name === LAZY_MCP_CATALOG_SECTION),
    false,
    'non-empty tools:ptc-only/tools:sdk suppresses lazy catalog even without selectExecutor or assembled.tools',
  )

  const nativeWithEmptyPlaceholder = mockRt.foldLazyMcpAssembly(
    { id: 'a' },
    'a',
    {
      sections: [
        { name: 'tools:ptc-only', text: '' },
        { name: 'tools:sdk', text: '' },
      ],
    },
    undefined,
    { active: true, mcpTools: [{ name: 'mcp__github__get_issue', description: 'Fetch issue' }] },
  )
  assert.equal(
    nativeWithEmptyPlaceholder.sections.some(section => section.name === LAZY_MCP_CATALOG_SECTION && section.text.includes('mcp__github__get_issue')),
    true,
    'empty tools:ptc-only/tools:sdk placeholders do not suppress lazy catalog',
  )
})
