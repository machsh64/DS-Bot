import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { createScope } from '@deepseek-ai/dsh-scope'
import { installBotCodeMode } from '../src/host/bot-code-mode.js'
import { codeModeRegistries } from '../src/host/code-mode/registry-view.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { toolNamesOf, toolSchemasOf } from '../src/host/tools.js'
import { isHiddenBotWorkTurnFor } from '../src/host/turns.js'
import { ScriptRunManager } from '../src/host/code-mode/manager.js'
import { createRuntime } from '../index.js'

import { mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as codeMode from '../code-mode.js'

const currentCodeMode = (ctx, scope) => ctx.tools.get('run_code', scope)

async function bootV2(t, config = {}, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-cm-v2-'))
  const logDir = join(dir, 'logs')
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, { cwd: dir })
  const events = []
  const agent = {
    id: 'bot-session-v2',
    session: {
      id: 'bot-session-v2',
      header: { cwd: dir },
      append(type, data) {
        const event = { seq: events.length, type, data }
        events.push(event)
        return event
      },
    },
  }
  let executor
  const fiber = ctx.plugin({
    name: 'test-code-mode-v2',
    inject: codeMode.inject,
    apply(child) {
      const agentScope = createScope(child, agent)
      agent.ctx = agentScope.ctx
      executor = codeMode.apply(agentScope.ctx, config, { logDir, ...options })
    },
  })
  await fiber
  t.after(async () => {
    executor?.disposeSync?.()
    await fiber.dispose()
  })
  const deferred = []
  const register = (name, { parameters = {}, description = name, execute = async () => 'ok', output } = {}) => ctx.tools.register(defineTool({
    name,
    description,
    parameters,
    output: output ?? { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v) }] },
    execute,
  }))
  const run = (calls, extra = {}) => ctx.tools.execute({
    calls,
    agent,
    log: { turn: 1, step: 1 },
    signal: new AbortController().signal,
    ...extra,
  })
  return { ctx, dir, logDir, executor, events, deferred, agent, register, run }
}

const call = (name, args = {}, id = `${name}-1`) => ({
  type: 'tool-call',
  id,
  name,
  arguments: JSON.stringify(args),
})

const textOf = result => result.results[0].result.content
  .filter(b => b.type === 'text')
  .map(b => b.text)
  .join('\n')

test('CodeModeRegistry runs QuickJS-ng WASM end-to-end without DSH ptcRuntime and emits native ptc-dispatch events', async t => {
  const { register, run, events } = await bootV2(t, { mode: 'script' })
  register('read', {
    parameters: { path: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'read' }] },
    execute: async ({ path }) => ({
      path,
      offset: 1,
      totalLines: 2,
      lines: [{ number: 1, text: 'hello' }, { number: 2, text: 'world' }],
    }),
  })
  register('mcp__github__list_issues', {
    parameters: { repo: { type: 'string', required: true } },
    execute: async ({ repo }) => JSON.stringify([{ id: 1, repo, title: 'Fix bug' }]),
  })

  const out = await run([call('run_code', {
    code: [
      'const [file, issues] = await Promise.all([',
      '  tools.read({ path: "README.md" }),',
      '  tools.mcp.github.list_issues({ repo: "ds-bot" }),',
      '])',
      'text({ lines: file.split("\\n").length, firstTitle: issues[0].title })',
    ].join('\n'),
  }, 'run-e2e-1')])

  assert.equal(out.results[0].result.isError, false)
  const body = textOf(out)
  assert.match(body, /"lines":2/)
  assert.match(body, /"firstTitle":"Fix bug"/)
  assert.match(body, /\[Script completed · .* · 2 calls/)

  // Native DSH subcall events emitted for UI / turns.js / resume.js compatibility.
  const starts = events.filter(e => e.type === 'tool/ptc-dispatch-start')
  const ends = events.filter(e => e.type === 'tool/ptc-dispatch')
  assert.equal(starts.length, 2)
  assert.equal(ends.length, 2)
  assert.deepEqual(starts.map(e => e.data.name).sort(), ['mcp__github__list_issues', 'read'])
})

test('script mode keeps interactive/team tools top-level direct, softens stray direct data calls with a reminder, and supports strictScriptDirectCalls', async t => {
  const { ctx, register, run, agent } = await bootV2(t, { mode: 'script' })
  register('ask_user', { execute: async () => 'asked' })
  register('message_bot', { execute: async () => 'sent' })
  register('present', { execute: async () => 'presented' })
  let reads = 0
  register('read', { execute: async () => { reads++; return 'data' } })
  register('mcp__linear__list', { execute: async () => '[]' })

  const toolStep = ToolStep.capture(ctx.tools, agent)
  const names = toolStep.declarations.map(s => s.name)
  assert.ok(names.includes('ask_user'))
  assert.ok(names.includes('message_bot'))
  assert.ok(names.includes('run_code'))
  assert.ok(names.includes('wait_for_script'))
  assert.ok(names.includes('read'))
  assert.ok(names.includes('mcp__linear__list'))

  // Direct top-level call to ask_user succeeds with no nudge.
  const directAsk = await run([call('ask_user', {}, 'ask-1')], { toolStep })
  assert.equal(directAsk.results[0].result.isError, false)
  assert.equal(directAsk.additionalContexts.length, 0)

  // Soft recovery: stray direct call to `read` executes once and injects a gentle nudge toward run_code.
  const directRead = await run([call('read', {}, 'read-direct')], { toolStep })
  assert.equal(directRead.results[0].result.isError, false)
  assert.equal(reads, 1)
  assert.equal(textOf(directRead), 'data')
  assert.equal(directRead.additionalContexts.length, 1)
  assert.match(directRead.additionalContexts[0].content[0].text, /tools\.read\(args\)/)

  const directMcp = await run([call('mcp__linear__list', {}, 'mcp-direct')], { toolStep })
  assert.equal(directMcp.results[0].result.isError, false)
  assert.equal(directMcp.additionalContexts.length, 1)
  assert.match(directMcp.additionalContexts[0].content[0].text, /tools\.mcp\.linear\.list\(args\)/)

  const directPresent = await run([call('present', {}, 'present-direct')], { toolStep })
  assert.equal(directPresent.results[0].result.isError, false)
  assert.equal(directPresent.additionalContexts.length, 0)

  // Strict opt-in rejects direct calls to non-top-level tools.
  const strict = await bootV2(t, { mode: 'script', strictScriptDirectCalls: true })
  strict.register('read', { execute: async () => 'data' })
  strict.register('mcp__linear__list', { execute: async () => '[]' })
  const strictStep = ToolStep.capture(strict.ctx.tools, strict.agent)
  assert.ok(!strictStep.declarations.some(tool => tool.name === 'read' || tool.name === 'mcp__linear__list'))
  const rejected = await strict.run([call('read', {}, 'read-strict')], { toolStep: strictStep })
  assert.equal(rejected.results[0].result.isError, true)
  assert.match(textOf(rejected), /run_code/)
})

test('run_code runs taint-tracking dry-run oracle end-to-end before dispatching any real tool', async t => {
  let realReads = 0
  const { register, run } = await bootV2(t, { mode: 'script' })
  register('read', {
    parameters: { path: { type: 'string', required: true } },
    execute: async ({ path }) => {
      realReads++
      return path === 'index.txt' ? 'chapter1.txt' : `body:${path}`
    },
  })

  // 1. Computed untainted bad type is caught by QuickJS-ng dry-run oracle with zero real tool calls!
  const bad = await run([call('run_code', {
    code: 'const badPath = 100 + 23\nawait tools.read({ path: badPath })',
  }, 'oracle-bad')])
  assert.equal(bad.results[0].result.isError, true)
  assert.equal(realReads, 0)
  assert.match(textOf(bad), /The script did not run; no tool was called\./)

  // 2. Tainted value derived from upstream tools.read passes dry-run cleanly and runs for real!
  const good = await run([call('run_code', {
    code: 'const next = await tools.read({ path: "index.txt" })\nconst body = await tools.read({ path: next.trim() })\ntext(body)',
  }, 'oracle-good')])
  assert.equal(good.results[0].result.isError, false, textOf(good))
  assert.equal(realReads, 2)
  assert.match(textOf(good), /body:chapter1\.txt/)
})

test('hybrid mode folds mcp__* out of direct JSON schemas into compact TS SDK while keeping core tools direct', async t => {
  const { ctx, register, agent } = await bootV2(t, { mode: 'hybrid', foldMcpInHybrid: true })
  register('read', { parameters: { path: { type: 'string', required: true } } })
  register('ask_user')
  register('mcp__playwright__click', {
    description: 'Click an element on the page.',
    parameters: { selector: { type: 'string', required: true } },
  })

  const described = { schemas: ctx.tools.getAll(agent) }
  const names = described.schemas.map(s => s.name)
  assert.ok(names.includes('read'))
  assert.ok(names.includes('ask_user'))
  assert.ok(names.includes('run_code'))
  assert.ok(names.includes('wait_for_script'))
  assert.ok(!names.includes('mcp__playwright__click'))

  const assembled = await ctx.systemPrompt.assemble({ scope: agent })
  const prompt = renderPrompt(assembled)
  assert.match(prompt, /declare const tools:/)
  assert.match(prompt, /playwright:/)
  assert.match(prompt, /click\(input:/)
  assert.ok(!prompt.includes('Record<string, JsonValue>'))
})

test('Code Mode scoped discovery includes folded registrations without declaring them directly', async t => {
  for (const mode of ['code-only', 'script', 'hybrid']) {
    await t.test(mode, async t => {
      const { ctx, agent, register } = await bootV2(t, { mode, foldMcpInHybrid: true, strictScriptDirectCalls: true }, {
        filterConnectorTools: tools => tools.filter(tool => tool.name !== 'mcp__test__disabled'),
      })
      register('mcp__test__folded', { description: 'Global schema' })
      register('mcp__test__restricted')
      register('mcp__test__disabled')
      agent.ctx.tools.register(defineTool({
        name: 'mcp__test__folded',
        description: 'Scoped schema',
        parameters: {},
        output: { schema: { type: 'string' }, render: () => [] },
        execute: async () => undefined,
      }))
      agent.ctx.tools.restrict({ deny: ['mcp__test__restricted'] })

      const names = toolNamesOf(ctx, agent)
      assert.ok(names.has('mcp__test__folded'))
      assert.ok(names.has('mcp__test__disabled'), 'masking can still discover registered names')
      assert.ok(!names.has('mcp__test__restricted'))
      const schemas = toolSchemasOf(ctx, agent)
      assert.equal(schemas.find(tool => tool.name === 'mcp__test__folded')?.description, 'Scoped schema')
      assert.ok(!schemas.some(tool => ['mcp__test__restricted', 'mcp__test__disabled'].includes(tool.name)))
      assert.ok(!toolSchemasOf(ctx, agent, { modelFacing: true }).some(tool => tool.name === 'mcp__test__folded'))
      assert.equal(toolSchemasOf(ctx).find(tool => tool.name === 'mcp__test__folded')?.description, 'Global schema')
    })
  }
})

test('heredoc // @input: blocks, JSON inputs, bare apply_patch sugar, and static preflight work end-to-end', async t => {
  let receivedPatch
  let unloadedRequested = 0
  const { register, run } = await bootV2(t, { mode: 'script' }, {
    getUnloadedPacks: () => [{ packName: 'github', serverName: 'github', prefix: 'mcp__github__' }],
  })
  register('apply_patch', {
    parameters: { input: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'Patched 1 file.' }] },
    execute: async ({ input }) => {
      receivedPatch = input
      return {
        phase: 'commit',
        affectedPaths: ['src/a.js'],
        operations: [{ index: 0, kind: 'update', path: 'src/a.js', status: 'completed', changes: [{ path: 'src/a.js', before: 'BIG_BEFORE'.repeat(500), after: 'BIG_AFTER'.repeat(500) }] }],
      }
    },
  })
  register('read', {
    parameters: { path: { type: 'string', required: true } },
    execute: async () => {
      unloadedRequested++
      return 'ok'
    },
  })

  // 1. Preflight blocks unloaded pack reference with zero tool calls!
  const blocked = await run([call('run_code', {
    code: 'await tools.read({ path: "a.js" })\nawait tools.mcp.github.list_prs({ repo: "x" })',
  }, 'preflight-1')])
  assert.equal(blocked.results[0].result.isError, true)
  assert.equal(unloadedRequested, 0)
  assert.match(textOf(blocked), /use_pack\(\{ name: "github" \}\)/)
  assert.match(textOf(blocked), /The script did not run; no tool was called\./)

  // 2. Heredoc // @input: + bare tools.apply_patch(inputs.patch) returns short summary (not BIG_BEFORE/BIG_AFTER)!
  const patched = await run([call('run_code', {
    code: [
      "// @input: patch <<'PATCH'",
      '*** Begin Patch',
      '*** Update File: src/a.js',
      '-old `value`',
      '+new `value`',
      '*** End Patch',
      'PATCH',
      'const res = await tools.apply_patch(inputs.patch)',
      'text(res)',
    ].join('\n'),
  }, 'patch-1')])
  assert.equal(patched.results[0].result.isError, false)
  assert.match(receivedPatch, /\*\*\* Begin Patch/)
  assert.match(receivedPatch, /\+new `value`/)
  const patchOut = textOf(patched)
  assert.match(patchOut, /"affectedPaths":\["src\/a\.js"\]/)
  assert.ok(!patchOut.includes('BIG_BEFORE'))
  assert.ok(!patchOut.includes('BIG_AFTER'))
})

test('echo detection cuts verbatim dumps to toolEchoBudget, saves full redacted run log, and supports startInBackground + wait_for_script', async t => {
  const secretValue = 'sk-test-placeholder-token-99999'
  let releaseSlow
  const slowGate = new Promise(resolve => { releaseSlow = resolve })
  const { register, run } = await bootV2(t, {
    mode: 'script',
    sharedTextBudget: 8192,
    toolEchoBudget: 2048,
    foregroundWaitMs: 5000,
  }, {
    redactSecrets: s => String(s).replaceAll(secretValue, '[REDACTED]'),
  })

  register('bash', {
    parameters: { command: { type: 'string', required: true } },
    output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'ran' }] },
    execute: async ({ command }) => {
      if (command === 'slow') {
        await slowGate
        return { kind: 'foreground', exitCode: 0, stdout: { text: 'slow done' }, stderr: { text: '' } }
      }
      const huge = `prefix ${secretValue} ` + 'X'.repeat(6000) + ' tail-marker'
      return { kind: 'foreground', exitCode: 0, stdout: { text: huge }, stderr: { text: '' } }
    },
  })

  // 1. Echo truncation + secret redaction in both model output and run log.
  const echoRes = await run([call('run_code', {
    code: 'const r = await tools.bash({ command: "dump" })\ntext(r.output)',
  }, 'echo-1')])
  assert.equal(echoRes.results[0].result.isError, false)
  const echoText = textOf(echoRes)
  assert.ok(!echoText.includes(secretValue), 'secret must be redacted in output')
  assert.match(echoText, /cut from the middle/)
  assert.match(echoText, /## r1 in /)
  const logMatch = echoText.match(/log: ([^\]]+)/)
  assert.ok(logMatch, 'closing line must include log path')
  const logContent = readFileSync(logMatch[1].trim(), 'utf8')
  assert.ok(!logContent.includes(secretValue), 'secret must be redacted in run log')
  assert.match(logContent, /## r1 bash/)
  assert.match(logContent, /tail-marker/)

  // 2. Background start + wait_for_script status/wait!
  const bg = await run([call('run_code', {
    code: [
      '// @script: {"startInBackground": true}',
      'const r = await tools.bash({ command: "slow" })',
      'text(r)',
    ].join('\n'),
  }, 'bg-run-123456')])
  assert.equal(bg.results[0].result.isError, false)
  assert.match(textOf(bg), /"status":"running"/)

  const statusNow = await run([call('wait_for_script', { toolCallId: 'bg-run', action: 'status' }, 'wait-s-1')])
  assert.match(textOf(statusNow), /"status":"running"/)

  releaseSlow()
  const finished = await run([call('wait_for_script', { toolCallId: 'bg-run', action: 'wait' }, 'wait-w-1')])
  assert.equal(finished.results[0].result.isError, false)
  const finText = textOf(finished)
  assert.match(finText, /exit 0/)
  assert.match(finText, /slow done/)
  assert.match(finText, /\[Script completed/)
})

test('per-Bot live bot.codeMode switching works via installBotCodeMode without engine restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-per-bot-cm-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, { cwd: dir })

  const agents = []
  const savedListeners = new Set()
  const bot = { id: 'bot-a', name: 'Alpha', codeMode: undefined, capabilities: [], packs: [] }
  const agent = { session: { id: 'bot-a', header: { cwd: dir }, append: () => ({ seq: 0 }) } }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())
  agents.push(agent)

  let rt
  const fiber = ctx.plugin({
    name: 'test-per-bot-cm',
    inject: codeMode.inject,
    apply(child) {
      rt = {
        ctx: child,
        home: dir,
        state: { bots: { 'bot-a': bot }, capabilities: { items: {} } },
        isBotSession: id => id === 'bot-a',
        selfOf: id => id,
        botOf: id => (id === 'bot-a' ? bot : undefined),
        onSaved: fn => { savedListeners.add(fn); return () => savedListeners.delete(fn) },
        warn: () => {},
      }
      installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: codeMode.Config({}), defaultEnabled: false })
    },
  })
  await fiber
  t.after(() => fiber.dispose())
  const emitSaved = () => {
    for (const fn of savedListeners) fn()
    for (const a of agents) rt.scopeCodeMode?.(a)
  }
  rt.scopeCodeMode(agent)

  // Initially off: root native executor applies.
  assert.equal(rt.codeModeFor('bot-a'), 'off')

  // Switch live Bot to `script` mode without restart.
  bot.codeMode = 'script'
  emitSaved()
  assert.equal(rt.codeModeFor('bot-a'), 'script')
  const exec1 = currentCodeMode(ctx, agent)
  assert.ok(exec1 !== undefined)
  assert.equal(rt.codeModeFor(agent.session.id), 'script')

  // Switch live Bot to `hybrid` mode cleanly on same Agent!
  bot.codeMode = 'hybrid'
  emitSaved()
  const exec2 = currentCodeMode(ctx, agent)
  assert.ok(exec2 !== undefined)
  assert.equal(rt.codeModeFor(agent.session.id), 'hybrid')

  // Switch live Bot back to `off` -> restores NativeToolExecutor fallback!
  bot.codeMode = 'off'
  emitSaved()
  await new Promise(resolve => setTimeout(resolve, 20))
  const exec3 = currentCodeMode(ctx, agent)
  assert.ok(!(exec3 !== undefined))

  // Verify createRuntime smoke reference stays valid.
  assert.equal(typeof createRuntime, 'function')
  // Keep writeFileSync referenced cleanly for fixture verification.
  writeFileSync(join(dir, 'ok.txt'), 'ok')
})

test('CodeModeRegistry delivers image() blocks, single-logs notify() without undefined, and aborts worker on output-cap', async t => {
  const sampleBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const bgNotices = []
  let releaseBg
  const bgGate = new Promise(resolve => { releaseBg = resolve })

  const { ctx, dir, register, run } = await bootV2(t, {
    mode: 'script',
    foregroundWaitMs: 5000,
    cpuMs: 5000,
  }, {
    onNotify: evt => bgNotices.push(evt),
  })
  await ctx.plugin(LocalAttachmentStore, { dshHome: dir })

  register('mcp__test__wait_gate', {
    execute: async () => {
      await bgGate
      return 'released'
    },
  })

  // 1. Foreground image() (both object and data URI) + notify() deliver real payloads without double-logging.
  const fg = await run([call('run_code', {
    code: [
      `image({ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: '${sampleBase64}' } })`,
      `image('data:image/png;base64,${sampleBase64}')`,
      `notify('step 1 ready')`,
    ].join('\n'),
  }, 'img-notify-fg')])
  assert.equal(fg.results[0].result.isError, false, textOf(fg))
  const fgContent = fg.results[0].result.content
  const images = fgContent.filter(b => b.type === 'image')
  assert.equal(images.length, 2, 'both image() calls must be delivered in tool result content')
  // DSH sends images by reference, so the bytes are in its store and not in the message.
  assert.deepEqual(Object.keys(images[0]).sort(), ['attachment', 'type'])
  assert.deepEqual(images[1], images[0])
  const stored = await ctx.get('attachments').readImage(images[0].attachment)
  assert.deepEqual([stored.ref.width, stored.ref.height], [1, 1])
  const fgText = textOf(fg)
  const notifyOccurrences = fgText.match(/step 1 ready/g) ?? []
  assert.equal(notifyOccurrences.length, 1, 'foreground notify() must be logged exactly once without duplication')
  assert.equal(fgText.includes('undefined'), false, 'notify() must never emit undefined')
  assert.equal(bgNotices.length, 0, 'foreground notify() must not emit background onNotify')

  // 2. Background notify() emits real message to onNotify without undefined.
  const bg = await run([call('run_code', {
    code: [
      '// @script: {"startInBackground": true}',
      'await tools.mcp.test.wait_gate({})',
      'notify("halfway there")',
      'text("done")',
    ].join('\n'),
  }, 'img-notify-bg')])
  assert.equal(bg.results[0].result.isError, false, textOf(bg))
  assert.match(textOf(bg), /"status":"running"/)

  releaseBg()
  const waited = await run([call('wait_for_script', { toolCallId: 'img-notify-bg', action: 'wait' }, 'wait-bg-notify')])
  assert.equal(waited.results[0].result.isError, false)
  const waitedText = textOf(waited)
  assert.equal((waitedText.match(/halfway there/g) ?? []).length, 1)
  assert.equal(waitedText.includes('undefined'), false)

  // Verify background onNotify fires with real string when detached (no active waiter).
  let releaseDetached
  const detachedGate = new Promise(resolve => { releaseDetached = resolve })
  register('mcp__test__wait_detached', {
    execute: async () => {
      await detachedGate
      return 'ok'
    },
  })
  await run([call('run_code', {
    code: [
      '// @script: {"startInBackground": true}',
      'await tools.mcp.test.wait_detached({})',
      'notify("detached progress 50%")',
    ].join('\n'),
  }, 'img-notify-detached')])
  releaseDetached()
  for (let i = 0; i < 40 && bgNotices.length === 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(bgNotices.length, 1)
  assert.deepEqual(bgNotices[0], {
    sessionId: 'bot-session-v2',
    toolCallId: 'img-notify-detached',
    message: 'detached progress 50%',
  })

  // 3. Exceeding aggregate output item cap aborts the worker cleanly and fails run_code.
  const capRes = await run([call('run_code', {
    code: 'for (let i = 0; i < 1100; i++) text("x")',
  }, 'output-cap-1')])
  assert.equal(capRes.results[0].result.isError, true)
  assert.match(textOf(capRes), /exceeded aggregate item or byte limit/i)
})

test('CodeModeRegistry supports tools.read({ lineNumbers: true }) under strict schema and bounds sync infinite loops via cpuMs', async t => {
  const { register, run } = await bootV2(t, { mode: 'script', cpuMs: 150 })
  register('read', {
    parameters: {
      path: { type: 'string', required: true },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'read' }] },
    execute: async ({ path }) => ({
      path,
      offset: 1,
      totalLines: 2,
      lines: [{ number: 1, text: 'alpha' }, { number: 2, text: 'beta' }],
    }),
  })

  // 1. tools.read({ path, lineNumbers: true }) passes preflight + dry-run + adapter formatting.
  const numbered = await run([call('run_code', {
    code: 'const body = await tools.read({ path: "notes.txt", lineNumbers: true })\ntext(body)',
  }, 'read-ln-1')])
  assert.equal(numbered.results[0].result.isError, false, textOf(numbered))
  assert.match(textOf(numbered), /1: alpha\n2: beta/)

  // 2. Sync infinite loop terminates cleanly via configured cpuMs instead of hanging.
  const spin = await run([call('run_code', {
    code: 'while (true) {}',
  }, 'cpu-spin-1')])
  assert.equal(spin.results[0].result.isError, true)
  assert.match(textOf(spin), /CPU step limit exceeded/i)
})

test('hot-switching between non-off code modes preserves active background script runs via shared session ScriptRunManager', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-cm-hotswitch-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, { cwd: dir })

  let releaseSlow
  const slowGate = new Promise(resolve => { releaseSlow = resolve })
  ctx.tools.register(defineTool({
    name: 'mcp__test__slow_task',
    description: 'Slow background task',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    execute: async () => {
      await slowGate
      return 'background-survived'
    },
  }))

  const savedListeners = new Set()
  const bot = { id: 'bot-hs', name: 'HotSwitch', codeMode: 'script', capabilities: [], packs: [] }
  const agent = {
    id: 'bot-hs',
    status: 'idle',
    session: { id: 'bot-hs', header: { cwd: dir }, append: () => ({ seq: 0 }) },
    followup() {},
    inject() {},
  }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())

  let rt
  const fiber = ctx.plugin({
    name: 'test-hotswitch-cm',
    inject: codeMode.inject,
    apply(child) {
      rt = {
        ctx: child,
        home: dir,
        state: { bots: { 'bot-hs': bot }, capabilities: { items: {} } },
        isBotSession: id => id === 'bot-hs',
        selfOf: id => id,
        botOf: id => (id === 'bot-hs' ? bot : undefined),
        onSaved: fn => { savedListeners.add(fn); return () => savedListeners.delete(fn) },
        warn: () => {},
      }
      installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: codeMode.Config({}), defaultEnabled: false })
    },
  })
  await fiber
  t.after(() => fiber.dispose())

  rt.scopeCodeMode(agent)
  const exec1 = currentCodeMode(ctx, agent)
  assert.ok(exec1 !== undefined)
  assert.equal(rt.codeModeFor(agent.session.id), 'script')

  // Launch background script under `script` mode.
  const started = await ctx.tools.execute({
    calls: [call('run_code', {
      code: [
        '// @script: {"startInBackground": true}',
        'const out = await tools.mcp.test.slow_task({})',
        'text(out)',
      ].join('\n'),
    }, 'hs-bg-1')],
    agent,
    log: { turn: 1, step: 1 },
    signal: new AbortController().signal,
  })
  assert.equal(started.results[0].result.isError, false, textOf(started))
  assert.match(textOf(started), /"status":"running"/)

  // Hot-switch live Bot from `script` -> `hybrid` -> `code-only`: active run must survive!
  bot.codeMode = 'hybrid'
  rt.scopeCodeMode(agent)
  const exec2 = currentCodeMode(ctx, agent)
  assert.ok(exec2 !== undefined)
  assert.notStrictEqual(exec2, exec1)

  bot.codeMode = 'code-only'
  rt.scopeCodeMode(agent)
  const exec3 = currentCodeMode(ctx, agent)
  assert.ok(exec3 !== undefined)

  // wait_for_script on the newly mounted `code-only` executor collects the surviving run cleanly!
  releaseSlow()
  const finished = await ctx.tools.execute({
    calls: [call('wait_for_script', { toolCallId: 'hs-bg-1', action: 'wait' }, 'hs-wait-1')],
    agent,
    log: { turn: 1, step: 2 },
    signal: new AbortController().signal,
  })
  assert.equal(finished.results[0].result.isError, false, textOf(finished))
  assert.match(textOf(finished), /background-survived/)
  assert.match(textOf(finished), /\[Script completed/)
})

test('run_code and wait_for_script yield foreground wait immediately on user steer and keep running in background', async (t) => {
  const withTimeout = (promise, timeoutMs, message) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs)
    timer.unref?.()
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
  const waitForCondition = async (predicate, { timeoutMs = 10_000, intervalMs = 5, message = 'timed out waiting for condition' } = {}) => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error(message)
      await new Promise(r => setTimeout(r, intervalMs))
    }
  }

  const bgNotices = []
  const bgNoticeArrived = Promise.withResolvers()
  const { ctx, agent, executor, register, run } = await bootV2(t, { mode: 'hybrid', foregroundWaitMs: 60_000 }, {
    onBackgroundComplete: payload => {
      bgNotices.push(payload)
      bgNoticeArrived.resolve(payload)
    },
  })
  let releaseSlow
  const slowStarted = Promise.withResolvers()
  const slowDone = new Promise(r => { releaseSlow = r })

  register('mcp__test__long_step', {
    description: 'Slow MCP tool',
    async execute() {
      slowStarted.resolve()
      await slowDone
      return 'script-finished-in-bg'
    },
  })

  agent.inbox = { nextStep: [], nextTurn: [] }

  const runPromise = run([call('run_code', {
    code: 'const out = await tools.mcp.test.long_step({}); text(out)',
  }, 'steer-yield-1')])

  await withTimeout(slowStarted.promise, 15_000, 'timed out waiting for slow tool to start')

  // Inject a user steer into next-step and emit the DSH inbox event.
  const startedAt = Date.now()
  const steerMsg = { id: 'u-steer-1', role: 'user', content: [{ type: 'text', text: '先回答我个问题' }], source: { kind: 'user' } }
  agent.inbox.nextStep.push(steerMsg)
  ctx.emit('agent/inbox/inserted', { agent, message: steerMsg })

  const yielded = await runPromise
  const elapsedMs = Date.now() - startedAt
  assert.equal(yielded.results[0].result.isError, false, textOf(yielded))
  assert.match(textOf(yielded), /"status":"running"/)
  assert.match(textOf(yielded), /"yieldedBy":"user_steer"/)
  assert.ok(elapsedMs < 5_000, `expected immediate steer yield, took ${elapsedMs}ms`)
  assert.equal(executor.manager.hasRunning(agent.id), true, 'script must keep running in background')

  const trackedRun = executor.manager.runs.get(executor.manager.runKey(agent.id, 'steer-yield-1'))
  assert.ok(trackedRun, 'expected tracked script run in manager')

  // Clear the first steer and enter wait_for_script(action:'wait'), then steer again once waiting.
  agent.inbox.nextStep.length = 0
  const waitPromise = run([call('wait_for_script', { toolCallId: 'steer-yield-1', action: 'wait' }, 'steer-wait-1')], { log: { turn: 1, step: 2 } })
  await waitForCondition(() => trackedRun.activeWaiters > 0, {
    timeoutMs: 10_000,
    message: 'timed out waiting for wait_for_script to enter foreground wait',
  })
  const waitSteerStartedAt = Date.now()
  const steerMsg2 = { id: 'u-steer-2', role: 'user', content: [{ type: 'text', text: '再等一下先看这里' }], source: { kind: 'user' } }
  agent.inbox.nextStep.push(steerMsg2)
  ctx.emit('agent/inbox/inserted', { agent, message: steerMsg2 })

  const waitYielded = await waitPromise
  const waitElapsedMs = Date.now() - waitSteerStartedAt
  assert.equal(waitYielded.results[0].result.isError, false, textOf(waitYielded))
  assert.match(textOf(waitYielded), /"status":"running"/)
  assert.match(textOf(waitYielded), /"yieldedBy":"user_steer"/)
  assert.ok(waitElapsedMs < 5_000, `expected immediate steer yield from wait_for_script, took ${waitElapsedMs}ms`)
  assert.equal(trackedRun.activeWaiters, 0, 'wait_for_script must release active waiter after steer yield')

  // Now finish the slow tool and wait until the background script completes and notifies.
  releaseSlow()
  await withTimeout(trackedRun.donePromise, 15_000, 'timed out waiting for background script to finish')
  await withTimeout(bgNoticeArrived.promise, 5_000, 'background completion notice should fire once')
  await new Promise(r => setImmediate(r))
  assert.equal(bgNotices.length, 1, 'background completion notice should fire once')
  assert.equal(bgNotices[0].status, 'completed')
  assert.ok(bgNotices[0].blocks.some(b => /script-finished-in-bg/.test(b.text ?? '')))
})

test('run_code defers steer yield while paused for approval and yields as soon as approval resumes', async (t) => {
  const { ctx, agent, register, run } = await bootV2(t, { mode: 'hybrid', foregroundWaitMs: 60_000 })
  let releaseApproval
  let releaseTool
  const approvalReached = Promise.withResolvers()
  const toolAfterApproval = Promise.withResolvers()

  ctx.on('approval/request', async () => {
    approvalReached.resolve()
    await new Promise(r => { releaseApproval = r })
    return { allowed: true }
  })

  register('mcp__test__gated_step', {
    description: 'Approval-gated slow tool',
    async execute(_args, exec) {
      await ctx.waterfall('approval/request', { agent: exec.agent, callId: exec.callId, signal: exec.signal }, () => ({ allowed: true }))
      toolAfterApproval.resolve()
      await new Promise(r => { releaseTool = r })
      return 'after-approval'
    },
  })

  agent.inbox = { nextStep: [], nextTurn: [] }

  let settled = false
  const runPromise = run([call('run_code', {
    code: 'const out = await tools.mcp.test.gated_step({}); text(out)',
  }, 'steer-approval-1')]).then(res => { settled = true; return res })

  await approvalReached.promise
  const steerMsg = { id: 'u-steer-app', role: 'user', content: [{ type: 'text', text: '快点' }], source: { kind: 'user' } }
  agent.inbox.nextStep.push(steerMsg)
  ctx.emit('agent/inbox/inserted', { agent, message: steerMsg })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(settled, false, 'must not yield while waiting for user approval')

  releaseApproval()
  await toolAfterApproval.promise
  const yielded = await runPromise
  assert.equal(yielded.results[0].result.isError, false, textOf(yielded))
  assert.match(textOf(yielded), /"yieldedBy":"user_steer"/)
  releaseTool()
  await new Promise(r => setTimeout(r, 50))
})

test('installBotCodeMode yields on steer arriving during approval pause even when rt.waitsForApproval is true', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-cm-steer-app-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, { cwd: dir })

  const bot = { id: 'bot-s', name: 'Steer', codeMode: 'hybrid', capabilities: [], packs: [] }
  const agent = {
    id: 'sess-s',
    inbox: { nextStep: [], nextTurn: [] },
    session: { id: 'sess-s', header: { cwd: dir }, append: () => ({ seq: 0 }) },
  }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())

  let waitingForApproval = false
  let rt
  const fiber = ctx.plugin({
    name: 'test-cm-steer-approval',
    inject: codeMode.inject,
    apply(child) {
      rt = {
        ctx: child,
        home: dir,
        state: { bots: { 'bot-s': bot }, capabilities: { items: {} } },
        chatOwners: new Map([['sess-s', 'bot-s']]),
        groupOwners: new Set(),
        taskOwners: new Set(),
        live: new Map([['sess-s', { turn: 1 }]]),
        chatOf: id => (id === 'bot-s' ? 'sess-s' : undefined),
        isBotSession: id => id === 'sess-s',
        selfOf: id => (id === 'sess-s' ? 'bot-s' : id),
        botOf: id => (id === 'bot-s' ? bot : undefined),
        waitsForApproval: id => id === 'sess-s' && waitingForApproval,
        onSaved: () => () => {},
        warn: () => {},
      }
      installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: codeMode.Config({ foregroundWaitMs: 60_000 }), defaultEnabled: false })
    },
  })
  await fiber
  t.after(() => fiber.dispose())

  let releaseApproval
  let releaseTool
  const approvalReached = Promise.withResolvers()
  const toolAfterApproval = Promise.withResolvers()
  ctx.on('approval/request', async () => {
    waitingForApproval = true
    approvalReached.resolve()
    await new Promise(r => { releaseApproval = r })
    waitingForApproval = false
    return { allowed: true }
  })

  ctx.tools.register(defineTool({
    name: 'mcp__test__prod_gated',
    description: 'Approval-gated slow tool via installBotCodeMode',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(_args, exec) {
      await ctx.waterfall('approval/request', { agent: exec.agent, callId: exec.callId, signal: exec.signal }, () => ({ allowed: true }))
      toolAfterApproval.resolve()
      await new Promise(r => { releaseTool = r })
      return 'prod-after-approval'
    },
  }))

  rt.scopeCodeMode(agent)
  const executor = codeModeRegistries.get(currentCodeMode(ctx, agent))
  assert.ok(executor)

  let settled = false
  const runPromise = ctx.tools.execute({
    calls: [call('run_code', { code: 'const out = await tools.mcp.test.prod_gated({}); text(out)' }, 'prod-steer-app-1')],
    agent,
    log: { turn: 1, step: 1 },
    signal: new AbortController().signal,
  }).then(res => { settled = true; return res })

  await approvalReached.promise
  assert.equal(rt.waitsForApproval('sess-s'), true)
  const steerMsg = { id: 'u-prod-steer', role: 'user', content: [{ type: 'text', text: '先回复我' }], source: { kind: 'user' } }
  agent.inbox.nextStep.push(steerMsg)
  ctx.emit('agent/inbox/inserted', { agent, message: steerMsg })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(settled, false, 'must not yield while paused for approval')

  releaseApproval()
  await toolAfterApproval.promise
  const yielded = await runPromise
  assert.equal(yielded.results[0].result.isError, false, textOf(yielded))
  assert.match(textOf(yielded), /"status":"running"/)
  assert.match(textOf(yielded), /"yieldedBy":"user_steer"/)
  assert.equal(executor.manager.hasRunning('sess-s'), true, 'script must continue running in background')

  releaseTool()
  await new Promise(r => setTimeout(r, 50))
})

test('installBotCodeMode canYieldOnSteer returns false while rt.live.pending holds a hidden peer turn', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-cm-pending-hidden-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, { cwd: dir })

  const bot = { id: 'bot-h', name: 'Hidden', codeMode: 'hybrid', capabilities: [], packs: [] }
  const agent = {
    id: 'sess-h',
    inbox: { nextStep: [], nextTurn: [] },
    session: { id: 'sess-h', header: { cwd: dir }, append: () => ({ seq: 0 }) },
  }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())

  let rt
  const fiber = ctx.plugin({
    name: 'test-cm-pending-hidden',
    inject: codeMode.inject,
    apply(child) {
      rt = {
        ctx: child,
        home: dir,
        state: { bots: { 'bot-h': bot }, capabilities: { items: {} } },
        chatOwners: new Map([['sess-h', 'bot-h']]),
        groupOwners: new Set(),
        taskOwners: new Set(),
        live: new Map([['sess-h', {
          turn: 1,
          info: undefined,
          claimed: [],
          pending: { kind: SOURCE_KIND, role: 'request', audience: 'bot', senderSessionId: 'worker', exchangeId: 'x-pending' },
        }]]),
        chatOf: id => (id === 'bot-h' ? 'sess-h' : undefined),
        isBotSession: id => id === 'sess-h',
        selfOf: id => (id === 'sess-h' ? 'bot-h' : id),
        botOf: id => (id === 'bot-h' ? bot : undefined),
        isHiddenBotWorkTurn: (botId, info) => isHiddenBotWorkTurnFor(rt, botId, info),
        onSaved: () => () => {},
        warn: () => {},
      }
      installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: codeMode.Config({ foregroundWaitMs: 60_000, foldMcpInHybrid: false }), defaultEnabled: false })
    },
  })
  await fiber
  t.after(() => fiber.dispose())

  rt.scopeCodeMode(agent)
  const executor = codeModeRegistries.get(currentCodeMode(ctx, agent))
  assert.ok(executor)
  assert.equal(executor.canYieldOnSteer('sess-h', agent), false, 'pending hidden peer request must block steer yield')
  rt.live.get('sess-h').pending = { kind: SOURCE_KIND, role: 'room', exchangeId: 'r1' }
  assert.equal(executor.canYieldOnSteer('sess-h', agent), false, 'pending room turn must block steer yield')
  rt.live.get('sess-h').pending = { kind: SOURCE_KIND, role: 'request', audience: 'user', senderSessionId: 'worker', exchangeId: 'x-user' }
  assert.equal(executor.canYieldOnSteer('sess-h', agent), true, 'user-facing request must allow steer yield')
  rt.live.get('sess-h').pending = undefined
  assert.equal(executor.canYieldOnSteer('sess-h', agent), true, 'clearing pending hidden peer turn re-enables steer yield')
})

test('switching Code Mode mid-script keeps the approval pause of the script that is still running', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-cm-switch-approval-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, { cwd: dir })

  const bot = { id: 'bot-w', name: 'Switch', codeMode: 'layered', capabilities: [], packs: [] }
  const agent = {
    id: 'sess-w',
    inbox: { nextStep: [], nextTurn: [] },
    session: { id: 'sess-w', header: { cwd: dir }, append: () => ({ seq: 0 }) },
  }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())

  let rt
  const fiber = ctx.plugin({
    name: 'test-cm-switch-approval',
    inject: codeMode.inject,
    apply(child) {
      rt = {
        ctx: child,
        home: dir,
        state: { bots: { 'bot-w': bot }, capabilities: { items: {} } },
        chatOwners: new Map([['sess-w', 'bot-w']]),
        groupOwners: new Set(),
        taskOwners: new Set(),
        live: new Map(),
        chatOf: id => (id === 'bot-w' ? 'sess-w' : undefined),
        isBotSession: id => id === 'sess-w',
        selfOf: id => (id === 'sess-w' ? 'bot-w' : id),
        botOf: id => (id === 'bot-w' ? bot : undefined),
        onSaved: () => () => {},
        warn: () => {},
      }
      installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: codeMode.Config({ foregroundWaitMs: 60_000 }), defaultEnabled: false })
    },
  })
  await fiber
  t.after(() => fiber.dispose())
  const listeners = () => ctx.events._hooks['ds-bot/local-approval-wait']?.length ?? 0

  let reached
  let release
  const hold = async exec => {
    reached.resolve()
    await new Promise((resolve, reject) => {
      release = resolve
      exec.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  }
  const localWait = (exec, action) => ctx.emit('ds-bot/local-approval-wait', { id: 'w-switch', action, callId: exec.callId, signal: exec.signal })
  const approvalMs = 1_800
  const gated = (name, execute) => ctx.tools.register(defineTool({
    name: `mcp__test__${name}`,
    description: name,
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    execute: async (_args, exec) => { await execute(exec); return name },
  }))
  // The user is asked first, and the mode changes while the question is open.
  gated('asked_before', async exec => {
    localWait(exec, 'pause')
    try { await hold(exec) } finally { localWait(exec, 'resume') }
  })
  // The mode changes first, and each kind of approval then takes longer than the time limit.
  gated('hold', hold)
  gated('asked_locally', async exec => {
    localWait(exec, 'pause')
    try { await new Promise(resolve => setTimeout(resolve, approvalMs)) } finally { localWait(exec, 'resume') }
    exec.signal?.throwIfAborted()
  })
  gated('asked_through_dsh', async exec => {
    await ctx.waterfall('approval/request', { agent: exec.agent, callId: exec.callId, signal: exec.signal }, () => new Promise(resolve => setTimeout(resolve, approvalMs)))
    exec.signal?.throwIfAborted()
  })

  const runAcrossSwitch = async (id, body, from, to) => {
    bot.codeMode = from
    rt.scopeCodeMode(agent)
    const before = codeModeRegistries.get(ctx.tools.get('run_code', agent))
    reached = Promise.withResolvers()
    const running = before.execute({
      calls: [call('run_code', { code: `// @options: {"timeout_ms": 1500}\n${body}` }, id)],
      agent,
      log: { turn: 1, step: 1 },
      signal: new AbortController().signal,
    })
    await reached.promise
    bot.codeMode = to
    rt.scopeCodeMode(agent)
    assert.notEqual(codeModeRegistries.get(ctx.tools.get('run_code', agent)), before, 'the new mode takes over at once')
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(listeners(), 2, 'the running script keeps its listeners')
    release()
    const stuck = Symbol('stuck')
    const result = await Promise.race([running, new Promise(resolve => { setTimeout(resolve, 15_000, stuck).unref() })])
    assert.notEqual(result, stuck, 'the time limit must run again after the answer')
    // The replaced scope goes with its last script.
    for (let i = 0; i < 50 && listeners() > 1; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(listeners(), 1)
    return result
  }

  const resumed = await runAcrossSwitch('switch-1', 'await tools.mcp.test.asked_before({}); while (true) await new Promise(r => setTimeout(r, 20))', 'layered', 'hybrid')
  assert.equal(resumed.results[0].result.isError, true, textOf(resumed))
  assert.match(textOf(resumed), /1500 ?ms|timed out|time limit/i)

  // The mode changes while the script is still being checked, before it runs.
  const pool = codeModeRegistries.get(ctx.tools.get('run_code', agent)).workerPool
  const check = pool.runDryRun
  const heldCheck = async function (...args) {
    reached.resolve()
    await new Promise(resolve => { release = resolve })
    return check.apply(this, args)
  }
  pool.runDryRun = heldCheck
  const checked = await runAcrossSwitch('switch-3', 'await tools.mcp.test.asked_locally({}); await tools.mcp.test.asked_through_dsh({}); text("checked")', 'hybrid', 'layered')
  pool.runDryRun = check
  assert.equal(checked.results[0].result.isError, false, textOf(checked))
  assert.match(textOf(checked), /checked/)

  const later = await runAcrossSwitch('switch-2', 'await tools.mcp.test.hold({}); await tools.mcp.test.asked_locally({}); await tools.mcp.test.asked_through_dsh({}); text("finished")', 'hybrid', 'layered')
  assert.equal(later.results[0].result.isError, false, textOf(later))
  assert.match(textOf(later), /finished/)

  const start = (...calls) => codeModeRegistries.get(ctx.tools.get('run_code', agent)).execute({
    calls,
    agent,
    log: { turn: 1, step: 1 },
    signal: new AbortController().signal,
  })
  const switchTo = mode => {
    bot.codeMode = mode
    rt.scopeCodeMode(agent)
  }
  const scopesLeft = async count => {
    for (let i = 0; i < 50 && listeners() > count; i++) await new Promise(resolve => setTimeout(resolve, 10))
    return listeners()
  }

  // A tool that is called directly needs none of this, however long it takes, also after a script.
  for (const beside of [[], [call('run_code', { code: 'text("done")' }, 'switch-6')]]) {
    switchTo('script')
    reached = Promise.withResolvers()
    const direct = start(...beside, call('mcp__test__hold', {}, 'switch-5'))
    await reached.promise
    switchTo('layered')
    assert.equal(await scopesLeft(1), 1, 'the replaced scope does not wait for it')
    release()
    assert.deepEqual((await direct).results.map(({ result }) => result.isError), [...beside.map(() => false), false])
  }

  // Waiting for a script of an earlier scope: new messages reach the wait through its own.
  switchTo('hybrid')
  reached = Promise.withResolvers()
  await start(call('run_code', { code: '// @script: {"startInBackground": true}\nawait tools.mcp.test.hold({})' }, 'switch-7'))
  await reached.promise
  switchTo('layered')
  const waiting = start(call('wait_for_script', { toolCallId: 'switch-7' }, 'switch-8'))
  await new Promise(resolve => setTimeout(resolve, 50))
  switchTo('hybrid')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(listeners(), 3, 'the script, the wait and the new mode')
  release()
  assert.match(textOf(await waiting), /\[Script completed/)
  assert.equal(await scopesLeft(1), 1)

  // Switched off while the script is being checked: it does not start.
  for (const first of ['// @script: {"startInBackground": true}\n', '']) {
    switchTo('layered')
    const own = codeModeRegistries.get(ctx.tools.get('run_code', agent)).workerPool
    own.runDryRun = heldCheck
    reached = Promise.withResolvers()
    const stopped = start(call('run_code', { code: `${first}if (false) await tools.mcp.test.hold({}); while (true) await new Promise(r => setTimeout(r, 20))` }, `switch-4${first && '-background'}`))
    await reached.promise
    switchTo('off')
    release()
    assert.match(textOf(await stopped), /disposed before the script started/)
    assert.equal(own._active.size, 0, 'nothing is left running that nobody can stop')
  }
})

test('every wait for a script ends at once as cancelled when its manager goes', async () => {
  const slowToEnd = ({ runSignal }) => new Promise(resolve => {
    runSignal.addEventListener('abort', () => setTimeout(() => resolve({ status: 'cancelled' }), 20))
  })
  const manager = new ScriptRunManager({ foregroundWaitMs: 60_000 })
  const at = { sessionId: 'chief', toolCallId: 'background' }
  await manager.startRun({ ...at, startInBackground: true, executeFn: slowToEnd })
  const steer = new AbortController()
  const waits = [
    // Also when the user writes at that moment.
    manager.waitForScript({ ...at, yieldSignal: steer.signal }),
    manager.startRun({ sessionId: 'chief', toolCallId: 'steered', yieldSignal: steer.signal, executeFn: slowToEnd }),
    // Even one that is asking the user something: its wait has no time limit then.
    manager.startRun({
      sessionId: 'chief',
      toolCallId: 'asking',
      executeFn: options => { options.pauseTimer(); return slowToEnd(options) },
    }),
  ]
  await new Promise(resolve => setTimeout(resolve, 10))
  steer.abort()
  manager.disposeAll()
  const ended = await Promise.race([Promise.all(waits), new Promise(resolve => { setTimeout(resolve, 2_000, []).unref() })])
  assert.deepEqual(ended.map(({ status }) => status), ['cancelled', 'cancelled', 'cancelled'])
})
