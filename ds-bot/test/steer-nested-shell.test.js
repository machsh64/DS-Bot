import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { createScope } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as toolBash from '@deepseek-ai/dsh-tool-bash'
import * as toolExecutorNative from '@deepseek-ai/dsh-tool-registry-native'
import * as toolJobs from '@deepseek-ai/dsh-tool-jobs'
import * as toolPwsh from '@deepseek-ai/dsh-tool-pwsh'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as codeMode from '../code-mode.js'
import { installBotCodeMode } from '../src/host/bot-code-mode.js'
import { CodeModeRegistry } from '../src/host/code-mode.js'
import { codeModeRegistries } from '../src/host/code-mode/registry-view.js'
import { install as installSteer } from '../src/host/steer.js'

const missingDeps = [
  '@deepseek-ai/dsh-tool-registry-native',
  '@deepseek-ai/dsh-tool-bash',
  '@deepseek-ai/dsh-jobs-local',
  '@deepseek-ai/dsh-tool-jobs',
  '@deepseek-ai/schemastery',
].filter((name) => {
  try {
    import.meta.resolve(name)
    return false
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return true
  }
})
const skip = missingDeps.length > 0 && `steer nested-shell tests require DSH packages (${missingDeps.join(', ')})`
const test = (name, fn) => nodeTest(name, { skip }, fn)

const call = (name, args = {}, id = `${name}-1`) => ({
  type: 'tool-call',
  id,
  name,
  arguments: JSON.stringify(args),
})

const textOf = (batch) => (batch?.results?.[0]?.result?.content ?? [])
  .filter(block => block?.type === 'text')
  .map(block => block.text)
  .join('\n')

const userSteerMessage = (id, text) => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
})

const makeStream = () => {
  let text = ''
  return {
    push(chunk) { text += chunk },
    readFrom(from) {
      const buf = Buffer.from(text, 'utf8')
      const slice = from >= buf.length ? '' : buf.subarray(from).toString('utf8')
      return { text: slice, nextOffset: buf.length, lossy: false }
    },
    all: () => text,
  }
}

async function startNestedShellHarness(t, { backgroundAfterSec = 30, mode = 'hybrid', shellPlugin = toolBash, toolName = 'bash' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-steer-nested-'))
  const ctx = new Context()
  ctx.provide('sessionProjections', { register: () => () => {} })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(toolExecutorNative)

  const agentMap = new Map()
  ctx.provide('agents', {
    get: id => agentMap.get(id),
    list: () => [...agentMap.values()],
  })

  const spawned = []
  const resolvedSpecs = []
  const spawnWaiters = []
  const nextSpawn = () => new Promise((resolve) => spawnWaiters.push(resolve))

  ctx.provide('shell', {
    sandboxMode: 'workspace-write',
    resolve: (req) => {
      const spec = { ...req, workdir: req.workdir ?? dir, timeoutMs: req.timeoutMs ?? 30_000 }
      resolvedSpecs.push(spec)
      return spec
    },
    async execute(spec) {
      const stdout = makeStream()
      const stderr = makeStream()
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      const proc = {
        status: 'running',
        exitCode: null,
        signal: null,
        killed: false,
        aborted: false,
        observed: { stdout, stderr },
        done,
        finish(exitCode = 0, out = '') {
          if (proc.status !== 'running') return
          if (out) stdout.push(out)
          proc.status = 'completed'
          proc.exitCode = exitCode
          resolveDone()
        },
        kill() {
          if (proc.status !== 'running') return
          proc.killed = true
          proc.aborted = true
          proc.status = 'killed'
          proc.signal = 'SIGTERM'
          resolveDone()
        },
        async result() {
          await done
          return {
            exitCode: proc.exitCode,
            signal: proc.signal,
            timedOut: false,
            aborted: proc.aborted,
            timeoutMs: spec.timeoutMs,
            stdout: { text: stdout.all(), truncated: false },
            stderr: { text: stderr.all(), truncated: false },
          }
        },
      }
      if (spec.signal?.aborted) proc.kill()
      else spec.signal?.addEventListener('abort', () => proc.kill(), { once: true })
      spawned.push(proc)
      const waiter = spawnWaiters.shift()
      if (waiter) waiter(proc)
      return proc
    },
  })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) })
  ctx.provide('shellEnv', { collect: () => ({}) })
  ctx.provide('workingDirectory', { ensure: async () => dir })
  ctx.provide('approval', { request: async () => 'allowed-once' })

  const notices = []
  const noticeWaiters = []
  const recordNotice = (kind, msg) => {
    const entry = { kind, msg }
    notices.push(entry)
    for (let i = noticeWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = noticeWaiters[i]
      if (waiter.predicate(entry)) {
        noticeWaiters.splice(i, 1)
        waiter.resolve(entry)
      }
    }
  }
  const waitForNotice = (predicate, timeoutMs = 5_000) => {
    const existing = notices.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const entry = {
        predicate,
        resolve: (value) => { clearTimeout(timer); resolve(value) },
      }
      const timer = setTimeout(() => {
        const idx = noticeWaiters.indexOf(entry)
        if (idx !== -1) noticeWaiters.splice(idx, 1)
        reject(new Error(`Timed out waiting for matching notice after ${timeoutMs}ms`))
      }, timeoutMs)
      noticeWaiters.push(entry)
    })
  }

  const records = []
  const eventWaiters = []
  const waitForSessionEvent = (predicate, timeoutMs = 5_000) => {
    const existing = records.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const entry = {
        predicate,
        resolve: (value) => { clearTimeout(timer); resolve(value) },
      }
      const timer = setTimeout(() => {
        const idx = eventWaiters.indexOf(entry)
        if (idx !== -1) eventWaiters.splice(idx, 1)
        reject(new Error(`Timed out waiting for session event after ${timeoutMs}ms`))
      }, timeoutMs)
      eventWaiters.push(entry)
    })
  }

  const inboxNextStep = []
  const inboxNextTurn = []
  const agent = {
    id: 'dm-a',
    ctx: null,
    status: 'running',
    inbox: {
      nextStep: inboxNextStep,
      nextTurn: inboxNextTurn,
      prepend(target, msg) { (target === 'next-turn' ? inboxNextTurn : inboxNextStep).unshift(msg) },
      append(target, msg) { (target === 'next-turn' ? inboxNextTurn : inboxNextStep).push(msg) },
      remove(mid) {
        for (const list of [inboxNextStep, inboxNextTurn]) {
          const at = list.findIndex(m => m.id === mid)
          if (at !== -1) { list.splice(at, 1); return true }
        }
        return false
      },
    },
    followup(msg) { inboxNextTurn.push(msg); recordNotice('followup', msg) },
    inject(msg) { inboxNextStep.push(msg); recordNotice('inject', msg) },
    send() {},
    cancel() {},
    session: {
      id: 'dm-a',
      header: { id: 'dm-a', cwd: dir },
      append(type, data) {
        const event = { type, data, seq: records.length + 1 }
        records.push(event)
        ctx.emit('session/event', agent.session, event)
        for (let i = eventWaiters.length - 1; i >= 0; i -= 1) {
          const waiter = eventWaiters[i]
          if (waiter.predicate(event)) {
            eventWaiters.splice(i, 1)
            waiter.resolve(event)
          }
        }
        return event
      },
    },
  }

  const agentScope = createScope(ctx, agent)
  await agentScope.ctx.plugin({ inject: ['tools'], apply(scoped) { agent.ctx = scoped } })

  await ctx.plugin(LocalJobRegistry, { pumpPollMs: 10, maxConcurrentJobsPerOwner: 10 })
  await ctx.plugin(toolJobs)
  await ctx.plugin(shellPlugin)

  const rawShell = ctx.tools.get(toolName, agent)
  const promoted = (rawShell?.output?.schema?.oneOf ?? []).find(v => v?.properties?.kind?.const === 'promoted')
  const hasPromoted = typeof rawShell?.output?.render === 'function'
    && promoted?.properties?.cwd !== undefined
    && promoted?.properties?.jobId !== undefined
    && promoted?.properties?.timeoutMs !== undefined
    && promoted?.properties?.output !== undefined
  if (!hasPromoted) {
    await agentScope.dispose()
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
    return null
  }

  agentMap.set('dm-a', agent)
  const bot = { id: 'a', name: 'Chief', codeMode: mode, capabilities: [], packs: [] }
  const warnings = []
  const rt = {
    ctx,
    home: dir,
    state: { bots: { a: bot }, capabilities: { items: {} }, prefs: { backgroundAfterSec } },
    chatOwners: new Map([['dm-a', 'a']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    live: new Map([['dm-a', { turn: 1 }]]),
    chatOf: id => (id === 'a' ? 'dm-a' : undefined),
    isBotSession: id => id === 'dm-a',
    selfOf: id => (id === 'dm-a' ? 'a' : id),
    botOf: id => (id === 'a' ? bot : undefined),
    sessionFolder: () => dir,
    onSaved: () => () => {},
    warn: (...args) => warnings.push(args),
  }

  installSteer(rt)
  const shellDisposers = rt.shadowShells(agent)
  assert.equal(shellDisposers.length, 1, `expected steerShellExecute interceptor to attach; warnings=${JSON.stringify(warnings)}`)

  const cmFiber = ctx.plugin({
    name: 'test-steer-nested-code-mode',
    inject: codeMode.inject,
    apply(child) {
      installBotCodeMode(rt, {
        ctx: child,
        plugin: codeMode,
        config: codeMode.Config({ mode, foregroundWaitMs: 60_000, dryRunPreflight: false }),
        defaultEnabled: false,
      })
    },
  })
  await cmFiber
  rt.scopeCodeMode(agent)

  const runCodeTool = ctx.tools.get('run_code', agent)
  const executor = codeModeRegistries.get(runCodeTool)
  assert.ok(executor instanceof CodeModeRegistry)

  t.after(async () => {
    for (const proc of spawned) {
      try { proc.finish(0, '') } catch {}
    }
    for (const off of shellDisposers) {
      try { off() } catch {}
    }
    await cmFiber.dispose()
    await agentScope.dispose()
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  const steerUser = (id, text) => {
    const msg = userSteerMessage(id, text)
    agent.inbox.nextStep.push(msg)
    agent.session.append('agent/inbox/spliced', { target: 'next-step', inserted: [msg] })
    ctx.emit('agent/inbox/inserted', { agent, message: msg })
    return msg
  }

  const runCalls = (calls, signal = new AbortController().signal) => ctx.tools.execute({
    calls,
    agent,
    log: { turn: 1, step: 1 },
    signal,
  })

  return {
    ctx,
    rt,
    agent,
    executor,
    spawned,
    resolvedSpecs,
    notices,
    records,
    warnings,
    nextSpawn,
    waitForNotice,
    waitForSessionEvent,
    steerUser,
    runCalls,
  }
}

test('user steer yields run_code foreground wait without detaching nested tools.bash or emitting orphan tool-jobs notices', async (t) => {
  const env = await startNestedShellHarness(t, { backgroundAfterSec: 30, mode: 'hybrid' })
  if (env === null) return t.skip('dsh-tool-bash in this DSH version has no promoted result format')

  const procPromise = env.nextSpawn()
  const registeredPromise = env.waitForSessionEvent(
    ev => ev.type === 'job/registered' && ev.data?.toolCall?.rootCallId === 'run-steer-1',
  )

  const runPromise = env.runCalls([call('run_code', {
    code: [
      "const res = await tools.bash({ description: 'Run slow tests', command: 'npm test' })",
      'text(JSON.stringify({ exitCode: res.exitCode, output: res.output, jobId: res.jobId ?? null }))',
    ].join('\n'),
  }, 'run-steer-1')])

  const [proc, regEvent] = await Promise.all([procPromise, registeredPromise])
  assert.equal(regEvent.data.toolCall.callId, 'run-steer-1:ptc:1')
  assert.equal(env.resolvedSpecs[0]?.timeoutMs, 30_000, 'nested tools.bash must keep its own timeout instead of being rewritten by steerShellExecute')

  // Trigger a mid-turn user steer while nested tools.bash is actively running.
  env.steerUser('u-steer-1', '先回复我另一个问题')

  const yielded = await runPromise
  assert.equal(yielded.results[0].result.isError, false, textOf(yielded))
  assert.match(textOf(yielded), /"status":"running"/)
  assert.match(textOf(yielded), /"yieldedBy":"user_steer"/)

  // Wait past steer.js STEER_GRACE_MS (150ms) while the shell process is still running:
  // steerShellExecute must NOT have detached nested tools.bash behind run_code's back.
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(proc.status, 'running')
  assert.equal(env.executor.manager.hasRunning('dm-a'), true, 'background script must stay running until tools.bash finishes')
  assert.equal(
    env.notices.some(n => n.msg?.source?.kind === 'code-mode'),
    false,
    'script must not complete prematurely with promoted exitCode=null before bash exits',
  )

  // Now finish the shell command and verify the script receives the real exit code and output.
  const completionNoticePromise = env.waitForNotice(n => n.msg?.source?.kind === 'code-mode')
  const settledPromise = env.waitForSessionEvent(
    ev => ev.type === 'job/settled' && ev.data?.jobId === regEvent.data.jobId,
  )
  proc.finish(0, 'ALL_TESTS_PASSED\n')

  const [completionNotice] = await Promise.all([completionNoticePromise, settledPromise])
  const completionText = completionNotice.msg.content.map(b => b.text).join('\n')
  assert.match(completionText, /\[Background script run-steer-1 completed\]/)
  assert.match(completionText, /"exitCode":0/)
  assert.match(completionText, /"output":"ALL_TESTS_PASSED\\n"/)
  assert.match(completionText, /"jobId":null/)

  // Allow any asynchronous fallback notice microtasks to flush, then assert zero orphan tool-jobs notices.
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(
    env.notices.filter(n => n.msg?.source?.kind === 'tool-jobs'),
    [],
    'nested tools.bash inside run_code must not emit orphan tool-jobs notices',
  )
  assert.equal(env.rt.runningJobs('dm-a').length, 0)
})

test('unrelated later-turn user steer does not detach tools.bash inside an already-backgrounded run_code script', async (t) => {
  const env = await startNestedShellHarness(t, { backgroundAfterSec: 30, mode: 'hybrid' })
  if (env === null) return t.skip('dsh-tool-bash in this DSH version has no promoted result format')

  const procPromise = env.nextSpawn()
  const registeredPromise = env.waitForSessionEvent(
    ev => ev.type === 'job/registered' && ev.data?.toolCall?.rootCallId === 'run-bg-1',
  )

  const started = await env.runCalls([call('run_code', {
    code: [
      '// @script: {"startInBackground": true}',
      "const res = await tools.bash({ description: 'Run background build', command: 'npm run build' })",
      'text(JSON.stringify({ exitCode: res.exitCode, output: res.output, jobId: res.jobId ?? null }))',
    ].join('\n'),
  }, 'run-bg-1')])
  assert.equal(started.results[0].result.isError, false, textOf(started))
  assert.match(textOf(started), /"status":"running"/)

  const [proc, regEvent] = await Promise.all([procPromise, registeredPromise])

  // User steers an unrelated foreground turn while the background script runs tools.bash.
  env.steerUser('u-later-steer', '换个话题聊一下')
  await new Promise(resolve => setTimeout(resolve, 250))

  assert.equal(env.executor.manager.hasRunning('dm-a'), true, 'later-turn steer must not detach background script tools.bash')
  assert.equal(env.notices.some(n => n.msg?.source?.kind === 'code-mode'), false)

  const completionNoticePromise = env.waitForNotice(n => n.msg?.source?.kind === 'code-mode')
  const settledPromise = env.waitForSessionEvent(
    ev => ev.type === 'job/settled' && ev.data?.jobId === regEvent.data.jobId,
  )
  proc.finish(0, 'BUILD_OK\n')

  const [completionNotice] = await Promise.all([completionNoticePromise, settledPromise])
  const completionText = completionNotice.msg.content.map(b => b.text).join('\n')
  assert.match(completionText, /"exitCode":0/)
  assert.match(completionText, /"output":"BUILD_OK\\n"/)
  assert.match(completionText, /"jobId":null/)

  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(env.notices.filter(n => n.msg?.source?.kind === 'tool-jobs'), [])
})

test('wait_for_script(kill) after user steer still terminates the running nested tools.bash subprocess and job', async (t) => {
  const env = await startNestedShellHarness(t, { backgroundAfterSec: 30, mode: 'hybrid' })
  if (env === null) return t.skip('dsh-tool-bash in this DSH version has no promoted result format')

  const procPromise = env.nextSpawn()
  const registeredPromise = env.waitForSessionEvent(
    ev => ev.type === 'job/registered' && ev.data?.toolCall?.rootCallId === 'run-kill-1',
  )

  const runPromise = env.runCalls([call('run_code', {
    code: [
      "const res = await tools.bash({ description: 'Run dev server', command: 'node server.js' })",
      'if (res.jobId) await new Promise(() => {})',
      'text(res.output)',
    ].join('\n'),
  }, 'run-kill-1')])

  const [proc, regEvent] = await Promise.all([procPromise, registeredPromise])
  env.steerUser('u-steer-kill', '停下来改方案')

  const yielded = await runPromise
  assert.equal(yielded.results[0].result.isError, false, textOf(yielded))
  assert.match(textOf(yielded), /"yieldedBy":"user_steer"/)

  // Wait past steer.js STEER_GRACE_MS (150ms): if steerShellExecute detached the call,
  // detachSignal() would have severed runSignal so kill could no longer reach the process.
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(proc.status, 'running')
  assert.equal(env.executor.manager.hasRunning('dm-a'), true)

  const settledPromise = env.waitForSessionEvent(
    ev => ev.type === 'job/settled' && ev.data?.jobId === regEvent.data.jobId,
  )
  const killed = await env.runCalls([call('wait_for_script', {
    toolCallId: 'run-kill-1',
    action: 'kill',
  }, 'wait-kill-1')])

  assert.equal(killed.results[0].result.isError, false, textOf(killed))
  assert.equal(proc.killed, true, 'wait_for_script(kill) must propagate cancellation to nested tools.bash process')
  assert.equal(proc.aborted, true)
  await settledPromise
  assert.equal(env.executor.manager.hasRunning('dm-a'), false)
  assert.equal(env.rt.runningJobs('dm-a').length, 0, 'killed nested bash job must not linger in LocalJobRegistry')

  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(env.notices.filter(n => n.msg?.source?.kind === 'tool-jobs'), [])
})

test('backgroundAfterSec = 0 keeps nested tools.bash synchronous inside run_code while preserving immediate backgrounding for direct bash calls', async (t) => {
  const env = await startNestedShellHarness(t, { backgroundAfterSec: 0, mode: 'hybrid' })
  if (env === null) return t.skip('dsh-tool-bash in this DSH version has no promoted result format')

  // 1. Nested tools.bash inside run_code must NOT be forced to run_in_background by backgroundAfterSec = 0.
  const nestedProcPromise = env.nextSpawn()
  const nestedRegisteredPromise = env.waitForSessionEvent(
    ev => ev.type === 'job/registered' && ev.data?.toolCall?.rootCallId === 'run-bg0-1',
  )
  let nestedSettled = false
  const nestedRunPromise = env.runCalls([call('run_code', {
    code: [
      "const res = await tools.bash({ description: 'Check version', command: 'node -v' })",
      'text(JSON.stringify({ exitCode: res.exitCode, output: res.output, jobId: res.jobId ?? null }))',
    ].join('\n'),
  }, 'run-bg0-1')]).then((res) => { nestedSettled = true; return res })

  const [nestedProc] = await Promise.all([nestedProcPromise, nestedRegisteredPromise])
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(nestedSettled, false, 'nested tools.bash must wait for process exit even when backgroundAfterSec = 0')

  nestedProc.finish(0, 'v22.0.0\n')
  const nestedResult = await nestedRunPromise
  assert.equal(nestedResult.results[0].result.isError, false, textOf(nestedResult))
  assert.match(textOf(nestedResult), /"exitCode":0/)
  assert.match(textOf(nestedResult), /"output":"v22\.0\.0\\n"/)
  assert.match(textOf(nestedResult), /"jobId":null/)
  assert.deepEqual(env.notices.filter(n => n.msg?.source?.kind === 'tool-jobs'), [])

  // 2. Top-level direct bash call (exec.parent === undefined) still promotes immediately under backgroundAfterSec = 0.
  const directProcPromise = env.nextSpawn()
  const directResultPromise = env.runCalls([call('bash', {
    description: 'Start long direct task',
    command: 'sleep 30',
  }, 'direct-bash-bg0')])

  const [directProc, directBatch] = await Promise.all([directProcPromise, directResultPromise])
  const directRes = directBatch.results[0].result
  assert.equal(directRes.isError, false, textOf(directBatch))
  assert.equal(directRes.value?.kind, 'promoted', 'direct top-level bash must still auto-background at backgroundAfterSec = 0')
  assert.equal(directRes.value?.timeoutMs, 0)
  assert.equal(typeof directRes.value?.jobId, 'string')
  assert.equal(directProc.status, 'running')

  directProc.finish(0, 'direct done\n')
  await env.waitForSessionEvent(ev => ev.type === 'job/settled' && ev.data?.jobId === directRes.value.jobId)
})

test('user steer yields run_code foreground wait without detaching nested tools.pwsh', async (t) => {
  const env = await startNestedShellHarness(t, {
    backgroundAfterSec: 30,
    mode: 'hybrid',
    shellPlugin: toolPwsh,
    toolName: 'pwsh',
  })
  if (env === null) return t.skip('dsh-tool-pwsh in this DSH version has no promoted result format')

  const procPromise = env.nextSpawn()
  const registeredPromise = env.waitForSessionEvent(
    ev => ev.type === 'job/registered' && ev.data?.toolCall?.rootCallId === 'run-pwsh-steer-1',
  )

  const runPromise = env.runCalls([call('run_code', {
    code: [
      "const res = await tools.pwsh({ description: 'Run pwsh check', command: 'Write-Output OK' })",
      'text(JSON.stringify({ exitCode: res.exitCode, output: res.output, jobId: res.jobId ?? null }))',
    ].join('\n'),
  }, 'run-pwsh-steer-1')])

  const [proc, regEvent] = await Promise.all([procPromise, registeredPromise])
  assert.equal(regEvent.data.toolCall.callId, 'run-pwsh-steer-1:ptc:1')

  env.steerUser('u-pwsh-steer', '先处理这条消息')
  const yielded = await runPromise
  assert.equal(yielded.results[0].result.isError, false, textOf(yielded))
  assert.match(textOf(yielded), /"yieldedBy":"user_steer"/)

  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(proc.status, 'running')
  assert.equal(env.executor.manager.hasRunning('dm-a'), true, 'background script must stay running until tools.pwsh finishes')

  const completionNoticePromise = env.waitForNotice(n => n.msg?.source?.kind === 'code-mode')
  const settledPromise = env.waitForSessionEvent(
    ev => ev.type === 'job/settled' && ev.data?.jobId === regEvent.data.jobId,
  )
  proc.finish(0, 'PWSH_OK\n')

  const [completionNotice] = await Promise.all([completionNoticePromise, settledPromise])
  const completionText = completionNotice.msg.content.map(b => b.text).join('\n')
  assert.match(completionText, /"exitCode":0/)
  assert.match(completionText, /"output":"PWSH_OK\\n"/)
  assert.match(completionText, /"jobId":null/)

  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(env.notices.filter(n => n.msg?.source?.kind === 'tool-jobs'), [])
})
