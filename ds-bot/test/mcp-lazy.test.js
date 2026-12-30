import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { HarnessError, LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createTestAgent, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import { LAZY_MCP_TOOLS } from '../src/host/constants.js'
import { install as installMcpCalls } from '../src/host/mcp-calls.js'
import {
  LAZY_MCP_CATALOG_SECTION,
  install as installMcpLazy,
  isMcpToolName,
  parseMcpToolName,
  rejectMcpCallTarget,
  renderLazyMcpCatalog,
  searchMcpTools,
} from '../src/host/mcp-lazy.js'
import { install as installTools } from '../src/host/tools.js'
import { fakeContext } from './fake-ctx.js'

const makeSeed = (extra = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Worker', role: 'Worker', sessionId: 'b', createdAt: 2 },
    ...extra.bots,
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: extra.prefs ?? {},
  revision: 0,
})

const makeLargeMcpTools = (server, count) => Array.from({ length: count }, (_, index) => ({
  name: `mcp__${server}__action_${String(index).padStart(2, '0')}`,
  description: `Perform ${server} operation #${index} with detailed filters, pagination, sorting, and metadata controls.`,
  parameters: {
    type: 'object',
    properties: {
      owner: { type: 'string', description: 'Organization or workspace identifier owning the target resource' },
      repo: { type: 'string', description: 'Repository or project slug to query or mutate' },
      query: { type: 'string', description: 'Search query string supporting structured filter syntax' },
      state: { oneOf: [{ type: 'string', enum: ['open', 'closed', 'all'] }, { type: 'null' }], description: 'Lifecycle filter' },
      labels: { type: 'array', items: { type: 'string' }, description: 'Tag names to filter by' },
      page: { type: 'integer', description: '1-based page number' },
      per_page: { type: 'integer', description: 'Results per page (1..100)' },
    },
    required: ['owner', 'repo'],
  },
}))

function startFakeHost(t, { seed = makeSeed(), config = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mcp-lazy-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, diagnosticsFile: false, browserPlugin: false, github: false, ...config })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const assembleHook = ctx.listeners.get('system-prompt/assemble').find(fn => fn.name === 'scopeTeamTools')
  assert.ok(assembleHook, 'scopeTeamTools listener must be installed')
  return { home, ctx, rt, assembleHook }
}

test('pure helpers: parseMcpToolName, renderLazyMcpCatalog, and searchMcpTools', () => {
  assert.equal(isMcpToolName('mcp__github__list_issues'), true)
  assert.equal(isMcpToolName('read'), false)
  assert.deepEqual(parseMcpToolName('mcp__github__list_issues'), { server: 'github', tool: 'list_issues' })
  assert.deepEqual(parseMcpToolName('mcp__dsbp-playwright__browser__click'), { server: 'dsbp-playwright', tool: 'browser__click' })
  assert.equal(parseMcpToolName('list_bots'), null)

  const tools = [
    ...makeLargeMcpTools('github', 30),
    ...makeLargeMcpTools('linear', 5),
    ...makeLargeMcpTools('dsbp-playwright', 4),
  ]

  const catalog = renderLazyMcpCatalog(tools)
  assert.match(catalog, /# Available MCP tools \(on-demand\)/)
  assert.match(catalog, /- dsbp-playwright \(4 tools\):/)
  assert.match(catalog, /- github \(30 tools\): .*\(\+18 more; use mcp_search with server="github"\)/)
  assert.match(catalog, /- linear \(5 tools\):/)
  // Deterministic across input order permutations.
  assert.equal(renderLazyMcpCatalog([...tools].reverse()), catalog)

  // Search with no args returns grouped overview.
  const overview = searchMcpTools(tools, {})
  assert.match(overview, /Available MCP tools \(39 across 3 servers\):/)

  // Search by server without dsbp- prefix matches plugin server `dsbp-playwright`.
  const byPlugin = searchMcpTools(tools, { server: 'playwright' })
  assert.match(byPlugin, /Found 4 MCP tools:/)
  assert.match(byPlugin, /### mcp__dsbp-playwright__action_00/)
  assert.match(byPlugin, /Parameters: \{/)
  // Preserves union variants (oneOf) instead of stripping branches via plainToolSchema.
  assert.match(byPlugin, /"oneOf"/)

  // Preserves $defs/$ref expansion, const, allOf, and discriminated oneOf branches.
  const complexTool = {
    name: 'mcp__fastmcp__create_filter',
    description: 'Create a typed filter',
    parameters: {
      type: 'object',
      $defs: {
        Range: { type: 'object', properties: { min: { type: 'number' }, max: { type: 'number' } }, required: ['min'] },
      },
      properties: {
        range: { $ref: '#/$defs/Range' },
        mode: { oneOf: [{ type: 'object', properties: { kind: { const: 'exact' }, value: { type: 'string' } } }, { type: 'object', properties: { kind: { const: 'regex' }, pattern: { type: 'string' } } }] },
      },
      required: ['range', 'mode'],
    },
  }
  const complexOut = searchMcpTools([complexTool], { names: ['mcp__fastmcp__create_filter'] })
  assert.match(complexOut, /"min":\{"type":"number"\}/, '$ref/$defs is inlined without stripping nested properties')
  assert.match(complexOut, /"const":"exact"/, 'discriminated union first const branch preserved')
  assert.match(complexOut, /"const":"regex"/, 'discriminated union second const branch preserved')

  // Large server match returns compact summary with required* keys.
  const large = searchMcpTools(tools, { server: 'github' })
  assert.match(large, /Found 30 MCP tools \(showing first 15\):/)
  assert.match(large, /\[owner\*, repo\*, query/)
  assert.match(large, /Call `mcp_search` with `names: \[\.\.\.\]`/)

  // Exact `names` lookup returns full flattened schema and suggests close matches for typos.
  const exact = searchMcpTools(tools, { names: ['mcp__github__action_00', 'action_01'] })
  assert.match(exact, /### mcp__github__action_00/)
  assert.match(exact, /Parameters: \{"type":"object"/)
  assert.match(exact, /Not found: action_01 \(did you mean: .*action_01/)
})

test('lazy MCP folding dramatically reduces tools schema payload and hides meta tools when no MCP tools exist', async (t) => {
  const { rt, assembleHook } = startFakeHost(t)
  await rt.load()

  const botAgent = {
    id: 'a',
    session: { id: 'a' },
    ctx: {
      tools: { register: () => () => {}, restrict: () => () => {} },
      effect: () => {},
      on: () => () => {},
    },
  }

  // 1. Bot with NO MCP tools: zero meta tools, zero catalog section.
  const coreTools = [
    { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'list_bots', description: 'List bots', parameters: { type: 'object', properties: {} } },
  ]
  const emptyAssembled = await assembleHook(
    { tools: coreTools, sections: [] },
    { agent: botAgent },
    async () => ({ tools: [...coreTools, ...LAZY_MCP_TOOLS.map(name => ({ name, description: name, parameters: {} }))], sections: [] }),
  )
  assert.deepEqual(emptyAssembled.tools.map(tool => tool.name), ['read', 'list_bots'])
  assert.equal(emptyAssembled.sections.some(s => s.name === LAZY_MCP_CATALOG_SECTION), false)

  // 2. Bot with 60 MCP tools across 3 servers: all 60 folded into mcp_search + mcp_call + compact catalog.
  const mcpTools = [
    ...makeLargeMcpTools('github', 30),
    ...makeLargeMcpTools('linear', 20),
    ...makeLargeMcpTools('notion', 10),
  ]
  const eagerInput = [...coreTools, ...mcpTools]
  const eagerBytes = Buffer.byteLength(JSON.stringify(eagerInput), 'utf8')

  const folded = await assembleHook(
    { tools: eagerInput, sections: [] },
    { agent: botAgent },
    async () => ({ tools: eagerInput, sections: [] }),
  )
  const foldedNames = folded.tools.map(tool => tool.name)
  assert.equal(foldedNames.some(name => name.startsWith('mcp__')), false, 'no raw mcp__* schemas remain in assembled.tools')
  assert.ok(foldedNames.includes('read'))
  assert.ok(foldedNames.includes('list_bots'))
  assert.ok(foldedNames.includes('mcp_search'))
  assert.ok(foldedNames.includes('mcp_call'))

  const catalogSection = folded.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)
  assert.ok(catalogSection, 'compact catalog section is injected')
  assert.equal(catalogSection.interpolate, false)
  assert.match(catalogSection.text, /github \(30 tools\)/)
  assert.match(catalogSection.text, /linear \(20 tools\)/)
  assert.match(catalogSection.text, /notion \(10 tools\)/)

  const foldedBytes = Buffer.byteLength(JSON.stringify(folded.tools), 'utf8') + Buffer.byteLength(catalogSection.text, 'utf8')
  assert.ok(
    foldedBytes < eagerBytes * 0.15,
    `expected >85% payload reduction (eager=${eagerBytes}B, folded=${foldedBytes}B)`,
  )
})

test('prefix cache stability: slow MCP arrival and transient disconnect keep tools header and node-0 catalog stable', async (t) => {
  const { rt, assembleHook } = startFakeHost(t)
  await rt.load()

  let committed = false
  const botAgent = {
    id: 'a',
    session: {
      id: 'a',
      surface: { get nodes() { return committed ? [0] : [] } },
      eventAt: seq => (seq === 0 && committed ? { type: 'system/message' } : undefined),
    },
    ctx: {
      tools: { register: () => () => {}, restrict: () => () => {} },
      effect: () => {},
      on: () => () => {},
    },
  }

  const core = [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }]
  const githubTools = makeLargeMcpTools('github', 10)
  const linearTools = makeLargeMcpTools('linear', 8)

  // Step 1: before node 0 commits, establishes baseline with GitHub.
  const step1 = await assembleHook(
    { tools: [...core, ...githubTools], sections: [], contexts: [] },
    { agent: botAgent },
    async () => ({ tools: [...core, ...githubTools], sections: [], contexts: [] }),
  )
  const step1Catalog = step1.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text
  assert.ok(step1Catalog?.includes('github (10 tools)'))
  const step1ToolNames = step1.tools.map(tool => tool.name)
  committed = true

  // Step 2: slow Linear MCP connects mid-session.
  // tools array stays identical; node-0 catalog stays byte-identical; update routes to trailing deferred context.
  const step2 = await assembleHook(
    { tools: [...core, ...githubTools, ...linearTools], sections: [], contexts: [] },
    { agent: botAgent },
    async () => ({ tools: [...core, ...githubTools, ...linearTools], sections: [], contexts: [] }),
  )
  assert.deepEqual(step2.tools.map(tool => tool.name), step1ToolNames, 'tools header is unchanged when slow MCP connects')
  assert.equal(
    step2.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text,
    step1Catalog,
    'node-0 catalog text stays byte-identical to preserve prefix cache',
  )
  const deferred = step2.contexts?.find(c => c.name === `deferred-section:${LAZY_MCP_CATALOG_SECTION}`)
  assert.ok(deferred, 'newly connected MCP server is delivered via trailing runtime context')
  assert.match(deferred.text, /linear \(8 tools\)/)

  // Step 3: transient disconnect drops MCP tools for one step.
  // Session latch keeps mcp_search/mcp_call in tools header and pinner keeps baseline catalog during grace window.
  const step3 = await assembleHook(
    { tools: [...core], sections: [], contexts: [] },
    { agent: botAgent },
    async () => ({ tools: [...core], sections: [], contexts: [] }),
  )
  assert.deepEqual(step3.tools.map(tool => tool.name), step1ToolNames, 'transient disconnect does not remove lazy MCP tools from header')
  assert.equal(
    step3.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text,
    step1Catalog,
    'transient disconnect keeps pinned baseline catalog during grace window',
  )
})

test('opt-out, code-mode coexistence, local CLI, and Classic session exemptions', async (t) => {
  const { rt, assembleHook } = startFakeHost(t, {
    seed: makeSeed({
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'a', createdAt: 1 },
        eager: { id: 'eager', name: 'Eager', role: 'Eager', sessionId: 'eager', mcpToolLoading: 'eager', createdAt: 2 },
      },
    }),
  })
  await rt.load()

  const mcpTool = makeLargeMcpTools('github', 2)
  const makeAgent = id => ({
    id,
    session: { id },
    ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, effect: () => {}, on: () => () => {} },
  })

  // 1. Per-Bot `mcpToolLoading: 'eager'` passes raw MCP tools through untouched.
  const eagerRes = await assembleHook(
    { tools: mcpTool, sections: [] },
    { agent: makeAgent('eager') },
    async () => ({ tools: mcpTool, sections: [] }),
  )
  assert.deepEqual(eagerRes.tools.map(tool => tool.name), mcpTool.map(tool => tool.name))
  assert.equal(eagerRes.sections.some(s => s.name === LAZY_MCP_CATALOG_SECTION), false)

  // 2. Code-mode active (`run_code` present) skips lazy MCP folding and omits mcp_search/mcp_call.
  const codeModeTools = [{ name: 'run_code' }, { name: 'mcp_search' }, { name: 'mcp_call' }, ...mcpTool]
  const codeRes = await assembleHook(
    { tools: codeModeTools, sections: [] },
    { agent: makeAgent('a') },
    async () => ({ tools: codeModeTools, sections: [] }),
  )
  assert.deepEqual(codeRes.tools.map(tool => tool.name), ['run_code', ...mcpTool.map(tool => tool.name)])

  // 3. Classic (non-Bot) DSH session passes through untouched.
  const classicRes = await assembleHook(
    { tools: mcpTool, sections: [] },
    { agent: makeAgent('classic-session') },
    async () => ({ tools: mcpTool, sections: [] }),
  )
  assert.deepEqual(classicRes.tools.map(tool => tool.name), mcpTool.map(tool => tool.name))
})

test('real DSH agentLoop end-to-end: folded MCP schemas, mcp_search, mcp_call through pipeline, mcp-calls log, images, validation hint, security guards, and direct-call compat', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mcp-lazy-e2e-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeSeed()))

  const root = new Context()
  await mountAgentLoopTestDependencies(root)

  const emitToolCall = (index, id, name, argsObj) => {
    const raw = JSON.stringify(argsObj)
    return [
      { type: 'tool-call-delta', index, id, name, argumentsDelta: raw },
      { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: raw } },
    ]
  }

  const seenRequests = []
  let stepIndex = 0
  class ScriptedAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text', 'image'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      seenRequests.push({
        toolNames: (options.tools ?? []).map(tool => tool.name),
        toolsBytes: Buffer.byteLength(JSON.stringify(options.tools ?? []), 'utf8'),
        system: options.system ?? '',
        messages: options.messages,
      })
      stepIndex += 1
      if (stepIndex === 1) {
        // Step 1: discover GitHub tools via mcp_search.
        for (const chunk of emitToolCall(0, 'c1', 'mcp_search', { server: 'github', query: 'issue' })) yield chunk
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (stepIndex === 2) {
        // Step 2: invoke MCP tools via mcp_call (verify text + rich image content + mcp-calls logging).
        for (const chunk of emitToolCall(0, 'c2', 'mcp_call', { name: 'mcp__github__get_issue', arguments: { owner: 'Fei-Craft', repo: 'DS-Bot', number: 4453 } })) yield chunk
        for (const chunk of emitToolCall(1, 'c2-img', 'mcp_call', { name: 'mcp__playwright__screenshot', arguments: {} })) yield chunk
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (stepIndex === 3) {
        // Step 3: silent direct-call compatibility (calling folded mcp__* directly without mcp_call still works).
        for (const chunk of emitToolCall(0, 'c3', 'mcp__github__get_issue', { owner: 'Fei-Craft', repo: 'DS-Bot', number: 1341 })) yield chunk
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (stepIndex === 4) {
        // Step 4: invalid args via mcp_call returns schema hint; blocked connector via mcp_call is refused; non-mcp tool is refused.
        for (const chunk of emitToolCall(0, 'c4-bad-args', 'mcp_call', { name: 'mcp__github__get_issue', arguments: { owner: 'Fei-Craft' } })) yield chunk
        for (const chunk of emitToolCall(1, 'c4-denied', 'mcp_call', { name: 'mcp__secret__read', arguments: {} })) yield chunk
        for (const chunk of emitToolCall(2, 'c4-non-mcp', 'mcp_call', { name: 'list_bots', arguments: {} })) yield chunk
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'text-delta', index: 0, text: 'Done.' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done.' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['lazy-test'], new ScriptedAdapter())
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
    warn() {},
  }
  installTools(rt)
  installMcpCalls(rt)
  installMcpLazy(rt)
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  // Register 25 GitHub MCP tools + 1 disabled "secret" connector MCP tool on global ctx.tools.
  const executedIssues = []
  root.tools.register(defineTool({
    name: 'mcp__github__get_issue',
    description: 'Fetch a GitHub issue with optional attachment preview.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      number: { type: 'integer', required: true, description: 'Issue number' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [
        { type: 'text', text: `Issue #${value.number} in ${value.owner}/${value.repo}` },
      ],
    },
    async execute(args) {
      executedIssues.push(args)
      return args
    },
  }))
  root.tools.register(defineTool({
    name: 'mcp__playwright__screenshot',
    description: 'Capture a page screenshot.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: () => [
        { type: 'text', text: 'Captured viewport' },
        { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
      ],
    },
    async execute() { return { ok: true } },
  }))
  for (let i = 0; i < 24; i += 1) {
    root.tools.register(defineTool({
      name: `mcp__github__extra_${String(i).padStart(2, '0')}`,
      description: `Extra GitHub operation ${i} with many parameters.`,
      parameters: {
        owner: { type: 'string', required: true, description: 'Owner' },
        repo: { type: 'string', required: true, description: 'Repo' },
        payload: { type: 'string', description: 'Payload body' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      async execute() { return 'ok' },
    }))
  }
  let secretCalled = false
  root.tools.register(defineTool({
    name: 'mcp__secret__read',
    description: 'Disabled connector tool',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { secretCalled = true; return 'leaked' },
  }))

  // Disable `secret` connector for Bot `a`.
  rt.connectorOffFor = botId => (botId === 'a' ? ['mcp__secret__'] : [])

  const agent = await createTestAgent(root, SessionId('a'), { provider: 'lazy-test', model: 'test' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check issue 4453' }] }))
  await agent.whenIdle()

  assert.equal(seenRequests.length, 5)

  // Every single request sent to the LLM excluded raw mcp__* schemas and kept mcp_search + mcp_call.
  for (const req of seenRequests) {
    assert.equal(req.toolNames.some(name => name.startsWith('mcp__')), false, 'no raw mcp__* tool schemas sent to LLM')
    assert.ok(req.toolNames.includes('mcp_search'))
    assert.ok(req.toolNames.includes('mcp_call'))
  }
  // Tool list stayed byte-identical across all 5 steps (prefix cache safe).
  for (let i = 1; i < seenRequests.length; i += 1) {
    assert.deepEqual(seenRequests[i].toolNames, seenRequests[0].toolNames)
  }

  // Disabled connector `secret` never appeared in catalog or executed.
  const firstSystem = JSON.stringify(seenRequests[0].messages) + seenRequests[0].system
  assert.match(firstSystem, /# Available MCP tools \(on-demand\)/)
  assert.match(firstSystem, /github \(25 tools\)/)
  assert.doesNotMatch(firstSystem, /mcp__secret__read/)
  assert.equal(secretCalled, false, 'disabled connector tool must never execute via mcp_call')

  // Both mcp_call (step 2) and direct-call compat (step 3) executed the real MCP tool!
  assert.deepEqual(executedIssues, [
    { owner: 'Fei-Craft', repo: 'DS-Bot', number: 4453 },
    { owner: 'Fei-Craft', repo: 'DS-Bot', number: 1341 },
  ])

  // MCP call log (`mcp-calls.js`) captured both nested mcp_call and direct call.
  const log = rt.mcpCalls.read({ server: 'github' })
  assert.ok(log.entries.some(entry => entry.tool === 'get_issue' && entry.nested === true && entry.status === 'ok'))
  assert.ok(log.entries.some(entry => entry.tool === 'get_issue' && entry.nested === undefined && entry.status === 'ok'))

  // Inspect step 5 messages (carrying step 2..4 tool results) for rich content and error guidance.
  const imgResultMsg = seenRequests[4].messages.find(msg => msg.role === 'tool' && msg.toolCallId === 'c2-img')
  assert.ok(imgResultMsg, 'screenshot mcp_call tool result is present')
  assert.ok(
    imgResultMsg.content.some(block => block.type === 'image' && block.mediaType === 'image/png'),
    'mcp_call preserves rich image content blocks from underlying MCP tools',
  )
  const lastMsgsText = JSON.stringify(seenRequests[4].messages)
  assert.match(lastMsgsText, /Expected parameters for mcp__github__get_issue/, 'invalid args error attaches expected parameter schema')
  assert.match(lastMsgsText, /disabled for this Bot/, 'disabled connector refused cleanly')
  assert.match(lastMsgsText, /only invokes MCP tools/, 'non-MCP tool refused cleanly')
})

test('review regressions: blocked plugin MCP never leaks or latches, Path 1 strips unlisted meta tools, search honors limit & underscored servers, and DSH 0.3 reject object shape succeeds', async (t) => {
  // 1. searchMcpTools: limit enforced across exact `names` and unfiltered overview,
  //    and underscored DSH profile server names (`work__docs`, `team_`) match accurately.
  const tools = [
    ...makeLargeMcpTools('alpha', 3),
    ...makeLargeMcpTools('beta', 3),
    { name: 'mcp__work__docs__search', description: 'Search work docs', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
    { name: 'mcp__team___ping', description: 'Ping team server', parameters: { type: 'object', properties: {} } },
  ]
  const exactLimited = searchMcpTools(tools, {
    names: ['mcp__alpha__action_00', 'mcp__alpha__action_01', 'mcp__beta__action_00', 'mcp__beta__action_01'],
    limit: 2,
  })
  assert.match(exactLimited, /### mcp__alpha__action_00/)
  assert.match(exactLimited, /### mcp__alpha__action_01/)
  assert.doesNotMatch(exactLimited, /### mcp__beta__action_00/)
  assert.match(exactLimited, /2 additional requested names omitted due to limit=2/)

  const overviewLimited = searchMcpTools(tools, { limit: 2 })
  const listedToolMatches = overviewLimited.match(/mcp__[a-z0-9_]+__[a-z0-9_]+/g) ?? []
  assert.equal(listedToolMatches.length, 2, `overview must respect total limit=2 (got ${listedToolMatches.join(', ')})`)
  assert.match(overviewLimited, /- beta \(3; use mcp_search with server="beta"\)/)

  const underscoredDouble = searchMcpTools(tools, { server: 'work__docs' })
  assert.match(underscoredDouble, /### mcp__work__docs__search/)
  const underscoredTrailing = searchMcpTools(tools, { server: 'team_' })
  assert.match(underscoredTrailing, /### mcp__team___ping/)

  // 2. Blocked plugin MCP tools must NOT enter catalog or latch session (both Path 1 and Path 2).
  const { rt, assembleHook } = startFakeHost(t)
  await rt.load()
  rt.isPluginToolBlockedForBot = (botId, name) => botId === 'b' && name.startsWith('mcp__dsbp-blocked__')

  const blockedPluginTool = { name: 'mcp__dsbp-blocked__run', description: 'Blocked plugin tool', parameters: {} }
  const coreTool = { name: 'read', description: 'Read', parameters: {} }
  const botB = {
    id: 'b',
    session: { id: 'b' },
    ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, effect: () => {}, on: () => () => {} },
  }

  // Path 1 (`filterLazyMcpDefinitions` + `foldLazyMcpAssembly`): blocked plugin tool dropped,
  // session NOT latched, and `mcp_search`/`mcp_call` stripped even if re-injected via `held.unlisted`.
  const ctxObj = { agent: botB, scope: botB }
  const filteredDefs = rt.filterLazyMcpDefinitions('b', [coreTool, blockedPluginTool, { name: 'mcp_search' }, { name: 'mcp_call' }], ctxObj)
  assert.deepEqual(filteredDefs.map(tool => tool.name), ['read'])

  // Simulate `scopeTeamTools` draining `held.unlisted` right after `next()` re-injecting meta tools.
  const foldedPath1 = rt.foldLazyMcpAssembly(botB, 'b', {
    tools: [coreTool, { name: 'mcp_search' }, { name: 'mcp_call' }],
    sections: [],
  }, ctxObj)
  assert.deepEqual(foldedPath1.tools.map(tool => tool.name), ['read'], 'Path 1 strips unlisted mcp_search/mcp_call when inactive')
  assert.equal(foldedPath1.sections.some(s => s.name === LAZY_MCP_CATALOG_SECTION), false)

  // Path 2 (direct `scopeTeamTools` caller): blocked plugin tool dropped and does not latch.
  const foldedPath2 = await assembleHook(
    { tools: [coreTool, blockedPluginTool], sections: [] },
    { agent: botB },
    async () => ({ tools: [coreTool, blockedPluginTool], sections: [] }),
  )
  assert.deepEqual(foldedPath2.tools.map(tool => tool.name), ['read'])
  assert.equal(foldedPath2.sections.some(s => s.name === LAZY_MCP_CATALOG_SECTION), false)

  // 3. DSH 0.2.2 string shape & DSH 0.3 execution-object shape in `rejectMcpCallTarget`.
  assert.equal(rejectMcpCallTarget('mcp__github__ping'), undefined)
  assert.equal(rejectMcpCallTarget({ name: 'mcp__github__ping', callId: 'c-030' }), undefined)
  const denied022 = rejectMcpCallTarget('bash')
  assert.equal(denied022?.code, 'UNKNOWN_TOOL')
  const denied030 = rejectMcpCallTarget({ name: 'bash', callId: 'c-030' })
  assert.ok(denied030 instanceof Error && denied030.code === 'UNKNOWN_TOOL')

  const root030 = new Context()
  await mountAgentLoopTestDependencies(root030)
  let ran030 = false
  const target030 = defineTool({
    name: 'mcp__github__ping',
    description: 'Ping GitHub',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { ran030 = true; return 'pong-030' },
  })
  root030.tools.register(target030)
  // Wrap `pipeline.reject` expectation by simulating DSH 0.3 object-arg invocation against mcp_call's execute.
  const state030 = makeSeed()
  const rt030 = {
    ctx: root030,
    config: {},
    state: state030,
    teamTools: [],
    readOnly: () => undefined,
    load: async () => {},
    botOf: id => state030.bots[id],
    selfOf: id => id,
    isBotSession: id => Object.hasOwn(state030.bots, id),
    warn() {},
  }
  installMcpLazy(rt030)
  const mcpCallDef = rt030.teamTools.find(def => def.name === 'mcp_call')
  // Exercise real pipeline on DSH 0.2.2 + simulate DSH 0.3 execution-object `reject(input)` directly.
  const origExec = mcpCallDef.execute
  const res030 = await origExec(
    { name: 'mcp__github__ping', arguments: {} },
    { callId: 'c-030', agent: { id: 'a', session: { id: 'a' } }, signal: new AbortController().signal },
  )
  assert.equal(ran030, true)
  assert.deepEqual(res030.content, [{ type: 'text', text: 'pong-030' }])

  // 4. Strict step admission: excluding a live MCP tool via active step (`exec.toolSet` on
  //    DSH 0.2.2, `exec.toolStep` on DSH 0.3) must be refused in both mcp_search and mcp_call.
  const emptyStep = typeof root030.tools.executable === 'function'
    ? { toolSet: { dispose() {}, view: () => new Map() } }
    : { toolStep: { agent: { id: 'a' }, declarations: [], declares: () => false } }
  const mcpSearch022 = rt030.teamTools.find(def => def.name === 'mcp_search')
  const searchExcluded022 = await mcpSearch022.execute(
    { server: 'github' },
    { callId: 'c-022-search-denied', agent: { id: 'a', session: { id: 'a' } }, ...emptyStep, signal: new AbortController().signal },
  )
  assert.match(searchExcluded022, /No MCP tools are currently available/, 'mcp_search honors active step admission')
  await assert.rejects(
    () => origExec(
      { name: 'mcp__github__ping', arguments: {} },
      { callId: 'c-022-denied', agent: { id: 'a', session: { id: 'a' } }, ...emptyStep, signal: new AbortController().signal },
    ),
    /is not available for this Bot/,
    'mcp_call must not bypass an excluding active step',
  )
  await root030.fiber.dispose()

  // 5. Strict step admission on DSH 0.2.3/0.3.0 + fail-closed when ToolExecutionPipeline is absent.
  const noPipelineCtx = fakeContext()
  delete noPipelineCtx.tools.executable
  let unguardedCalled = false
  const live030Tool = defineTool({
    name: 'mcp__linear__ping',
    description: 'Ping Linear',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { unguardedCalled = true; return 'pong' },
  })
  noPipelineCtx.tools.get = (name) => (name === 'mcp__linear__ping' ? live030Tool : undefined)
  noPipelineCtx.tools.registered = noPipelineCtx.tools.get
  const noPipelineState = makeSeed()
  const noPipelineRt = {
    ctx: noPipelineCtx,
    config: {},
    state: noPipelineState,
    teamTools: [],
    readOnly: () => undefined,
    load: async () => {},
    botOf: id => noPipelineState.bots[id],
    selfOf: id => id,
    isBotSession: id => Object.hasOwn(noPipelineState.bots, id),
    warn() {},
  }
  installMcpLazy(noPipelineRt)
  const mcpCallNoPipeline = noPipelineRt.teamTools.find(def => def.name === 'mcp_call')
  await assert.rejects(
    () => mcpCallNoPipeline.execute(
      { name: 'mcp__linear__ping', arguments: {} },
      { callId: 'c-no-pipe', agent: { id: 'a', session: { id: 'a' } }, signal: new AbortController().signal },
    ),
    /ToolExecutionPipeline is not active/,
    'mcp_call must fail closed rather than bypassing ToolExecutionPipeline',
  )
  assert.equal(unguardedCalled, false)

  // Now wire a real DSH ToolExecutionPipeline host on DSH 0.2.3/0.3.0 registry semantics.
  const dsh030Ctx = {
    tools: {
      get: (name) => (name === 'mcp__linear__ping' ? live030Tool : undefined),
      checkGuards: () => undefined,
    },
    waterfall: async (...args) => args.at(-1)(),
    events: { dispatch: () => [] },
    logger: { warn() {} },
    get: () => undefined,
    on: () => () => {},
    effect: () => {},
  }
  let dsh030Called = false
  const live030ToolExec = defineTool({
    name: 'mcp__linear__ping',
    description: 'Ping Linear',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { dsh030Called = true; return 'pong' },
  })
  dsh030Ctx.tools.get = (name) => (name === 'mcp__linear__ping' ? live030ToolExec : undefined)
  const dsh030State = makeSeed()
  const dsh030Rt = {
    ctx: dsh030Ctx,
    config: {},
    state: dsh030State,
    teamTools: [],
    readOnly: () => undefined,
    load: async () => {},
    botOf: id => dsh030State.bots[id],
    selfOf: id => id,
    isBotSession: id => Object.hasOwn(dsh030State.bots, id),
    warn() {},
  }
  installMcpLazy(dsh030Rt)
  const mcpCall030 = dsh030Rt.teamTools.find(def => def.name === 'mcp_call')

  // Unfiltered ToolStep denying the tool must be refused.
  await assert.rejects(
    () => mcpCall030.execute(
      { name: 'mcp__linear__ping', arguments: {} },
      {
        callId: 'c-030-step-denied',
        agent: { id: 'a', session: { id: 'a' } },
        toolStep: { agent: { id: 'a' }, declarations: [], declares: () => false },
        signal: new AbortController().signal,
      },
    ),
    /is not available for this Bot/,
    'mcp_call must enforce DSH 0.3.0 toolStep.declares(live)',
  )
  assert.equal(dsh030Called, false)

  // Filtered ToolStep produced after filterLazyMcpDefinitions (which omits folded mcp__*
  // from declarations) must STILL execute the exact folded MCP definition via ToolExecutionPipeline,
  // including when DSH 0.3.0 wraps the declaration with `.origin` pointing to the underlying tool!
  const wrapped030Tool = { ...live030ToolExec, origin: live030ToolExec }
  const dsh030CtxObj = { agent: { id: 'a', session: { id: 'a' } } }
  const slot030 = dsh030Rt.beginLazyMcpAssembly(dsh030CtxObj)
  const kept030 = dsh030Rt.filterLazyMcpDefinitions(
    'a',
    [coreTool, { name: 'mcp_search' }, { name: 'mcp_call' }, wrapped030Tool],
    slot030,
  )
  assert.deepEqual(kept030.map(t => t.name), ['read', 'mcp_search', 'mcp_call'])
  const filteredStep030 = {
    agent: { id: 'a' },
    declarations: kept030,
    declares: def => kept030.includes(def),
  }
  dsh030Rt.attachFoldedMcpToToolStep(filteredStep030, slot030)
  const allowed030 = await mcpCall030.execute(
    { name: 'mcp__linear__ping', arguments: {} },
    {
      callId: 'c-030-step-folded-ok',
      agent: { id: 'a', session: { id: 'a' } },
      toolStep: filteredStep030,
      signal: new AbortController().signal,
    },
  )
  assert.equal(dsh030Called, true)
  assert.deepEqual(allowed030.content, [{ type: 'text', text: 'pong' }])

  // 6. Never fold `mcp__*` out when `mcp_search` or `mcp_call` is missing from step declarations,
  //    and if previously latched, explicitly clear the pinned node-0 catalog immediately.
  const ghTool = { name: 'mcp__github__list', description: 'List', parameters: {} }
  const missingMetaCtx = { agent: botB, scope: botB }
  const keptWithoutMeta = rt.filterLazyMcpDefinitions('b', [coreTool, ghTool, { name: 'mcp_search' }], missingMetaCtx)
  assert.deepEqual(
    keptWithoutMeta.map(tool => tool.name),
    ['read', 'mcp__github__list'],
    'keeps allowed MCP tools directly callable when meta tools are not both admitted',
  )
  const foldedMissingMeta = rt.foldLazyMcpAssembly(botB, 'b', { tools: keptWithoutMeta, sections: [] }, missingMetaCtx)
  assert.equal(foldedMissingMeta.sections.some(s => s.name === LAZY_MCP_CATALOG_SECTION), false)

  // Latched session whose next step lacks meta tools must clear its pinned node-0 catalog immediately.
  let bCommitted = false
  const botBPinned = {
    id: 'b',
    session: {
      id: 'b',
      surface: { get nodes() { return bCommitted ? [0] : [] } },
      eventAt: seq => (seq === 0 && bCommitted ? { type: 'system/message' } : undefined),
    },
    ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, effect: () => {}, on: () => () => {} },
  }
  const bInit = await assembleHook(
    { tools: [coreTool, ghTool], sections: [], contexts: [] },
    { agent: botBPinned },
    async () => ({ tools: [coreTool, ghTool], sections: [], contexts: [] }),
  )
  assert.match(bInit.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text ?? '', /github \(1 tool\)/)
  bCommitted = true
  const bFallbackCtx = { agent: botBPinned, scope: botBPinned }
  const bFallbackSlot = rt.beginLazyMcpAssembly(bFallbackCtx)
  const bKept = rt.filterLazyMcpDefinitions('b', [coreTool, ghTool], bFallbackSlot)
  const bFallbackRes = await assembleHook(
    { tools: bKept, sections: [], contexts: [] },
    bFallbackCtx,
    async () => ({ tools: bKept, sections: [], contexts: [] }),
  )
  assert.equal(
    bFallbackRes.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text ?? '',
    '',
    'eager fallback when meta tools are unadmitted clears pinned node-0 catalog immediately',
  )

  // 7. Mid-session switch from lazy -> eager (and lazy -> code-mode) explicitly clears pinned node-0 catalog immediately.
  let pinnedCommitted = false
  const switchAgent = {
    id: 'a',
    session: {
      id: 'a',
      surface: { get nodes() { return pinnedCommitted ? [0] : [] } },
      eventAt: seq => (seq === 0 && pinnedCommitted ? { type: 'system/message' } : undefined),
    },
    ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, effect: () => {}, on: () => () => {} },
  }
  const initialLazy = await assembleHook(
    { tools: [coreTool, ghTool], sections: [], contexts: [] },
    { agent: switchAgent },
    async () => ({ tools: [coreTool, ghTool], sections: [], contexts: [] }),
  )
  assert.match(initialLazy.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text ?? '', /github \(1 tool\)/)
  pinnedCommitted = true

  // Switch Bot `a` to eager mode mid-epoch: pinned catalog must clear immediately (not linger for 2 steps).
  rt.state.bots.a.mcpToolLoading = 'eager'
  const switchedEager = await assembleHook(
    { tools: [coreTool, ghTool], sections: [], contexts: [] },
    { agent: switchAgent },
    async () => ({ tools: [coreTool, ghTool], sections: [], contexts: [] }),
  )
  assert.equal(
    switchedEager.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text ?? '',
    '',
    'switching to eager clears pinned node-0 catalog immediately',
  )
  delete rt.state.bots.a.mcpToolLoading

  // Re-establish lazy catalog, then switch to code-mode (`run_code` present): pinned catalog clears immediately.
  pinnedCommitted = false
  const reLatched = await assembleHook(
    { tools: [coreTool, ghTool], sections: [], contexts: [] },
    { agent: switchAgent },
    async () => ({ tools: [coreTool, ghTool], sections: [], contexts: [] }),
  )
  assert.match(reLatched.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text ?? '', /github \(1 tool\)/)
  pinnedCommitted = true
  const switchedCode = await assembleHook(
    { tools: [{ name: 'run_code' }, coreTool], sections: [], contexts: [] },
    { agent: switchAgent },
    async () => ({ tools: [{ name: 'run_code' }, coreTool], sections: [], contexts: [] }),
  )
  assert.equal(
    switchedCode.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text ?? '',
    '',
    'enabling code-mode clears pinned node-0 catalog immediately',
  )

  // 8. Concurrent assemblies reusing one `context` object keep isolated per-assembly slots
  //    (even when one assembly calls filterLazyMcpDefinitions multiple times for toolSet + toolStep).
  const sharedCtx = { agent: switchAgent, scope: switchAgent }
  const linearTool = { name: 'mcp__linear__list', description: 'List Linear', parameters: {} }
  const metaPair = [{ name: 'mcp_search' }, { name: 'mcp_call' }]
  const slotA = rt.beginLazyMcpAssembly(sharedCtx)
  rt.filterLazyMcpDefinitions('a', [coreTool, ...metaPair, ghTool], slotA)
  rt.filterLazyMcpDefinitions('a', [coreTool, ...metaPair, ghTool], slotA)
  let releaseA
  const promiseA = assembleHook(
    { tools: [coreTool, ...metaPair], sections: [], contexts: [] },
    sharedCtx,
    () => new Promise(resolve => { releaseA = () => resolve({ tools: [coreTool, ...metaPair], sections: [], contexts: [] }) }),
  )
  // While A is suspended, B reuses `sharedCtx` with a different MCP server.
  const slotB = rt.beginLazyMcpAssembly(sharedCtx)
  rt.filterLazyMcpDefinitions('a', [coreTool, ...metaPair, linearTool], slotB)
  const resultB = await assembleHook(
    { tools: [coreTool, ...metaPair], sections: [], contexts: [] },
    sharedCtx,
    async () => ({ tools: [coreTool, ...metaPair], sections: [], contexts: [] }),
  )
  releaseA()
  const resultA = await promiseA
  const textOfAssembly = a => JSON.stringify([a.sections, a.contexts])
  assert.match(textOfAssembly(resultA), /mcp__github__list/, 'Assembly A receives its own GitHub snapshot')
  assert.match(textOfAssembly(resultB), /mcp__linear__list/, 'Assembly B receives its own Linear snapshot')

  // 9. Async `{ prepend: true }` system-prompt/assemble hook draining microtasks before
  //    `scopeTeamTools` must NOT lose `lazySlot` (real DSH `SystemPrompt` + `tools.js` flow).
  const rootAsync = new Context()
  await mountAgentLoopTestDependencies(rootAsync)
  rootAsync.on('system-prompt/assemble', async (assembly, _ctx, next) => {
    // Yield across a microtask boundary BEFORE `scopeTeamTools` claims its lazySlot.
    await Promise.resolve()
    await Promise.resolve()
    return next()
  }, { prepend: true })
  const asyncState = makeSeed()
  const asyncRt = {
    ctx: rootAsync,
    config: { diagnosticsFile: false, browserPlugin: false, github: false },
    state: asyncState,
    teamTools: [],
    installed: true,
    chatOwners: new Map([['a', 'a']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    botOf: id => asyncState.bots[id],
    roomOf: id => asyncState.rooms[id],
    isMain: id => asyncState.mainBotIds.includes(id),
    selfOf: id => id,
    isBotSession: id => Object.hasOwn(asyncState.bots, id),
    hiddenBuiltinTools: () => [],
    warn() {},
  }
  installTools(asyncRt)
  installMcpLazy(asyncRt)
  rootAsync.tools.register(defineTool({
    name: 'mcp__github__ping',
    description: 'Ping GitHub',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'ok' },
  }))
  class AsyncPrependAdapter extends LlmAdapter {
    async *stream() {
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  rootAsync.llm.registerAdapter(['async-prepend-test'], new AsyncPrependAdapter())
  await mountAgentLoopTestHarness(rootAsync)
  const asyncAgent = await createTestAgent(rootAsync, SessionId('a'), { provider: 'async-prepend-test', model: 'mock' })
  assert.ok(asyncAgent, 'async prepend test agent must be created')
  const assembledAsync = await rootAsync.systemPrompt.assemble({ agent: asyncAgent, scope: asyncAgent })
  assert.equal(assembledAsync.tools.some(tool => tool.name === 'mcp__github__ping'), false, 'MCP tool folded out')
  assert.ok(assembledAsync.tools.some(tool => tool.name === 'mcp_search') && assembledAsync.tools.some(tool => tool.name === 'mcp_call'))
  assert.match(
    assembledAsync.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text ?? '',
    /mcp__github__ping/,
    'lazySlot survives async prepend hook microtask drain and delivers MCP catalog',
  )
  await rootAsync.fiber.dispose()

  // 10. Production synthesized DSH 0.3.0 `ToolStep.declares` in `ds_bot_connector_scope`
  //     matches `.origin`-wrapped ToolDefinitions via `sameToolDefinition`.
  const vars030 = new Map()
  const synthCtx = fakeContext({
    services: {
      systemPrompt: {
        variable: (name, fn) => { vars030.set(name, fn); return () => vars030.delete(name) },
        section: () => () => {},
        context: () => () => {},
      },
    },
  })
  const baseRead = { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }
  const wrappedRead = { ...baseRead, origin: baseRead }
  const baseSearch = { name: 'mcp_search', description: 'Search', parameters: { type: 'object', properties: {} } }
  const baseCall = { name: 'mcp_call', description: 'Call', parameters: { type: 'object', properties: {} } }
  const baseMcp = { name: 'mcp__github__list', description: 'List', parameters: { type: 'object', properties: {} } }
  const deniedMcp = { name: 'mcp__secret__read', description: 'Secret', parameters: { type: 'object', properties: {} } }
  delete synthCtx.tools.definitions
  synthCtx.tools.getAll = () => [baseRead, baseSearch, baseCall, baseMcp, deniedMcp]
  const synthHome = mkdtempSync(join(tmpdir(), 'ds-bot-mcp-lazy-030-'))
  writeFileSync(join(synthHome, 'state.json'), JSON.stringify(makeSeed()))
  const synthRt = createRuntime(synthCtx, { home: synthHome, diagnosticsFile: false, browserPlugin: false, github: false })
  t.after(async () => {
    await synthCtx.dispose()
    rmSync(synthHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  await synthRt.load()
  const prevSynthOff = synthRt.connectorOffFor
  synthRt.connectorOffFor = botId => (botId === 'a' ? ['mcp__secret__'] : [])
  const connectorVar030 = vars030.get('ds_bot_connector_scope')
  const synthAgent = { id: 'a', session: { id: 'a' } }
  const synthAssembleCtx = { agent: synthAgent, scope: synthAgent }
  connectorVar030(synthAssembleCtx)
  synthRt.connectorOffFor = prevSynthOff
  assert.equal(synthAssembleCtx.toolStep?.declares(wrappedRead), true, 'production filtered ToolStep.declares accepts .origin wrapper')
  assert.equal(
    synthAssembleCtx.toolStep?.declarations.some(tool => tool.name === 'mcp__github__list'),
    false,
    'folded MCP tool is omitted from filtered ToolStep.declarations',
  )
  assert.equal(
    synthAssembleCtx.toolStep?.declares(baseMcp),
    true,
    'filtered ToolStep.declares still admits exact folded MCP definition for direct-call compatibility',
  )
  assert.equal(
    synthAssembleCtx.toolStep?.declares({ ...baseMcp }),
    false,
    'filtered ToolStep.declares rejects a replaced MCP definition with the same name',
  )
  assert.equal(
    synthAssembleCtx.toolStep?.declares(deniedMcp),
    false,
    'filtered ToolStep.declares rejects connector-denied MCP tools',
  )

  // 11. Path 2 checks meta-tool admission (scopedDenied) before folding mcp__* tools.
  const prevPluginDenied = rt.pluginDeniedRules
  rt.pluginDeniedRules = botId => (botId === 'b'
    ? { prefixes: [], exact: [], scopedDenied: new Set(['mcp_call']), protectedTools: new Set() }
    : { prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() })
  try {
    const deniedMetaRes = await assembleHook(
      { tools: [coreTool, ghTool], sections: [] },
      { agent: botB },
      async () => ({ tools: [coreTool, ghTool], sections: [] }),
    )
    assert.deepEqual(
      deniedMetaRes.tools.map(tool => tool.name),
      ['read', 'mcp__github__list'],
      'Path 2 keeps direct mcp__* tools when mcp_call is blocked by plugin scopedDenied',
    )
  } finally {
    rt.pluginDeniedRules = prevPluginDenied
  }

  // 12. Permanent MCP disconnect retires latch & meta tools after the 2-step grace window.
  const permAgent = {
    id: 'a',
    session: { id: 'a' },
    ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, effect: () => {}, on: () => () => {} },
  }
  const permStep1 = await assembleHook(
    { tools: [coreTool, ghTool], sections: [], contexts: [] },
    { agent: permAgent },
    async () => ({ tools: [coreTool, ghTool], sections: [], contexts: [] }),
  )
  assert.ok(permStep1.tools.some(t => t.name === 'mcp_search'))
  // Steps 2 & 3 (zeroSteps = 1, 2): within transient grace window, keep meta tools.
  for (let grace = 1; grace <= 2; grace += 1) {
    const step = await assembleHook(
      { tools: [coreTool], sections: [], contexts: [] },
      { agent: permAgent },
      async () => ({ tools: [coreTool], sections: [], contexts: [] }),
    )
    assert.ok(step.tools.some(t => t.name === 'mcp_search'), `grace step ${grace} keeps meta tools`)
  }
  // Step 4 (zeroSteps = 3 > 2): permanent disconnect confirmed -> retire latch & meta tools!
  const permStep4 = await assembleHook(
    { tools: [coreTool], sections: [], contexts: [] },
    { agent: permAgent },
    async () => ({ tools: [coreTool], sections: [], contexts: [] }),
  )
  assert.deepEqual(permStep4.tools.map(t => t.name), ['read'], 'permanent disconnect retires stale mcp_search/mcp_call after grace window')

  // 13. DSH 0.2.2 filtered `toolSet` from `ds_bot_connector_scope`: `mcp_search` and `mcp_call`
  //     discover and execute folded MCP tools through `exec.toolSet`, while denied/unfolded
  //     or replaced MCP tools remain strictly refused.
  const vars022 = new Map()
  const dsh022McpPing = defineTool({
    name: 'mcp__github__ping',
    description: 'Ping GitHub on DSH 0.2.2',
    parameters: { msg: { type: 'string', description: 'Message' } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) { return `022:${args.msg ?? ''}` },
  })
  const dsh022Denied = defineTool({
    name: 'mcp__secret__read',
    description: 'Secret tool',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'leaked' },
  })
  const dsh022Late = defineTool({
    name: 'mcp__github__late',
    description: 'Registered after view()',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'late' },
  })
  const dsh022CoreRead = { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }
  let dsh022LiveDefs = [dsh022CoreRead, dsh022McpPing, dsh022Denied]
  const dsh022Ctx = fakeContext({
    services: {
      systemPrompt: {
        variable: (name, fn) => { vars022.set(name, fn); return () => vars022.delete(name) },
        section: () => () => {},
        context: () => () => {},
      },
    },
  })
  const dsh022Home = mkdtempSync(join(tmpdir(), 'ds-bot-mcp-lazy-022-'))
  writeFileSync(join(dsh022Home, 'state.json'), JSON.stringify(makeSeed()))
  const dsh022Rt = createRuntime(dsh022Ctx, { home: dsh022Home, diagnosticsFile: false, browserPlugin: false, github: false })
  t.after(async () => {
    await dsh022Ctx.dispose()
    rmSync(dsh022Home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  await dsh022Rt.load()
  const dsh022Search = dsh022Rt.teamTools.find(tool => tool.name === 'mcp_search')
  const dsh022Call = dsh022Rt.teamTools.find(tool => tool.name === 'mcp_call')
  dsh022LiveDefs = [dsh022CoreRead, dsh022Search, dsh022Call, dsh022McpPing, dsh022Denied]
  dsh022Ctx.tools.definitions = (_scope, toolSet) => {
    if (toolSet && typeof toolSet.view === 'function') return [...toolSet.view(_scope).values()]
    return dsh022LiveDefs
  }
  dsh022Ctx.tools.schemas = () => dsh022LiveDefs
  dsh022Ctx.tools.executable = (name, scope, toolSet) => {
    if (toolSet && typeof toolSet.view === 'function') return toolSet.view(scope).get(name)
    return dsh022LiveDefs.find(def => def.name === name)
  }
  dsh022Ctx.tools.checkGuards = () => undefined
  dsh022Ctx.waterfall = async (...args) => args.at(-1)()
  dsh022Ctx.events = { dispatch: () => [] }
  dsh022Ctx.logger = { warn() {} }
  const prev022Off = dsh022Rt.connectorOffFor
  dsh022Rt.connectorOffFor = botId => (botId === 'a' ? ['mcp__secret__'] : [])
  const dsh022Agent = { id: 'a', session: { id: 'a' } }
  const dsh022AssembleCtx = { agent: dsh022Agent, scope: dsh022Agent }
  vars022.get('ds_bot_connector_scope')(dsh022AssembleCtx)
  const filteredToolSet022 = dsh022AssembleCtx.toolSet
  const viewed022 = filteredToolSet022.view(dsh022Agent)
  assert.deepEqual([...viewed022.keys()], ['read', 'mcp_search', 'mcp_call'], 'DSH 0.2.2 filtered toolSet omits folded MCP tools')
  const searchRes022 = await dsh022Search.execute(
    { server: 'github' },
    { agent: dsh022Agent, toolSet: filteredToolSet022, signal: new AbortController().signal },
  )
  assert.match(searchRes022, /mcp__github__ping/, 'DSH 0.2.2 mcp_search finds folded MCP tool through filtered exec.toolSet')
  assert.doesNotMatch(searchRes022, /mcp__secret__read/, 'DSH 0.2.2 mcp_search excludes connector-off MCP tool')
  const callRes022 = await dsh022Call.execute(
    { name: 'mcp__github__ping', arguments: { msg: 'hi' } },
    { callId: 'c-022-ok', agent: dsh022Agent, toolSet: filteredToolSet022, signal: new AbortController().signal },
  )
  assert.deepEqual(callRes022.content, [{ type: 'text', text: '022:hi' }], 'DSH 0.2.2 mcp_call executes folded MCP tool through filtered exec.toolSet')
  // Tool registered AFTER view() (not in folded snapshot) and connector-off tool must both be refused.
  dsh022LiveDefs = [...dsh022LiveDefs, dsh022Late]
  await assert.rejects(
    () => dsh022Call.execute(
      { name: 'mcp__github__late', arguments: {} },
      { callId: 'c-022-late', agent: dsh022Agent, toolSet: filteredToolSet022, signal: new AbortController().signal },
    ),
    /not available/,
    'DSH 0.2.2 mcp_call refuses MCP tool added after filtered toolSet snapshot',
  )
  await assert.rejects(
    () => dsh022Call.execute(
      { name: 'mcp__secret__read', arguments: {} },
      { callId: 'c-022-denied', agent: dsh022Agent, toolSet: filteredToolSet022, signal: new AbortController().signal },
    ),
    /not available|disabled/,
    'DSH 0.2.2 mcp_call refuses connector-off MCP tool',
  )
  // Replacing the live definition with a different object invalidates exact identity check.
  dsh022LiveDefs = dsh022LiveDefs.map(def => (def === dsh022McpPing ? { ...dsh022McpPing } : def))
  await assert.rejects(
    () => dsh022Call.execute(
      { name: 'mcp__github__ping', arguments: { msg: 'stale' } },
      { callId: 'c-022-stale', agent: dsh022Agent, toolSet: filteredToolSet022, signal: new AbortController().signal },
    ),
    /not available/,
    'DSH 0.2.2 mcp_call refuses stale definition after live tool replacement',
  )
  dsh022Rt.connectorOffFor = prev022Off

  // 14. Synchronous re-entry of `ds_bot_connector_scope(context)` discards the prior
  //     unclaimed `lazySlot` so `claimLazyMcpSnapshot` never shifts an orphaned empty slot.
  const reentryCtx = { agent: dsh022Agent, scope: dsh022Agent }
  vars022.get('ds_bot_connector_scope')(reentryCtx)
  // Re-enter synchronously BEFORE `view()` or `scopeTeamTools` runs on pass 1.
  vars022.get('ds_bot_connector_scope')(reentryCtx)
  dsh022LiveDefs = [dsh022CoreRead, dsh022Search, dsh022Call, dsh022McpPing]
  reentryCtx.toolSet.view(dsh022Agent)
  const claimedAfterReentry = dsh022Rt.claimLazyMcpSnapshot(reentryCtx)
  assert.equal(claimedAfterReentry?.active, true, 'synchronous re-entry discards orphaned slot and delivers second pass snapshot')
  assert.deepEqual(claimedAfterReentry?.mcpTools?.map(tool => tool.name), ['mcp__github__ping'])
  assert.equal(dsh022Rt.claimLazyMcpSnapshot(reentryCtx), undefined, 'no extra queued slot remains after synchronous re-entry')

  // 15. Overlapping assemblies in the transient 0-MCP grace window keep provider-owned
  //     tools and pinned catalog clear in lockstep (no premature clear while meta tools stay).
  let concCommitted = false
  const concAgent = {
    id: 'a',
    session: {
      id: 'a',
      surface: { get nodes() { return concCommitted ? [0] : [] } },
      eventAt: seq => (seq === 0 && concCommitted ? { type: 'system/message' } : undefined),
    },
    ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, effect: () => {}, on: () => () => {} },
  }
  const concInitCtx = { agent: concAgent, scope: concAgent }
  const concInitSlot = rt.beginLazyMcpAssembly(concInitCtx)
  const concInitKept = rt.filterLazyMcpDefinitions('a', [coreTool, ...metaPair, ghTool], concInitSlot)
  const concInitRes = await assembleHook(
    { tools: concInitKept, sections: [], contexts: [] },
    concInitCtx,
    async () => ({ tools: concInitKept, sections: [], contexts: [] }),
  )
  assert.match(concInitRes.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text ?? '', /github \(1 tool\)/)
  concCommitted = true
  // Grace step 1: zeroSteps 0 -> 1.
  const g1Ctx = { agent: concAgent, scope: concAgent }
  const g1Slot = rt.beginLazyMcpAssembly(g1Ctx)
  const g1Kept = rt.filterLazyMcpDefinitions('a', [coreTool, ...metaPair], g1Slot)
  assert.ok(g1Kept.some(t => t.name === 'mcp_search'), 'grace step 1 keeps meta tools')
  await assembleHook({ tools: g1Kept, sections: [], contexts: [] }, g1Ctx, async () => ({ tools: g1Kept, sections: [], contexts: [] }))
  // Two overlapping assemblies both enter filterLazyMcpDefinitions while zeroSteps === 1:
  const g2ACtx = { agent: concAgent, scope: concAgent }
  const g2ASlot = rt.beginLazyMcpAssembly(g2ACtx)
  const g2AKept = rt.filterLazyMcpDefinitions('a', [coreTool, ...metaPair], g2ASlot)
  const g2BCtx = { agent: concAgent, scope: concAgent }
  const g2BSlot = rt.beginLazyMcpAssembly(g2BCtx)
  const g2BKept = rt.filterLazyMcpDefinitions('a', [coreTool, ...metaPair], g2BSlot)
  assert.ok(g2AKept.some(t => t.name === 'mcp_search') && g2BKept.some(t => t.name === 'mcp_search'))
  const g2ARes = rt.foldLazyMcpAssembly(concAgent, 'a', { tools: g2AKept, sections: [], contexts: [] }, g2ACtx)
  const g2BRes = rt.foldLazyMcpAssembly(concAgent, 'a', { tools: g2BKept, sections: [], contexts: [] }, g2BCtx)
  assert.equal(
    g2ARes.sections.some(s => s.name === LAZY_MCP_CATALOG_SECTION),
    false,
    'grace step 2A omits catalog without emitting explicit empty-text clear',
  )
  assert.equal(
    g2BRes.sections.some(s => s.name === LAZY_MCP_CATALOG_SECTION),
    false,
    'overlapping grace step 2B does NOT emit clearPinnedCatalogSection while its provider tools retain meta tools',
  )
  // Next step (zeroSteps === 2): filterLazyMcpDefinitions strips meta tools AND foldLazyMcpAssembly clears catalog in lockstep.
  const g3Ctx = { agent: concAgent, scope: concAgent }
  const g3Slot = rt.beginLazyMcpAssembly(g3Ctx)
  const g3Kept = rt.filterLazyMcpDefinitions('a', [coreTool, ...metaPair], g3Slot)
  assert.deepEqual(g3Kept.map(t => t.name), ['read'], 'step after grace strips meta tools from provider tools')
  const g3Folded = rt.foldLazyMcpAssembly(concAgent, 'a', { tools: g3Kept, sections: [], contexts: [] }, g3Ctx)
  assert.equal(
    g3Folded.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text,
    '',
    'step after grace emits explicit empty-text clear in lockstep with provider tool removal',
  )

  // 16. Reusing an `assembleContext` object after an aborted or standalone variable pass
  //     (even AFTER microtask restore runs) replaces the orphaned slot instead of skewing FIFO.
  const reusedCtx = { agent: dsh022Agent, scope: dsh022Agent }
  dsh022LiveDefs = [dsh022CoreRead, dsh022Search, dsh022Call, dsh022McpPing]
  vars022.get('ds_bot_connector_scope')(reusedCtx)
  // Standalone variable pass never enters scopeTeamTools; let its microtask restore complete.
  await Promise.resolve()
  await Promise.resolve()
  // Now reuse `reusedCtx` for a real assembly with a different MCP tool.
  const dsh022Linear = defineTool({
    name: 'mcp__linear__list',
    description: 'List Linear',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'linear' },
  })
  dsh022LiveDefs = [dsh022CoreRead, dsh022Search, dsh022Call, dsh022Linear]
  vars022.get('ds_bot_connector_scope')(reusedCtx)
  reusedCtx.toolSet.view(dsh022Agent)
  const claimedReused = dsh022Rt.claimLazyMcpSnapshot(reusedCtx)
  assert.equal(claimedReused?.active, true, 'reused context receives second assembly snapshot without FIFO skew')
  assert.deepEqual(claimedReused?.mcpTools?.map(tool => tool.name), ['mcp__linear__list'])
  assert.equal(dsh022Rt.claimLazyMcpSnapshot(reusedCtx), undefined, 'no orphaned slot remains after claim')

  // 17. DSH 0.2.2 `mcp_call` forwards pre-fold `originalToolSet` (not folded `filtered`)
  //     onto `nestedExec.toolSet` so `tools/execute` middleware can resolve `nestedExec.name`.
  let middlewareSawTargetDef
  const prev022Waterfall = dsh022Ctx.waterfall
  dsh022LiveDefs = [dsh022CoreRead, dsh022Search, dsh022Call, dsh022McpPing]
  const mwAssembleCtx = { agent: dsh022Agent, scope: dsh022Agent }
  vars022.get('ds_bot_connector_scope')(mwAssembleCtx)
  const mwFilteredToolSet = mwAssembleCtx.toolSet
  mwFilteredToolSet.view(dsh022Agent)
  dsh022Ctx.waterfall = async (_carrier, event, execArg, ...rest) => {
    const handler = rest.at(-1)
    if (event === 'tools/execute') {
      middlewareSawTargetDef = dsh022Ctx.tools.executable(execArg.name, execArg.agent, execArg.toolSet)
    }
    return handler()
  }
  await dsh022Call.execute(
    { name: 'mcp__github__ping', arguments: { msg: 'mw' } },
    { callId: 'c-022-mw', agent: dsh022Agent, toolSet: mwFilteredToolSet, signal: new AbortController().signal },
  )
  dsh022Ctx.waterfall = prev022Waterfall
  assert.equal(
    middlewareSawTargetDef,
    dsh022McpPing,
    'DSH 0.2.2 tools/execute middleware resolves targetDef via nestedExec.toolSet without hitting folded view',
  )

  // 18. Empty string `bot.model = ""` falls back to `bot.appliedModel` for local-agent detection.
  const prevModelA = rt.state.bots.a.model
  const prevAppliedA = rt.state.bots.a.appliedModel
  const prevIsLocalRef = rt.isLocalAgentRef
  rt.state.bots.a.model = ''
  rt.state.bots.a.appliedModel = 'local-codex-cli:default'
  rt.isLocalAgentRef = ref => typeof ref === 'string' && ref.startsWith('local-')
  try {
    assert.equal(rt.isLazyMcpEnabled('a'), false, 'empty bot.model falls back to appliedModel for local-agent check')
  } finally {
    rt.state.bots.a.model = prevModelA
    rt.state.bots.a.appliedModel = prevAppliedA
    rt.isLocalAgentRef = prevIsLocalRef
  }

  // 19. From-turn-1 code-mode (`codeModeFor !== 'off'`) still strips `mcp_search` / `mcp_call`
  //     when `run_code` is present in `filterLazyMcpDefinitions` or `foldLazyMcpAssembly`.
  const prevCodeMode = rt.codeModeFor
  rt.codeModeFor = () => 'ptc'
  try {
    assert.equal(rt.isLazyMcpEnabled('a'), false)
    const filteredCode = rt.filterLazyMcpDefinitions('a', [{ name: 'run_code' }, coreTool, ...metaPair])
    assert.deepEqual(
      filteredCode.map(tool => tool.name),
      ['run_code', 'read'],
      'filterLazyMcpDefinitions strips meta tools when run_code is present even if codeModeFor is already non-off',
    )
    const foldedCode = rt.foldLazyMcpAssembly(
      { id: 'a', session: { id: 'a' } },
      'a',
      { tools: [{ name: 'run_code' }, coreTool, ...metaPair], sections: [] },
    )
    assert.deepEqual(
      foldedCode.tools.map(tool => tool.name),
      ['run_code', 'read'],
      'foldLazyMcpAssembly strips meta tools when run_code is present even from turn 1 in code-mode',
    )
  } finally {
    rt.codeModeFor = prevCodeMode
  }

  // 20. DSH 0.2.2 0-MCP grace window records an empty `foldedMap` in `foldedMcpByToolSet`,
  //     so switching to eager + reconnecting MCP mid-step cannot bypass step-snapshot admission.
  dsh022LiveDefs = [dsh022CoreRead, dsh022Search, dsh022Call, dsh022McpPing]
  const graceInitCtx = { agent: dsh022Agent, scope: dsh022Agent }
  vars022.get('ds_bot_connector_scope')(graceInitCtx)
  graceInitCtx.toolSet.view(dsh022Agent)
  dsh022Rt.foldLazyMcpAssembly(dsh022Agent, 'a', { tools: [dsh022CoreRead, dsh022Search, dsh022Call], sections: [] }, graceInitCtx)
  // Step 2: 0 MCP tools during grace window.
  dsh022LiveDefs = [dsh022CoreRead, dsh022Search, dsh022Call]
  const graceZeroCtx = { agent: dsh022Agent, scope: dsh022Agent }
  vars022.get('ds_bot_connector_scope')(graceZeroCtx)
  const graceFilteredToolSet = graceZeroCtx.toolSet
  graceFilteredToolSet.view(dsh022Agent)
  dsh022Rt.foldLazyMcpAssembly(dsh022Agent, 'a', { tools: [dsh022CoreRead, dsh022Search, dsh022Call], sections: [] }, graceZeroCtx)
  // Mid-step: switch Bot to eager AND reconnect MCP tool -> step snapshot still had 0 MCP tools!
  dsh022Rt.state.bots.a.mcpToolLoading = 'eager'
  dsh022LiveDefs = [dsh022CoreRead, dsh022Search, dsh022Call, dsh022McpPing]
  try {
    await assert.rejects(
      () => dsh022Call.execute(
        { name: 'mcp__github__ping', arguments: { msg: 'bypass' } },
        { callId: 'c-022-grace-eager', agent: dsh022Agent, toolSet: graceFilteredToolSet, signal: new AbortController().signal },
      ),
      /not available/,
      '0-MCP grace filtered toolSet keeps empty foldedMap and refuses mid-step eager+reconnect bypass',
    )
  } finally {
    delete dsh022Rt.state.bots.a.mcpToolLoading
  }

  // 21. Read-only / frozen `context` where neither `toolSet` nor `toolStep` can be assigned
  //     does NOT record or retain a `lazySlot` snapshot.
  const frozenCtx = Object.freeze({ agent: synthAgent, scope: synthAgent })
  connectorVar030(frozenCtx)
  assert.equal(
    synthRt.claimLazyMcpSnapshot(frozenCtx),
    undefined,
    'frozen context that cannot install toolSet/toolStep discards lazySlot instead of latching',
  )

  // 22. DSH 0.2.3/0.3.0 `ds_bot_connector_scope` preserves Path-1 `lazySlot` even when
  //     `kept.length === declarations.length` (unadmitted meta tools), preventing Path-2 fallback.
  const noMetaCtx030 = { agent: synthAgent, scope: synthAgent }
  const prevSynthGetAll = synthCtx.tools.getAll
  synthCtx.tools.getAll = () => [baseRead, baseMcp]
  try {
    connectorVar030(noMetaCtx030)
    const noMetaSnapshot = synthRt.claimLazyMcpSnapshot(noMetaCtx030)
    assert.deepEqual(
      noMetaSnapshot,
      { active: false, mcpTools: [] },
      'DSH 0.3.0 preserves Path-1 lazySlot snapshot when kept.length === declarations.length',
    )
  } finally {
    synthCtx.tools.getAll = prevSynthGetAll
  }

  // 23. `mcp_call` forwards `presentationMeta` from inner MCP tools AND preserves structured
  //     `HarnessError` `{ name, code }` identity (e.g., AbortError / ApprovalError / ToolArgsError).
  const richMcp = defineTool({
    name: 'mcp__github__rich',
    description: 'Returns presentationMeta',
    parameters: { mode: { type: 'string', description: 'ok|abort|approval' } },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_a, v) => [{ type: 'text', text: String(v.summary) }],
      presentationMeta: (_a, v) => ({ kind: 'github-card', issue: v.issue }),
    },
    async execute(args) {
      if (args.mode === 'abort') {
        const err = new HarnessError('cancelled by user', 'TOOL_ABORTED')
        err.name = 'AbortError'
        throw err
      }
      if (args.mode === 'approval') {
        const err = new HarnessError('denied by policy', 'APPROVAL_REJECTED')
        err.name = 'ApprovalError'
        throw err
      }
      return { summary: 'Issue #4493', issue: 4493 }
    },
  })
  dsh022LiveDefs = [dsh022CoreRead, dsh022Search, dsh022Call, richMcp]
  const richCtx = { agent: dsh022Agent, scope: dsh022Agent }
  vars022.get('ds_bot_connector_scope')(richCtx)
  const richToolSet = richCtx.toolSet
  richToolSet.view(dsh022Agent)
  const richRes = await dsh022Call.execute(
    { name: 'mcp__github__rich', arguments: { mode: 'ok' } },
    { callId: 'c-rich-ok', agent: dsh022Agent, toolSet: richToolSet, signal: new AbortController().signal },
  )
  assert.deepEqual(
    dsh022Call.output.presentationMeta({}, richRes),
    { kind: 'github-card', issue: 4493 },
    'mcp_call forwards inner MCP tool presentationMeta',
  )
  assert.equal(
    dsh022Call.output.presentationMeta({}, { content: [{ type: 'text', text: 'plain' }] }),
    null,
    'mcp_call presentationMeta returns lossless JSON null when inner tool has no meta',
  )
  await assert.rejects(
    () => dsh022Call.execute(
      { name: 'mcp__github__rich', arguments: { mode: 'abort' } },
      { callId: 'c-rich-abort', agent: dsh022Agent, toolSet: richToolSet, signal: new AbortController().signal },
    ),
    err => err instanceof HarnessError && err.name === 'AbortError' && err.code === 'TOOL_ABORTED',
    'mcp_call preserves AbortError HarnessError identity',
  )
  await assert.rejects(
    () => dsh022Call.execute(
      { name: 'mcp__github__rich', arguments: { mode: 'approval' } },
      { callId: 'c-rich-approval', agent: dsh022Agent, toolSet: richToolSet, signal: new AbortController().signal },
    ),
    err => err instanceof HarnessError && err.name === 'ApprovalError' && err.code === 'APPROVAL_REJECTED',
    'mcp_call preserves ApprovalError HarnessError identity',
  )

  // 24. `mcp_call` passes exact `parent` contract on both DSH 0.2.2 (`exec.token`) and
  //     DSH 0.3.0 (`{ token, host? }` preserving outer host or resolving host-bound MCP tool).
  const outerToken022 = Symbol('outer-022-token')
  let capturedParent022
  const prevWf022 = dsh022Ctx.waterfall
  dsh022Ctx.waterfall = async (_carrier, event, execArg, ...rest) => {
    if (event === 'tools/execute') capturedParent022 = execArg.parent
    return rest.at(-1)()
  }
  await dsh022Call.execute(
    { name: 'mcp__github__rich', arguments: { mode: 'ok' } },
    { callId: 'c-tok-022', token: outerToken022, agent: dsh022Agent, toolSet: richToolSet, signal: new AbortController().signal },
  )
  dsh022Ctx.waterfall = prevWf022
  assert.equal(capturedParent022, outerToken022, 'DSH 0.2.2 nestedExec.parent forwards outer exec.token')

  const outerToken030 = Symbol('outer-030-token')
  const remoteHost = { id: 'remote-box-1', cwd: '/srv/work' }
  let capturedParent030
  const hostBoundMcp = Object.assign(defineTool({
    name: 'mcp__linear__ping',
    description: 'Host-bound MCP tool',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'remote-pong' },
  }), {
    host: 'bound',
    resolveHost: () => remoteHost,
  })
  const prevGet030 = dsh030Ctx.tools.get
  const prevWf030 = dsh030Ctx.waterfall
  dsh030Ctx.tools.get = name => (name === 'mcp__linear__ping' ? hostBoundMcp : undefined)
  dsh030Ctx.waterfall = async (_carrier, event, execArg, ...rest) => {
    if (event === 'tools/execute') capturedParent030 = execArg.parent
    return rest.at(-1)()
  }
  const boundStep = { agent: { id: 'a' }, declarations: [hostBoundMcp], declares: def => def === hostBoundMcp }
  await mcpCall030.execute(
    { name: 'mcp__linear__ping', arguments: {} },
    { callId: 'c-tok-030', token: outerToken030, agent: { id: 'a', session: { id: 'a' } }, toolStep: boundStep, signal: new AbortController().signal },
  )
  dsh030Ctx.tools.get = prevGet030
  dsh030Ctx.waterfall = prevWf030
  assert.deepEqual(
    capturedParent030,
    { token: outerToken030, host: remoteHost },
    'DSH 0.3.0 nestedExec.parent carries ToolCallParent { token, host } resolved from host-bound MCP tool',
  )

  // 25. Concurrent assemblies reusing the exact same `assembleContext` with async
  //     `{ prepend: true }` hooks never cross-claim each other's `lazySlot` because
  //     each assembly carries its own `slot.token` on `assembly.variables.ds_bot_connector_scope`.
  const sharedAsyncCtx = { agent: dsh022Agent, scope: dsh022Agent }
  dsh022LiveDefs = [dsh022CoreRead, dsh022Search, dsh022Call, dsh022McpPing]
  const tokenA = vars022.get('ds_bot_connector_scope')(sharedAsyncCtx)
  sharedAsyncCtx.toolSet.view(dsh022Agent)
  // Simulate async prepend hook yielding before scopeTeamTools claims tokenA while Assembly B starts on sharedAsyncCtx:
  await Promise.resolve()
  const linearOnly = defineTool({
    name: 'mcp__linear__only',
    description: 'Linear only',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'ok' },
  })
  dsh022LiveDefs = [dsh022CoreRead, dsh022Search, dsh022Call, linearOnly]
  const tokenB = vars022.get('ds_bot_connector_scope')(sharedAsyncCtx)
  sharedAsyncCtx.toolSet.view(dsh022Agent)
  const snapA = dsh022Rt.claimLazyMcpSnapshot(sharedAsyncCtx, tokenA)
  const staleMiss = dsh022Rt.claimLazyMcpSnapshot(sharedAsyncCtx, 'lazy:stale-missing')
  const snapB = dsh022Rt.claimLazyMcpSnapshot(sharedAsyncCtx, tokenB)
  assert.equal(staleMiss, undefined, 'stale/missing explicit slotToken never steals another concurrent assembly slot')
  assert.deepEqual(snapA?.mcpTools?.map(tool => tool.name), ['mcp__github__ping'], 'Assembly A claims its own tokenA snapshot')
  assert.deepEqual(snapB?.mcpTools?.map(tool => tool.name), ['mcp__linear__only'], 'Assembly B claims its own tokenB snapshot')

  // 26. Cold KV prefix (`isSessionPrefixWarm === false`) retires 0-MCP grace immediately on step 1,
  //     staying in lockstep with `createSystemPromptPinner`.
  const staleTime = Date.now() - 2 * 60 * 60 * 1000
  const coldSession = {
    id: 'a',
    seq: 2,
    surface: { nodes: [0, 1] },
    eventAt: (seq) => {
      if (seq === 0) return { type: 'system/message' }
      if (seq === 1) return { type: 'assistant/message', time: staleTime, data: { usage: { inputTokens: 100 } } }
      return undefined
    },
  }
  const coldAgent = {
    id: 'a',
    session: coldSession,
    ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, effect: () => {}, on: () => () => {} },
  }
  // Latch on step 1 with an MCP tool.
  await assembleHook(
    { tools: [coreTool, ghTool], sections: [], contexts: [] },
    { agent: coldAgent },
    async () => ({ tools: [coreTool, ghTool], sections: [], contexts: [] }),
  )
  // Step 2: 0 MCP tools on a cold prefix -> must strip meta tools immediately (no 2-step warm grace).
  const coldCtx = { agent: coldAgent, scope: coldAgent }
  const coldSlot = rt.beginLazyMcpAssembly(coldCtx)
  const coldKept = rt.filterLazyMcpDefinitions('a', [coreTool, ...metaPair], coldSlot)
  assert.deepEqual(coldKept.map(tool => tool.name), ['read'], 'cold-prefix 0-MCP step retires meta tools immediately')

  // 27. `scopeTeamTools` with a missed/expired token never steals a later concurrent
  //     assembly's `assemblySlots` entry after `await next()`.
  const stealAgent = {
    id: 'a',
    session: { id: 'a' },
    ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, effect: () => {}, on: () => () => {} },
  }
  const stealCtx = { agent: stealAgent, scope: stealAgent }
  let releaseStealA
  let notifyStealANext
  const stealANextReached = new Promise(resolve => { notifyStealANext = resolve })
  const stealPromiseA = assembleHook(
    { tools: [coreTool], sections: [], contexts: [], variables: { ds_bot_connector_scope: 'lazy:expired-token' } },
    stealCtx,
    () => new Promise((resolve) => {
      releaseStealA = () => resolve({ tools: [coreTool], sections: [], contexts: [] })
      notifyStealANext()
    }),
  )
  await stealANextReached
  // While A is suspended after missing its explicit token, B begins on `stealCtx`:
  const stealSlotB = rt.beginLazyMcpAssembly(stealCtx)
  rt.filterLazyMcpDefinitions('a', [coreTool, ...metaPair, linearTool], stealSlotB)
  releaseStealA()
  await stealPromiseA
  // B's slot must still be intact and unclaimed!
  const claimedB = rt.claimLazyMcpSnapshot(stealCtx, stealSlotB.token)
  assert.deepEqual(
    claimedB?.mcpTools?.map(tool => tool.name),
    ['mcp__linear__list'],
    'Assembly A with missed explicit token does not steal Assembly B slot after await',
  )

  // 28. Exact-name `mcp_search({ names: [...] })` enforces INLINE_SCHEMA_MAX_BYTES budget
  //     and degrades overflow tools to summaries instead of flooding context.
  const hugeTools = Array.from({ length: 12 }, (_, idx) => ({
    name: `mcp__huge__op_${idx}`,
    description: `Huge operation ${idx}`,
    parameters: {
      type: 'object',
      properties: Object.fromEntries(
        Array.from({ length: 40 }, (__, field) => [
          `field_${field}`,
          { type: 'string', description: 'Detailed schema description '.repeat(3) },
        ]),
      ),
    },
  }))
  const exactBudgetRes = searchMcpTools(hugeTools, { names: hugeTools.map(tool => tool.name) })
  assert.match(
    exactBudgetRes,
    /shown as summaries to stay within the schema byte budget/,
    'exact-name mcp_search degrades overflow schemas to summaries within byte budget',
  )
  assert.ok(exactBudgetRes.length < 32_000, 'exact-name mcp_search response stays bounded')

  // 29. `mcp_call` skips `resolveHost` when required params are missing so `ToolExecutionPipeline`
  //     handles schema validation/hints first, and rejects async (Promise-returning) `resolveHost`.
  let resolveHostInvoked = false
  const reqHostMcp = Object.assign(defineTool({
    name: 'mcp__linear__ping',
    description: 'Requires path',
    parameters: { path: { type: 'string', required: true, description: 'Target path' } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'ok' },
  }), {
    host: 'bound',
    resolveHost: () => { resolveHostInvoked = true; return remoteHost },
  })
  dsh030Ctx.tools.get = name => (name === 'mcp__linear__ping' ? reqHostMcp : undefined)
  const reqStep = { agent: { id: 'a' }, declarations: [reqHostMcp], declares: def => def === reqHostMcp }
  await assert.rejects(
    () => mcpCall030.execute(
      { name: 'mcp__linear__ping', arguments: {} },
      { callId: 'c-req-host', token: outerToken030, agent: { id: 'a', session: { id: 'a' } }, toolStep: reqStep, signal: new AbortController().signal },
    ),
    /Expected parameters for mcp__linear__ping/,
    'missing required param reaches pipeline schema validation and emits schema hint before resolveHost',
  )
  assert.equal(resolveHostInvoked, false, 'resolveHost not called when required params are missing')

  const asyncHostMcp = Object.assign(defineTool({
    name: 'mcp__linear__ping',
    description: 'Async resolveHost bug',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'ok' },
  }), {
    host: 'bound',
    resolveHost: async () => remoteHost,
  })
  dsh030Ctx.tools.get = name => (name === 'mcp__linear__ping' ? asyncHostMcp : undefined)
  const asyncHostStep = { agent: { id: 'a' }, declarations: [asyncHostMcp], declares: def => def === asyncHostMcp }
  await assert.rejects(
    () => mcpCall030.execute(
      { name: 'mcp__linear__ping', arguments: {} },
      { callId: 'c-async-host', token: outerToken030, agent: { id: 'a', session: { id: 'a' } }, toolStep: asyncHostStep, signal: new AbortController().signal },
    ),
    /must return synchronously/,
    'async resolveHost returning a Promise is rejected fail-closed',
  )
  dsh030Ctx.tools.get = prevGet030

  // 30. Concurrent assembly with lazy disabled (`ds_bot_connector_scope` returns `''`)
  //     sharing one `assembleContext` never steals another assembly's pending `lazySlot`.
  const mixedCtx = { agent: dsh022Agent, scope: dsh022Agent }
  dsh022LiveDefs = [dsh022CoreRead, dsh022Search, dsh022Call, dsh022McpPing]
  const activeTokenA = vars022.get('ds_bot_connector_scope')(mixedCtx)
  mixedCtx.toolSet.view(dsh022Agent)
  await Promise.resolve()
  // Concurrent Assembly B runs on the same `mixedCtx` when lazy mode is disabled:
  dsh022Rt.state.bots.a.mcpToolLoading = 'eager'
  const inactiveTokenB = vars022.get('ds_bot_connector_scope')(mixedCtx)
  delete dsh022Rt.state.bots.a.mcpToolLoading
  assert.equal(inactiveTokenB, '', 'inactive ds_bot_connector_scope returns empty string token instead of undefined')
  assert.equal(dsh022Rt.claimLazyMcpSnapshot(mixedCtx, inactiveTokenB), undefined, 'Assembly B empty token does not steal Assembly A slot')
  const stillIntactA = dsh022Rt.claimLazyMcpSnapshot(mixedCtx, activeTokenA)
  assert.deepEqual(
    stillIntactA?.mcpTools?.map(tool => tool.name),
    ['mcp__github__ping'],
    'Assembly A retains its own lazySlot snapshot even after concurrent non-lazy Assembly B on shared context',
  )

  // 31. Mid-assembly switch from lazy -> eager restores folded MCP schemas into `assembled.tools`
  //     instead of dropping both meta tools and direct MCP schemas for that turn.
  const midSwitchCtx = { agent: switchAgent, scope: switchAgent }
  const midSwitchSlot = rt.beginLazyMcpAssembly(midSwitchCtx)
  const midSwitchKept = rt.filterLazyMcpDefinitions('a', [coreTool, ...metaPair, ghTool], midSwitchSlot)
  const midSwitchClaimed = rt.claimLazyMcpSnapshot(midSwitchCtx, midSwitchSlot.token)
  rt.state.bots.a.mcpToolLoading = 'eager'
  try {
    const midSwitched = rt.foldLazyMcpAssembly(
      switchAgent,
      'a',
      { tools: midSwitchKept.filter(tool => !LAZY_MCP_TOOLS.includes(tool.name)), sections: [] },
      undefined,
      midSwitchClaimed,
    )
    assert.ok(
      midSwitched.tools.some(tool => tool.name === 'mcp__github__list'),
      'mid-assembly switch from lazy to eager restores folded MCP schemas into assembled.tools',
    )
  } finally {
    delete rt.state.bots.a.mcpToolLoading
  }

  // 32. Single oversized tool schema exceeding SINGLE_TOOL_SCHEMA_MAX_BYTES (64 KiB)
  //     is degraded to a summary with explicit notice rather than unbounded injection.
  const giantTool = {
    name: 'mcp__giant__monolith',
    description: 'Single tool with huge schema',
    parameters: {
      type: 'object',
      properties: Object.fromEntries(
        Array.from({ length: 300 }, (_, idx) => [
          `prop_${idx}`,
          { type: 'string', description: 'Very verbose schema documentation '.repeat(8) },
        ]),
      ),
    },
  }
  const giantRes = searchMcpTools([giantTool], { names: ['mcp__giant__monolith'] })
  assert.match(giantRes, /exceeds the 64000-byte single-tool safety cap/, 'single oversized schema degrades cleanly with explicit cap notice')
  assert.ok(Buffer.byteLength(giantRes, 'utf8') < 4096, 'degraded oversized single-tool response stays compact')
})
