import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createScope } from '@deepseek-ai/dsh-scope'
import { TEAM_TOOLS, VAULT_SHELL_TOOL } from '../src/host/constants.js'
import { install as installWorkers } from '../src/host/worker-sessions.js'
import * as codeModePlugin from '../src/host/code-mode.js'
import { installBotCodeMode } from '../src/host/bot-code-mode.js'
import {
  CONTROL_PLANE_TOOLS,
  HOT_DATA_PLANE_TOOLS,
  classifyToolTier,
} from '../src/host/code-mode/catalog-lock.js'
import {
  TOP_LEVEL_ONLY_TOOLS,
  buildBindings,
  renderScriptSdk,
} from '../src/host/code-mode/sdk-gen.js'
import { buildToolCatalog, classifyToolNamespace, searchToolCatalog } from '../src/host/code-mode/discovery.js'
import { compactStructuredValue } from '../src/host/code-mode/structured-truncate.js'
import { ScriptSessionStore } from '../src/host/code-mode/session-store.js'
import { ScriptOutputLedger } from '../src/host/code-mode/output.js'

const DS_BOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else if (/\.(m?js|cjs)$/.test(entry.name) && !entry.name.includes('.test.')) out.push(full)
  }
  return out
}

function collectDefinedRealToolNames() {
  const names = new Set()
  // Scan DS-Bot host sources and pinned DSH packages for real defineTool registrations.
  const scanDirs = [
    join(DS_BOT_DIR, 'src', 'host'),
    join(DS_BOT_DIR, 'dev', 'harness', 'node_modules', '@deepseek-ai'),
  ]
  for (const dir of scanDirs) {
    for (const file of walkFiles(dir)) {
      // A tool that only a comment still names is not registered.
      const src = readFileSync(file, 'utf8').replace(/^\s*(?:\/\/|\/\*|\*).*$/gm, '')
      for (const m of src.matchAll(/defineTool\s*\(\s*\{[\s\S]{0,200}?name\s*:\s*['"]([a-z0-9_-]+)['"]/g)) {
        names.add(m[1])
      }
      // Also resolve constant-backed tool names like `const TODO_WRITE_TOOL_NAME = "todo_write"` + `defineTool({ name: TODO_WRITE_TOOL_NAME })`.
      const constNames = new Map()
      for (const m of src.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*['"]([a-z0-9_-]+)['"]/g)) {
        constNames.set(m[1], m[2])
      }
      if (constNames.size > 0) {
        for (const m of src.matchAll(/defineTool\s*\(\s*\{[\s\S]{0,200}?name\s*:\s*([A-Z][A-Z0-9_]*)\b/g)) {
          const resolved = constNames.get(m[1])
          if (resolved) names.add(resolved)
        }
      }
      // Browser ref/task/script tool descriptors are exported as plain objects in src/host/browser/ and wrapped by mount.js.
      if (file.includes(`${join('src', 'host', 'browser')}`)) {
        for (const m of src.matchAll(/\bname\s*:\s*['"](browser_[a-z0-9_]+)['"]/g)) {
          names.add(m[1])
        }
      }
      // Explicitly capture constant-backed tool registrations like computer_handoff & use_pack/drop_pack.
      for (const m of src.matchAll(/const\s+HANDOFF_TOOL\s*=\s*['"]([a-z0-9_-]+)['"]/g)) {
        names.add(m[1])
      }
      if (/for\s*\(\s*const\s+name\s+of\s*\[\s*'use_pack'\s*,\s*'drop_pack'\s*\]\s*\)/.test(src)) {
        names.add('use_pack')
        names.add('drop_pack')
      }
      if (src.includes("name: 'cua'") || src.includes('name: "cua"')) names.add('cua')
      if (/for\s*\(\s*const\s*\[name[^\]]*\]\s*of\s*\[\s*\[\s*'attach_capability'[^\]]*\]\s*,\s*\[\s*'detach_capability'/.test(src)) {
        names.add('attach_capability')
        names.add('detach_capability')
      }
      if (/defineTool\s*\(\s*\{\s*name\s*:\s*VAULT_SHELL_TOOL\b/.test(src)) names.add(VAULT_SHELL_TOOL)
    }
  }
  return names
}

test('contract: every CONTROL_PLANE_TOOLS, HOT_DATA_PLANE_TOOLS, and TOP_LEVEL_ONLY_TOOLS entry exists in DS-Bot or DSH (zero ghost tools)', t => {
  const realTools = collectDefinedRealToolNames()
  // The Worker registrar supplies names to defineTool dynamically. Exercise
  // the real registration rather than assuming the constant list is correct.
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const teamTools = []
  installWorkers({ ctx, teamTools, workerOwners: new Map(), onAdopted() {} })
  for (const tool of teamTools) {
    assert.equal(classifyToolTier(tool.name), 'control', tool.name)
    realTools.add(tool.name)
  }
  // Sanity check that real scan actually discovered DS-Bot & DSH tools.
  assert.ok(realTools.has('delegate_work'), 'real scan must discover delegate_work')
  assert.ok(realTools.has('read'), 'real scan must discover DSH read')
  assert.ok(realTools.has('job_output'), 'real scan must discover DSH job_output')
  assert.deepEqual(TEAM_TOOLS.filter(name => !realTools.has(name)), [], 'every team tool is registered somewhere in the source')

  const ghostControl = [...CONTROL_PLANE_TOOLS].filter(name => !realTools.has(name))
  const ghostHot = [...HOT_DATA_PLANE_TOOLS].filter(name => !realTools.has(name))
  const ghostTopLevel = [...TOP_LEVEL_ONLY_TOOLS].filter(name => !realTools.has(name))

  assert.deepEqual(ghostControl, [], `CONTROL_PLANE_TOOLS contains nonexistent ghost tools: ${ghostControl.join(', ')}`)
  assert.deepEqual(ghostHot, [], `HOT_DATA_PLANE_TOOLS contains nonexistent ghost tools: ${ghostHot.join(', ')}`)
  assert.deepEqual(ghostTopLevel, [], `TOP_LEVEL_ONLY_TOOLS contains nonexistent ghost tools: ${ghostTopLevel.join(', ')}`)

  // A team tool leaves the prompt only by decision: these follow an explicit request from the user.
  const allowedLongTailTeamTools = new Set([
    'read_browser', 'read_document',
    'update_bot', 'list_bot_models', 'create_group', 'update_group', 'delete_group', 'delete_section',
    'list_capabilities', 'save_capability', 'delete_capability', 'attach_capability', 'detach_capability',
    'list_connectors', 'retry_connector', 'list_secrets',
    'group_schedule_create', 'schedule_script', 'prepare_ds_bot_issue',
    'unwatch', 'list_watches', 'read_event',
    // Never shown with Code Mode on: `tool_search` and `tools.mcp.*` take their place.
    'mcp_search', 'mcp_call',
  ])
  const unclassifiedTeamTools = TEAM_TOOLS.filter(
    name => !allowedLongTailTeamTools.has(name) && classifyToolTier(name) === 'long-tail',
  )
  assert.deepEqual(
    unclassifiedTeamTools,
    [],
    `Real DS-Bot TEAM_TOOLS fell into long-tail/other unexpectedly: ${unclassifiedTeamTools.join(', ')}`,
  )
  // The prompt lists long-tail tools by namespace, and `other` is for tools that a plugin added.
  const indexed = TEAM_TOOLS.filter(name => classifyToolTier(name) === 'long-tail' && !['mcp_search', 'mcp_call'].includes(name))
  assert.deepEqual(indexed.filter(name => classifyToolNamespace(name) === 'other'), [])
})

test('contract: layered prompt never recommends nonexistent tools and exposes real dispatch tools at top level', () => {
  const realChiefTools = [
    { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    { name: 'delegate_work', description: 'Delegate work to a Bot', parameters: { type: 'object', properties: { bot: { type: 'string' }, task: { type: 'string' } }, required: ['bot', 'task'] } },
    { name: 'ask_back', description: 'Ask clarifying question', parameters: { type: 'object', properties: { workId: { type: 'string' }, question: { type: 'string' } }, required: ['workId', 'question'] } },
    { name: 'todo_write', description: 'Update checklist', parameters: { type: 'object', properties: { todos: { type: 'array' } }, required: ['todos'] } },
    { name: 'schedule_create', description: 'Create schedule', parameters: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] } },
    { name: 'ask_user', description: 'Ask user', parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] } },
    { name: 'job_output', description: 'Read job output', parameters: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] } },
  ]
  const sdk = renderScriptSdk(realChiefTools, { mode: 'layered', includeGuidance: true })
  assert.doesNotMatch(sdk, /\bmessage_bot\b/, 'prompt must never reference nonexistent message_bot')
  assert.doesNotMatch(sdk, /\btask_start\b/, 'prompt must never reference nonexistent task_start')
  assert.match(sdk, /\bdelegate_work\b/, 'prompt mentions real delegate_work when present')
  assert.match(sdk, /\bjob_output\(/, 'real DSH job_output is in hot static SDK')

  for (const name of ['delegate_work', 'ask_back', 'todo_write', 'schedule_create', 'ask_user']) {
    assert.equal(classifyToolTier(name), 'control', `${name} must be top-level control plane`)
  }
})

test('structured-truncate utilizes >80% of 64 KiB budget on 2000-item array and 200 KiB log object, and preserves __proto__ keys', () => {
  const budget = 64 * 1024

  // 1. 2000-item search array (~205 KiB) must keep hundreds of valid items, NOT 10 items / 865 B!
  const search2000 = Array.from({ length: 2000 }, (_, i) => ({
    file: `src/module-${String(i).padStart(4, '0')}.js`,
    line: i + 1,
    match: `export function handler_${i}(ctx) { return ctx.ok }`,
  }))
  const resArr = compactStructuredValue(search2000, budget)
  assert.ok(resArr.finalBytes <= budget, `exceeded 64 KiB budget: ${resArr.finalBytes}`)
  assert.ok(resArr.finalBytes >= Math.floor(budget * 0.85), `under-utilized budget: only ${resArr.finalBytes} bytes`)
  const parsedArr = JSON.parse(resArr.text)
  assert.ok(Array.isArray(parsedArr))
  assert.ok(parsedArr.length > 400, `expected >400 kept items, got ${parsedArr.length}`)
  assert.equal(parsedArr[0].file, 'src/module-0000.js')
  assert.equal(parsedArr[parsedArr.length - 1].file, 'src/module-1999.js')

  // 2. Object with 200 KiB log string must retain >55 KiB of head+tail log, NOT 158 bytes!
  const logObj = {
    status: 'failed',
    log: `START_MARKER\n${'info line ok\n'.repeat(16000)}END_MARKER`,
  }
  const resObj = compactStructuredValue(logObj, budget)
  assert.ok(resObj.finalBytes <= budget)
  assert.ok(resObj.finalBytes >= 55 * 1024, `log object collapsed to ${resObj.finalBytes} bytes`)
  const parsedObj = JSON.parse(resObj.text)
  assert.equal(parsedObj.status, 'failed')
  assert.ok(parsedObj.log.startsWith('START_MARKER'))
  assert.ok(parsedObj.log.endsWith('END_MARKER'))

  // 3. Legitimate "__proto__" key survives compaction without prototype pollution or silent drop.
  const withProto = JSON.parse(`{"__proto__":"kept-proto","big":"${'z'.repeat(4000)}"}`)
  const resProto = compactStructuredValue(withProto, 512)
  assert.ok(resProto.text.includes('"__proto__":"kept-proto"'), `lost __proto__ key: ${resProto.text}`)
})

test('ScriptSessionStore persists across restart, Bot chat part rollover, and mode off->on toggle, and bumps revisions on restore()', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-store-persist-'))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })

  // 1. Direct file persistence + restore() revision bump check
  const storePath = join(dir, 'direct.json')
  const s1 = new ScriptSessionStore({ filePath: storePath })
  const tx1 = s1.beginTransaction()
  tx1.set('plan', { step: 1 }, 'active plan')
  tx1.commit()

  // Simulate host restart: fresh instance pointing at same filePath
  const s2 = new ScriptSessionStore({ filePath: storePath })
  assert.deepEqual(s2.get('plan'), { step: 1 })

  // Optimistic CAS must fail if restore() overwrote the key concurrently
  const revBefore = s2.revisionOf('plan')
  const staleTx = s2.beginTransaction({ expectedRevisions: new Map([['plan', revBefore]]) })
  staleTx.set('plan', { step: 2 })
  s2.restore({ entries: [{ key: 'plan', json: '{"step":99}', desc: 'restored', updatedAt: Date.now() }] })
  assert.throws(() => staleTx.commit(), /Store conflict/)

  // 2. Durable Bot-level store across part rollover (new sessionId) and mode off->on via installBotCodeMode
  const ctx = new Context()
  ctx.provide('tools', {
    setExecutor(exec) {
      return () => { exec?.dispose?.() }
    },
    selectExecutor() { return null },
  })
  const agentsMap = new Map()
  ctx.provide('agents', {
    list: () => [...agentsMap.values()],
    get: id => agentsMap.get(id),
  })
  t.after(() => ctx.dispose?.())

  let savedListeners = []
  let modeSetting = 'layered'
  const rt = {
    ctx,
    home: dir,
    chatOwners: new Map([['sess-part-1', 'bot-chief']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    botOf: () => ({ id: 'bot-chief', codeMode: modeSetting }),
    selfOf: id => rt.chatOwners.get(id),
    isBotSession: id => rt.chatOwners.has(id),
    redactSecrets: s => s,
    onSaved: fn => { savedListeners.push(fn); return () => { savedListeners = savedListeners.filter(f => f !== fn) } },
    warn: () => {},
  }
  const capturedStores = new Map()
  const mockPlugin = {
    apply(_scopeCtx, _cfg, options) {
      const exec = {
        store: options.sessionStore,
        disposeSync() {},
        dispose() {},
      }
      capturedStores.set(capturedStores.size, exec.store)
      return exec
    },
  }

  installBotCodeMode(rt, { ctx, plugin: mockPlugin, config: { mode: 'layered' }, defaultEnabled: true })

  const makeAgent = (sid) => {
    const scope = createScope(ctx, { id: sid })
    const agent = { session: { id: sid }, ctx: scope.ctx }
    agentsMap.set(sid, agent)
    return agent
  }

  // Part 1: write to store
  const a1 = makeAgent('sess-part-1')
  rt.scopeCodeMode(a1)
  const storePart1 = capturedStores.get(0)
  const tx = storePart1.beginTransaction()
  tx.set('memo', 'survives-rollover-and-toggle', 'important context')
  tx.commit()

  // Toggle mode OFF then back ON -> store must NOT be silently wiped!
  modeSetting = 'off'
  rt.scopeCodeMode(a1)
  modeSetting = 'layered'
  rt.scopeCodeMode(a1)
  const storeAfterToggle = capturedStores.get(1)
  assert.equal(storeAfterToggle.get('memo'), 'survives-rollover-and-toggle', 'store must survive mode off->on toggle')

  // Roll over to Part 2 (brand new sessionId owned by same bot-chief) -> inherits durable store!
  rt.chatOwners.delete('sess-part-1')
  rt.chatOwners.set('sess-part-2', 'bot-chief')
  const a2 = makeAgent('sess-part-2')
  rt.scopeCodeMode(a2)
  const storePart2 = capturedStores.get(2)
  assert.equal(storePart2.get('memo'), 'survives-rollover-and-toggle', 'store must survive chat part rollover')
})

test('P2 regressions: custom mcp tool collision, Chinese multi-word search, DAG applyEchoCheckDeep, active log cap, and standalone per-session store', async (t) => {
  // 1. Custom plugin tool literally named "mcp" alongside mcp__github__list_issues must not crash renderScriptSdk
  const collidingTools = [
    { name: 'mcp', description: 'Custom mcp tool', parameters: { type: 'object', properties: {} } },
    { name: 'mcp__github__list_issues', description: 'List GitHub issues', parameters: { type: 'object', properties: { repo: { type: 'string' } }, required: ['repo'] } },
  ]
  const bindings = buildBindings(collidingTools, 'code-only')
  assert.ok(bindings.some(b => b.toolName === 'mcp' && b.dotPath !== 'mcp'), 'custom mcp tool disambiguated from mcp namespace')
  const sdk = renderScriptSdk(collidingTools, { mode: 'code-only' })
  assert.match(sdk, /list_issues\(/)

  // 2. Chinese multi-word search ("客户 订单") matches "查询客户和订单信息"
  const cjkCatalog = buildToolCatalog([
    { name: 'mcp__crm__query_orders', description: '查询客户和订单信息与状态', parameters: { type: 'object', properties: {} } },
    { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } },
  ], { mode: 'code-only' })
  const cjkSearch = searchToolCatalog(cjkCatalog, '客户 订单')
  assert.equal(cjkSearch.matches.length, 1, 'space-separated Chinese tokens must match')
  assert.equal(cjkSearch.matches[0].name, 'mcp__crm__query_orders')

  // 3. applyEchoCheckDeep preserves shared non-circular DAG references and counts unfilteredEchoBytes once
  const logDir = mkdtempSync(join(tmpdir(), 'dsb-ledger-p2-'))
  t.after(() => { try { rmSync(logDir, { recursive: true, force: true }) } catch {} })

  const ledger = new ScriptOutputLedger({ logDir, sessionId: 's', callId: 'c1', sharedTextBudget: 256, toolEchoBudget: 4096 })
  const echoed = 'E'.repeat(1200)
  ledger.indexString(echoed, 'r1')
  const shared = { env: 'prod', snippet: echoed }
  const admitted = ledger.admitText({ value: [shared, shared, { pad: 'p'.repeat(400) }] })
  assert.ok(!admitted.entry.text.includes('[Circular]'), `shared DAG object falsely marked Circular: ${admitted.entry.text}`)
  // Echoed string appeared twice in the array, NOT four times (must not double-count on compaction).
  assert.equal(ledger.unfilteredEchoBytes, 2400)
  ledger.close()

  // 4. Active script log respects maxSessionLogBytes ceiling
  const cappedLedger = new ScriptOutputLedger({
    logDir,
    sessionId: 's-cap',
    callId: 'c-big',
    maxSessionLogBytes: 1024,
  })
  for (let i = 0; i < 20; i += 1) {
    cappedLedger.writeLogSection(`chunk-${i}`, 'A'.repeat(200))
  }
  cappedLedger.close()
  assert.ok(statSync(cappedLedger.logPath).size <= 1024, `active log exceeded maxSessionLogBytes: ${statSync(cappedLedger.logPath).size}`)

  // 5. Standalone CodeModeRegistry isolates sessionStore across distinct sessionIds & preserves valid JSON for maxResultChars=512
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  t.after(() => root.fiber?.dispose?.())

  const { createScope } = await import('@deepseek-ai/dsh-scope')
  const exec = new codeModePlugin.CodeModeRegistry(root, { mode: 'layered', maxResultChars: 512, dryRunPreflight: false })
  exec.install()
  const scopes = new Map()
  t.after(() => {
    exec.dispose()
    for (const s of scopes.values()) s.dispose()
  })

  const runForSession = async (sessionId, code) => {
    let agent = scopes.get(sessionId)?.agent
    if (!agent) {
      agent = { id: sessionId, session: { id: sessionId } }
      let scope
      await root.plugin({ inject: ['tools'], apply(inner) { scope = createScope(inner, agent); scope.ctx.tools.setRoot(exec) } })
      agent.ctx = scope.ctx
      scopes.set(sessionId, { agent, dispose: () => scope.dispose() })
    }
    const res = await root.tools.execute({
      agent,
      signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: `call-${sessionId}-${Math.random()}`, name: 'run_code', arguments: JSON.stringify({ code }) }],
    })
    return res.results[0].result
  }

  const rA = await runForSession('session-A', 'store("secret", "from-A"); return load("secret");')
  assert.equal(rA.isError, false, rA.content?.map(b => b.text).join('\n'))
  const rB = await runForSession('session-B', 'return { leak: load("secret") ?? null };')
  assert.equal(rB.isError, false, rB.content?.map(b => b.text).join('\n'))
  assert.match(rB.content.map(b => b.text).join('\n'), /"leak":null/, 'session-B must not read session-A store')

  // maxResultChars=512 must leave headroom so closingLine does not slice valid compacted JSON
  const rBig = await runForSession('session-A', 'return Array.from({ length: 40 }, (_, i) => ({ i, v: "x".repeat(40) }));')
  assert.equal(rBig.isError, false, rBig.content?.map(b => b.text).join('\n'))
  const firstJsonLine = rBig.content[0].text.split('\n')[0]
  assert.doesNotThrow(() => JSON.parse(firstJsonLine), `compacted JSON was sliced under maxResultChars=512: ${rBig.content[0].text}`)
})

test('P1/P2 review regressions: O(head+tail) multi-MB compaction speed, sync disposeSync on off->active, and ephemeral task-* stores', async (t) => {
  // 1. Multi-MB string Stage 1 binary search stays fast (<500ms) and surrogate-pair safe without Array.from(str) freeze.
  const multiMb = {
    status: 'ok',
    log: `START🚀${'abcdefghij'.repeat(500_000)}END✅`,
  }
  const t0 = performance.now()
  const compacted = compactStructuredValue(multiMb, 64 * 1024)
  const elapsedMs = performance.now() - t0
  assert.ok(elapsedMs < 1000, `multi-MB Stage 1 compaction took too long: ${elapsedMs.toFixed(1)}ms`)
  assert.ok(compacted.finalBytes <= 64 * 1024 && compacted.finalBytes >= 55 * 1024)
  assert.ok(!compacted.text.includes('\uFFFD'), 'must not split surrogate pairs')
  const parsed = JSON.parse(compacted.text)
  assert.ok(parsed.log.startsWith('START🚀'))
  assert.ok(parsed.log.endsWith('END✅'))

  // 2. releaseEntry detaches executor synchronously on off->active, and task-* stores never reach the disk.
  const dir = mkdtempSync(join(tmpdir(), 'dsb-store-evict-'))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })

  const ctx = new Context()
  ctx.provide('tools', { setExecutor: () => () => {}, selectExecutor: () => null })
  const agentsMap = new Map()
  ctx.provide('agents', { list: () => [...agentsMap.values()], get: id => agentsMap.get(id) })
  t.after(() => ctx.dispose?.())

  let releaseCb = null
  let modeSetting = 'layered'
  const disposeEvents = []
  const rt = {
    ctx,
    home: dir,
    chatOwners: new Map([['sess-bot', 'bot-1']]),
    groupOwners: new Map(),
    taskOwners: new Map([['sess-task', { botId: 'bot-1', taskId: 'task-ephemeral-1' }]]),
    pastOwners: new Map(),
    botOf: id => (id === 'bot-1' ? { id: 'bot-1', codeMode: modeSetting } : undefined),
    selfOf: id => rt.taskOwners.get(id)?.botId ?? rt.chatOwners.get(id),
    isBotSession: id => rt.chatOwners.has(id) || rt.taskOwners.has(id),
    redactSecrets: s => s,
    onSaved: () => () => {},
    onSessionReleased: fn => { releaseCb = fn; return () => {} },
    warn: () => {},
  }

  let mountIdx = 0
  const storesBySid = new Map()
  installBotCodeMode(rt, {
    ctx,
    plugin: {
      apply(_scopeCtx, _cfg, options) {
        const idx = ++mountIdx
        storesBySid.set(idx, options.sessionStore)
        return {
          disposeSync() { disposeEvents.push(`sync:${idx}`) },
          dispose() {},
        }
      },
    },
    config: { mode: 'layered' },
    defaultEnabled: true,
  })

  const makeAgent = sid => {
    const scope = createScope(ctx, { id: sid })
    const agent = { session: { id: sid }, ctx: scope.ctx }
    agentsMap.set(sid, agent)
    return agent
  }

  // Rapid active -> off -> active must synchronously call disposeSync BEFORE async scope.dispose finishes.
  const botAgent = makeAgent('sess-bot')
  rt.scopeCodeMode(botAgent)
  modeSetting = 'off'
  const pendingOff = rt.scopeCodeMode(botAgent)
  assert.deepEqual(disposeEvents, ['sync:1'], 'releaseEntry must synchronously detach executor before async scope disposal')
  await pendingOff

  // A task's store is gone once the task is released, so it stays in memory.
  const taskAgent = makeAgent('sess-task')
  modeSetting = 'layered'
  rt.scopeCodeMode(taskAgent)
  const taskStore = storesBySid.get(2)
  const tx = taskStore.beginTransaction()
  tx.set('tmp', { x: 1 })
  tx.commit()
  assert.equal(taskStore.filePath, null)
  // The task has left the team before its Session is released.
  const owner = rt.taskOwners.get('sess-task')
  rt.taskOwners.delete('sess-task')
  await releaseCb('sess-task', { agent: taskAgent })
  assert.equal(existsSync(join(dir, 'script-stores')), false, 'a task store must not write a file')
  rt.taskOwners.set('sess-task', owner)
  rt.scopeCodeMode(makeAgent('sess-task'))
  assert.deepEqual(storesBySid.get(3).keys(), [], 'nothing keeps the store of a task that is gone')
})

test('a larger maxResultChars never leaves less room for the text', async (t) => {
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  t.after(() => root.fiber?.dispose?.())
  let previous = 0
  for (const maxResultChars of [256, 383, 384, 512, 1023, 1024, 1025, 4096, 65536]) {
    const exec = new codeModePlugin.CodeModeRegistry(root, { mode: 'layered', maxResultChars, dryRunPreflight: false })
    const { sharedTextBudget } = exec.config
    await exec.dispose()
    assert.ok(sharedTextBudget >= previous && sharedTextBudget < maxResultChars, `${maxResultChars}: ${sharedTextBudget} after ${previous}`)
    previous = sharedTextBudget
  }
})

test('only a summary of the history releases the locked prompt, not a pruned tool result', (t) => {
  const ctx = new Context()
  ctx.provide('tools', { setExecutor: () => () => {}, selectExecutor: () => null })
  ctx.provide('agents', { list: () => [], get: () => undefined })
  t.after(() => ctx.dispose?.())
  const released = []
  const rt = {
    ctx,
    botOf: () => ({ id: 'bot-1' }),
    selfOf: () => 'bot-1',
    isBotSession: () => true,
    redactSecrets: text => text,
    onSaved: () => () => {},
    warn: () => {},
  }
  installBotCodeMode(rt, {
    ctx,
    plugin: { apply: () => ({ disposeSync() {}, dispose() {}, invalidatePrefixLock: (...args) => released.push(args) }) },
    config: { mode: 'layered' },
  })
  rt.scopeCodeMode({ session: { id: 'sess-bot' }, ctx: createScope(ctx, { id: 'sess-bot' }).ctx })
  released.length = 0

  for (const type of ['compaction/start', 'compaction/prune', 'compaction/end', 'tool/result']) ctx.emit('session/event', { id: 'sess-bot' }, { type })
  assert.deepEqual(released, [])
  ctx.emit('session/event', { id: 'sess-bot' }, { type: 'compaction/summary' })
  assert.deepEqual(released, [['sess-bot', 'compaction/summary']])
})
