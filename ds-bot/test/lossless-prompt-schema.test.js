import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, LlmError, createUserMessage } from '@deepseek-ai/dsh-llm'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { createRuntime } from '../index.js'
import { compactToolSchema, inlineToolSchemaRefs, plainToolSchema } from '../src/host/tool-schema.js'
import { orderToolsByStability, stabilityBucketOf } from '../src/host/tool-bucket-order.js'
import { resolveViewInput } from '../src/deep-view/core.js'
import { DEEP_VIEW_COMPONENT_SPECS, deepViewErrorHint, showViewParameters } from '../src/deep-view/tool-schema.js'
import { fakeContext } from './fake-ctx.js'

describe('compactToolSchema (lossless schema normalization)', () => {
  test('strips schema-meta keys, key-duplicate titles, empty required arrays, and excess whitespace while preserving all semantics', () => {
    const raw = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'urn:test:schema',
      $comment: 'internal generator note',
      type: 'object',
      properties: {
        sort_order: {
          type: 'string',
          title: 'Sort Order',
          enum: ['ASC', 'DESC'],
          description: '  Order   direction.\n\n  Defaults to DESC.  ',
          default: 'DESC',
        },
        filePath: {
          type: 'string',
          title: 'filePath',
          description: '   ',
        },
        query: {
          type: 'string',
          title: 'JQL Filter Expression',
          description: 'Search query',
          examples: ['project = APP'],
        },
        nested: {
          type: 'object',
          properties: {
            item_id: { type: 'integer', title: 'Item Id' },
          },
          required: [],
        },
      },
      required: ['sort_order'],
    }
    const compacted = compactToolSchema(raw)
    assert.equal(compacted.$schema, undefined)
    assert.equal(compacted.$id, undefined)
    assert.equal(compacted.$comment, undefined)
    // Duplicate titles stripped; informative title kept.
    assert.equal(compacted.properties.sort_order.title, undefined)
    assert.equal(compacted.properties.filePath.title, undefined)
    assert.equal(compacted.properties.query.title, 'JQL Filter Expression')
    assert.deepEqual(compacted.properties.query.examples, ['project = APP'])
    // Descriptions cleaned or removed when empty.
    assert.equal(compacted.properties.sort_order.description, 'Order   direction.\n\n  Defaults to DESC.')
    assert.equal(compacted.properties.filePath.description, undefined)
    // Empty required array removed; non-empty preserved.
    assert.equal(compacted.properties.nested.required, undefined)
    assert.deepEqual(compacted.required, ['sort_order'])
    assert.equal(compacted.properties.nested.properties.item_id.title, undefined)
    // Input is never mutated.
    assert.equal(raw.$schema, 'https://json-schema.org/draft/2020-12/schema')
    assert.equal(raw.properties.sort_order.title, 'Sort Order')
  })

  test('returns identical reference when schema is already compact', () => {
    const clean = {
      type: 'object',
      properties: { name: { type: 'string', description: 'Exact Bot name' } },
      required: ['name'],
    }
    assert.equal(compactToolSchema(clean), clean)
    assert.equal(compactToolSchema(inlineToolSchemaRefs(clean)), clean)
    assert.deepEqual(compactToolSchema(plainToolSchema(clean)), clean)
  })
})

describe('orderToolsByStability (cross-Bot prefix cache sharing)', () => {
  const teamToolNames = new Set(['list_bots', 'delegate_work', 'ask_user', 'show_view', 'read_own_chat', 'create_bot'])
  const mainToolNames = new Set(['create_bot', 'stop_bot', 'create_group', 'delete_group'])

  test('places universal base tools before team tools, role tools, and per-Bot MCP/plugin tail tools', () => {
    const botA = [
      { name: 'mcp__airtable__list_records' },
      { name: 'show_view' },
      { name: 'read' },
      { name: 'browser_open' },
      { name: 'list_bots' },
      { name: 'bash' },
      { name: 'mcp__github__create_issue' },
      { name: 'run_code' },
    ]
    const botB = [
      { name: 'show_view' },
      { name: 'read' },
      { name: 'list_bots' },
      { name: 'bash' },
      { name: 'mcp__notion__search' },
      { name: 'run_code' },
      { name: 'create_bot' },
    ]
    const orderedA = orderToolsByStability(botA, { teamToolNames, mainToolNames }).map(t => t.name)
    const orderedB = orderToolsByStability(botB, { teamToolNames, mainToolNames }).map(t => t.name)

    assert.deepEqual(orderedA, [
      'run_code',
      'bash', 'read',
      'list_bots', 'show_view',
      'mcp__airtable__list_records', 'browser_open', 'mcp__github__create_issue',
    ])
    assert.deepEqual(orderedB, [
      'run_code',
      'bash', 'read',
      'list_bots', 'show_view',
      'create_bot',
      'mcp__notion__search',
    ])
    // Both Bots share an identical 5-tool prefix despite Bot A having mcp__airtable__* (alphabetically ahead of `bash`!).
    assert.deepEqual(orderedA.slice(0, 5), orderedB.slice(0, 5))
    // Tail bucket 4 preserves append-only reveal order (e.g. lazy MCP reveals mcp__z before mcp__a).
    const lazyReveal = [{ name: 'read' }, { name: 'mcp__z__last' }, { name: 'mcp__a__first' }]
    assert.deepEqual(
      orderToolsByStability(lazyReveal, { teamToolNames, mainToolNames }).map(t => t.name),
      ['read', 'mcp__z__last', 'mcp__a__first'],
    )
    assert.equal(stabilityBucketOf('run_code', { teamToolNames, mainToolNames }), 0)
    assert.equal(stabilityBucketOf('read', { teamToolNames, mainToolNames }), 1)
    assert.equal(stabilityBucketOf('list_bots', { teamToolNames, mainToolNames }), 2)
    assert.equal(stabilityBucketOf('create_bot', { teamToolNames, mainToolNames }), 3)
    assert.equal(stabilityBucketOf('mcp__alpha__z', { teamToolNames, mainToolNames }), 4)
    // Optional / capability-pack tools without known prefixes also land in tail bucket 4.
    assert.equal(stabilityBucketOf('cua', { teamToolNames, mainToolNames }), 4)
    assert.equal(stabilityBucketOf('document_render', { teamToolNames, mainToolNames }), 4)

    // Conditional team tools (pack tools, OCR, lazy MCP) land in Bucket 3 AFTER unconditional shared team tools (Bucket 2).
    const teamWithConditionals = new Set([...teamToolNames, 'use_pack', 'drop_pack', 'read_document', 'mcp_search', 'mcp_call', 'mcp_invoke', 'come_back'])
    assert.equal(stabilityBucketOf('come_back', { teamToolNames: teamWithConditionals, mainToolNames }), 3, 'only in the chat with the user')
    assert.equal(stabilityBucketOf('drop_pack', { teamToolNames: teamWithConditionals, mainToolNames }), 3)
    assert.equal(stabilityBucketOf('use_pack', { teamToolNames: teamWithConditionals, mainToolNames }), 3)
    assert.equal(stabilityBucketOf('read_document', { teamToolNames: teamWithConditionals, mainToolNames }), 3)
    assert.equal(stabilityBucketOf('mcp_search', { teamToolNames: teamWithConditionals, mainToolNames }), 3)
    assert.equal(stabilityBucketOf('mcp_call', { teamToolNames: teamWithConditionals, mainToolNames }), 3)
    assert.equal(stabilityBucketOf('mcp_invoke', { teamToolNames: teamWithConditionals, mainToolNames }), 3)
    const botWithPacks = [
      { name: 'drop_pack' },
      { name: 'mcp_search' },
      { name: 'show_view' },
      { name: 'list_bots' },
      { name: 'read' },
    ]
    const botWithoutPacks = [
      { name: 'show_view' },
      { name: 'list_bots' },
      { name: 'read' },
    ]
    const ordWith = orderToolsByStability(botWithPacks, { teamToolNames: teamWithConditionals, mainToolNames }).map(t => t.name)
    const ordWithout = orderToolsByStability(botWithoutPacks, { teamToolNames: teamWithConditionals, mainToolNames }).map(t => t.name)
    assert.deepEqual(ordWith.slice(0, 3), ordWithout)
    assert.deepEqual(ordWith, ['read', 'list_bots', 'show_view', 'drop_pack', 'mcp_search'])

    // Code Mode entrypoint order ['run_code', 'read', 'wait_for_script'] must stay untouched (same reference!).
    const codeModeTools = [{ name: 'run_code' }, { name: 'read' }, { name: 'wait_for_script' }]
    assert.equal(orderToolsByStability(codeModeTools, { teamToolNames, mainToolNames }), codeModeTools)
  })

  test('scopeTeamTools invalidates cachedTeamToolNames on equal-count removeTeamTool + addTeamTool swap', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'dsb-team-tools-ver-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['m1'],
      revision: 1,
      bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1 } },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    }))
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home, browserExecutablePath: process.execPath })
    t.after(async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })

    const scopeListener = ctx.listeners.get('system-prompt/assemble')
      ?.find(fn => /scopeTeamTools/.test(String(fn)))
    assert.ok(scopeListener, 'scopeTeamTools listener must be registered')
    const agent = {
      id: 'm1',
      session: { id: 'm1', header: { cwd: home }, requestHeader: () => undefined, deriveMessages: () => [] },
      ctx: {
        tools: { register: () => () => {}, restrict: () => () => {} },
        effect: fn => (typeof fn === 'function' ? fn() : undefined),
        on: () => () => {},
      },
    }

    rt.addTeamTool({ name: 'alpha_shared_tool', description: 'alpha', parameters: { type: 'object', properties: {} }, execute: async () => 'ok' })
    const countAfterAdd = rt.teamTools.length
    const firstAssembly = {
      tools: [
        { name: 'custom_tail_tool' },
        { name: 'create_bot' },
        { name: 'alpha_shared_tool' },
        { name: 'read' },
      ],
      sections: [],
    }
    const firstOut = await scopeListener(firstAssembly, { agent }, async () => firstAssembly)
    assert.deepEqual(firstOut.tools.map(tool => tool.name), ['read', 'alpha_shared_tool', 'create_bot', 'custom_tail_tool'])

    // Equal-count replacement: remove alpha_shared_tool and add beta_shared_tool.
    rt.removeTeamTool('alpha_shared_tool')
    rt.addTeamTool({ name: 'beta_shared_tool', description: 'beta', parameters: { type: 'object', properties: {} }, execute: async () => 'ok' })
    assert.equal(rt.teamTools.length, countAfterAdd, 'teamTools.length must stay equal across remove + add')

    const secondAssembly = {
      tools: [
        { name: 'custom_tail_tool' },
        { name: 'create_bot' },
        { name: 'beta_shared_tool' },
        { name: 'alpha_shared_tool' },
        { name: 'read' },
      ],
      sections: [],
    }
    const secondOut = await scopeListener(secondAssembly, { agent }, async () => secondAssembly)
    // beta_shared_tool is now a Bucket 2 team tool (before Main-only create_bot in Bucket 3),
    // while removed alpha_shared_tool drops to tail Bucket 4 after create_bot.
    assert.deepEqual(
      secondOut.tools.map(tool => tool.name),
      ['read', 'beta_shared_tool', 'create_bot', 'custom_tail_tool', 'alpha_shared_tool'],
    )
  })

  test('real DSH SystemPrompt.assemble() + llm/stream waterfall delivers stability-bucketed tools outbound (P1-10)', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'dsb-tool-order-real-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['bot-a'],
      revision: 1,
      bots: {
        'bot-a': { id: 'bot-a', sessionId: 'bot-a', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1 },
        'bot-b': { id: 'bot-b', sessionId: 'bot-b', name: 'Worker', role: 'Worker', instructions: '', createdAt: 2 },
        'bot-local': { id: 'bot-local', sessionId: 'bot-local', name: 'Codex', role: 'Codex', model: 'local-codex-cli/default', instructions: '', createdAt: 3 },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    }))

    const root = new Context()
    t.after(async () => {
      await root.fiber.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })
    await mountAgentLoopTestDependencies(root)

    // Register a realistic mix of tools on real DSH ToolsService.
    const dummyOutput = { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] }
    const dummyParams = { type: 'object', properties: { q: { type: 'string' } } }
    for (const name of [
      'mcp__airtable__list_records',
      'browser_open',
      'bash',
      'read',
      'list_bots',
      'show_view',
      'mcp__github__create_issue',
    ]) {
      root.tools.register({ name, description: name, parameters: dummyParams, output: dummyOutput, execute: async () => 'ok' })
    }

    const fake = fakeContext()
    for (const key of ['connection', 'sessions', 'sessionController', 'sessionManager', 'agents', 'credentials', 'settings', 'approval', 'workspace', 'commands', 'skills', 'attachments', 'logger']) {
      if (!root.get(key) && fake[key]) root.provide(key, fake[key])
    }

    const seenRequests = []
    class CaptureAdapter extends LlmAdapter {
      providerInfo(provider) { return { id: provider, name: provider === 'order-test' ? 'Order Test' : provider } }
      imageRequestTarget(provider, model, image) {
        if (provider === 'order-test' && model === '') {
          throw new LlmError(`pi-ai provider "${provider}" has no configured model ""`, 'UNKNOWN_MODEL')
        }
        return super.imageRequestTarget(provider, model, image)
      }
      async resolveModel(provider, id) {
        return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
      }
      async *stream(options) {
        seenRequests.push(options)
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    root.llm.registerAdapter(['order-test', 'local-codex-cli'], new CaptureAdapter())
    root.llm.registerConfigurableProviders([
      { provider: 'order-test', displayName: 'Order Test', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'order-test'], declared: true },
    ])

    const rt = createRuntime(root, { home, mcpToolLoading: 'eager', browserExecutablePath: process.execPath })
    await rt.load()

    const agentA = { id: 'bot-a', session: { id: 'bot-a', header: { cwd: home }, requestHeader: () => undefined, deriveMessages: () => [] } }

    // 1. Real DSH SystemPrompt.assemble() keeps `tools` provider-owned and sorts them
    // lexicographically (ignoring waterfall edits), proving `system-prompt/assemble` alone
    // could never reorder outbound tools in production DSH.
    const assembledA = await root.systemPrompt.assemble({ agent: agentA, scope: agentA })
    const assembledNamesA = assembledA.tools.map(tool => tool.name)
    assert.deepEqual(
      assembledNamesA,
      [...assembledNamesA].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      'real DSH SystemPrompt.assemble() returns lexicographically sorted tools',
    )
    assert.ok(
      assembledNamesA.indexOf('browser_open') < assembledNamesA.indexOf('read'),
      'lexicographical sort places browser_open before read',
    )
    assert.ok(
      assembledNamesA.indexOf('mcp__airtable__list_records') < assembledNamesA.indexOf('read'),
      'lexicographical sort places mcp__airtable__list_records before read',
    )

    const runStream = async (options) => {
      seenRequests.length = 0
      const frozen = Object.freeze({
        provider: 'order-test',
        model: 'test-model',
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })],
        ...options,
      })
      const chunks = []
      for await (const chunk of root.llm.stream(frozen)) chunks.push(chunk)
      assert.equal(chunks.length > 0, true)
      assert.equal(seenRequests.length, 1, 'adapter must receive exactly one outbound request')
      return seenRequests[0]
    }

    // 2. Sending the real assembled tools through `root.llm.stream` reorders them by stability
    // bucket (and preserves that order across `chatgpt.js` cache-affinity sessionId rewriting).
    const outA = await runStream({ sessionId: 'bot-a', tools: assembledA.tools })
    assert.notEqual(outA.sessionId, 'bot-a', 'cacheAffinitySession must still rewrite sessionId after tool ordering')
    assert.equal(rt.isCacheAffinityRewritten(outA), true)
    const outNamesA = outA.tools.map(tool => tool.name)
    assert.deepEqual(
      outNamesA.slice(0, 4),
      ['bash', 'read', 'list_bots', 'show_view'],
      `universal & team tools must lead outbound request, got: ${JSON.stringify(outNamesA)}`,
    )
    const tailNamesA = outNamesA.slice(4)
    assert.ok(tailNamesA.includes('browser_open'))
    assert.ok(tailNamesA.includes('mcp__airtable__list_records'))
    assert.ok(tailNamesA.includes('mcp__github__create_issue'))
    assert.deepEqual(
      tailNamesA,
      assembledNamesA.filter(name => !['bash', 'read', 'list_bots', 'show_view'].includes(name)),
      'tail bucket 4 tools must appear after shared buckets in preserved relative order',
    )

    // 3. Sibling Bot B with different MCP and role tools shares an identical 4-tool prefix with Bot A.
    const outB = await runStream({
      sessionId: 'bot-b',
      tools: [
        { name: 'mcp__notion__search', parameters: dummyParams },
        { name: 'show_view', parameters: dummyParams },
        { name: 'read', parameters: dummyParams },
        { name: 'list_bots', parameters: dummyParams },
        { name: 'bash', parameters: dummyParams },
      ],
    })
    const outNamesB = outB.tools.map(tool => tool.name)
    assert.deepEqual(outNamesB, ['bash', 'read', 'list_bots', 'show_view', 'mcp__notion__search'])
    assert.deepEqual(outNamesA.slice(0, 4), outNamesB.slice(0, 4))

    // 4. Code Mode tools (`run_code` first, static core tools, conditional `tool_search`, tail `browser_exec`).
    const outCodeMode = await runStream({
      sessionId: 'bot-a',
      tools: [
        { name: 'browser_exec', parameters: dummyParams },
        { name: 'read', parameters: dummyParams },
        { name: 'run_code', parameters: dummyParams },
        { name: 'tool_search', parameters: dummyParams },
        { name: 'wait_for_script', parameters: dummyParams },
      ],
    })
    assert.deepEqual(
      outCodeMode.tools.map(tool => tool.name),
      ['run_code', 'read', 'wait_for_script', 'tool_search', 'browser_exec'],
    )

    // 5. Append-only Bucket 4 reveal order (e.g. lazy MCP revealing mcp__z before mcp__a) is preserved.
    const outAppendOnly = await runStream({
      sessionId: 'bot-a',
      tools: [
        { name: 'mcp__z__last', parameters: dummyParams },
        { name: 'read', parameters: dummyParams },
        { name: 'mcp__a__first', parameters: dummyParams },
      ],
    })
    assert.deepEqual(
      outAppendOnly.tools.map(tool => tool.name),
      ['read', 'mcp__z__last', 'mcp__a__first'],
    )

    // 6. Equal-count removeTeamTool + addTeamTool swap invalidates cachedTeamToolNames on llm/stream.
    rt.addTeamTool({ name: 'alpha_stream_tool', description: 'alpha', parameters: dummyParams, execute: async () => 'ok' })
    const countAfterAdd = rt.teamTools.length
    const beforeSwap = await runStream({
      sessionId: 'bot-a',
      tools: [
        { name: 'custom_tail_tool', parameters: dummyParams },
        { name: 'create_bot', parameters: dummyParams },
        { name: 'alpha_stream_tool', parameters: dummyParams },
        { name: 'read', parameters: dummyParams },
      ],
    })
    assert.deepEqual(
      beforeSwap.tools.map(tool => tool.name),
      ['read', 'alpha_stream_tool', 'create_bot', 'custom_tail_tool'],
    )
    rt.removeTeamTool('alpha_stream_tool')
    rt.addTeamTool({ name: 'beta_stream_tool', description: 'beta', parameters: dummyParams, execute: async () => 'ok' })
    assert.equal(rt.teamTools.length, countAfterAdd)
    const afterSwap = await runStream({
      sessionId: 'bot-a',
      tools: [
        { name: 'custom_tail_tool', parameters: dummyParams },
        { name: 'create_bot', parameters: dummyParams },
        { name: 'beta_stream_tool', parameters: dummyParams },
        { name: 'alpha_stream_tool', parameters: dummyParams },
        { name: 'read', parameters: dummyParams },
      ],
    })
    assert.deepEqual(
      afterSwap.tools.map(tool => tool.name),
      ['read', 'beta_stream_tool', 'create_bot', 'custom_tail_tool', 'alpha_stream_tool'],
    )

    // 7. Non-Bot (Classic DSH Agent) and Local Agent Bot sessions are NOT reordered.
    const rawUnordered = [
      { name: 'mcp__airtable__list_records', parameters: dummyParams },
      { name: 'read', parameters: dummyParams },
    ]
    const outClassic = await runStream({ sessionId: 'plain-classic-session', tools: rawUnordered })
    assert.deepEqual(outClassic.tools.map(tool => tool.name), ['mcp__airtable__list_records', 'read'])

    const outLocal = await runStream({ sessionId: 'bot-local', provider: 'local-codex-cli', tools: rawUnordered })
    assert.deepEqual(outLocal.tools.map(tool => tool.name), ['mcp__airtable__list_records', 'read'])
  })
})

describe('show_view compact schema & self-correcting error reference', () => {
  test('real registered show_view tool stays within size budget and returns self-correcting hints end-to-end (including mixed-case JSON types)', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'dsb-prompt-schema-real-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['m1'],
      revision: 1,
      bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1 } },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    }))
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home })
    t.after(async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })

    // Measure the ACTUAL compiled production `show_view` tool registered by `tools.js` (NOT a copied string!).
    const showViewTool = rt.teamTools.find(def => def.name === 'show_view')
    assert.ok(showViewTool, 'real show_view tool must be registered on rt.teamTools')
    const schemaBytes = JSON.stringify(showViewTool.parameters).length + String(showViewTool.description ?? '').length
    assert.ok(schemaBytes < 2_600, `expected concise real registered show_view tool (<2600 chars), got ${schemaBytes}`)
    assert.ok(Object.hasOwn(showViewTool.parameters?.properties ?? {}, 'report_issue'), 'must include production report_issue param')
    assert.ok(showViewTool.description.includes('!card'), 'must include production IM suffix')

    // Execute the REAL show_view tool end-to-end with a mixed-case JSON type (`"Chart"`)
    // accepted by views.js `normalizeComponent` and prove deepViewErrorHint puts `- chart:` FIRST!
    const execResult = await showViewTool.execute(
      { title: 'Sales', view: { type: 'Chart', kind: 'line', categories: [], series: [] } },
      { agent: { id: 'm1' } },
    )
    assert.ok(typeof execResult === 'string')
    assert.ok((execResult.split('Component spec reference:\n')[1] ?? '').startsWith('- chart: { type: "chart"'), `real show_view execute must return chart spec FIRST for mixed-case "Chart", got: ${execResult}`)

    // Verify ACTUAL registered `bot-team-rules` system prompt section preserves archive cues cleanly.
    const rulesSection = ctx.sections.get('bot-team-rules')
    assert.ok(rulesSection, 'bot-team-rules section must be registered')
    const renderedRules = rulesSection.text({ agent: { id: 'm1' } })
    assert.match(renderedRules, /view "overview"/)
    assert.match(renderedRules, /view "browse"/)
    assert.match(renderedRules, /only_errors/)
    assert.match(renderedRules, /call_id/)
  })

  test('exposes full component specs on validation error with strict failing-path priority', () => {
    assert.ok(showViewParameters.view.description.includes('mathPoints'))
    assert.ok(showViewParameters.view.description.includes('locations'))
    assert.ok(showViewParameters.view.description.includes('values'))
    assert.ok(DEEP_VIEW_COMPONENT_SPECS.chart.includes('waterfall'))
    assert.ok(DEEP_VIEW_COMPONENT_SPECS.chart.includes('values: [number...]'))
    assert.ok(DEEP_VIEW_COMPONENT_SPECS.formula.includes('clamp'))

    const hint = deepViewErrorHint('view.children[0].categories: expected a non-empty array', {
      type: 'stack',
      children: [{ type: 'chart', kind: 'line' }, { type: 'metric', label: 'A', value: { '=': '1+1' } }],
    })
    assert.ok(hint.includes('Component spec reference:'))
    assert.ok(hint.includes('chart: { type: "chart"'))
    assert.ok(hint.includes('metric: { type: "metric"'))
    assert.ok(hint.includes('Formulas ({ "=": "expr" }'))

    // Complex view with >4 earlier non-layout component types: run REAL resolveViewInput validator!
    // Validator emits `root.children[4].categories: ...` (without naming "chart");
    // deepViewErrorHint must resolve the failing path and return `chart` spec first!
    const complexView = {
      type: 'stack',
      children: [
        { type: 'text', text: 'hi' },
        { type: 'badge', text: 'ok' },
        { type: 'callout', text: 'note' },
        { type: 'metric', label: 'M', value: 1 },
        { type: 'chart', kind: 'line', categories: [], series: [{ name: 's', data: [] }] },
      ],
    }
    const realValidation = resolveViewInput('Demo', complexView)
    assert.ok(typeof realValidation.error === 'string' && realValidation.error.length > 0)
    const deepHint = deepViewErrorHint(realValidation.error, complexView)
    const specSection = deepHint.split('Component spec reference:\n')[1] ?? ''
    assert.ok(specSection.startsWith('- chart: { type: "chart"'), `expected chart spec FIRST for real error "${realValidation.error}", got: ${deepHint}`)

    // Serialized JSON string view must resolve the exact same failing component spec as an object view.
    const serializedBadChart = JSON.stringify({ type: 'chart', kind: 'line' })
    const serializedErr = resolveViewInput('Demo', serializedBadChart)
    assert.ok(typeof serializedErr.error === 'string' && serializedErr.error.length > 0)
    const serializedHint = deepViewErrorHint(serializedErr.error, serializedBadChart)
    assert.ok((serializedHint.split('Component spec reference:\n')[1] ?? '').startsWith('- chart: { type: "chart"'), `expected chart spec FIRST for serialized JSON view, got: ${serializedHint}`)

    // Patch failure against a prior card must NOT let a stale component from existingView crowd out the patch's components.
    const staleExisting = { type: 'stack', children: [{ type: 'progress', percent: 50 }] }
    const patchErrHint = deepViewErrorHint(
      'root.children[0].children[3].categories: expected a non-empty array',
      'a = Text("hi")\nb = Badge("ok")\nc = Metric({ label: "M", value: 1 })\nd = Chart({ kind: "line" })\nroot = Stack([Row([a, b, c, d])])',
      staleExisting,
    )
    assert.ok(patchErrHint.includes('chart: { type: "chart"'), `patch hint must include Chart from attempted patch, got: ${patchErrHint}`)
    assert.ok(!patchErrHint.includes('progress: { type: "progress"'), `stale existingView progress must not crowd out attempted patch specs: ${patchErrHint}`)

    // Tab panel missing label with 3+ leaf component types inside: tabs spec MUST be placed first!
    const badTabsView = {
      type: 'tabs',
      children: [
        {
          type: 'stack',
          children: [
            { type: 'text', text: 'Overview' },
            { type: 'badge', text: 'Live' },
            { type: 'metric', label: 'Users', value: 42 },
            { type: 'callout', text: 'Note' },
          ],
        },
        { type: 'stack', label: 'Second', children: [{ type: 'text', text: 'B' }] },
      ],
    }
    const tabsErr = resolveViewInput('Tabs', badTabsView)
    assert.ok(typeof tabsErr.error === 'string' && tabsErr.error.length > 0)
    const tabsHint = deepViewErrorHint(tabsErr.error, badTabsView)
    assert.ok(tabsHint.includes('tabs: { type: "tabs"'), `expected tabs spec for missing panel label "${tabsErr.error}", got: ${tabsHint}`)

    // deepui-lang string with English words ("number", "input", "form") in error/string literals
    // must NOT crowd out actual failing DSL constructor (`Chart`).
    const dslErrHint = deepViewErrorHint(
      'expected a finite number for invalid input in Chart',
      'c = Chart({ kind: "line" })\nmsg = Text("Enter a valid number in the form input")\nroot = Stack([c, msg])',
    )
    assert.ok(dslErrHint.includes('chart: { type: "chart"'), `expected chart spec from DSL constructor, got: ${dslErrHint}`)
    assert.ok(!dslErrHint.includes('number: { type: "number"'), `must not match English word "number": ${dslErrHint}`)
    assert.ok(!dslErrHint.includes('form: { type: "form"'), `must not match English word "form": ${dslErrHint}`)

    // Root-level layout error (e.g. `view: tabs needs 2-8 panels`) must prioritize root `tabs` ahead of 4+ leaf children.
    const rootTabsView = {
      type: 'tabs',
      children: [{
        type: 'stack',
        label: 'Only',
        children: [
          { type: 'text', text: 'A' },
          { type: 'badge', text: 'B' },
          { type: 'callout', text: 'C' },
          { type: 'metric', label: 'D', value: 1 },
        ],
      }],
    }
    const rootTabsErr = resolveViewInput('Tabs', rootTabsView)
    assert.ok(typeof rootTabsErr.error === 'string' && rootTabsErr.error.length > 0)
    const rootTabsHint = deepViewErrorHint(rootTabsErr.error, rootTabsView)
    assert.ok((rootTabsHint.split('Component spec reference:\n')[1] ?? '').startsWith('- tabs: { type: "tabs"'), `expected tabs FIRST for root error "${rootTabsErr.error}", got: ${rootTabsHint}`)

    // Singleton `children` shorthand (normalized by `views.js` to `[child]`) must still resolve `[0]` to failing nested chart.
    const singletonView = {
      type: 'stack',
      children: {
        type: 'row',
        children: [
          { type: 'text', text: 'A' },
          { type: 'badge', text: 'B' },
          { type: 'callout', text: 'C' },
          { type: 'chart', kind: 'line', categories: [], series: [] },
        ],
      },
    }
    const singletonErr = resolveViewInput('Singleton', singletonView)
    assert.ok(typeof singletonErr.error === 'string' && singletonErr.error.length > 0)
    const singletonHint = deepViewErrorHint(singletonErr.error, singletonView)
    assert.ok((singletonHint.split('Component spec reference:\n')[1] ?? '').startsWith('- chart: { type: "chart"'), `expected chart FIRST for singleton children error "${singletonErr.error}", got: ${singletonHint}`)

    // Verify corrected specs for tabs, badge, callout, slider, number match real validator.
    const validRes = resolveViewInput('Tabs Demo', {
      type: 'tabs',
      children: [
        { type: 'stack', label: 'A', children: [{ type: 'badge', text: 'New' }, { type: 'callout', text: 'Info' }] },
        { type: 'stack', label: 'B', children: [{ type: 'slider', min: 0, max: 10, value: 5 }, { type: 'number', value: 3 }] },
      ],
    })
    assert.equal(validRes.error, undefined, `expected valid view, got error: ${validRes.error}`)
    assert.ok(DEEP_VIEW_COMPONENT_SPECS.tabs.includes('children: [stack|row with label]'))
    assert.ok(DEEP_VIEW_COMPONENT_SPECS.badge.includes('text'))
    assert.ok(!DEEP_VIEW_COMPONENT_SPECS.badge.includes('label'))
    assert.ok(!DEEP_VIEW_COMPONENT_SPECS.callout.includes('title?'))
    assert.ok(DEEP_VIEW_COMPONENT_SPECS.slider.includes('min, max, value,'))
    assert.ok(DEEP_VIEW_COMPONENT_SPECS.number.includes('label?, value,'))

    // Scatter chart with a data point whose domain `type` field happens to match a component name
    // (e.g. `{ x: 'n/a', y: 2, type: 'Image' }`) must keep `chart` FIRST and NOT treat data records as components!
    const scatterDashboard = {
      type: 'stack',
      children: [
        { type: 'text', text: 'Header' },
        { type: 'metric', label: 'Count', value: 10 },
        { type: 'badge', text: 'Live' },
        {
          type: 'chart',
          kind: 'scatter',
          xKey: 'x',
          yKey: 'y',
          colorKey: 'type',
          data: [{ x: 'n/a', y: 2, type: 'Image' }],
        },
      ],
    }
    const scatterErr = resolveViewInput('Scatter', scatterDashboard)
    assert.ok(typeof scatterErr.error === 'string' && scatterErr.error.length > 0)
    const scatterHint = deepViewErrorHint(scatterErr.error, scatterDashboard)
    const scatterSpecSection = scatterHint.split('Component spec reference:\n')[1] ?? ''
    assert.ok(scatterSpecSection.startsWith('- chart: { type: "chart"'), `expected chart FIRST for scatter data error "${scatterErr.error}", got: ${scatterHint}`)
    assert.ok(!scatterSpecSection.includes('- image:'), `data point type:"Image" must NOT be mistaken for an image component: ${scatterHint}`)

    // `{ item: [...] }` collection wrapper unwrapped by `views.js` `normalizeNode` must still resolve the failing child spec!
    const wrappedChildrenView = {
      type: 'stack',
      children: {
        item: [
          { type: 'text', text: 'Intro' },
          { type: 'chart', kind: 'line', categories: [], series: [] },
        ],
      },
    }
    const wrappedErr = resolveViewInput('Wrapped', wrappedChildrenView)
    assert.ok(typeof wrappedErr.error === 'string' && wrappedErr.error.length > 0)
    const wrappedHint = deepViewErrorHint(wrappedErr.error, wrappedChildrenView)
    assert.ok((wrappedHint.split('Component spec reference:\n')[1] ?? '').startsWith('- chart: { type: "chart"'), `expected chart FIRST for { item: [...] } wrapped children "${wrappedErr.error}", got: ${wrappedHint}`)

    // Non-array `{ item: chart }` is NOT unwrapped by `views.js`, so hint must NOT falsely lead with `chart`!
    const nonArrayWrapped = {
      type: 'stack',
      children: { item: { type: 'chart', kind: 'line', categories: ['A'], series: [{ values: [1] }] } },
    }
    const nonArrayErr = resolveViewInput('BadWrapper', nonArrayWrapped)
    assert.ok(typeof nonArrayErr.error === 'string' && nonArrayErr.error.length > 0)
    const nonArrayHint = deepViewErrorHint(nonArrayErr.error, nonArrayWrapped)
    assert.ok(!(nonArrayHint.split('Component spec reference:\n')[1] ?? '').startsWith('- chart:'), `non-array { item: chart } must not lead with chart: ${nonArrayHint}`)

    // English contractions/possessives (`can't`, `user's`, `users'`) in error messages,
    // comments in deepui-lang, and unclosed quotes on earlier lines must NOT swallow subsequent constructors.
    const apostropheErrHint = deepViewErrorHint(
      "can't parse user's Chart(kind: 'line') input; don't omit categories",
      'root = Stack([Text("ok")])',
    )
    assert.ok((apostropheErrHint.split('Component spec reference:\n')[1] ?? '').startsWith('- chart: { type: "chart"'), `apostrophe in error prose must not hide Chart(): ${apostropheErrHint}`)

    const commentAndUnclosedHint = deepViewErrorHint(
      'unexpected end of line in view',
      "# user's comment: don't use Table(fake)\n// another can't comment\nt = Text(\"unclosed string\nc = Chart({ kind: 'line' })\nroot = Stack([t, c])",
    )
    assert.ok(commentAndUnclosedHint.includes('chart: { type: "chart"'), `comment apostrophes and prior unclosed quote must not hide Chart(): ${commentAndUnclosedHint}`)
    assert.ok(!commentAndUnclosedHint.includes('table: { type: "table"'), `commented-out Table() must not pollute hint: ${commentAndUnclosedHint}`)
  })

  test('compactToolSchema preserves multiline Markdown, indented code examples, and __proto__ property keys', () => {
    const multilineDesc = 'Configure query:\n```yaml\nfilter:\n  status: open\n  limit: 10\n```\n- Keep indentation'
    const rawWithProto = JSON.parse('{"type":"object","required":[],"properties":{"__proto__":{"type":"string","description":"  Proto   field  "},"query":{"type":"string","description":' + JSON.stringify(multilineDesc) + '},"simple":{"type":"string","description":"  Single   line   prose  "}}}')
    const out = compactToolSchema(rawWithProto)
    assert.equal(out.properties.query.description, multilineDesc)
    // Intentional internal spaces in single-line descriptions (e.g. delimiter examples) are preserved verbatim; only outer whitespace is trimmed.
    assert.equal(out.properties.simple.description, 'Single   line   prose')
    assert.equal(Object.hasOwn(out.properties, '__proto__'), true, '__proto__ property must remain an own enumerable property')
    assert.equal(out.properties['__proto__'].description, 'Proto   field')
    assert.equal(Object.getPrototypeOf(out.properties), Object.prototype)
  })
})
