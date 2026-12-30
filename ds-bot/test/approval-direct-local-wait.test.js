import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { createRuntime } from '../index.js'
import { CodeModeRegistry } from '../src/host/code-mode.js'
import { ScriptRunManager } from '../src/host/code-mode/manager.js'

const CM_TIMING_SCALE = process.platform === 'win32' ? 15 : process.env.CI ? 8 : 4
const cmTiming = {
  foregroundWaitMs: 80 * CM_TIMING_SCALE,
  slowToolMs: 180 * CM_TIMING_SCALE,
  approvalHoldMs: 200 * CM_TIMING_SCALE,
  settleMs: 140 * CM_TIMING_SCALE,
}

async function setupDirectLocalCodeModeHarness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-full-cm-r1-'))
  const logDir = join(dir, 'logs')
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b-full'],
    revision: 1,
    bots: {
      'b-full': { id: 'b-full', sessionId: 'b-full', name: 'FullBot', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, dir)
  ctx.provide('shell', { sandboxMode: 'workspace-write', resolve: spec => spec })
  await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  await ctx.plugin(PermissionPresetService, {
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
    defaultPreset: 'workspace-write',
  })
  const autoDispose = ctx.permissionPresets.registerAuto(() => {})
  if (!ctx.get('connection')) ctx.provide('connection', { fetch: { register: () => () => {} } })
  if (!ctx.get('workspaceRegistry')) ctx.provide('workspaceRegistry', { get: () => undefined, list: () => [] })
  if (!ctx.get('sessionController')) ctx.provide('sessionController', { resolveAgent: async () => ({ agent: undefined }) })

  const session = await createLiveSession(ctx, { id: SessionId('b-full') })
  ctx.permissionPresets.set(session, 'danger-full-access')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })

  const subMidSession = await createLiveSession(ctx, {
    id: SessionId('sub-mid'),
    meta: { origin: 'subagent', parentSession: SessionId('b-full') },
  })
  ctx.permissionPresets.set(subMidSession, 'danger-full-access')
  subMidSession.append('turn/start', { turn: 1 })
  subMidSession.append('step/start', { turn: 1, step: 1 })

  const subLeafSession = await createLiveSession(ctx, {
    id: SessionId('sub-leaf'),
    meta: { origin: 'subagent', parentSession: SessionId('sub-mid') },
  })
  ctx.permissionPresets.set(subLeafSession, 'danger-full-access')
  subLeafSession.append('turn/start', { turn: 1 })
  subLeafSession.append('step/start', { turn: 1, step: 1 })

  const agent = { id: 'b-full', session }
  const subMidAgent = { id: 'sub-mid', session: subMidSession }
  const subLeafAgent = { id: 'sub-leaf', session: subLeafSession }
  const agentMap = new Map([
    ['b-full', agent],
    ['sub-mid', subMidAgent],
    ['sub-leaf', subLeafAgent],
  ])
  const origAgentsGet = ctx.agents.get.bind(ctx.agents)
  ctx.agents.get = id => agentMap.get(id) ?? origAgentsGet(id)

  const rt = createRuntime(ctx, { home: dir })
  const origResolveAgent = rt.resolveAgent
  rt.resolveAgent = async (id) => (
    id === 'b-full' ? agent : id === 'sub-mid' ? subMidAgent : id === 'sub-leaf' ? subLeafAgent : origResolveAgent?.(id)
  )
  await rt.load()
  assert.equal(rt.isFullAccessSession(agent), true)
  assert.equal(rt.isFullAccessSession(subLeafAgent), true)

  const waitEvents = []
  const offWait = ctx.on('ds-bot/local-approval-wait', (event) => {
    waitEvents.push({ action: event?.action, id: event?.id })
  })

  const manager = new ScriptRunManager({ foregroundWaitMs: cmTiming.foregroundWaitMs })
  const toolRunners = new Map()
  const workerPool = {
    run({ code, onToolCall, signal }) {
      const result = (async () => {
        const runner = toolRunners.get(code)
        if (!runner) throw new Error(`missing test runner for ${code}`)
        return runner({ onToolCall, signal })
      })()
      return { started: Promise.resolve(), result }
    },
    dispose() {},
  }

  let agentScope
  let executor
  let disposeRoot
  const cmFiber = ctx.plugin({
    name: 'test-cm-direct-local-r1',
    inject: ['tools', 'systemPrompt'],
    apply(child) {
      agentScope = createScope(child, agent)
      agent.ctx = agentScope.ctx
      executor = new CodeModeRegistry(agentScope.ctx, { mode: 'code-only', dryRunPreflight: false }, {
        logDir,
        workerPool,
        manager,
      })
      disposeRoot = agentScope.ctx.tools.setRoot(executor)
      executor.install()
    },
  })
  await cmFiber

  const disposers = []
  const registerTool = (def) => {
    disposers.push(ctx.tools.register(defineTool(def)))
  }

  t.after(async () => {
    offWait()
    executor?.dispose()
    disposeRoot?.()
    manager.disposeAll()
    for (const dispose of disposers.reverse()) dispose()
    await agentScope?.dispose()
    await cmFiber.dispose()
    await autoDispose()
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const runCode = (code, id, runner) => {
    toolRunners.set(code, runner)
    return ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: 'run_code', arguments: JSON.stringify({ code }) }],
      agent,
      log: { turn: 1, step: 1 },
      signal: new AbortController().signal,
    })
  }
  const textOf = res => res.results[0].result.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
  const assertBalancedWaits = (slice) => {
    const pauses = new Map()
    const resumes = new Map()
    for (const ev of slice) {
      if (ev.action === 'pause') pauses.set(ev.id, (pauses.get(ev.id) ?? 0) + 1)
      if (ev.action === 'resume') resumes.set(ev.id, (resumes.get(ev.id) ?? 0) + 1)
    }
    for (const [id, count] of pauses) {
      assert.equal(count, 1, `wait ${id} must emit pause exactly once`)
      assert.equal(resumes.get(id), 1, `wait ${id} must emit resume exactly once`)
    }
    for (const [id, count] of resumes) {
      assert.equal(pauses.get(id), 1, `resume for ${id} must match a single pause (got ${count} resumes)`)
    }
  }

  return { ctx, rt, agent, subMidAgent, subLeafAgent, subMidSession, executor, manager, waitEvents, registerTool, runCode, textOf, assertBalancedWaits }
}

test('directLocal approval pauses Code Mode foreground timer before async ownerOf() (delayed readSessionHeader, resolveAgent, and cold hasLoaded=false)', async (t) => {
  const h = await setupDirectLocalCodeModeHarness(t)
  const { rt, agent, subMidAgent, subLeafAgent, subMidSession, executor, waitEvents, registerTool, runCode, textOf, assertBalancedWaits } = h

  registerTool({
    name: 'sub_leaf_direct_gate',
    description: 'Triggers directLocal approval from a 2-hop subagent requiring async ownerOf',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() {
      const outcome = await rt.requestActionApproval(
        { agent: subLeafAgent, toolName: 'plugin_manager', callId: 'sub-leaf-call', reason: '2-hop subagent install', signal: new AbortController().signal },
        { kind: 'plugin', persistent: true, action: 'install', target: 'sub-leaf' },
      )
      return `sub-leaf:${outcome}`
    },
  })
  registerTool({
    name: 'direct_bot_gate',
    description: 'Triggers directLocal approval on direct Bot session',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(_args, exec) {
      const outcome = await rt.requestActionApproval(
        { agent: exec.agent, toolName: 'plugin_manager', callId: exec.callId, reason: 'Cold start install', signal: exec.signal },
        { kind: 'plugin', persistent: true, action: 'install', target: 'cold-start' },
      )
      return `direct:${outcome}`
    },
  })

  const offApprove = rt.onApproval((kind, entry) => {
    if (kind !== 'open') return
    queueMicrotask(() => rt.answerApproval(entry.id, 'allow'))
  })
  t.after(offApprove)

  // (a) 2-hop subagent delayed in rt.readSessionHeader() well past foregroundWaitMs.
  const origReadHeader = rt.readSessionHeader
  rt.readSessionHeader = async (id) => {
    await delay(cmTiming.approvalHoldMs)
    return id === 'sub-mid' ? subMidSession.header : origReadHeader?.(id)
  }
  const startA = waitEvents.length
  const resA = await runCode('r1-delayed-read-header', 'cm-r1-header', async ({ onToolCall, signal }) => {
    const r = await onToolCall({ id: 'tc-header', toolName: 'sub_leaf_direct_gate', input: {}, signal })
    return { status: 'completed', returnValue: String(r.value) }
  })
  rt.readSessionHeader = origReadHeader
  assert.doesNotMatch(textOf(resA), /\[Script running/, 'delayed readSessionHeader in ownerOf() must stay paused instead of backgrounding')
  assert.match(textOf(resA), /sub-leaf:allowed-once/)
  assert.equal(executor.activeLocalApprovalWaits.size, 0)
  assertBalancedWaits(waitEvents.slice(startA))
  assert.ok(waitEvents.slice(startA).some(e => e.action === 'pause'))

  // (b) 2-hop subagent falling back to delayed rt.resolveAgent() when readSessionHeader is absent.
  const origResolve = rt.resolveAgent
  rt.readSessionHeader = undefined
  rt.resolveAgent = async (id) => {
    await delay(cmTiming.approvalHoldMs)
    return id === 'sub-mid' ? subMidAgent : origResolve?.(id)
  }
  const startB = waitEvents.length
  const resB = await runCode('r1-delayed-resolve-agent', 'cm-r1-resolve', async ({ onToolCall, signal }) => {
    const r = await onToolCall({ id: 'tc-resolve', toolName: 'sub_leaf_direct_gate', input: {}, signal })
    return { status: 'completed', returnValue: String(r.value) }
  })
  rt.readSessionHeader = origReadHeader
  rt.resolveAgent = origResolve
  assert.doesNotMatch(textOf(resB), /\[Script running/, 'delayed resolveAgent in ownerOf() must stay paused instead of backgrounding')
  assert.match(textOf(resB), /sub-leaf:allowed-once/)
  assert.equal(executor.activeLocalApprovalWaits.size, 0)
  assertBalancedWaits(waitEvents.slice(startB))

  // (c) Cold start (rt.hasLoaded() === false) delaying waitForLoad() -> rt.load() past foregroundWaitMs.
  const origHasLoaded = rt.hasLoaded
  const origLoad = rt.load
  const origIsFullAccess = rt.isFullAccessSession
  let coldLoaded = false
  rt.isFullAccessSession = (a) => (a?.id === agent.id ? true : origIsFullAccess(a))
  rt.hasLoaded = () => coldLoaded
  rt.chatOwners.delete('b-full')
  rt.load = async () => {
    await delay(cmTiming.approvalHoldMs)
    coldLoaded = true
    rt.chatOwners.set('b-full', 'b-full')
  }
  const startC = waitEvents.length
  const resC = await runCode('r1-cold-has-loaded-false', 'cm-r1-cold', async ({ onToolCall, signal }) => {
    const r = await onToolCall({ id: 'tc-cold', toolName: 'direct_bot_gate', input: {}, signal })
    return { status: 'completed', returnValue: String(r.value) }
  })
  rt.hasLoaded = origHasLoaded
  rt.load = origLoad
  rt.isFullAccessSession = origIsFullAccess
  rt.chatOwners.set('b-full', 'b-full')
  assert.doesNotMatch(textOf(resC), /\[Script running/, 'cold hasLoaded=false waitForLoad() must stay paused instead of backgrounding')
  assert.match(textOf(resC), /direct:allowed-once/)
  assert.equal(executor.activeLocalApprovalWaits.size, 0)
  assertBalancedWaits(waitEvents.slice(startC))
})

test('directLocal approval releases Code Mode pauseDepth and cleans up pending on preamble throw, executor throw (before/after pending.set), and ownerOf rejection', async (t) => {
  const h = await setupDirectLocalCodeModeHarness(t)
  const { rt, subLeafAgent, executor, waitEvents, registerTool, runCode, textOf, assertBalancedWaits } = h

  let lastCaught = 'none'
  registerTool({
    name: 'catch_and_sleep_direct',
    description: 'Catches a failing directLocal approval then sleeps past foregroundWaitMs to verify pauseDepth returned to 0',
    parameters: { useSubagent: { type: 'boolean' } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(args, exec) {
      let caught = 'none'
      try {
        await rt.requestActionApproval(
          {
            agent: args?.useSubagent ? subLeafAgent : exec.agent,
            toolName: 'plugin_manager',
            callId: exec.callId,
            reason: 'Failing approval setup',
            signal: exec.signal,
          },
          { kind: 'plugin', persistent: true, action: 'install', target: 'fail-setup' },
        )
      } catch (error) {
        caught = String(error?.message ?? error)
      }
      lastCaught = caught
      // If pauseDepth leaked >= 1, this sleep would keep the timer paused and finish inline
      // instead of legitimately backgrounding after foregroundWaitMs.
      await delay(cmTiming.slowToolMs)
      return `caught:${caught}`
    },
  })

  const runCatchAndSleep = async (label, expectedError, useSubagent = false) => {
    lastCaught = 'none'
    const startIdx = waitEvents.length
    const res = await runCode(`r1_catch_sleep_${label.replaceAll('-', '_')}`, `cm-r1-${label}`, async ({ onToolCall, signal }) => {
      const r = await onToolCall({ id: `tc-${label}`, toolName: 'catch_and_sleep_direct', input: { useSubagent }, signal })
      return { status: 'completed', returnValue: String(r.value) }
    })
    assert.match(lastCaught, expectedError, `${label}: must hit expected thrown error`)
    assert.match(
      textOf(res),
      new RegExp(`\\[Script running \\(cm-r1-${label}\\)`),
      `${label}: timer must resume after caught throw so subsequent slow work backgrounds normally`,
    )
    assert.equal(executor.activeLocalApprovalWaits.size, 0, `${label}: activeLocalApprovalWaits must be empty after caught throw`)
    assert.equal(rt.approvalsView().length, 0, `${label}: pending approvals must have no orphan after caught throw`)
    assertBalancedWaits(waitEvents.slice(startIdx))
    assert.ok(waitEvents.slice(startIdx).some(e => e.action === 'pause'), `${label}: pause must have engaged before throw`)
    await delay(cmTiming.settleMs)
  }

  // 1. Synchronous throw in handleRequest preamble (between pauseLocalWait and new Promise).
  const origCallDetail = rt.callDetail
  rt.callDetail = () => { throw new Error('preamble callDetail boom') }
  try {
    await runCatchAndSleep('preamble', /preamble callDetail boom/)
  } finally {
    rt.callDetail = origCallDetail
  }

  // 2. Synchronous throw inside new Promise executor BEFORE pending.set (openCoordWait -> rt.coordDb getter throws).
  const origCoordDbDesc = Object.getOwnPropertyDescriptor(rt, 'coordDb')
  Object.defineProperty(rt, 'coordDb', {
    configurable: true,
    get() { throw new Error('executor openCoordWait boom') },
  })
  try {
    await runCatchAndSleep('exec-before-pending', /executor openCoordWait boom/)
  } finally {
    if (origCoordDbDesc) Object.defineProperty(rt, 'coordDb', origCoordDbDesc)
  }

  // 3. Synchronous throw inside new Promise executor AFTER pending.set (manual() -> rt.yieldRoomTurn throws).
  const origYield = rt.yieldRoomTurn
  rt.yieldRoomTurn = () => { throw new Error('executor yieldRoomTurn boom') }
  try {
    await runCatchAndSleep('exec-after-pending', /executor yieldRoomTurn boom/)
  } finally {
    rt.yieldRoomTurn = origYield
  }

  // 4. Async ownerOf() rejection (hasLoaded throws inside async function ownerOf for 2-hop subagent).
  const origHasLoaded = rt.hasLoaded
  rt.hasLoaded = () => { throw new Error('ownerOf hasLoaded boom') }
  try {
    await runCatchAndSleep('ownerof-reject', /ownerOf hasLoaded boom/, true)
  } finally {
    rt.hasLoaded = origHasLoaded
  }
})

test('directLocal approval does not emit orphan settled when signal.addEventListener throws before open', async (t) => {
  const h = await setupDirectLocalCodeModeHarness(t)
  const { rt, executor, waitEvents, registerTool, runCode, textOf, assertBalancedWaits } = h

  const lifecycleEvents = []
  const offLifecycle = rt.onApproval((kind, data) => {
    lifecycleEvents.push({ kind, id: data?.id, outcome: data?.outcome })
  })
  t.after(offLifecycle)

  let caught = 'none'
  registerTool({
    name: 'bad_signal_listener_gate',
    description: 'Calls directLocal approval with a signal whose addEventListener throws synchronously',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(_args, exec) {
      const badSignal = {
        aborted: false,
        reason: undefined,
        addEventListener() { throw new Error('signal addEventListener boom') },
        removeEventListener() {},
      }
      try {
        await rt.requestActionApproval(
          {
            agent: exec.agent,
            toolName: 'plugin_manager',
            callId: exec.callId,
            reason: 'Malformed AbortSignal test',
            signal: badSignal,
          },
          { kind: 'plugin', persistent: true, action: 'install', target: 'bad-signal' },
        )
      } catch (error) {
        caught = String(error?.message ?? error)
      }
      await delay(cmTiming.slowToolMs)
      return `caught:${caught}`
    },
  })

  const startIdx = waitEvents.length
  const res = await runCode('r2-bad-signal-listener', 'cm-r2-bad-signal', async ({ onToolCall, signal }) => {
    const r = await onToolCall({ id: 'tc-bad-signal', toolName: 'bad_signal_listener_gate', input: {}, signal })
    return { status: 'completed', returnValue: String(r.value) }
  })

  assert.match(caught, /signal addEventListener boom/)
  assert.deepEqual(lifecycleEvents, [], 'throwing before emit("open") must not emit an orphan "settled" event')
  assert.match(textOf(res), /\[Script running \(cm-r2-bad-signal\)/, 'pauseLocalWait must resume after addEventListener throw')
  assert.equal(executor.activeLocalApprovalWaits.size, 0, 'activeLocalApprovalWaits must be empty after addEventListener throw')
  assert.equal(rt.approvalsView().length, 0, 'pending approvals must be empty after addEventListener throw')
  const openCoordWaits = rt.coordDb && !rt.coordDb.isClosed?.()
    ? rt.coordDb.listWaits({ kind: 'approval', status: 'open', limit: 50 })
    : []
  assert.equal(openCoordWaits.length, 0, 'coordWait must be settled when addEventListener throws')
  assertBalancedWaits(waitEvents.slice(startIdx))
  await delay(cmTiming.settleMs)
})

test('directLocal approval boundary guards: pre-aborted signal, mid-ownerOf abort, and overlapping async+failing waits', async (t) => {
  const h = await setupDirectLocalCodeModeHarness(t)
  const { rt, subLeafAgent, subMidSession, executor, waitEvents, registerTool, runCode, textOf, assertBalancedWaits } = h

  // 1. Pre-aborted signal fails closed with 'cancelled' and emits zero local-approval-wait events.
  const preAborted = new AbortController()
  preAborted.abort()
  const startPre = waitEvents.length
  assert.equal(
    await rt.requestActionApproval(
      { agent: subLeafAgent, toolName: 'plugin_manager', callId: 'pre-abort-1', reason: 'Already aborted', signal: preAborted.signal },
      { kind: 'plugin', persistent: true },
    ),
    'cancelled',
  )
  assert.equal(waitEvents.slice(startPre).length, 0, 'pre-aborted signal must not emit pause or resume')

  // 2. Signal aborting mid-ownerOf() immediately resumes pauseDepth once and never double-resumes when readSessionHeader later resolves.
  let releaseHeader
  let headerEntered
  const atHeader = new Promise(resolve => { headerEntered = resolve })
  const headerGate = new Promise(resolve => { releaseHeader = resolve })
  const origReadHeader = rt.readSessionHeader
  rt.readSessionHeader = async (id) => {
    headerEntered()
    await headerGate
    return id === 'sub-mid' ? subMidSession.header : origReadHeader?.(id)
  }
  t.after(() => {
    releaseHeader?.()
    rt.readSessionHeader = origReadHeader
  })

  const midAbort = new AbortController()
  registerTool({
    name: 'mid_abort_sub_gate',
    description: 'Subagent approval aborted while ownerOf is suspended',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() {
      const pending = rt.requestActionApproval(
        { agent: subLeafAgent, toolName: 'plugin_manager', callId: 'mid-abort-call', reason: 'Abort mid ownerOf', signal: midAbort.signal },
        { kind: 'plugin', persistent: true },
      )
      await atHeader
      assert.equal(executor.activeLocalApprovalWaits.size, 1, 'pause must be active while ownerOf is suspended')
      midAbort.abort()
      assert.equal(executor.activeLocalApprovalWaits.size, 0, 'early abort must release pause immediately before readSessionHeader resolves')
      releaseHeader()
      const outcome = await pending
      return `mid-abort:${outcome}`
    },
  })
  const startMid = waitEvents.length
  const midRes = await runCode('r1-mid-ownerof-abort', 'cm-r1-mid-abort', async ({ onToolCall, signal }) => {
    const r = await onToolCall({ id: 'tc-mid-abort', toolName: 'mid_abort_sub_gate', input: {}, signal })
    return { status: 'completed', returnValue: String(r.value) }
  })
  rt.readSessionHeader = origReadHeader
  assert.match(textOf(midRes), /mid-abort:cancelled/)
  assert.equal(executor.activeLocalApprovalWaits.size, 0)
  assert.equal(rt.approvalsView().length, 0)
  assertBalancedWaits(waitEvents.slice(startMid))

  // 3. Overlapping directLocal approvals inside one run_code: an async subagent approval overlaps a sibling
  //    whose preamble throws; the failing sibling resumes only its own wait while the timer stays paused
  //    until the surviving subagent card is answered past foregroundWaitMs.
  let throwOnce = true
  const origCallDetail = rt.callDetail
  rt.callDetail = (...args) => {
    if (throwOnce) {
      throwOnce = false
      throw new Error('sibling preamble boom')
    }
    return origCallDetail?.(...args)
  }
  rt.readSessionHeader = async (id) => {
    await delay(Math.round(cmTiming.approvalHoldMs / 2))
    return id === 'sub-mid' ? subMidSession.header : origReadHeader?.(id)
  }
  registerTool({
    name: 'overlap_sub_gate',
    description: 'Surviving async subagent approval',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() {
      const outcome = await rt.requestActionApproval(
        { agent: subLeafAgent, toolName: 'plugin_manager', callId: 'ov-sub-call', reason: 'Surviving subagent card', signal: new AbortController().signal },
        { kind: 'plugin', persistent: true },
      )
      return `surviving:${outcome}`
    },
  })
  registerTool({
    name: 'overlap_fail_gate',
    description: 'Sibling directLocal approval whose preamble throws',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(_args, exec) {
      try {
        await rt.requestActionApproval(
          { agent: exec.agent, toolName: 'plugin_manager', callId: exec.callId, reason: 'Failing sibling card', signal: exec.signal },
          { kind: 'plugin', persistent: true },
        )
        return 'unexpected-success'
      } catch (error) {
        return `failed:${error.message}`
      }
    },
  })

  const offOverlap = rt.onApproval((kind, entry) => {
    if (kind !== 'open') return
    setTimeout(() => rt.answerApproval(entry.id, 'allow'), cmTiming.approvalHoldMs)
  })
  t.after(offOverlap)

  const startOv = waitEvents.length
  const ovRes = await runCode('r1-overlap-mixed', 'cm-r1-overlap', async ({ onToolCall, signal }) => {
    const [subR, failR] = await Promise.all([
      onToolCall({ id: 'tc-ov-sub', toolName: 'overlap_sub_gate', input: {}, signal }),
      onToolCall({ id: 'tc-ov-fail', toolName: 'overlap_fail_gate', input: {}, signal }),
    ])
    return { status: 'completed', returnValue: `${subR.value}|${failR.value}` }
  })
  rt.callDetail = origCallDetail
  rt.readSessionHeader = origReadHeader
  offOverlap()
  assert.doesNotMatch(textOf(ovRes), /\[Script running/, 'surviving overlapping directLocal wait must keep timer paused after failing sibling resumes')
  assert.match(textOf(ovRes), /surviving:allowed-once\|failed:sibling preamble boom/)
  assert.equal(executor.activeLocalApprovalWaits.size, 0)
  assert.equal(rt.approvalsView().length, 0)
  assertBalancedWaits(waitEvents.slice(startOv))
})
