import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))

function makeCodexEngine(args = [], command = process.execPath) {
  return new CodexEngine('local-codex-cli', {
    id: 'codex-cli',
    name: 'Codex CLI',
    kind: 'codex',
    command,
    args,
  }, { findExecutable: path => path })
}

function makeFakeClock() {
  let now = 0
  const pending = new Map()
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const handle = {}
      pending.set(handle, { at: now + ms, fn })
      return handle
    },
    clearTimeout: (handle) => { pending.delete(handle) },
    advance(ms) {
      const target = now + ms
      for (;;) {
        let due
        for (const [handle, entry] of pending) {
          if (entry.at <= target && (due === undefined || entry.at < pending.get(due).at)) due = handle
        }
        if (due === undefined) break
        const entry = pending.get(due)
        pending.delete(due)
        now = Math.max(now, entry.at)
        entry.fn()
      }
      now = target
    },
  }
}

async function flushPump() {
  for (let i = 0; i < 3; i += 1) await new Promise(resolve => setImmediate(resolve))
}

async function nextOrEmpty(thread) {
  return Promise.race([thread.next(), delay(15).then(() => 'empty')])
}

async function readEvents(thread, count) {
  const out = []
  for (let i = 0; i < count; i += 1) out.push(await thread.next())
  return out
}

function killPidQuiet(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  try { process.kill(pid, 'SIGKILL') } catch {}
}

// Helper script that speaks minimal Codex `initialize` JSON-RPC and spawns a
// long-lived grandchild inheriting stdout so the parent exits without closing stdout.
function writeGrandchildServerScript(dir, { ignoreSigterm = false } = {}) {
  const pidFile = join(dir, 'grandchild.pid')
  const scriptPath = join(dir, 'server.mjs')
  const source = [
    "import { spawn } from 'node:child_process'",
    "import { writeFileSync } from 'node:fs'",
    ignoreSigterm ? "process.on('SIGTERM', () => {})" : '',
    `const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true })`,
    `writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid))`,
    'grandchild.unref()',
    "let rest = ''",
    "process.stdin.setEncoding('utf8')",
    "process.stdin.on('data', (chunk) => {",
    '  rest += chunk',
    '  let at',
    "  while ((at = rest.indexOf('\\n')) !== -1) {",
    '    const line = rest.slice(0, at).trim()',
    '    rest = rest.slice(at + 1)',
    "    if (line === '') continue",
    '    let msg',
    '    try { msg = JSON.parse(line) } catch { continue }',
    "    if (msg.method === 'initialize' && msg.id !== undefined) {",
    "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'grandchild-codex' } }) + '\\n')",
    '    }',
    "    if (msg.method === 'model/list' && msg.id !== undefined) {",
    "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { data: [{ id: 'gpt-5.1-codex', displayName: 'GPT-5.1 Codex' }] } }) + '\\n')",
    '    }',
    '  }',
    '})',
    'const keepAlive = setInterval(() => {}, 1000)',
    "process.on('exit', () => clearInterval(keepAlive))",
  ].join('\n')
  writeFileSync(scriptPath, source)
  return { scriptPath, pidFile }
}

test('CodexEngine.close resolves promptly when a real grandchild keeps stdout open', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-close-'))
  let grandchildPid
  t.after(() => {
    killPidQuiet(grandchildPid)
    rmSync(dir, { recursive: true, force: true })
  })

  const { scriptPath, pidFile } = writeGrandchildServerScript(dir)
  const engine = makeCodexEngine([scriptPath])
  const peer = await engine.ensure()
  const child = engine.child
  assert.ok(child !== undefined && child.exitCode === null && child.signalCode === null)
  grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())
  assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0)

  let closeEventFired = false
  child.once('close', () => { closeEventFired = true })

  // A pending JSON-RPC request must reject cleanly when close() runs.
  const inflight = peer.request('model/list', {}, { timeout: 30_000 })
  const inflightErr = inflight.catch(error => error)
  const started = Date.now()
  await engine.close({ forceKillAfterMs: 500 })
  const elapsed = Date.now() - started

  assert.ok(elapsed < 2_000, `close() took ${elapsed}ms instead of resolving promptly on exit`)
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'child must have exited')
  assert.equal(child.stdout.destroyed, true, 'stdout must be destroyed so inherited FD cannot hang close')
  assert.equal(child.stdin.destroyed, true, 'stdin must be destroyed on close')
  if (process.platform !== 'win32') {
    assert.equal(closeEventFired, false, 'close event did not fire while grandchild still held stdout')
  }
  assert.match((await inflightErr)?.message ?? '', /closed/)

  // A second close() call must also resolve immediately.
  const secondStarted = Date.now()
  await engine.close({ forceKillAfterMs: 500 })
  assert.ok(Date.now() - secondStarted < 200)
})

test('CodexEngine.listModels returns promptly even when its temporary probe spawns a grandchild keeping stdout open', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-models-close-'))
  let grandchildPid
  t.after(() => {
    killPidQuiet(grandchildPid)
    rmSync(dir, { recursive: true, force: true })
  })

  const { scriptPath, pidFile } = writeGrandchildServerScript(dir)
  const engine = makeCodexEngine([scriptPath])
  const started = Date.now()
  const models = await engine.listModels()
  const elapsed = Date.now() - started
  grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())

  assert.deepEqual(models, [{ id: 'gpt-5.1-codex', name: 'GPT-5.1 Codex' }])
  assert.ok(elapsed < 2_000, `listModels() hung for ${elapsed}ms waiting on probe close`)
})

test('CodexEngine.close escalates to SIGKILL when child ignores SIGTERM and grandchild holds stdout', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-sigkill-'))
  let grandchildPid
  t.after(() => {
    killPidQuiet(grandchildPid)
    rmSync(dir, { recursive: true, force: true })
  })

  const { scriptPath, pidFile } = writeGrandchildServerScript(dir, { ignoreSigterm: true })
  const engine = makeCodexEngine([scriptPath])
  await engine.ensure()
  const child = engine.child
  grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())

  const started = Date.now()
  await engine.close({ forceKillAfterMs: 120 })
  const elapsed = Date.now() - started

  assert.ok(elapsed < 2_000, `close() took ${elapsed}ms after SIGKILL escalation`)
  assert.equal(child.signalCode, 'SIGKILL')
  assert.equal(child.stdout.destroyed, true)
})

test('CodexEngine.close resolves promptly on spawn error, synthetic error event, already-exited child, and stubborn timeout', async () => {
  // 1. Real spawn failure (ENOENT) racing with close() before 'error' fires.
  const missingEngine = makeCodexEngine([], join(tmpdir(), `dsb-nonexistent-${Date.now()}-${Math.random().toString(36).slice(2)}`))
  const startErr = missingEngine.ensure().catch(error => error)
  const closeStarted = Date.now()
  await missingEngine.close({ forceKillAfterMs: 200 })
  assert.ok(Date.now() - closeStarted < 1_000)
  assert.match((await startErr)?.message ?? '', /could not start|closed/)

  // 2. Synthetic child that emits 'error' (never 'exit' or 'close').
  const errEngine = makeCodexEngine([])
  const errChild = new EventEmitter()
  errChild.exitCode = null
  errChild.signalCode = null
  errChild.stdin = new PassThrough()
  errChild.stdout = new PassThrough()
  errChild.stderr = new PassThrough()
  const errPeer = new JsonRpcPeer(() => {})
  errEngine.child = errChild
  errEngine.peer = errPeer
  const pendingErr = errPeer.request('thread/start', {}, { timeout: 30_000 }).catch(error => error)
  const closingErr = errEngine.close({ forceKillAfterMs: 2_000 })
  setImmediate(() => errChild.emit('error', new Error('spawn ENOENT')))
  const t0 = Date.now()
  await closingErr
  assert.ok(Date.now() - t0 < 500)
  assert.equal(errChild.stdout.destroyed, true)
  assert.equal(errChild.stdin.destroyed, true)
  assert.equal(errChild.stderr.destroyed, true)
  assert.match((await pendingErr)?.message ?? '', /closed/)

  // 3. Already-exited child resolves immediately and destroys streams.
  const deadEngine = makeCodexEngine([])
  const deadChild = new EventEmitter()
  deadChild.exitCode = 0
  deadChild.signalCode = null
  deadChild.stdin = new PassThrough()
  deadChild.stdout = new PassThrough()
  deadEngine.child = deadChild
  await deadEngine.close({ forceKillAfterMs: 2_000 })
  assert.equal(deadChild.stdout.destroyed, true)
  assert.equal(deadChild.stdin.destroyed, true)

  // 4. Stubborn child that never emits exit/close/error hits the bounded safety timeout.
  const hungEngine = makeCodexEngine([])
  const hungChild = new EventEmitter()
  hungChild.pid = 999_999
  hungChild.exitCode = null
  hungChild.signalCode = null
  hungChild.kill = () => {}
  hungChild.stdin = new PassThrough()
  hungChild.stdout = new PassThrough()
  hungEngine.child = hungChild
  const t1 = Date.now()
  await hungEngine.close({ forceKillAfterMs: 50 })
  const hungElapsed = Date.now() - t1
  assert.ok(hungElapsed >= 250 && hungElapsed < 1_500, `expected bounded safety timeout ~300ms, got ${hungElapsed}ms`)
  assert.equal(hungChild.stdout.destroyed, true)
})

test('CodexEngine.toolRunning tracks tool items, emits idle on last completion, and ignores non-tool items', async () => {
  const engine = makeCodexEngine([])
  const thread = engine.threadFor('s1')
  thread.threadId = 'thr-1'

  assert.equal(engine.toolRunning(thread), false)
  assert.equal(engine.toolRunning('thr-1'), false)
  assert.equal(engine.toolRunning('s1'), false)
  assert.equal(engine.toolRunning('unknown'), false)
  assert.equal(engine.toolRunning(undefined), false)

  // Non-tool items (agentMessage, reasoning, contextCompaction, userMessage) never flip toolRunning.
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'm1', type: 'agentMessage', text: '' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'r1', type: 'reasoning', text: '' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'c1', type: 'contextCompaction' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'u1', type: 'userMessage' } })
  assert.equal(engine.toolRunning(thread), false)
  assert.equal(engine.toolRunning('thr-1'), false)
  await readEvents(thread, 1) // consume compaction started event

  // Parallel tool items: commandExecution, mcpToolCall, fileChange.
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test' } })
  assert.equal(engine.toolRunning(thread), true)
  assert.equal(engine.toolRunning('thr-1'), true)
  assert.equal(engine.toolRunning('s1'), true)

  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'mcp-1', type: 'mcpToolCall', server: 'other', tool: 'query' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'u1', item: { id: 'edit-1', type: 'fileChange' } })
  assert.equal(engine.toolRunning('thr-1'), true)

  // Completing the first two keeps toolRunning true and emits no idle event yet.
  engine.onNotice('item/completed', { threadId: 'thr-1', turnId: 'u1', item: { id: 'cmd-1', type: 'commandExecution', exitCode: 0 } })
  assert.equal(engine.toolRunning('thr-1'), true)
  engine.onNotice('item/completed', { threadId: 'thr-1', turnId: 'u1', item: { id: 'mcp-1', type: 'mcpToolCall' } })
  assert.equal(engine.toolRunning('thr-1'), true)

  // Completing the last tool (even with item.type omitted) flips toolRunning false and emits idle.
  engine.onNotice('item/completed', { threadId: 'thr-1', turnId: 'u1', item: { id: 'edit-1' } })
  assert.equal(engine.toolRunning(thread), false)
  assert.equal(engine.toolRunning('thr-1'), false)
  assert.equal(engine.toolRunning('s1'), false)

  const events = await readEvents(thread, 4)
  assert.deepEqual(events.map(ev => ev.type), ['activity', 'activity', 'activity', 'idle'])
  assert.deepEqual(events[3], { type: 'idle', turnId: 'u1' })
  assert.equal(await nextOrEmpty(thread), 'empty')
})

test('CodexEngine.toolRunning clears on turn/completed, turn/failed, turn/cancelled, cancel, forget, close, and process death', async (t) => {
  const engine = makeCodexEngine([])
  const thread = engine.threadFor('s1')
  thread.threadId = 'thr-1'

  // 1. Missed item/completed cleared by turn/completed.
  engine.onNotice('turn/started', { threadId: 'thr-1', turn: { id: 'turn-1' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-1', item: { id: 'missed-1', type: 'commandExecution', command: 'sleep 10' } })
  assert.equal(engine.toolRunning('thr-1'), true)
  engine.onNotice('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed' } })
  assert.equal(engine.toolRunning('thr-1'), false)
  assert.equal(engine.toolRunning(thread), false)

  // 2. Missed item/completed cleared by turn/failed and emits idle.
  engine.onNotice('turn/started', { threadId: 'thr-1', turn: { id: 'turn-2' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-2', item: { id: 'missed-2', type: 'mcpToolCall', tool: 'run' } })
  assert.equal(engine.toolRunning('thr-1'), true)
  engine.onNotice('turn/failed', { threadId: 'thr-1', turnId: 'turn-2' })
  assert.equal(engine.toolRunning('thr-1'), false)

  // 3. Missed item/completed cleared by turn/cancelled.
  engine.onNotice('turn/started', { threadId: 'thr-1', turn: { id: 'turn-3' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-3', item: { id: 'missed-3', type: 'fileChange' } })
  assert.equal(engine.toolRunning('thr-1'), true)
  engine.onNotice('turn/cancelled', { threadId: 'thr-1', turnId: 'turn-3' })
  assert.equal(engine.toolRunning('thr-1'), false)

  // 4. Stale turn/completed for an earlier turn must NOT clear an active tool of the live turn.
  engine.onNotice('turn/started', { threadId: 'thr-1', turn: { id: 'turn-live' } })
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-live', item: { id: 'live-cmd', type: 'commandExecution', command: 'make' } })
  engine.onNotice('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-stale', status: 'completed' } })
  assert.equal(engine.toolRunning('thr-1'), true)

  // 5. cancel(thread) clears active tools immediately.
  engine.cancel(thread)
  assert.equal(engine.toolRunning('thr-1'), false)

  // 6. forget() clears active tools.
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 'turn-4', item: { id: 'cmd-forget', type: 'commandExecution', command: 'echo hi' } })
  assert.equal(engine.toolRunning(thread), true)
  engine.forget('s1')
  assert.equal(engine.toolRunning(thread), false)
  assert.equal(engine.toolRunning('thr-1'), false)

  // 7. engine.close() clears active tools even if caller kept thread ref.
  const thread2 = engine.threadFor('s2')
  thread2.threadId = 'thr-2'
  engine.onNotice('item/started', { threadId: 'thr-2', turnId: 'turn-5', item: { id: 'cmd-close', type: 'commandExecution', command: 'echo close' } })
  assert.equal(engine.toolRunning(thread2), true)
  assert.equal(engine.toolRunning('thr-2'), true)
  await engine.close()
  assert.equal(engine.toolRunning(thread2), false)
  assert.equal(engine.toolRunning('thr-2'), false)

  // 8. Real process death clears active tools and marks thread dead.
  const liveEngine = makeCodexEngine([FAKE_CODEX])
  t.after(() => liveEngine.close({ forceKillAfterMs: 500 }))
  const liveThread = await liveEngine.open('s-live', { cwd: tmpdir() })
  liveEngine.onNotice('item/started', { threadId: liveThread.threadId, turnId: 'turn-live', item: { id: 'cmd-crash', type: 'commandExecution', command: 'cargo build' } })
  assert.equal(liveEngine.toolRunning(liveThread), true)
  assert.equal(liveEngine.toolRunning(liveThread.threadId), true)
  const died = new Promise(resolve => liveEngine.child.once('exit', resolve))
  liveEngine.child.kill('SIGKILL')
  await died
  assert.equal(liveThread.dead, true)
  assert.equal(liveEngine.toolRunning(liveThread), false)
  assert.equal(liveEngine.toolRunning(liveThread.threadId), false)
})

test('CodexEngine.toolRunning isolates state across multiple threads', () => {
  const engine = makeCodexEngine([])
  const t1 = engine.threadFor('s1')
  t1.threadId = 'thr-a'
  const t2 = engine.threadFor('s2')
  t2.threadId = 'thr-b'

  // Start the same item id on both threads.
  engine.onNotice('item/started', { threadId: 'thr-a', turnId: 'ua', item: { id: 'shared-id', type: 'commandExecution', command: 'npm test' } })
  assert.equal(engine.toolRunning(t1), true)
  assert.equal(engine.toolRunning('thr-a'), true)
  assert.equal(engine.toolRunning(t2), false)
  assert.equal(engine.toolRunning('thr-b'), false)

  engine.onNotice('item/started', { threadId: 'thr-b', turnId: 'ub', item: { id: 'shared-id', type: 'mcpToolCall', tool: 'fetch' } })
  assert.equal(engine.toolRunning('thr-a'), true)
  assert.equal(engine.toolRunning('thr-b'), true)

  // Completing on thr-a must leave thr-b running.
  engine.onNotice('item/completed', { threadId: 'thr-a', turnId: 'ua', item: { id: 'shared-id', type: 'commandExecution' } })
  assert.equal(engine.toolRunning(t1), false)
  assert.equal(engine.toolRunning('thr-a'), false)
  assert.equal(engine.toolRunning(t2), true)
  assert.equal(engine.toolRunning('thr-b'), true)

  // turn/completed on thr-a must leave thr-b running.
  engine.onNotice('turn/completed', { threadId: 'thr-a', turn: { id: 'ua', status: 'completed' } })
  assert.equal(engine.toolRunning('thr-b'), true)

  engine.onNotice('turn/completed', { threadId: 'thr-b', turn: { id: 'ub', status: 'completed' } })
  assert.equal(engine.toolRunning('thr-b'), false)
})

test('codex watchdog: active tool extends silence timeout to activeToolCloseMs and item/completed restores idleCloseMs', async (t) => {
  const idleCloseMs = 500
  const activeToolCloseMs = 3_000
  const clock = makeFakeClock()
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-codex-watchdog-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))

  const records = {}
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    idleCloseMs,
    activeToolCloseMs,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => new CodexEngine(route, { ...spec, command: process.execPath, args: [FAKE_CODEX] }, { findExecutable: path => path }),
    record: id => records[id],
    saveRecord: (id, rec) => { records[id] = rec },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const makeReq = (sessionId, msgId) => ({
    sessionId,
    provider: 'local-codex-cli',
    model: 'gpt-5.1-codex',
    messages: [{ id: msgId, role: 'user', content: [{ type: 'text', text: 'hold' }], source: { kind: 'user' } }],
    tools: [],
  })

  // Case 1: Active commandExecution survives past idleCloseMs and stalls only at activeToolCloseMs.
  const outcome1 = (async () => {
    const chunks = []
    try {
      for await (const chunk of adapter.stream(makeReq('s-active', 'm1'))) chunks.push(chunk)
      return { chunks }
    } catch (error) {
      return { chunks, error }
    }
  })()

  for (let attempt = 0; adapter.live.get('s-active')?.engineSession?.turnId === undefined && attempt < 300; attempt += 1) await delay(10)
  const live1 = adapter.live.get('s-active')
  assert.ok(live1?.engineSession?.turnId !== undefined)
  live1.engine.onNotice('item/started', {
    threadId: live1.engineSession.threadId,
    turnId: live1.engineSession.turnId,
    item: { id: 'long-cmd', type: 'commandExecution', command: 'npm run build' },
  })
  await flushPump()
  assert.equal(live1.engine.toolRunning(live1.engineSession), true)

  clock.advance(activeToolCloseMs - 1)
  assert.equal(adapter.live.has('s-active'), true, 'active Codex tool must stay alive past idleCloseMs up to activeToolCloseMs')
  clock.advance(1)
  const err1 = (await outcome1).error
  assert.equal(err1?.code, 'LOCAL_AGENT_EXIT')
  assert.match(err1?.message ?? '', /stalled/)

  // Case 2: Completing the tool during grace restores idleCloseMs via { type: 'idle' }.
  const outcome2 = (async () => {
    const chunks = []
    try {
      for await (const chunk of adapter.stream(makeReq('s-restore', 'm2'))) chunks.push(chunk)
      return { chunks }
    } catch (error) {
      return { chunks, error }
    }
  })()

  for (let attempt = 0; adapter.live.get('s-restore')?.engineSession?.turnId === undefined && attempt < 300; attempt += 1) await delay(10)
  const live2 = adapter.live.get('s-restore')
  live2.engine.onNotice('item/started', {
    threadId: live2.engineSession.threadId,
    turnId: live2.engineSession.turnId,
    item: { id: 'long-mcp', type: 'mcpToolCall', server: 'ext', tool: 'deploy' },
  })
  await flushPump()

  clock.advance(idleCloseMs)
  assert.equal(adapter.live.has('s-restore'), true, 'must survive first idle window while tool is active')

  const completedAt = clock.now()
  live2.engine.onNotice('item/completed', {
    threadId: live2.engineSession.threadId,
    turnId: live2.engineSession.turnId,
    item: { id: 'long-mcp', type: 'mcpToolCall' },
  })
  await flushPump()
  assert.equal(live2.engine.toolRunning(live2.engineSession), false)

  clock.advance(idleCloseMs - 1)
  assert.equal(adapter.live.has('s-restore'), true, 'must remain alive for full idleCloseMs after item/completed')
  clock.advance(1)
  const err2 = (await outcome2).error
  assert.equal(err2?.code, 'LOCAL_AGENT_EXIT')
  assert.match(err2?.message ?? '', /stalled/)
  assert.equal(clock.now() - completedAt, idleCloseMs, 'watchdog must close exactly idleCloseMs after tool completion')
})

test('P1-20: CodexEngine clears turnId on gone()/close(), canSteer rejects dead/peerless threads, and steer throws LOCAL_AGENT_EXIT', async (t) => {
  // 1. Real process exit (`gone()`) clears thread.turnId, flips canSteer false, and makes steer reject with LOCAL_AGENT_EXIT.
  const engine1 = makeCodexEngine([FAKE_CODEX])
  t.after(() => engine1.close({ forceKillAfterMs: 500 }))
  const thread1 = await engine1.open('s-exit', { cwd: tmpdir() })
  engine1.activateTurn(thread1, 'turn-exit-1')
  assert.equal(engine1.canSteer(thread1), true)

  const died = new Promise(resolve => engine1.child.once('exit', resolve))
  engine1.child.kill('SIGKILL')
  await died
  assert.equal(thread1.dead, true)
  assert.equal(thread1.turnId, undefined, 'gone() must clear thread.turnId')
  assert.equal(engine1.peer, undefined)
  assert.equal(engine1.canSteer(thread1), false, 'canSteer must return false after gone()')
  await assert.rejects(
    () => engine1.steer(thread1, 'follow-up after exit'),
    error => error?.code === 'LOCAL_AGENT_EXIT',
    'steer() after gone() must reject with LOCAL_AGENT_EXIT instead of resolving silently',
  )

  // 2. `close()` clears thread.turnId and makes canSteer false + steer reject with LOCAL_AGENT_EXIT.
  const engine2 = makeCodexEngine([FAKE_CODEX])
  t.after(() => engine2.close({ forceKillAfterMs: 500 }))
  const thread2 = await engine2.open('s-close', { cwd: tmpdir() })
  engine2.activateTurn(thread2, 'turn-close-1')
  assert.equal(engine2.canSteer(thread2), true)
  await engine2.close({ forceKillAfterMs: 500 })
  assert.equal(thread2.dead, true)
  assert.equal(thread2.turnId, undefined, 'close() must clear thread.turnId')
  assert.equal(engine2.canSteer(thread2), false, 'canSteer must return false after close()')
  await assert.rejects(
    () => engine2.steer(thread2, 'follow-up after close'),
    error => error?.code === 'LOCAL_AGENT_EXIT',
  )

  // 3. Direct race window: peer cleared while turnId is still populated (or thread.dead === true while peer exists).
  const engine3 = makeCodexEngine([])
  const thread3 = engine3.threadFor('s-race')
  thread3.threadId = 'thr-race'
  thread3.turnId = 'turn-race-1'
  engine3.peer = undefined
  assert.equal(engine3.canSteer(thread3), false, 'canSteer must require a live peer')
  await assert.rejects(
    () => engine3.steer(thread3, 'race with missing peer'),
    error => error?.code === 'LOCAL_AGENT_EXIT',
    'steer() without peer must never silently resolve via optional chaining',
  )

  engine3.peer = new JsonRpcPeer(() => {})
  thread3.dead = true
  assert.equal(engine3.canSteer(thread3), false, 'canSteer must reject dead threads even with peer present')
  await assert.rejects(
    () => engine3.steer(thread3, 'race with dead thread'),
    error => error?.code === 'LOCAL_AGENT_EXIT',
  )

  // 4. Alive peer + alive thread with no active turn rejects as already ended.
  thread3.dead = false
  thread3.turnId = undefined
  assert.equal(engine3.canSteer(thread3), false)
  await assert.rejects(
    () => engine3.steer(thread3, 'after turn ended'),
    /already ended/,
  )
})

test('P1-20: adapter steer race when Codex process just exited never silently confirms or drops flushedContext', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-codex-steer-race-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const engine = makeCodexEngine([FAKE_CODEX])
  t.after(() => engine.close({ forceKillAfterMs: 500 }))
  const thread = await engine.open('s-steer-race', { cwd })
  engine.activateTurn(thread, 'turn-live-1')

  const records = {}
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    findExecutable: path => path,
    spawnEngine: () => engine,
    record: id => records[id],
    saveRecord: (id, rec) => { records[id] = rec },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => cwd,
    probeCwd: () => cwd,
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  const live = adapter.createLive({
    sessionId: 's-steer-race',
    route: 'local-codex-cli',
    spec: engine.engine,
    engine,
    record: { route: 'local-codex-cli', cliSessionId: thread.threadId, cwd, model: 'gpt-5.1-codex' },
    effectivePreset: 'workspace-write',
    model: 'gpt-5.1-codex',
  })
  live.engineSession = thread
  live.started = true
  live.state = 'running'
  live.handedBefore = 'msg-prev'
  adapter.live.set('s-steer-race', live)

  // Kill the Codex process so gone() fires while `live.dead` is still false (pump has not drained yet).
  const died = new Promise(resolve => engine.child.once('exit', resolve))
  engine.child.kill('SIGKILL')
  await died
  assert.equal(live.dead, false)
  assert.equal(thread.dead, true)
  assert.equal(thread.turnId, undefined)

  const stagedContext = [{ id: 'ctx-1', kind: 'note', text: 'do not drop me' }]
  let dispatched = false
  const result = await adapter.sendInput(live, [{ type: 'text', text: 'urgent steer' }], undefined, undefined, undefined, stagedContext, {
    onDispatch: () => { dispatched = true },
  })
  assert.equal(result.started, false, 'steer after process exit must never report started: true')
  assert.equal(dispatched, false, 'onDispatch must not fire when process has exited')
  assert.equal(live.turnConfirmed, false, 'turnConfirmed must remain false so rollbackUnread can recover')
  assert.deepEqual(live.flushedContext, stagedContext, 'flushedContext must stay intact for rollback')
  assert.equal(live.handedBefore, 'msg-prev', 'handedBefore must not be cleared on failed steer')
  assert.equal(live.events.some(ev => ev.type === 'error' && ev.error?.code === 'LOCAL_AGENT_EXIT'), true, 'adapter must receive LOCAL_AGENT_EXIT error')
  assert.equal(engine.child, undefined, 'steer after exit must not respawn codex app-server')
  assert.equal(engine.peer, undefined, 'steer after exit must keep peer undefined')

  // Direct CodexEngine.prompt() on a dead or peerless thread must fail closed without respawning.
  await assert.rejects(
    () => engine.prompt(thread, [{ type: 'text', text: 'after exit' }]),
    error => error?.code === 'LOCAL_AGENT_EXIT',
  )
  assert.equal(engine.child, undefined, 'prompt() on dead thread must not respawn codex app-server')
  assert.equal(engine.peer, undefined)

  // Also simulate the exact race where canSteer() returned true just before gone() fired
  // (peer disappeared right before steer() executes, even before thread.dead flips).
  live.events.length = 0
  const origCanSteer = engine.canSteer.bind(engine)
  engine.canSteer = () => true
  thread.dead = false
  thread.turnId = 'stale-turn-id'
  try {
    const raceResult = await adapter.sendInput(live, [{ type: 'text', text: 'mid-race steer' }], undefined, undefined, undefined, stagedContext, {
      onDispatch: () => { dispatched = true },
    })
    assert.equal(raceResult.started, false, 'steer() must reject LOCAL_AGENT_EXIT instead of silently resolving')
    assert.equal(dispatched, false)
    assert.equal(live.turnConfirmed, false)
    assert.deepEqual(live.flushedContext, stagedContext)
    assert.equal(live.handedBefore, 'msg-prev')
    assert.equal(live.events.some(ev => ev.type === 'error' && ev.error?.code === 'LOCAL_AGENT_EXIT'), true)
    assert.equal(engine.child, undefined, 'mid-race peerless steer must not respawn codex app-server')
    assert.equal(engine.peer, undefined)
  } finally {
    thread.dead = true
    engine.canSteer = origCanSteer
  }
})

test('P2-15: cold Codex forkSession uses an isolated temporary engine, closes it in finally, and never races with askModels() or closeRoute()', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-codex-cold-fork-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const route = 'local-codex-cli'

  // 1. Cold fork success, undefined return, and thrown error all spawn isolated engines,
  // close them in finally, and never populate `adapter.engines`.
  {
    const records = new Map([
      ['parent-cold', { route, cliSessionId: 'thr-cold-1', cwd, model: 'o3' }],
    ])
    const spawned = []
    let mode = 'ok'
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => {
        const entry = { closed: 0, forkCalls: 0 }
        const fake = {
          forkSupported: undefined,
          async fork(sourceId) {
            entry.forkCalls += 1
            if (mode === 'ok') return { cliSessionId: `forked-${sourceId}` }
            if (mode === 'undefined') return undefined
            throw new Error('simulated fork failure')
          },
          async close() { entry.closed += 1 },
        }
        spawned.push(entry)
        return fake
      },
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const resOk = await adapter.forkSession('parent-cold', 'child-ok')
    assert.deepEqual(resOk, { cliSessionId: 'forked-thr-cold-1' })
    assert.equal(records.get('child-ok')?.cliSessionId, 'forked-thr-cold-1')
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].closed, 1, 'isolated cold fork engine must be closed on success')
    assert.equal(adapter.engines.size, 0, 'cold fork must not leak a persistent engine in adapter.engines')
    assert.equal(adapter.sideRequests.size, 0)

    mode = 'undefined'
    const resUndef = await adapter.forkSession('parent-cold', 'child-undef')
    assert.equal(resUndef, undefined)
    assert.equal(spawned.length, 2)
    assert.equal(spawned[1].closed, 1, 'isolated cold fork engine must be closed when fork returns undefined')
    assert.equal(adapter.engines.size, 0)
    assert.equal(adapter.sideRequests.size, 0)

    mode = 'throw'
    await assert.rejects(() => adapter.forkSession('parent-cold', 'child-err'), /simulated fork failure/)
    assert.equal(spawned.length, 3)
    assert.equal(spawned[2].closed, 1, 'isolated cold fork engine must be closed when fork throws')
    assert.equal(adapter.engines.size, 0)
    assert.equal(adapter.sideRequests.size, 0)
  }

  // 2. Concurrent `askModels()` finishing mid-cold-fork closes only the shared probe engine,
  // never interfering with the cold fork's isolated engine.
  {
    const records = new Map([
      ['parent-cold', { route, cliSessionId: 'thr-cold-2', cwd, model: 'o3' }],
    ])
    const forkGate = Promise.withResolvers()
    const forkStarted = Promise.withResolvers()
    const engines = []
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => {
        const state = { closed: 0, kind: undefined }
        const fake = {
          forkSupported: undefined,
          async listModels() {
            state.kind = 'probe'
            return [{ id: 'gpt-5.1-codex', name: 'GPT-5.1 Codex' }]
          },
          async fork(sourceId) {
            state.kind = 'fork'
            forkStarted.resolve()
            await forkGate.promise
            if (state.closed > 0) throw new Error('isolated fork engine was prematurely closed by askModels')
            return { cliSessionId: `forked-${sourceId}` }
          },
          async close() { state.closed += 1 },
        }
        engines.push(state)
        return fake
      },
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const forkPromise = adapter.forkSession('parent-cold', 'child-concurrent')
    await forkStarted.promise

    // Run askModels() to completion while forkSession() is in flight.
    const models = await adapter.askModels(route)
    assert.equal(models.length, 1)
    assert.equal(engines.length, 2, 'forkSession and askModels must use separate engines')
    const forkEngine = engines.find(e => e.kind === 'fork')
    const probeEngine = engines.find(e => e.kind === 'probe')
    assert.equal(probeEngine.closed, 1, 'askModels closes its own shared engine when done')
    assert.equal(forkEngine.closed, 0, 'askModels must NOT close the isolated fork engine')

    forkGate.resolve()
    const forked = await forkPromise
    assert.deepEqual(forked, { cliSessionId: 'forked-thr-cold-2' })
    assert.equal(forkEngine.closed, 1, 'forkSession closes its isolated engine in finally')
  }

  // 3. `closeRoute()` mid-cold-fork closes the isolated engine and suppresses stale record writes.
  {
    const records = new Map([
      ['parent-cold', { route, cliSessionId: 'thr-cold-3', cwd, model: 'o3' }],
    ])
    const forkGate = Promise.withResolvers()
    const forkStarted = Promise.withResolvers()
    let closedCount = 0
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => ({
        forkSupported: undefined,
        async fork(sourceId) {
          forkStarted.resolve()
          await forkGate.promise
          return { cliSessionId: `late-forked-${sourceId}` }
        },
        async close() {
          closedCount += 1
          forkGate.resolve()
        },
      }),
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const forkPromise = adapter.forkSession('parent-cold', 'child-aborted')
    await forkStarted.promise
    await adapter.closeRoute(route, 'identity switched')
    const forked = await forkPromise
    assert.equal(forked, undefined, 'aborted cold fork must return undefined')
    assert.equal(records.has('child-aborted'), false, 'aborted cold fork must not persist a stale record')
    assert.ok(closedCount >= 1, 'closeRoute must close the isolated fork engine')
    assert.equal(adapter.sideRequests.size, 0)
  }
})

test('P2-15 review: warm forkSession tracks sideRequests for closeRoute/closeLive and checks routeIdentityEpochs across cwdFor() and fork()', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-codex-warm-fork-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const codexRoute = 'local-codex-cli'
  const claudeRoute = 'local-claude-code'

  // 1. Warm Codex fork + concurrent closeRoute(): closeRoute aborts & awaits the warm fork,
  // closes the engine, and suppresses stale saveRecord even if fork() resolves late.
  {
    const records = new Map([
      ['parent-warm', { route: codexRoute, cliSessionId: 'thr-warm-1', cwd, model: 'o3' }],
    ])
    const forkGate = Promise.withResolvers()
    const forkStarted = Promise.withResolvers()
    let engineClosed = 0
    const warmEngine = {
      forkSupported: undefined,
      async fork(sourceId) {
        forkStarted.resolve()
        await forkGate.promise
        return { cliSessionId: `late-warm-${sourceId}` }
      },
      async close() {
        engineClosed += 1
        forkGate.resolve()
      },
    }
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => { throw new Error('warm fork must not spawn a new engine') },
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    adapter.live.set('parent-warm', {
      sessionId: 'parent-warm',
      route: codexRoute,
      spec: adapter.specOf(codexRoute),
      cliSessionId: 'thr-warm-1',
      cwd,
      model: 'o3',
      dead: false,
      engine: warmEngine,
      queue: [],
      pending: new Map(),
      waiters: [],
      events: [],
      pendingContext: [],
    })

    const forkPromise = adapter.forkSession('parent-warm', 'child-warm-aborted')
    await forkStarted.promise
    assert.equal(adapter.sideRequests.size, 1, 'warm fork must register in sideRequests while in flight')

    await adapter.closeRoute(codexRoute, 'identity switched')
    const forked = await forkPromise
    assert.equal(forked, undefined, 'warm fork invalidated by closeRoute must return undefined')
    assert.equal(records.has('child-warm-aborted'), false, 'warm fork invalidated by closeRoute must not persist stale record')
    assert.ok(engineClosed >= 1)
    assert.equal(adapter.sideRequests.size, 0)
  }

  // 2. Warm Codex fork + identity epoch bump (gateRoute acquired & released mid-fork) suppresses saveRecord
  // while leaving the still-live parent engine open.
  {
    const records = new Map([
      ['parent-epoch', { route: codexRoute, cliSessionId: 'thr-epoch-1', cwd, model: 'o3' }],
    ])
    const forkGate = Promise.withResolvers()
    const forkStarted = Promise.withResolvers()
    let engineClosed = 0
    const warmEngine = {
      forkSupported: undefined,
      async fork(sourceId) {
        forkStarted.resolve()
        await forkGate.promise
        return { cliSessionId: `epoch-stale-${sourceId}` }
      },
      async close() { engineClosed += 1 },
    }
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => { throw new Error('warm fork must not spawn') },
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    adapter.live.set('parent-epoch', {
      sessionId: 'parent-epoch',
      route: codexRoute,
      spec: adapter.specOf(codexRoute),
      cliSessionId: 'thr-epoch-1',
      cwd,
      model: 'o3',
      dead: false,
      engine: warmEngine,
      queue: [],
      pending: new Map(),
      waiters: [],
      events: [],
      pendingContext: [],
    })

    const forkPromise = adapter.forkSession('parent-epoch', 'child-epoch-stale')
    await forkStarted.promise
    // Acquire and immediately release gateRoute — bumps routeIdentityEpochs without calling closeRoute.
    const release = adapter.gateRoute(codexRoute)
    release()
    forkGate.resolve()
    const forked = await forkPromise
    assert.equal(forked, undefined, 'warm fork whose routeIdentityEpoch advanced mid-RPC must return undefined')
    assert.equal(records.has('child-epoch-stale'), false, 'must not saveRecord after routeIdentityEpoch changed')
    assert.equal(engineClosed, 0, 'still-live parent engine must NOT be closed by warm fork finally')
    assert.equal(adapter.sideRequests.size, 0)
  }

  // 3. Warm Codex fork + concurrent closeLive(parent): closeLive defers engine.close() while fork is
  // in flight (via engineInUse/sideRequests), fork succeeds, then finally closes the orphaned engine.
  {
    const records = new Map([
      ['parent-idle', { route: codexRoute, cliSessionId: 'thr-idle-1', cwd, model: 'o3' }],
    ])
    const forkGate = Promise.withResolvers()
    const forkStarted = Promise.withResolvers()
    let engineClosed = 0
    let closedDuringFork = false
    const warmEngine = {
      forkSupported: undefined,
      async fork(sourceId) {
        forkStarted.resolve()
        await forkGate.promise
        closedDuringFork = engineClosed > 0
        return { cliSessionId: `forked-surviving-${sourceId}` }
      },
      async close() { engineClosed += 1 },
    }
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => { throw new Error('warm fork must not spawn') },
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const liveParent = adapter.createLive({
      sessionId: 'parent-idle',
      route: codexRoute,
      spec: adapter.specOf(codexRoute),
      engine: warmEngine,
      record: records.get('parent-idle'),
      effectivePreset: 'workspace-write',
      model: 'o3',
    })
    adapter.live.set('parent-idle', liveParent)

    const forkPromise = adapter.forkSession('parent-idle', 'child-surviving')
    await forkStarted.promise

    // Idle-close parent while warm fork RPC is in flight.
    await adapter.closeLive(liveParent, { idle: true })
    assert.equal(liveParent.dead, true)
    assert.equal(engineClosed, 0, 'closeLive must NOT kill parent engine while warm fork holds sideRequests')

    forkGate.resolve()
    const forked = await forkPromise
    assert.equal(closedDuringFork, false)
    assert.deepEqual(forked, { cliSessionId: 'forked-surviving-thr-idle-1' })
    assert.equal(records.get('child-surviving')?.cliSessionId, 'forked-surviving-thr-idle-1')
    assert.equal(engineClosed, 1, 'warm fork finally must close the orphaned engine once parent is dead')
    assert.equal(adapter.sideRequests.size, 0)
  }

  // 4. `await cwdFor(toId)` race: identity switch (gateRoute/closeRoute) landing during cwdFor()
  // aborts both Codex (before spawnEngine) and Claude (before saveRecord).
  {
    const records = new Map([
      ['parent-cwd-codex', { route: codexRoute, cliSessionId: 'thr-cwd-1', model: 'o3' }],
      ['parent-cwd-claude', { route: claudeRoute, cliSessionId: 'cli-cwd-1', model: 'sonnet' }],
    ])
    let spawnCount = 0
    let cwdGate = Promise.withResolvers()
    let cwdStarted = Promise.withResolvers()
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/cli',
      spawnEngine: () => { spawnCount += 1; return { async fork() { return { cliSessionId: 'should-not-run' } }, async close() {} } },
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => {
        cwdStarted.resolve()
        await cwdGate.promise
        return cwd
      },
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    // Codex cwdFor race: gateRoute bumped & released while cwdFor() awaits.
    const codexP = adapter.forkSession('parent-cwd-codex', 'child-cwd-codex')
    await cwdStarted.promise
    const releaseCodex = adapter.gateRoute(codexRoute)
    releaseCodex()
    cwdGate.resolve()
    assert.equal(await codexP, undefined, 'Codex fork invalidated during cwdFor() must return undefined')
    assert.equal(spawnCount, 0, 'Codex fork invalidated during cwdFor() must never spawn an engine')
    assert.equal(records.has('child-cwd-codex'), false)

    // Claude cwdFor race: closeRoute runs while cwdFor() awaits.
    cwdGate = Promise.withResolvers()
    cwdStarted = Promise.withResolvers()
    const claudeP = adapter.forkSession('parent-cwd-claude', 'child-cwd-claude')
    await cwdStarted.promise
    await adapter.closeRoute(claudeRoute, 'identity switched')
    cwdGate.resolve()
    assert.equal(await claudeP, undefined, 'Claude fork invalidated during cwdFor() must return undefined')
    assert.equal(records.has('child-cwd-claude'), false, 'Claude fork invalidated during cwdFor() must not saveRecord')

    // 5a. Concurrent unsupported marking during cwdFor() skips spawning a cold Codex engine.
    cwdGate = Promise.withResolvers()
    cwdStarted = Promise.withResolvers()
    const skipP = adapter.forkSession('parent-cwd-codex', 'child-cwd-skip')
    await cwdStarted.promise
    adapter.forkUnsupportedRoutes.add(codexRoute)
    cwdGate.resolve()
    assert.equal(await skipP, undefined)
    assert.equal(spawnCount, 0, 'cold Codex fork must re-check isForkUnsupported after cwdFor() before spawning')

    // 5b. closeRoute() clears forkUnsupportedRoutes and an aborted/invalidated in-flight fork cannot re-poison it.
    await adapter.closeRoute(codexRoute, 'profile switched')
    assert.equal(adapter.isForkUnsupported(codexRoute), false, 'closeRoute must clear forkUnsupportedRoutes')
    let forkStarted = Promise.withResolvers()
    let forkGate = Promise.withResolvers()
    const adapter2 = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/cli',
      spawnEngine: () => ({
        forkSupported: undefined,
        async fork() {
          forkStarted.resolve()
          await forkGate.promise
          this.forkSupported = false
          return undefined
        },
        async close() { forkGate.resolve() },
      }),
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter2.dispose())
    const staleForkP = adapter2.forkSession('parent-cwd-codex', 'child-stale-poison', { cwd })
    await forkStarted.promise
    await adapter2.closeRoute(codexRoute, 'switched to newer codex profile')
    assert.equal(await staleForkP, undefined)
    assert.equal(adapter2.isForkUnsupported(codexRoute), false, 'invalidated in-flight fork must not re-poison forkUnsupportedRoutes')
  }
})

test('P2-15/P1-20 review P2s: forkSession forwards abort signal to CodexEngine.fork and steer checks peer before beforeDispatch(true)', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-codex-p2-guards-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const codexRoute = 'local-codex-cli'

  // 1. forkSession passes request.controller.signal to engine.fork and closeRoute() aborts it.
  {
    const records = new Map([
      ['parent-sig', { route: codexRoute, cliSessionId: 'thr-sig-1', cwd, model: 'o3' }],
    ])
    let receivedSignal
    const forkStarted = Promise.withResolvers()
    const adapter = new LocalAgentAdapter({
      customAgents: () => [],
      findExecutable: () => '/bin/codex',
      spawnEngine: () => ({
        forkSupported: undefined,
        async fork(_sourceId, _toId, opts) {
          receivedSignal = opts?.signal
          forkStarted.resolve()
          await new Promise((resolve) => {
            if (receivedSignal?.aborted) resolve()
            else receivedSignal?.addEventListener('abort', resolve, { once: true })
          })
          return undefined
        },
        async close() {},
      }),
      record: sid => records.get(sid),
      saveRecord: (sid, rec) => records.set(sid, rec),
      presetFor: () => 'workspace-write',
      cwdFor: async () => cwd,
      probeCwd: () => cwd,
      toolsFor: () => [],
    })
    t.after(() => adapter.dispose())

    const forkP = adapter.forkSession('parent-sig', 'child-sig', { cwd })
    await forkStarted.promise
    assert.ok(receivedSignal instanceof AbortSignal, 'forkSession must forward AbortSignal to engine.fork')
    assert.equal(receivedSignal.aborted, false)

    await adapter.closeRoute(codexRoute, 'config changed')
    assert.equal(receivedSignal.aborted, true, 'closeRoute must abort the signal passed to engine.fork')
    assert.equal(await forkP, undefined)
    assert.equal(records.has('child-sig'), false)
  }

  // 2. CodexEngine.fork() aborts promptly during ensure() and during peer.request('thread/fork') without poisoning forkSupported.
  {
    const ensureGate = Promise.withResolvers()
    const engineEnsure = makeCodexEngine([])
    engineEnsure.ensure = () => ensureGate.promise
    const ctrlEnsure = new AbortController()
    const ensureForkP = engineEnsure.fork('thr-ensure-1', 'child-ensure-1', { cwd, signal: ctrlEnsure.signal })
    ctrlEnsure.abort(new Error('cancelled during ensure'))
    assert.equal(await ensureForkP, undefined)
    assert.equal(engineEnsure.forkSupported, undefined, 'aborted ensure() must not mark forkSupported false')
    ensureGate.reject(new Error('late ensure failure'))

    const engineRpc = makeCodexEngine([])
    const fakePeer = new JsonRpcPeer(() => {})
    engineRpc.peer = fakePeer
    engineRpc.ensure = async () => fakePeer
    const ctrlRpc = new AbortController()
    const rpcForkP = engineRpc.fork('thr-rpc-1', 'child-rpc-1', { cwd, signal: ctrlRpc.signal })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(fakePeer.pending.size, 1, 'thread/fork RPC should be pending before abort')
    ctrlRpc.abort(new Error('cancelled during thread/fork'))
    assert.equal(await rpcForkP, undefined)
    assert.equal(fakePeer.pending.size, 0, 'aborted thread/fork must remove pending RPC entry')
    assert.equal(engineRpc.forkSupported, undefined, 'aborted thread/fork must not mark forkSupported false')
  }

  // 3. CodexEngine.steer() guards peer/threadDetached before invoking beforeDispatch(true).
  {
    const engine = makeCodexEngine([])
    const fakePeer = new JsonRpcPeer(() => {})
    engine.peer = fakePeer
    const thread = engine.threadFor('s-steer-order')
    thread.threadId = 'thr-order-1'
    thread.peer = fakePeer
    Object.defineProperty(thread, 'turnId', {
      configurable: true,
      get() {
        engine.peer = undefined
        return 'turn-order-1'
      },
    })

    const calls = []
    await assert.rejects(
      () => engine.steer(thread, 'detached between guards', {
        beforeDispatch(committed) {
          calls.push(Boolean(committed))
        },
      }),
      error => error?.code === 'LOCAL_AGENT_EXIT',
    )
    assert.deepEqual(calls, [false], 'beforeDispatch(true) must not run when peer disappeared before commit guard')
  }
})
