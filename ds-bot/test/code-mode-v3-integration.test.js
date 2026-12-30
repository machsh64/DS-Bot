// End-to-end integration tests for Code Mode v3 (Layered Concurrent Fusion):
//   - 3-tier tool surface (control plane top-level, hot data + polling in static SDK, long-tail on-demand)
//   - Prefix-cache lock across late-arriving MCP tools + reset on compaction boundary
//   - Top-level `tool_search` unlocking long-tail MCP signatures without mutating prefix
//   - In-sandbox `ALL_TOOLS`, `searchTools()`, `describeTool()`
//   - Transactional cross-turn `store(key, value, desc)` / `load(key)` / `storeKeys()` with rollback on failure
//   - TypeScript syntax stripping + markdown fence unwrapping + flat `tools["mcp__server__tool"]` alias
//   - 4-stage structured output funnel preserving valid JSON & last item of Promise.all
//   - Soft direct-call fallback with nudge in layered mode without mutating top-level schemas
//   - Default-ON layered activation via cordis.patch.yml

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as codeMode from '../code-mode.js'
import { isCoreMutablePromptSection } from '../src/host/cache-prefix.js'
import { projectMessagesFromScriptRuns } from '../src/host/code-mode/projection.js'
import { ScriptSessionStore } from '../src/host/code-mode/session-store.js'

async function bootLayered(t, config = {}, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-cm-v3-'))
  const logDir = join(dir, 'logs')
  const root = new Context()
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(root)
  await provideWorkingDirectoryFixture(root, { cwd: dir })

  const events = []
  const session = {
    id: 'sess-layered-1',
    header: { cwd: dir },
    events,
    append(type, data) {
      const ev = { seq: events.length, type, data }
      events.push(ev)
      return ev
    },
  }
  const agent = { id: session.id, session }
  let executor
  const fiber = root.plugin({
    name: 'test-code-mode-v3',
    inject: codeMode.inject,
    apply(child) {
      const agentScope = createScope(child, agent)
      agent.ctx = agentScope.ctx
      executor = codeMode.apply(agentScope.ctx, {
        mode: 'layered',
        foregroundWaitMs: 30_000,
        ...config,
      }, { logDir, ...options })
    },
  })
  await fiber
  t.after(async () => {
    executor?.disposeSync?.()
    await fiber.dispose()
  })

  const register = def => root.tools.register(defineTool(def))
  const assemble = () => root.systemPrompt.assemble({ agent, scope: agent })
  const runCall = async (name, args, callId = `call-${Math.random().toString(36).slice(2, 8)}`) => {
    const res = await root.tools.execute({
      agent,
      log: { turn: 1, step: 1 },
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args ?? {}) }],
      signal: new AbortController().signal,
    })
    const entry = res?.results?.[0]?.result ?? res?.results?.[0]
    return {
      ...entry,
      additionalContexts: entry?.additionalContexts ?? res?.additionalContexts ?? [],
    }
  }

  return { root, agent, session, executor, register, assemble, runCall }
}

test('cordis.patch.yml enables Code Mode v3 layered mode by default', () => {
  const patchText = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patchText, /codeMode:\s*\n\s+enabled:\s*true\s*\n\s+mode:\s*layered/)
})

test('layered mode splits 3 tiers, locks prefix across late MCP registration, and unlocks via tool_search', async (t) => {
  const { executor, register, assemble, runCall } = await bootLayered(t)

  register({
    name: 'read',
    description: 'Read a file.',
    parameters: { path: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) { return `contents:${args.path}` },
  })
  register({
    name: 'job_output',
    description: 'Read status and output of a background job.',
    parameters: { jobId: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute(args) { return { jobId: args.jobId, status: 'completed', output: 'all green' } },
  })
  register({
    name: 'delegate_work',
    description: 'Delegate work to a teammate Bot.',
    parameters: { bot: { type: 'string', required: true }, task: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) { return `sent to ${args.bot}` },
  })
  const githubDef = {
    name: 'mcp__github__list_issues',
    description: 'List GitHub repository issues.',
    parameters: { repo: { type: 'string', required: true } },
    output: { schema: { type: 'array', items: { type: 'object', additionalProperties: true } }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute(args) { return [{ number: 42, title: `Bug in ${args.repo}`, state: 'open' }] },
  }
  let disposeGithub = register(githubDef)

  const sdkOf = prompt => prompt.sections.find(s => s.name === 'tools:code-mode')?.text ?? ''
  const addedOf = prompt => prompt.sections.find(s => s.name === 'mcp:__dsbot_added_tools__')?.text ?? ''

  const promptBefore = await assemble()
  const topNamesBefore = promptBefore.tools.map(s => s.name).sort()
  assert.deepEqual(topNamesBefore, ['delegate_work', 'run_code', 'tool_search', 'wait_for_script'])

  const sdkBefore = sdkOf(promptBefore)
  assert.match(sdkBefore, /\bread\(/, 'hot data tool in static SDK')
  assert.match(sdkBefore, /\bjob_output\(/, 'background polling tool sunk into static SDK')
  assert.doesNotMatch(sdkBefore, /list_issues\(input/, 'long-tail MCP schema NOT dumped into static SDK')
  assert.match(sdkBefore, /mcp\.github/, 'compact namespace index present')

  assert.equal(addedOf(promptBefore), '', 'nothing to announce when the prompt is first locked')

  // Late-arriving MCP server must NOT mutate locked top-level schemas or static SDK prefix.
  const disposeSentry = register({
    name: 'mcp__sentry__list_errors',
    description: 'List unresolved Sentry error groups.',
    parameters: { project: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'ok' },
  })

  const promptAfter = await assemble()
  const sdkAfter = sdkOf(promptAfter)
  assert.deepEqual(promptAfter.tools.map(s => s.name).sort(), topNamesBefore, 'top-level schemas stay prefix-stable on late MCP arrival')
  assert.equal(sdkAfter, sdkBefore, 'static SDK prefix stays byte-for-byte identical on late MCP arrival')
  assert.match(addedOf(promptAfter), /mcp\.sentry \(1 tool\): list_errors/, 'the Bot hears of the late server')
  assert.doesNotMatch(addedOf(promptAfter), /mcp\.github/, 'and of nothing it already knew')
  assert.equal(isCoreMutablePromptSection('mcp:__dsbot_added_tools__'), false, 'the pinner sends it after the history instead of changing the cached prompt')

  // An MCP server that is gone leaves the locked prompt alone too, and the Bot is told.
  disposeSentry()
  disposeGithub()
  const promptRemoved = await assemble()
  assert.equal(sdkOf(promptRemoved), sdkBefore, 'nor when a server is lost')
  assert.equal(addedOf(promptRemoved), 'These tools are not available at the moment, so do not call them:\n- mcp.github: all of them')
  disposeGithub = register(githubDef)
  const promptRestored = await assemble()
  assert.equal(addedOf(promptRestored), '', 'and nothing is left to say once it is back')
  register({
    name: 'mcp__sentry__list_errors',
    description: 'List unresolved Sentry error groups.',
    parameters: { project: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'ok' },
  })

  // Mid-session control-plane tool addition (e.g. use_pack enabling browser_handoff) MUST appear immediately!
  register({
    name: 'browser_handoff',
    description: 'Hand off the browser to the user.',
    parameters: { reason: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'handed off' },
  })
  const promptWithControl = await assemble()
  const topNamesWithControl = promptWithControl.tools.map(s => s.name).sort()
  assert.ok(topNamesWithControl.includes('browser_handoff'), 'mid-session control-plane addition is immediately reachable')

  // Top-level tool_search discovers late-arriving Sentry MCP without mutating prefix!
  const sdkBeforeSearch = sdkOf(promptWithControl)
  const searchRes = await runCall('tool_search', { query: 'sentry', unlock: true })
  assert.equal(searchRes.isError, false)
  const searchText = searchRes.content.map(b => b.text).join('\n')
  assert.match(searchText, /mcp\.sentry\.list_errors/)
  assert.match(searchText, /list_errors\(/)
  assert.equal(sdkOf(await assemble()), sdkBeforeSearch, 'tool_search does NOT bust cached prefix')

  // Boundary invalidation (e.g. compaction) releases lock so new namespace appears cleanly.
  executor.invalidatePrefixLock('sess-layered-1', 'compaction/summary')
  const promptRebuilt = await assemble()
  assert.match(sdkOf(promptRebuilt), /mcp\.sentry/)
  assert.equal(addedOf(promptRebuilt), '', 'the rebuilt prompt lists it itself')
})

test('run_code executes fenced TypeScript, flat MCP calls, job_output polling, ALL_TOOLS, and transactional store/load with rollback', async (t) => {
  const { register, runCall } = await bootLayered(t)

  register({
    name: 'job_output',
    description: 'Read background job output.',
    parameters: { jobId: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute(args) { return { jobId: args.jobId, status: 'done', result: 'ok-42' } },
  })
  register({
    name: 'mcp__github__list_issues',
    description: 'List GitHub issues.',
    parameters: { repo: { type: 'string', required: true } },
    output: { schema: { type: 'array', items: { type: 'object', additionalProperties: true } }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute(args) {
      return [
        { number: 101, title: `First bug in ${args.repo}` },
        { number: 102, title: `Second bug in ${args.repo}` },
      ]
    },
  })

  // Turn 1: Fenced TypeScript + flat MCP bracket call + job_output polling + store() + ALL_TOOLS
  const turn1 = await runCall('run_code', {
    code: [
      '```ts',
      'interface Summary { count: number; jobResult: string; hasGithub: boolean }',
      'const issues = await tools["mcp__github__list_issues"]({ repo: "Fei-Craft/DS-Bot" }) as Array<{ number: number; title: string }>;',
      'const job = await tools.job_output({ jobId: "j-42" });',
      'store("open_issues", issues, "Triaged GitHub issues");',
      'const found = searchTools("github");',
      'const summary: Summary = {',
      '  count: issues.length,',
      '  jobResult: String(job.result),',
      '  hasGithub: found.matches.some((m) => m.name === "mcp__github__list_issues") && ALL_TOOLS.length >= 2,',
      '};',
      'return summary;',
      '```',
    ].join('\n'),
  })
  assert.equal(turn1.isError, false, turn1.content.map(b => b.text).join('\n'))
  const turn1Text = turn1.content.map(b => b.text).join('\n')
  assert.match(turn1Text, /"count":2/)
  assert.match(turn1Text, /"jobResult":"ok-42"/)
  assert.match(turn1Text, /"hasGithub":true/)

  // Turn 2 (failing script): attempts to overwrite store("open_issues") then throws -> MUST roll back!
  const turn2Fail = await runCall('run_code', {
    code: [
      'store("open_issues", [{ number: 999, title: "corrupt" }], "bad write");',
      'throw new Error("boom mid-script");',
    ].join('\n'),
  })
  assert.equal(turn2Fail.isError, true)

  // Turn 3: load("open_issues") still sees Turn 1 committed data, plus describeTool() works inside sandbox
  const turn3 = await runCall('run_code', {
    code: [
      'const saved = load("open_issues");',
      'const keys = storeKeys();',
      'const doc = describeTool("mcp.github.list_issues");',
      'return { savedCount: saved.length, firstNumber: saved[0].number, keyCount: keys.length, hasDoc: doc.includes("list_issues") };',
    ].join('\n'),
  })
  assert.equal(turn3.isError, false, turn3.content.map(b => b.text).join('\n'))
  const turn3Text = turn3.content.map(b => b.text).join('\n')
  assert.match(turn3Text, /"savedCount":2/)
  assert.match(turn3Text, /"firstNumber":101/)
  assert.match(turn3Text, /"keyCount":1/)
  assert.match(turn3Text, /"hasDoc":true/)
})

test('layered mode rejects undeclared direct calls with run_code guidance and compacts huge Promise.all JSON structurally', async (t) => {
  const { register, runCall } = await bootLayered(t, { sharedTextBudget: 4096 })

  register({
    name: 'read',
    description: 'Read a file.',
    parameters: { path: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) { return `file:${args.path}` },
  })

  // Under DSH 0.4 toolStep admission, non-control tools in layered mode are program bindings
  // (not declared top-level entries), so a direct call fails cleanly naming run_code.
  const directRes = await runCall('read', { path: 'README.md' })
  assert.equal(directRes.isError, true)
  assert.match(directRes.content.map(b => b.text).join('\n'), /run_code/)

  // Script mode with strictScriptDirectCalls=false still soft-executes direct calls with a nudge.
  const scriptEnv = await bootLayered(t, { mode: 'script', sharedTextBudget: 4096 })
  scriptEnv.register({
    name: 'read',
    description: 'Read a file.',
    parameters: { path: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) { return `file:${args.path}` },
  })
  const softRes = await scriptEnv.runCall('read', { path: 'README.md' })
  assert.equal(softRes.isError, false)
  assert.match(softRes.content.map(b => b.text).join('\n'), /file:README\.md/)
  assert.ok(Array.isArray(softRes.additionalContexts) && softRes.additionalContexts.length >= 1)
  const nudgeText = softRes.additionalContexts.flatMap(m => m.content ?? []).map(b => b.text).join('\n')
  assert.match(nudgeText, /tools\.read\(args\)/)

  // Large structured output exceeding 4 KiB is compacted via 4-stage funnel keeping first & last items + STRICT VALID JSON!
  const bigRes = await runCall('run_code', {
    code: [
      'const items = Array.from({ length: 16 }, (_, i) => ({',
      '  id: `ITEM-${100 + i}`,',
      '  url: `https://example.com/item/${100 + i}`,',
      '  body: "payload-" + "x".repeat(800),',
      '}));',
      'return items;',
    ].join('\n'),
  })
  assert.equal(bigRes.isError, false)
  const firstBlock = bigRes.content[0]?.text ?? ''
  const parsedJson = JSON.parse(firstBlock)
  assert.ok(Array.isArray(parsedJson), 'compacted structured output MUST remain valid JSON')
  assert.match(firstBlock, /ITEM-100/, 'first Promise.all item preserved')
  assert.match(firstBlock, /ITEM-115/, 'last Promise.all item preserved')
  assert.match(firstBlock, /https:\/\/example\.com\/item\/115/, 'short URL preserved')
  const fullText = bigRes.content.map(b => b.text).join('\n')
  assert.match(fullText, /structured output compacted/, 'disk log pointer reported in closingLine, not inside JSON')
})

test('dry-run allows scripts deriving args from searchTools/storeKeys, coalesces storeOps in loops, redacts multiline secrets, and formats hyphenated MCP nudges', async (t) => {
  const { register, runCall, executor } = await bootLayered(t, { sharedTextBudget: 16_384 })

  register({
    name: 'write',
    description: 'Write a file.',
    parameters: { path: { type: 'string', required: true }, content: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) { return `wrote:${args.path}:${args.content.length}` },
  })
  register({
    name: 'mcp__my-server__list__items',
    description: 'List items from hyphenated MCP server.',
    parameters: { q: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) { return `items:${args.q}` },
  })

  // Dry-run MUST NOT falsely reject scripts using storeKeys()[0]?.key or searchTools().matches[0]?.name
  const introspectRes = await runCall('run_code', {
    code: [
      'const firstKey = storeKeys()[0]?.key ?? "fallback";',
      'const foundName = searchTools("hyphenated").matches[0]?.name ?? "none";',
      'for (let i = 0; i < 20; i++) store("progress", { step: i }, "loop");',
      'store("temp", "big-temp");',
      'store("temp", undefined);',
      'const w = await tools.write({ path: "out.txt", content: `${firstKey}:${foundName}` });',
      'return { w, foundName, keys: storeKeys().map(k => k.key), progress: load("progress") };',
    ].join('\n'),
  })
  assert.equal(introspectRes.isError, false, introspectRes.content.map(b => b.text).join('\n'))
  const introspectBody = introspectRes.content[0]?.text ?? ''
  assert.match(introspectBody, /mcp__my-server__list__items/)
  assert.deepEqual(executor.sessionStore.get('progress'), { step: 19 })
  assert.equal(executor.sessionStore.get('temp'), undefined)

  // Soft direct-call nudge for hyphenated MCP in script mode uses valid safeIdent dotPath (`tools.mcp.my_server.list__items`)
  const scriptMcp = await bootLayered(t, { mode: 'script', sharedTextBudget: 16_384 })
  scriptMcp.register({
    name: 'mcp__my-server__list__items',
    description: 'List items from hyphenated MCP server.',
    parameters: { q: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args) { return `items:${args.q}` },
  })
  const directMcp = await scriptMcp.runCall('mcp__my-server__list__items', { q: 'hi' })
  assert.equal(directMcp.isError, false)
  const nudge = directMcp.additionalContexts.flatMap(m => m.content ?? []).map(b => b.text).join('\n')
  assert.match(nudge, /tools\.mcp\.my_server\.list__items\(args\)/)

  // Multiline secret with newline + quote is redacted BEFORE JSON escaping in ScriptSessionStore
  const { ScriptSessionStore } = await import('../src/host/code-mode/session-store.js')
  const secret = 'BEGIN-SECRET\nLINE-"TWO"'
  const s = new ScriptSessionStore({ redact: text => text.replaceAll(secret, '[REDACTED]') })
  const tx = s.beginTransaction()
  tx.set('cred', { pem: secret }, 'test')
  tx.commit()
  assert.equal(s.get('cred').pem, '[REDACTED]')
})

test('lazy JSON store snapshot avoids QuickJS OOM, closingLine surfaces storeCommitErr after output cut, oversized URL preserves sibling fields, and non-prefixed Tier-3 stays prefix-stable', async (t) => {
  const { register, assemble, runCall, executor } = await bootLayered(t, { sharedTextBudget: 2048 })

  register({
    name: 'read',
    description: 'Read a file.',
    parameters: { path: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'ok' },
  })

  // 1. Non-prefixed Tier-3 long-tail tool arriving late does NOT bust locked static SDK prefix.
  const sdkBefore = (await assemble()).sections.find(s => s.name === 'tools:code-mode')?.text ?? ''
  register({
    name: 'read_browser',
    description: 'Read current browser page.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'page' },
  })
  const sdkAfter = (await assemble()).sections.find(s => s.name === 'tools:code-mode')?.text ?? ''
  assert.equal(sdkAfter, sdkBefore, 'non-prefixed Tier-3 tool arrival must keep locked prefix identical')

  // 2. Store two multi-megabyte structured keys (total ~4 MiB) -> raw JSON transfer keeps QuickJS fast & OOM-free.
  const seed = Array.from({ length: 12_000 }, (_, i) => ({ id: i, tag: `row-${i}`, active: i % 2 === 0 }))
  const tx1 = executor.sessionStore.beginTransaction()
  tx1.set('k1', seed, 'big table 1')
  tx1.set('k2', seed, 'big table 2')
  tx1.commit()
  assert.ok(executor.sessionStore.rawEntries().every(e => typeof e.json === 'string' && e.bytes > 100_000))

  const lazyRes = await runCall('run_code', {
    code: 'const ks = storeKeys().map(k => k.key); const first = load("k1")[0]; return { ks, firstId: first.id };',
  })
  assert.equal(lazyRes.isError, false, lazyRes.content.map(b => b.text).join('\n'))
  assert.deepEqual(JSON.parse(lazyRes.content[0].text), { ks: ['k1', 'k2'], firstId: 0 })

  // 3. Oversized >64 KiB URL leaf is head/tail-shortened in Stage 1 so sibling fields & valid JSON survive!
  const urlRes = await runCall('run_code', {
    code: 'return { status: "ok", count: 7, url: "https://example.com/q?" + "a=1&".repeat(18000) };',
  })
  assert.equal(urlRes.isError, false)
  const parsedUrlObj = JSON.parse(urlRes.content[0].text)
  assert.equal(parsedUrlObj.status, 'ok')
  assert.equal(parsedUrlObj.count, 7)
  assert.ok(typeof parsedUrlObj.url === 'string' && parsedUrlObj.url.startsWith('https://example.com/'))

  // 4. Store commit failure warning is NEVER dropped even when returnValue already overflowed sharedTextBudget!
  const origCommit = executor.sessionStore.beginTransaction.bind(executor.sessionStore)
  executor.sessionStore.beginTransaction = () => {
    const inner = origCommit()
    return { ...inner, commit() { throw new RangeError('simulated concurrent quota full') } }
  }
  const overflowWithStoreFail = await runCall('run_code', {
    code: 'store("next", { ok: true }); return "Z".repeat(5000);',
  })
  assert.equal(overflowWithStoreFail.isError, false)
  const fullOut = overflowWithStoreFail.content.map(b => b.text).join('\n')
  assert.match(fullOut, /store commit failed \(rolled back\): simulated concurrent quota full/)
})

test('concurrent store CAS prevents clobber/spurious delete, Stage-4 tight budget emits valid JSON, namespace index matches tool_search, and @options timeout_ms enforces wall-clock deadline', async (t) => {
  const { root, register, assemble, runCall, executor } = await bootLayered(t, { sharedTextBudget: 4096 })

  let releaseSlow
  register({
    name: 'read',
    description: 'Slow read.',
    parameters: { path: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args, exec) {
      if (args.path === 'hold') {
        await new Promise((resolve, reject) => {
          releaseSlow = resolve
          exec.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        return 'released'
      }
      if (args.path === 'approval_hold') {
        root.emit?.('ds-bot/local-approval-wait', {
          id: 'w-approval-1',
          action: 'pause',
          callId: exec.callId,
          signal: exec.signal,
        })
        try {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 800)
            exec.signal?.addEventListener('abort', () => {
              clearTimeout(timer)
              reject(new Error('aborted'))
            }, { once: true })
          })
        } finally {
          root.emit?.('ds-bot/local-approval-wait', {
            id: 'w-approval-1',
            action: 'resume',
            callId: exec.callId,
            signal: exec.signal,
          })
        }
        return 'released'
      }
      if (args.path === 'forever') {
        await new Promise((_resolve, reject) => {
          exec.signal?.addEventListener('abort', () => reject(new Error('wall-timeout')), { once: true })
        })
      }
      return 'ok'
    },
  })
  register({
    name: 'read_browser',
    description: 'Read active browser tab.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'tab' },
  })

  // 1. Namespace consistency: sdk-gen index puts read_browser under `browser`, matching tool_search({ namespace: 'browser' }).
  const sdk = (await assemble()).sections.find(s => s.name === 'tools:code-mode')?.text ?? ''
  assert.match(sdk, /- browser \(1 tool\): read_browser/)
  const nsRes = await runCall('tool_search', { query: '', namespace: 'browser', unlock: true })
  assert.equal(nsRes.isError, false)
  assert.match(nsRes.content[0].text, /read_browser/)

  // 2. Concurrent store CAS: Script A reads & pauses while Script B commits `tmp` and `shared`.
  const seedTx = executor.sessionStore.beginTransaction()
  seedTx.set('shared', { v: 1 }, 'initial')
  seedTx.commit()

  const scriptAPromise = runCall('run_code', {
    code: [
      'store("tmp", "transient");',
      'store("tmp", undefined);',
      'const cur = load("shared");',
      'await tools.read({ path: "hold" });',
      'store("shared", { v: cur.v + 1 }, "from-A");',
      'return "A-done";',
    ].join('\n'),
  }, 'call-A')

  // Wait briefly for Script A to reach `tools.read({ path: "hold" })`, then commit concurrent Script B writes.
  for (let i = 0; i < 400 && !releaseSlow; i += 1) {
    await new Promise(r => setTimeout(r, 15))
  }
  assert.ok(releaseSlow, 'Script A reached held tool call')

  const scriptB = await runCall('run_code', {
    code: 'store("tmp", "from-B"); store("shared", { v: 99 }, "from-B"); return "B-done";',
  }, 'call-B')
  assert.equal(scriptB.isError, false)
  assert.equal(executor.sessionStore.get('tmp'), 'from-B')
  assert.deepEqual(executor.sessionStore.get('shared'), { v: 99 })

  releaseSlow()
  const scriptA = await scriptAPromise
  assert.equal(scriptA.isError, false)
  // Script B's `tmp` must NOT be deleted by Script A's transient delete, and `shared` must NOT be clobbered!
  assert.equal(executor.sessionStore.get('tmp'), 'from-B')
  assert.deepEqual(executor.sessionStore.get('shared'), { v: 99 })
  assert.match(scriptA.content.map(b => b.text).join('\n'), /Store conflict on key "shared"/)

  // 3. Stage-4 tight budget on structured object emits valid JSON string (not unquoted invalid JSON).
  const { compactStructuredValue } = await import('../src/host/code-mode/structured-truncate.js')
  const tight = compactStructuredValue({ a: 'x'.repeat(200), b: { c: { d: { e: 'y'.repeat(200) } } } }, 60)
  assert.doesNotThrow(() => JSON.parse(tight.text), 'Stage-4 structured compaction must emit valid JSON')

  // 4. @options timeout_ms enforces a real wall-clock timeout on slow awaited tool calls
  //    (both foreground & background), surfacing as a real failure with timeout error message.
  const timedOut = await runCall('run_code', {
    code: '// @options: {"timeout_ms": 80}\nawait tools.read({ path: "forever" });\nreturn "never";',
  }, 'call-timeout')
  assert.equal(timedOut.isError, true, 'wall-clock timeout must fail as an error')
  const outText = timedOut.content.map(b => b.text).join('\n')
  assert.match(outText, /Script wall-clock timeout \(80 ms\) exceeded/)

  const bgStart = await runCall('run_code', {
    code: '// @options: {"startInBackground": true, "timeout_ms": 80}\nawait tools.read({ path: "forever" });\nreturn "never";',
  }, 'call-bg-timeout')
  assert.equal(bgStart.isError, false)
  const bgWait = await runCall('wait_for_script', { toolCallId: 'call-bg-timeout', action: 'wait' })
  assert.equal(bgWait.isError, true, 'backgrounded wall-clock timeout must fail as an error')
  assert.match(bgWait.content.map(b => b.text).join('\n'), /Script wall-clock timeout \(80 ms\) exceeded/)

  // 4b. @options timeout_ms pauses while waiting on user approval (local approval wait hook).
  const approvalRes = await runCall('run_code', {
    code: '// @options: {"timeout_ms": 600}\nconst r = await tools.read({ path: "approval_hold" });\nreturn "approved:" + r;',
  }, 'call-approval-pause')
  assert.equal(approvalRes.isError, false, 'paused wall-clock timer must not expire during approval wait')
  assert.match(approvalRes.content.map(b => b.text).join('\n'), /approved:released/)

  // 4c. Starting the sandbox does not count: here it takes longer than the script may run.
  const realRun = executor.workerPool.run
  executor.workerPool.run = ({ signal }) => {
    const started = new Promise(resolve => setTimeout(resolve, 250))
    return { started, result: started.then(() => (signal.aborted ? { status: 'cancelled' } : { status: 'completed', returnValue: 'ran' })) }
  }
  const slowStart = await runCall('run_code', { code: '// @options: {"timeout_ms": 100}\nreturn "ran";' }, 'call-slow-start')
  executor.workerPool.run = realRun
  assert.equal(slowStart.isError, false, slowStart.content.map(b => b.text).join('\n'))

  // 5. Sequential delete -> re-create of the same store key succeeds without false CAS conflict!
  const d1 = await runCall('run_code', { code: 'store("draft", "v1"); return load("draft");' }, 'call-del-1')
  assert.equal(d1.isError, false)
  assert.equal(executor.sessionStore.get('draft'), 'v1')
  const d2 = await runCall('run_code', { code: 'store("draft", undefined); return "deleted";' }, 'call-del-2')
  assert.equal(d2.isError, false)
  assert.equal(executor.sessionStore.get('draft'), undefined)
  const d3 = await runCall('run_code', { code: 'store("draft", "v2"); return load("draft");' }, 'call-del-3')
  assert.equal(d3.isError, false)
  assert.equal(executor.sessionStore.get('draft'), 'v2')
  assert.doesNotMatch(d3.content.map(b => b.text).join('\n'), /Store conflict/)

  // 6. Collision-renamed MCP tools preserve exact `_2` path in describeToolCatalog.
  const { buildToolCatalog, describeToolCatalog } = await import('../src/host/code-mode/discovery.js')
  const cat = buildToolCatalog([
    { name: 'mcp__a-b__x', description: 'First', parameters: { type: 'object', properties: {} } },
    { name: 'mcp__a_b__x', description: 'Second', parameters: { type: 'object', properties: {} } },
  ], { mode: 'layered' })
  const docSecond = describeToolCatalog(cat, 'mcp__a_b__x')
  assert.match(docSecond, /\bx_2\(/, 'collision-renamed binding path must stay x_2 in describeToolCatalog')

  // 7. Leading // @options followed by // @script: {} preserves startInBackground.
  const { parseScriptCall } = await import('../src/host/code-mode/parser.js')
  const parsedCombo = parseScriptCall('// @options: {"startInBackground": true, "timeout_ms": 30000}\n// @script: {}\nreturn 1;')
  assert.equal(parsedCombo.control.startInBackground, true)
  assert.equal(parsedCombo.options.timeout_ms, 30000)
})

test('store() batch commit handles delete-then-grow and shrink-then-grow under tight maxTotalBytes', async (t) => {
  const tightStore = new ScriptSessionStore({ maxEntryBytes: 120, maxTotalBytes: 180, maxKeys: 4 })
  const { executor, runCall } = await bootLayered(t, {}, { sessionStore: tightStore })
  // Seed k1 (72 B) + k2 (72 B) = 144 B / 180 B.
  const seed = tightStore.beginTransaction()
  seed.set('k1', 'a'.repeat(70), 'first')
  seed.set('k2', 'b'.repeat(70), 'second')
  seed.commit()

  // Touch k3 first (inserted at index 0 in worker storeOpsByKey), then delete k1, then grow k3 to 90 B.
  // Final total = k2 (72 B) + k3 (92 B) = 164 B <= 180 B.
  const res1 = await runCall('run_code', {
    code: [
      'store("k3", "small");',
      'store("k1", undefined);',
      'store("k3", "c".repeat(90), "grown");',
      'return "ok1";',
    ].join('\n'),
  }, 'call-batch-del-grow')
  assert.equal(res1.isError, false)
  assert.doesNotMatch(res1.content.map(b => b.text).join('\n'), /Store warning/i)
  assert.equal(tightStore.get('k1'), undefined)
  assert.equal(tightStore.get('k3'), 'c'.repeat(90))

  // Shrink k2 and grow k3 within the same script (even though k3 is touched first in Map order).
  // Start: k2 (72 B) + k3 (92 B) = 164 B. Final: k2 (12 B) + k3 (112 B) = 124 B <= 180 B.
  const res2 = await runCall('run_code', {
    code: [
      'store("k3", "d".repeat(10));',
      'store("k2", "e".repeat(10));',
      'store("k3", "f".repeat(110), "shrunk-then-grown");',
      'return "ok2";',
    ].join('\n'),
  }, 'call-batch-shrink-grow')
  assert.equal(res2.isError, false)
  assert.doesNotMatch(res2.content.map(b => b.text).join('\n'), /Store warning/i)
  assert.equal(tightStore.get('k2'), 'e'.repeat(10))
  assert.equal(tightStore.get('k3'), 'f'.repeat(110))
  assert.ok(executor)

  // Over the byte limit, then over the key limit, on the way to a result that fits.
  const res3 = await runCall('run_code', {
    code: [
      'store("k2", "g".repeat(110));',
      'store("k3", "h".repeat(10));',
      'for (const key of ["t1", "t2", "t3", "t4"]) store(key, 1);',
      'for (const key of ["t1", "t2", "t3", "t4"]) store(key, undefined);',
      'return "ok3";',
    ].join('\n'),
  }, 'call-batch-over-on-the-way')
  assert.equal(res3.isError, false, res3.content.map(b => b.text).join('\n'))
  assert.doesNotMatch(res3.content.map(b => b.text).join('\n'), /store commit failed/)
  assert.deepEqual(tightStore.keys().map(item => item.key), ['k2', 'k3'])
  assert.equal(tightStore.get('k2'), 'g'.repeat(110))

  // What the script leaves behind is over a limit: nothing is saved, and the result says so.
  for (const [code, limit] of [
    ['store("k3", "i".repeat(100));', /store commit failed \(rolled back\): .*maxTotalBytes \(214 > 180\)/],
    ['store("k2", "j".repeat(100)); store("k3", "j".repeat(100));', /store commit failed \(rolled back\): .*maxTotalBytes \(204 > 180\)/],
    ['for (const key of ["t1", "t2", "t3", "t4", "t5"]) store(key, 1);', /store commit failed \(rolled back\): .*maxKeys \(5 > 4\)/],
  ]) {
    const over = await runCall('run_code', { code: `${code} return "over";` })
    assert.equal(over.isError, false)
    assert.match(over.content.map(b => b.text).join('\n'), limit)
    assert.deepEqual(tightStore.keys().map(item => item.key), ['k2', 'k3'])
    assert.equal(tightStore.get('k3'), 'h'.repeat(10))
  }
})

test('a script hears that what it stored did not reach the disk', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-cm-unsaved-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const errors = []
  let writable = true
  // A file stands where the folder of the store would be.
  writeFileSync(join(dir, 'blocked'), '')
  const sessionStore = new ScriptSessionStore({
    filePath: join(dir, 'blocked', 'bot-m1.json'),
    canPersist: () => writable,
    onPersistError: op => errors.push(op),
  })
  const { runCall } = await bootLayered(t, {}, { sessionStore })
  const run = async code => (await runCall('run_code', { code, description: 'store' })).content.map(b => b.text).join('\n')

  assert.match(await run("store('step', 3); return 'done'"), /done[^]*stored values are not on the disk and are lost when DS Bot restarts: [A-Z]+/)
  assert.deepEqual(errors, ['save'], 'the host log has it too')
  assert.match(await run("return load('step')"), /^3\n/, 'the value is there until then')
  assert.doesNotMatch(await run("return load('step')"), /not on the disk/, 'a script that stores nothing is not told')

  writable = false
  assert.match(await run("store('step', 4)"), /lost when DS Bot restarts: another DS Bot holds the team/)
  writable = true
  rmSync(join(dir, 'blocked'))
  assert.doesNotMatch(await run("store('next', 1)"), /not on the disk/)
  assert.deepEqual(new ScriptSessionStore({ filePath: sessionStore.filePath }).keys().map(item => item.key), ['next', 'step'], 'the next save has all of it')
})

test('a background script hands over its images as stored ones, whoever takes its result', async (t) => {
  const done = Promise.withResolvers()
  const { root, session, runCall } = await bootLayered(t, {}, { onBackgroundComplete: done.resolve })
  await root.plugin(LocalAttachmentStore, { dshHome: session.header.cwd })
  const code = wait => `// @script: {"startInBackground": true}\nimage('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')\nawait new Promise(resolve => setTimeout(resolve, ${wait}))`
  const imagesOf = blocks => blocks.filter(block => block.type === 'image').map(block => typeof block.attachment?.attachmentId)
  // Nobody waits: the notice has it.
  await runCall('run_code', { code: code(0) })
  assert.deepEqual(imagesOf((await done.promise).blocks), ['string'])
  // Somebody waits: the result has it.
  const started = await runCall('run_code', { code: code(300) }, 'bg-image')
  const waited = await runCall('wait_for_script', { toolCallId: 'bg-image', action: 'wait' })
  assert.deepEqual(imagesOf([...started.content, ...waited.content]), ['string'])
})

test('images of a script are checked one after the other, and each stored one once', async (t) => {
  const { root, runCall } = await bootLayered(t)
  const reads = []
  let open = 0
  let most = 0
  root.provide('attachments')
  root.set('attachments', {
    async readImage(ref) {
      reads.push(ref.attachmentId)
      most = Math.max(most, ++open)
      await new Promise(resolve => setTimeout(resolve, 5))
      open -= 1
      return { ref }
    },
  })
  const { content } = await runCall('run_code', { code: `for (let i = 0; i < 60; i++) image({ type: 'image', attachment: { attachmentId: 'sha256:' + i % 3 } })` })
  assert.equal(content.filter(block => block.type === 'image').length, 60)
  assert.deepEqual(reads, ['sha256:0', 'sha256:1', 'sha256:2'])
  assert.equal(most, 1)
  // An error is text only, so it says what is missing.
  const failed = await runCall('run_code', { code: `image({ type: 'image', attachment: { attachmentId: 'sha256:0' } })\nthrow new Error('late')` })
  assert.match(failed.content[0].text, /\[Image not shown: the script failed\]\n\n\[Script failed · [^\n]*\]\n\nError: late/)
})

test('an image that is still being saved does not hold up the status of its script', async (t) => {
  const { root, runCall } = await bootLayered(t)
  const saving = Promise.withResolvers()
  const saved = Promise.withResolvers()
  root.provide('attachments')
  root.set('attachments', { saveImage: () => (saving.resolve(), saved.promise) })
  await runCall('run_code', { code: `// @script: {"startInBackground": true}\ntext('before')\nimage('data:image/png;base64,AAAA')\ntext('after')\nawait new Promise(resolve => setTimeout(resolve, 600))` }, 'slow-image')
  await saving.promise
  await new Promise(resolve => setTimeout(resolve, 50))
  const status = await runCall('wait_for_script', { toolCallId: 'slow-image', action: 'status' })
  assert.equal(status.content[0].text, 'before')
  assert.match(status.content[1].text, /^\[Script running/)
  saved.resolve({ attachmentId: 'sha256:a' })
  const { content } = await runCall('wait_for_script', { toolCallId: 'slow-image', action: 'wait' })
  assert.deepEqual(content.slice(0, 2), [{ type: 'image', attachment: { attachmentId: 'sha256:a' } }, { type: 'text', text: 'after' }])
})

test('a script that is cancelled while its image is being saved stores nothing', async (t) => {
  const { root, runCall } = await bootLayered(t)
  const saving = Promise.withResolvers()
  const saved = Promise.withResolvers()
  root.provide('attachments')
  root.set('attachments', { saveImage: () => (saving.resolve(), saved.promise) })
  const textOf = result => result.content.map(block => block.text).join('\n')
  await runCall('run_code', { code: `// @script: {"startInBackground": true}\nstore('key', 'of the cancelled script', 'test')\nimage('data:image/png;base64,AAAA')` }, 'cancelled')
  await saving.promise
  await new Promise(resolve => setTimeout(resolve, 200)) // The sandbox has ended; only the image is still open.
  const killing = runCall('wait_for_script', { toolCallId: 'cancelled', action: 'kill' })
  await new Promise(resolve => setTimeout(resolve, 100))
  saved.resolve({ attachmentId: 'sha256:a' })
  assert.match(textOf(await killing), /Script cancelled/)
  assert.match(textOf(await runCall('run_code', { code: `text(String(load('key')))` })), /^undefined\n/)
})

test('a script shows the images its tools return, and never leaves one that DSH cannot send', async (t) => {
  const { root, session, register, runCall } = await bootLayered(t)
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const show = async code => (await runCall('run_code', { code })).content
  const text = content => content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  // No store: the Bot is told, and the message stays one that can be sent.
  const without = await show(`image('data:image/png;base64,${png}')`)
  assert.ok(without.every(block => block.type === 'text'))
  assert.match(text(without), /\[Image not shown: this host has no image storage\]/)

  await root.plugin(LocalAttachmentStore, { dshHome: session.header.cwd })
  const attachment = await root.get('attachments').saveImage({ data: Buffer.from(png, 'base64'), mediaType: 'image/png', name: 'shot.png' })
  register({
    name: 'read_image',
    description: 'Read an image.',
    parameters: { file_path: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v.path }, { type: 'image', attachment: v.image }] },
    execute: async ({ file_path: path }) => ({ path, image: attachment }),
  })
  // The block of read_image, straight and out of store(), and the block an MCP tool declares.
  for (const code of [
    "image(await tools.read_image({ file_path: 'shot.png' }))",
    "store('shot', await tools.read_image({ file_path: 'shot.png' })); image(load('shot'))",
    `image({ type: 'image', data: '${png}', mimeType: 'image/png' })`,
  ]) {
    const images = (await show(code)).filter(block => block.type === 'image')
    assert.deepEqual(images.map(block => [Object.keys(block).sort().join(), block.attachment.attachmentId]), [['attachment,type', attachment.attachmentId]], code)
  }
  // The base64 of a JPEG starts with a slash, as a path does.
  const jpeg = '/9j/4AAQSkZJRgABAQAASABIAAD/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9sAQwATExMTExMgExMgLSAgIC09LS0tLT1NPT09PT1NXU1NTU1NTV1dXV1dXV1dcHBwcHBwg4ODg4OTk5OTk5OTk5OT/90ABAAB/9oACAEBAAA/AOKr/9k='
  assert.equal((await show(`image({ type: 'image', data: '${jpeg}', mimeType: 'image/jpeg' })`))[0].type, 'image')
  // What the store does not have or refuses becomes text.
  for (const code of [
    `image({ type: 'image', attachment: { ...(await tools.read_image({ file_path: 'x' })).attachment, attachmentId: 'sha256:${'0'.repeat(64)}' } })`,
    "image({ type: 'image', attachment: { attachmentId: '../../secret' } })",
    `image('data:image/png;base64,${Buffer.from('not an image').toString('base64')}')`,
  ]) {
    const content = await show(code)
    assert.ok(content.every(block => block.type === 'text'), code)
    assert.match(text(content), /\[Image not shown: .+\]/, code)
  }
})

test('a returned image does not reach the model as text', async (t) => {
  const { runCall } = await bootLayered(t)
  const code = "return { shot: { type: 'image', data: 'iVBORw0KGgo='.repeat(400), mimeType: 'image/png' }, size: 3 }"
  const text = (await runCall('run_code', { code })).content.map(block => block.text).join('\n')
  assert.match(text, /pass this image block to image\(\) to view it/)
  assert.match(text, /"size": ?3/)
  assert.doesNotMatch(text, /iVBOR/)
})

test('a lost tool is named when others of its kind are left', async () => {
  const { renderRemovedTools } = await import('../src/host/code-mode/sdk-gen.js')
  const present = [{ name: 'mcp__github__get_issue' }, { name: 'read' }]
  assert.equal(
    renderRemovedTools(['mcp__github__list_issues', 'mcp__sentry__a', 'mcp__sentry__b', 'read_browser', 'ask_user', 'run_code'], present),
    'These tools are not available at the moment, so do not call them:\n- browser: all of them\n- mcp.github: mcp__github__list_issues\n- mcp.sentry: all of them',
  )
  assert.equal(renderRemovedTools([], present), '')
})

test('layered never lists browser_exec, which it refuses', async () => {
  const { renderAddedTools, renderScriptSdk } = await import('../src/host/code-mode/sdk-gen.js')
  const tool = name => ({ name, description: name, parameters: { type: 'object', properties: {} } })
  const tools = ['read', 'browser_exec', 'browser_open'].map(tool)
  for (const text of [renderScriptSdk(tools, { mode: 'layered' }), renderAddedTools(tools)]) {
    assert.match(text, /browser_open/)
    assert.doesNotMatch(text, /browser_exec/)
  }
})

test('layered multi-tool root is treated as non-enumerable in tools.js, tool_search is gated to layered, and describeTool handles mcp & exact tool collisions', async (t) => {
  // 1. tools.js non-enumerable detection for layered multi-tool top-level surface
  //    so bridged & blind-denied MCP/connector tools fall back to registered().
  const { toolSchemasOf, toolNamesOf, toolSchemasByName } = await import('../src/host/tools.js')
  const bridgedMcp = { name: 'mcp__github__list_issues', description: 'List issues', parameters: { type: 'object', properties: {} } }
  const layeredRoot023 = {
    tools: {
      getAll: () => [
        { name: 'ask_user', description: 'Ask', parameters: {} },
        { name: 'delegate_work', description: 'Delegate work', parameters: {} },
        { name: 'run_code', description: 'Run', parameters: {} },
        { name: 'wait_for_script', description: 'Wait', parameters: {} },
        { name: 'tool_search', description: 'Search', parameters: {} },
      ],
      registered: (name) => (name === 'mcp__github__list_issues' ? bridgedMcp : undefined),
    },
  }
  assert.equal(toolSchemasOf(layeredRoot023, { id: 'b1' }), undefined, 'layered multi-tool root must be non-enumerable')
  assert.equal(toolNamesOf(layeredRoot023, { id: 'b1' }), undefined, 'layered multi-tool root names must be non-enumerable')
  assert.deepEqual(
    toolSchemasByName(layeredRoot023, { id: 'b1' }, ['mcp__github__list_issues'])?.map(s => s.name),
    ['mcp__github__list_issues'],
    'bridged MCP tool remains discoverable through registered() fallback',
  )
  // Explicit nonEnumerableToolSurface marker via selectExecutor on DSH 0.2.3 getAll.
  const executorMarkedRoot = {
    tools: {
      selectExecutor: () => ({ nonEnumerableToolSurface: true }),
      getAll: () => [{ name: 'ask_user', description: 'Ask', parameters: {} }],
    },
  }
  assert.equal(toolSchemasOf(executorMarkedRoot, { id: 'b1' }), undefined)

  // 2. tool_search is rejected outside layered mode with accurate in-script guidance (never tools.tool_search).
  const scriptHarness = await bootLayered(t, { mode: 'script' })
  const rejectedScript = await scriptHarness.runCall('tool_search', { query: 'mcp' }, 'call-ts-script')
  assert.equal(rejectedScript.isError, true)
  const rejScriptText = rejectedScript.content.map(b => b.text).join('\n')
  assert.match(rejScriptText, /only available in layered mode/i)
  assert.match(rejScriptText, /searchTools/)
  assert.doesNotMatch(rejScriptText, /tools\.tool_search/)

  const codeOnlyHarness = await bootLayered(t, { mode: 'code-only' })
  const rejectedCodeOnly = await codeOnlyHarness.runCall('tool_search', { query: 'mcp' }, 'call-ts-co')
  assert.equal(rejectedCodeOnly.isError, true)
  assert.doesNotMatch(rejectedCodeOnly.content.map(b => b.text).join('\n'), /tools\.tool_search/)

  // 3. In-script describeTool('mcp') returns aggregate MCP docs, and an exact tool named 'browser'
  //    is not overwritten by the 'browser' namespace aggregate doc.
  const layeredHarness = await bootLayered(t)
  layeredHarness.register({
    name: 'mcp__github__list_issues',
    description: 'List GitHub issues.',
    parameters: { repo: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'issues' },
  })
  layeredHarness.register({
    name: 'browser',
    description: 'Exact custom browser tool unique marker.',
    parameters: { url: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'ok' },
  })
  layeredHarness.register({
    name: 'browser_click',
    description: 'Click element in browser.',
    parameters: { selector: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { return 'clicked' },
  })

  const docRes = await layeredHarness.runCall('run_code', {
    code: 'return { mcpDoc: describeTool("mcp"), exactBrowserDoc: describeTool("browser") };',
  }, 'call-doc-collision')
  assert.equal(docRes.isError, false)
  const parsedDoc = JSON.parse(docRes.content[0].text)
  assert.match(parsedDoc.mcpDoc, /list_issues/, 'describeTool("mcp") must return aggregate MCP docs')
  assert.match(parsedDoc.exactBrowserDoc, /Exact custom browser tool unique marker/)
  assert.doesNotMatch(parsedDoc.exactBrowserDoc, /browser_click/, 'namespace must not overwrite exact same-named tool')
})

test('a script finishes the calls it did not await, and its closing line names what failed or was cancelled', async (t) => {
  const { root, register, runCall } = await bootLayered(t)
  const written = []
  register({
    name: 'write',
    description: 'Write a file.',
    parameters: { path: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute({ path }, { signal } = {}) {
      await new Promise(resolve => setTimeout(resolve, 60))
      if (signal?.aborted) throw new Error('aborted')
      if (path === 'full') throw new Error('disk full')
      written.push(path)
      return `wrote ${path}`
    },
  })
  const run = async code => (await runCall('run_code', { code })).content.map(block => block.text).join('\n')

  const each = await run("['a', 'b'].forEach(async path => { await tools.write({ path }); await tools.write({ path: path + '2' }) })\nreturn 'started'")
  assert.deepEqual(written.sort(), ['a', 'a2', 'b', 'b2'])
  assert.match(each, /^started\n\[Script completed · .* · 4 calls · (?:log|no log)/)

  assert.match(await run("tools.write({ path: 'full' })\nreturn 'ok'"), /^ok\n\[Script completed · .*1 call · failed after the script returned: tools\.write: disk full/)
  const caughtOut = await run("tools.write({ path: 'full' }).catch(e => text('handled: ' + e.message))\nreturn 'ok'")
  assert.match(caughtOut, /handled: tools\.write: disk full/)
  assert.doesNotMatch(caughtOut, /failed after the script returned/)
  assert.match(await run("tools.write({ path: 'c' })\nexit()"), /\[Script completed · .*1 call · 1 unfinished call cancelled/)
  assert.ok(!written.includes('c'))
  // One that is over before the log of an earlier call is written counts too.
  register({
    name: 'grep',
    description: 'Search.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: (_args, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
  })
  root.on('tools/ptc-dispatch-log', async (_payload, next) => {
    await new Promise(resolve => setTimeout(resolve, 80))
    return next()
  })
  assert.match(await run("await tools.write({ path: 'd' })\ntools.grep({})\nexit()"), /2 calls · 1 unfinished call cancelled/)

  const late = await run("setTimeout(() => tools.write({ path: 'late' }), 5000)\nsetInterval(() => {}, 5000)\nreturn 'soon'")
  assert.match(late, /^soon\n\[Script completed · .* · 0 calls · 2 pending timers cancelled · /)
  assert.ok(!written.includes('late'))
  const awaited = await run("await new Promise(done => setTimeout(done, 5))\nconst id = setTimeout(() => {}, 5000)\nclearTimeout(id)\nreturn 'waited'")
  assert.doesNotMatch(awaited, /pending/)
  // A timer that fires while the script waits for a call it did not await has run.
  assert.doesNotMatch(await run("setTimeout(() => {}, 5)\ntools.write({ path: 'e' })\nreturn 'ok'"), /pending/)
  // An interval that has run is still pending: it would have run again.
  const ticking = await run("let n = 0\nawait new Promise(done => setInterval(() => { n += 1; if (n === 2) done() }, 5))\nreturn n")
  assert.match(ticking, /^2\n\[Script completed · .* · 1 pending timer cancelled · /)
  // exit() ends timers the same way, with or without values to store.
  for (const stored of ['', "store('k', 1)\n"]) {
    assert.match(await run(`${stored}setTimeout(() => tools.write({ path: 'f' }), 5000)\nexit()`), /\[Script completed · .* · 1 pending timer cancelled · /)
  }
  assert.ok(!written.includes('f'))

  // An error points at what the Bot sent, directives included, or at nothing when the line is unknown.
  const lead = '// @options: {"timeout_ms": 5000}\n// @input: note <<\'EOF\'\nhi\nEOF\nconst n = null\n'
  assert.match(await run(`${lead}throw new Error('bad')`), /at: throw new Error\('bad'\)/)
  assert.match(await run(`${lead}await tools.write({})`), /[Ll]ine 6/)
  const unknown = await run(`${lead}return n.length`)
  assert.match(unknown, /of null/)
  assert.doesNotMatch(unknown, /at: /)
})

test('what a script printed and showed is still there after Code Mode is switched off', async (t) => {
  const { root, session, register, runCall } = await bootLayered(t)
  await root.plugin(LocalAttachmentStore, { dshHome: session.header.cwd })
  register({
    name: 'mcp__test__late',
    description: 'Fails late',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { throw new Error('first line\nsecond line') },
  })
  const code = `text('two rows')\nimage('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')\ntools.mcp.test.late({})`
  const { content } = await runCall('run_code', { code }, 'off-1')
  assert.match(content.at(-1).text, /^\[Script completed · [^\n]*failed after the script returned: [^\n]*first line second line[^\n]*\]$/)
  const user = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'human' } })
  const projected = projectMessagesFromScriptRuns([
    user('go'),
    createAssistantMessage({ content: [{ type: 'tool-call', id: 'off-1', name: 'run_code', arguments: JSON.stringify({ code }) }] }),
    createToolResultMessage({ callId: 'off-1', content, isError: false }),
    user('and?'),
  ], [])
  assert.match(projected[1].content[0].text, /^\[Script output\] two rows\n\[failed after the script returned: [^\n]*first line second line[^\n]*\]$/)
  const [label, shown] = projected[2].content
  assert.equal(label.text, '[Shown by your script]')
  assert.equal((await root.get('attachments').readImage(shown.attachment)).ref.width, 1)
})

test('a small cap keeps the path of the log whole or leaves it out', async (t) => {
  const paths = []
  for (const maxResultChars of [256, 400, 500, 600, 700, 1200]) {
    const { runCall } = await bootLayered(t, { maxResultChars })
    const { content } = await runCall('run_code', { code: `return { rows: Array.from({ length: 900 }, (_, i) => 'row ' + i) }` })
    const text = content.map(block => block.text).join('\n')
    assert.ok(Array.from(text).length <= maxResultChars)
    const path = / · log: (.*)\]$/.exec(text)?.[1]
    if (path !== undefined) assert.ok(existsSync(path), text)
    paths.push(path)
  }
  assert.notEqual(paths.at(-1), undefined)
})
