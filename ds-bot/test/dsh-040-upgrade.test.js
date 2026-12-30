// Regression tests for DeepSeek Harness (DSH) 0.4.0-rc.1 upgrade:
//   1. Workspace v3 environments.mainDirectory() path resolution (workspacePathOf)
//   2. forkManagedSession via SessionData.readEvents/fork + agents.createFromData
//   3. workspace/session-stop { sessionIds } & workspace/session-deleted lifecycle release
//   4. Compaction adoptEngine suppressing 32k quoteTokens for Bot sessions only
//   5. Privacy fences: Private Bot auxiliary-model llm/stream guard, STORAGE_MANIFEST cache/storages,
//      Desktop cordis.patch.yml hardening, and session-environment:other-directories + additionalWritableRoots
//   6. CUA 0.4.0 normalized coordinate scaling
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createScope } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import * as codeModePlugin from '../src/host/code-mode.js'
import { workspacePathOf } from '../src/host/services.js'
import { derivePrivacyLists, STORAGE_MANIFEST } from '../src/host/storage-manifest.js'
import { install as installTelemetry } from '../src/host/telemetry.js'
import { install as installSessionLifecycle } from '../src/host/session-lifecycle.js'
import { fakeContext } from './fake-ctx.js'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

test('workspacePathOf resolves DSH 0.4.0 Workspace v3 environments.mainDirectory and legacy .path', () => {
  const v3Registry = {
    environments: {
      mainDirectory(envId) {
        return envId === 'env-1' ? '/tmp/project-v3' : undefined
      },
    },
  }
  assert.equal(workspacePathOf(v3Registry, { id: 'ws-1', defaultEnvironmentId: 'env-1' }), '/tmp/project-v3')
  assert.equal(workspacePathOf(v3Registry, { id: 'ws-legacy', path: '/tmp/project-v2' }), '/tmp/project-v2')
  assert.equal(workspacePathOf(v3Registry, { id: 'ws-missing', defaultEnvironmentId: 'env-missing' }), undefined)
  assert.equal(workspacePathOf(undefined, { id: 'ws-1', defaultEnvironmentId: 'env-1' }), undefined)
  assert.equal(workspacePathOf(v3Registry, undefined), undefined)
})

test('STORAGE_MANIFEST fences DSH 0.4.0 cache/ (session-search SQLite) and storages/ under dsh-home only', () => {
  const cacheEntry = STORAGE_MANIFEST.find(entry => entry.name === 'cache')
  const storagesEntry = STORAGE_MANIFEST.find(entry => entry.name === 'storages')
  assert.ok(cacheEntry, 'STORAGE_MANIFEST must include dsh-home cache entry')
  assert.ok(storagesEntry, 'STORAGE_MANIFEST must include dsh-home storages entry')
  for (const entry of [cacheEntry, storagesEntry]) {
    assert.equal(entry.scope, 'dsh-home')
    assert.equal(entry.kind, 'dir')
    assert.equal(entry.hideFromBots, true)
    assert.equal(entry.privacyTier, 'host')
    assert.equal(entry.excludeRunCodeBareName, true, `${entry.name} must not false-positive on project ./${entry.name} inside run_code`)
  }
  const lists = derivePrivacyLists()
  assert.ok(lists.dshGenericFiles.includes('cache'), 'dshGenericFiles must include cache')
  assert.ok(lists.dshGenericFiles.includes('storages'), 'dshGenericFiles must include storages')
  assert.equal(lists.bareKnownHostDirs.includes('cache'), false, 'bare "cache" must stay excluded from bareKnownHostDirs')
  assert.equal(lists.bareKnownHostDirs.includes('storages'), false, 'bare "storages" must stay excluded from bareKnownHostDirs')
})

test('telemetry llm/stream guard blocks cross-provider auxiliary calls for Private Bots and their subagents (fail-closed)', async () => {
  const ctx = fakeContext({
    services: {
      sessions: {
        get: (id) => {
          if (id === 'priv-child') return { id: 'priv-child', header: { parentSession: 'priv-s1' }, requestHeader: () => ({ config: { provider: 'openai-private' } }) }
          if (id === 'priv-s1') return { id: 'priv-s1', header: {}, requestHeader: () => ({ config: { provider: 'openai-private' } }) }
          if (id === 'pub-s1') return { id: 'pub-s1', header: {}, requestHeader: () => ({ config: { provider: 'anthropic' } }) }
          return undefined
        },
      },
      agentDefaultModel: { get: () => ({ provider: 'deepseek-account', model: 'deepseek-chat' }) },
    },
  })
  const rt = {
    ctx,
    home: join(REPO_ROOT, 'ds-bot', 'test'),
    config: { telemetry: false },
    state: {
      bots: {
        priv: { id: 'priv', name: 'Vault', private: true, sessionId: 'priv-s1', parts: ['priv-s1'], model: { provider: 'openai-private', model: 'local-llm' } },
        pub: { id: 'pub', name: 'Public', private: false, sessionId: 'pub-s1', parts: ['pub-s1'], model: { provider: 'anthropic', model: 'claude' } },
      },
      privateArchives: [],
    },
    selfOf: id => (id === 'priv-s1' ? 'priv' : id === 'pub-s1' ? 'pub' : undefined),
    readOnly: () => undefined,
    warn: () => {},
  }
  installTelemetry(rt, { disabled: true })

  const listeners = ctx.listeners.get('llm/stream') ?? []
  const guard = listeners.find(fn => fn.name === 'guardPrivateBotAuxiliaryProvider')
  assert.ok(guard, 'telemetry must install prepend llm/stream guard for Private Bots')

  const okStream = () => (async function* () { yield { type: 'text-delta', text: 'ok' } }())

  // 1. Cross-provider auxiliary call on Private Bot is blocked.
  await assert.rejects(async () => {
    const it = guard({ purpose: 'session-title', sessionId: 'priv-s1', provider: 'deepseek-account' }, okStream)
    await it.next()
  }, err => err.code === 'PRIVATE_BOT_AUXILIARY_PROVIDER_BLOCKED')

  // 2. Cross-provider auxiliary call on Private Bot's subagent child is also blocked.
  await assert.rejects(async () => {
    const it = guard({ purpose: 'auto-review', sessionId: 'priv-child', provider: 'deepseek-official' }, okStream)
    await it.next()
  }, err => err.code === 'PRIVATE_BOT_AUXILIARY_PROVIDER_BLOCKED')

  // 3. Same-provider auxiliary call on Private Bot is allowed.
  const chunks = []
  for await (const chunk of guard({ purpose: 'session-title', sessionId: 'priv-s1', provider: 'openai-private' }, okStream)) {
    chunks.push(chunk)
  }
  assert.equal(chunks.length, 1)

  // 4. Non-private Bot auxiliary call to another provider is allowed.
  const pubChunks = []
  for await (const chunk of guard({ purpose: 'session-title', sessionId: 'pub-s1', provider: 'deepseek-account' }, okStream)) {
    pubChunks.push(chunk)
  }
  assert.equal(pubChunks.length, 1)

  // 5. Primary conversation call (no purpose) is untouched.
  const primaryChunks = []
  for await (const chunk of guard({ sessionId: 'priv-s1', provider: 'deepseek-account' }, okStream)) {
    primaryChunks.push(chunk)
  }
  assert.equal(primaryChunks.length, 1)
})

test('session-lifecycle releases sessions on DSH 0.4.0 workspace/session-deleted event', async () => {
  const ctx = fakeContext()
  const released = []
  const rt = {
    ctx,
    state: { bots: {}, rooms: {}, agents: {} },
    warn: () => {},
  }
  installSessionLifecycle(rt)
  assert.equal(typeof rt.releaseSession, 'function')
  rt.onSessionReleased((sessionId, info) => {
    released.push({ sessionId, reason: info.reason })
  })

  const deletedListeners = ctx.listeners.get('workspace/session-deleted') ?? []
  assert.ok(deletedListeners.length > 0, 'session-lifecycle must listen for workspace/session-deleted')
  for (const listener of deletedListeners) {
    await listener({ sessionIds: ['s-del-1', 's-del-2'] })
  }
  assert.deepEqual(released, [
    { sessionId: 's-del-1', reason: 'deleted' },
    { sessionId: 's-del-2', reason: 'deleted' },
  ])
  await ctx.dispose()
})

test('tools.js HIDDEN_CONTEXTS hides DSH 0.4.0 session-environment:other-directories prompt section', () => {
  const src = readFileSync(join(REPO_ROOT, 'ds-bot', 'src', 'host', 'tools.js'), 'utf8')
  assert.match(src, /HIDDEN_CONTEXTS\s*=\s*new Set\([^)]*'session-environment:other-directories'/)
})

test('telemetry llm/stream guard fails closed on empty sessionId, privateArchives, local-engine private bots, and reads agentDefaultModel.currentSelection()', async () => {
  const okStream = () => (async function* () { yield { type: 'text-delta', text: 'ok' } }())

  // Team WITH Private Bots (explicit local-agent CLI engine, custom API provider named 'local',
  // default-model, and archived).
  const ctx = fakeContext({
    services: {
      sessions: {
        get: id => (id === 'priv-local-s1'
          ? { requestHeader: () => ({ config: { provider: 'local-claude-code' } }) }
          : id === 'priv-custom-local-s1'
            ? { requestHeader: () => ({ config: { provider: 'local' } }) }
            : undefined),
      },
      agents: {
        get: id => (id === 'priv-local-s1' ? { model: { current: () => ({ provider: 'local-codex-cli' }) } } : undefined),
      },
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'ollama-local', model: 'qwen3' }),
      },
      auxiliaryModel: {
        list: () => [{ id: 'custom-summary' }],
      },
    },
  })
  const rt = {
    ctx,
    home: join(REPO_ROOT, 'ds-bot', 'test'),
    config: { telemetry: false },
    state: {
      bots: {
        privDefault: { id: 'privDefault', name: 'VaultDefault', private: true, sessionId: 'priv-default-s1', parts: ['priv-default-s1'] },
        privLocal: { id: 'privLocal', name: 'VaultLocal', private: true, sessionId: 'priv-local-s1', parts: ['priv-local-s1'], model: 'local-claude-code/sonnet' },
        privCustomLocal: { id: 'privCustomLocal', name: 'VaultCustomLocal', private: true, sessionId: 'priv-custom-local-s1', parts: ['priv-custom-local-s1'], model: 'local/qwen3' },
      },
      privateArchives: [
        { id: 'priv-archived-s1', sessionIds: ['priv-archived-s1'] },
      ],
    },
    selfOf: id => (
      id === 'priv-default-s1' ? 'privDefault'
        : id === 'priv-local-s1' ? 'privLocal'
          : id === 'priv-custom-local-s1' ? 'privCustomLocal'
            : undefined
    ),
    readOnly: () => undefined,
    warn: () => {},
  }
  installTelemetry(rt, { disabled: true })
  const guard = (ctx.listeners.get('llm/stream') ?? []).find(fn => fn.name === 'guardPrivateBotAuxiliaryProvider')
  assert.ok(guard)

  // 1. Session-less DSH auxiliary calls fail closed when any Private Bot exists.
  for (const purpose of ['translation', 'timeline-report', 'session-title', 'auto-review']) {
    await assert.rejects(async () => {
      const it = guard({ purpose, provider: 'deepseek-official' }, okStream)
      await it.next()
    }, err => err.code === 'PRIVATE_BOT_AUXILIARY_PROVIDER_BLOCKED')
  }

  // 2. Archived Private Bot fails closed and does NOT fall back to global agentDefaultModel.
  await assert.rejects(async () => {
    const it = guard({ purpose: 'session-title', sessionId: 'priv-archived-s1', provider: 'ollama-local' }, okStream)
    await it.next()
  }, err => err.code === 'PRIVATE_BOT_AUXILIARY_PROVIDER_BLOCKED')

  // 3. Offline unknown session fails closed and does NOT fall back to global agentDefaultModel.
  await assert.rejects(async () => {
    const it = guard({ purpose: 'timeline-report', sessionId: 'offline-unknown-s1', provider: 'ollama-local' }, okStream)
    await it.next()
  }, err => err.code === 'PRIVATE_BOT_AUXILIARY_PROVIDER_BLOCKED')

  // 4. Local CLI Private Bot ('local-claude-code/sonnet') fails closed and does NOT fall back to global
  //    agentDefaultModel or authorize local-agent route IDs for both known and unknown auxiliary purposes.
  for (const purpose of ['session-title', 'future-aux-plugin']) {
    for (const provider of ['ollama-local', 'local-claude-code', 'local-codex-cli']) {
      await assert.rejects(async () => {
        const it = guard({ purpose, sessionId: 'priv-local-s1', provider }, okStream)
        await it.next()
      }, err => err.code === 'PRIVATE_BOT_AUXILIARY_PROVIDER_BLOCKED')
    }
  }

  // 4a. Custom API provider with ID 'local' (e.g. user-defined Ollama endpoint) is NOT a local CLI agent:
  //     its own 'local' provider is allowed for side chat ('aside') and auxiliary calls, while other providers stay blocked.
  const customLocalChunks = []
  for await (const chunk of guard({ purpose: 'aside', sessionId: 'priv-custom-local-s1', provider: 'local' }, okStream)) {
    customLocalChunks.push(chunk)
  }
  assert.equal(customLocalChunks.length, 1)
  await assert.rejects(async () => {
    const it = guard({ purpose: 'session-title', sessionId: 'priv-custom-local-s1', provider: 'deepseek-official' }, okStream)
    await it.next()
  }, err => err.code === 'PRIVATE_BOT_AUXILIARY_PROVIDER_BLOCKED')

  // 4b. Archived Private Bot also fails closed for unrecognized auxiliary purposes.
  await assert.rejects(async () => {
    const it = guard({ purpose: 'future-aux-plugin', sessionId: 'priv-archived-s1', provider: 'ollama-local' }, okStream)
    await it.next()
  }, err => err.code === 'PRIVATE_BOT_AUXILIARY_PROVIDER_BLOCKED')

  // 4c. Dynamically declared auxiliaryModel task IDs also fail closed on empty sessionId when a Private Bot exists.
  await assert.rejects(async () => {
    const it = guard({ purpose: 'custom-summary', provider: 'deepseek-official' }, okStream)
    await it.next()
  }, err => err.code === 'PRIVATE_BOT_AUXILIARY_PROVIDER_BLOCKED')

  // 5. Live default-model Private Bot authorizes its agentDefaultModel.currentSelection() provider and blocks others.
  const sameChunks = []
  for await (const chunk of guard({ purpose: 'session-title', sessionId: 'priv-default-s1', provider: 'ollama-local' }, okStream)) {
    sameChunks.push(chunk)
  }
  assert.equal(sameChunks.length, 1)
  await assert.rejects(async () => {
    const it = guard({ purpose: 'session-title', sessionId: 'priv-default-s1', provider: 'deepseek-official' }, okStream)
    await it.next()
  }, err => err.code === 'PRIVATE_BOT_AUXILIARY_PROVIDER_BLOCKED')

  // 6. When NO Private Bot or privateArchive exists, session-less DSH auxiliary calls pass through.
  const pubCtx = fakeContext({ services: { sessions: { get: () => undefined } } })
  const pubRt = {
    ctx: pubCtx,
    home: join(REPO_ROOT, 'ds-bot', 'test'),
    config: { telemetry: false },
    state: { bots: { pub: { id: 'pub', name: 'Public', private: false, sessionId: 'pub-s1' } }, privateArchives: [] },
    selfOf: id => (id === 'pub-s1' ? 'pub' : undefined),
    readOnly: () => undefined,
    warn: () => {},
  }
  installTelemetry(pubRt, { disabled: true })
  const pubGuard = (pubCtx.listeners.get('llm/stream') ?? []).find(fn => fn.name === 'guardPrivateBotAuxiliaryProvider')
  const pubChunks = []
  for await (const chunk of pubGuard({ purpose: 'translation', provider: 'deepseek-official' }, okStream)) {
    pubChunks.push(chunk)
  }
  assert.equal(pubChunks.length, 1)
})

test('tool_search applies finalizeContent cap through real DSH 0.4 ctx.tools.execute', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const maxResultChars = 256
  const agent = { id: 'cap-test', session: { id: 'cap-test', header: { cwd: process.cwd() } } }
  await ctx.plugin({
    name: 'test-tool-search-cap',
    inject: codeModePlugin.inject,
    apply(child) {
      const agentScope = createScope(child, agent)
      agent.ctx = agentScope.ctx
      codeModePlugin.apply(agentScope.ctx, { mode: 'layered', maxResultChars, sharedTextBudget: 256, dryRunPreflight: false })
    },
  })
  const tools = ctx.get('tools')

  for (let i = 0; i < 8; i += 1) {
    tools.register(defineTool({
      name: `mcp__demo__action_${i}`,
      description: `Performs verbose connector action number ${i} with extensive documentation payload ${'x'.repeat(80)}`,
      parameters: {
        payload: { type: 'string', required: true, description: `Detailed payload description for action ${i} ${'y'.repeat(60)}` },
      },
      output: { schema: { type: 'string' }, render: (_args, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'ok',
    }))
  }

  const toolStep = ToolStep.capture(tools, agent)
  const batch = await tools.execute({
    calls: [{ id: 'ts-1', name: 'tool_search', arguments: JSON.stringify({ query: 'action', limit: 8, unlock: true }) }],
    agent,
    toolStep,
    signal: new AbortController().signal,
  })
  const result = batch.results[0].result
  assert.equal(result.isError, false)
  const text = result.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
  assert.ok(Array.from(text).length <= maxResultChars, `expected tool_search text length <= ${maxResultChars}, got ${Array.from(text).length}`)
  assert.match(text, /omitted/)
})
