// #4447: CodeBuddy ACP binds one project directory per process and stalls
// subsequent turns on prior sessions if the same process ever receives a second
// session/new (e.g. a second Bot in a group chat, a concurrent DM, or a model
// catalog probe). Isolating each session and cwd in its own process eliminates
// the shared-process corruption without disturbing sibling sessions.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { ENGINES } from '../src/host/local-agents/engines.js'

const FAKE_ACP = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

function options(sessionId, messages, { signal } = {}) {
  return {
    provider: 'local-codebuddy',
    model: 'default',
    sessionId,
    messages,
    tools: [{ name: 'message_bot' }],
    signal: signal ?? AbortSignal.timeout(15_000),
  }
}

async function collect(stream) {
  let text = ''
  const calls = []
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') calls.push(chunk.block)
  }
  return { text, calls }
}

function readRecords(recordFile) {
  const raw = readFileSync(recordFile, 'utf8').trim()
  if (raw === '') return []
  return raw.split('\n').map(line => JSON.parse(line))
}

function makeCodeBuddyAdapter(t, { cwdFor, probeCwd, recordFile, records = {}, tempDirs = [] }) {
  const spawned = []
  const acpArgs = [
    FAKE_ACP,
    '--no-session-close',
    '--stall-prior-on-second-session',
    ...(recordFile ? ['--record', recordFile] : []),
  ]
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => {
      const engine = new AcpEngine(
        route,
        { ...spec, command: process.execPath, commands: undefined, args: acpArgs },
        { findExecutable: path => path },
      )
      spawned.push(engine)
      return engine
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    cwdFor,
    probeCwd,
    toolsFor: () => [{ name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: { bot: { type: 'string' }, text: { type: 'string' } } } }],
  })
  t.after(async () => {
    await adapter.dispose()
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
  return { adapter, spawned, records }
}

function createTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

function parseReportedCwd(text) {
  const match = text.match(/cwd:\s*(.+?);\s*effort:/)
  assert.ok(match, `expected show-state cwd output, got: ${text}`)
  return realpathSync(match[1])
}

async function waitExit(child) {
  if (child.exitCode === null && child.signalCode === null) {
    await once(child, 'exit', { signal: AbortSignal.timeout(5_000) })
  }
}

test('CodeBuddy engine declares per-cwd and per-session process isolation (#4447)', () => {
  const spec = ENGINES['local-codebuddy']
  assert.equal(spec.cwdPerProcess, true)
  assert.equal(spec.sessionPerProcess, true)
})

test('CodeBuddy group-chat multi-Bot sessions stay isolated across multi-turn dialogue (#4447)', async (t) => {
  const groupDir = createTempDir('dsb-cb-group-')
  const traceDir = createTempDir('dsb-cb-trace-')
  const recordFile = join(traceDir, 'rpc.jsonl')
  const { adapter, spawned } = makeCodeBuddyAdapter(t, {
    cwdFor: async () => groupDir,
    probeCwd: () => groupDir,
    recordFile,
    tempDirs: [groupDir, traceDir],
  })

  const send = (sessionId, messages) => collect(adapter.stream(
    options(sessionId, messages, { signal: AbortSignal.timeout(15_000) }),
  ))

  const a1 = [user('a1', 'botA-t1')]
  const b1 = [user('b1', 'botB-t1')]
  assert.match((await send('group-bot-a', a1)).text, /botA-t1/)
  assert.match((await send('group-bot-b', b1)).text, /botB-t1/)

  // Turn 2 and Turn 3 on both Bots must complete without stalling (real CodeBuddy
  // stalls Turn 2 on bot A whenever bot B's session/new ran in the same process).
  const a2 = [...a1, user('a2', 'botA-t2')]
  const b2 = [...b1, user('b2', 'botB-t2')]
  const [resA2, resB2] = await Promise.all([
    send('group-bot-a', a2),
    send('group-bot-b', b2),
  ])
  assert.match(resA2.text, /botA-t2/)
  assert.match(resB2.text, /botB-t2/)

  const a3 = [...a2, user('a3', 'count-sessions')]
  const b3 = [...b2, user('b3', 'count-sessions')]
  assert.equal((await send('group-bot-a', a3)).text, 'sessions: 1')
  assert.equal((await send('group-bot-b', b3)).text, 'sessions: 1')

  // Every spawned process received strictly one session/new, and each session
  // owns its own warm worker/PID/cwd/MCP bridge.
  const sessionNewsByPid = new Map()
  for (const entry of readRecords(recordFile)) {
    if (entry.method === 'session/new') {
      sessionNewsByPid.set(entry.pid, (sessionNewsByPid.get(entry.pid) ?? 0) + 1)
    }
  }
  assert.equal(sessionNewsByPid.size, 2)
  for (const [pid, count] of sessionNewsByPid) {
    assert.equal(count, 1, `process ${pid} must receive at most one session/new`)
  }

  const engine = spawned[0]
  const liveA = adapter.live.get('group-bot-a')
  const liveB = adapter.live.get('group-bot-b')
  const workerA = engine.workerOf(liveA.engineSession)
  const workerB = engine.workerOf(liveB.engineSession)
  assert.ok(workerA && workerB, 'each session must own a dedicated ACP worker')
  assert.equal(engine.workers.size, 2)
  assert.notEqual(workerA.child.pid, workerB.child.pid)
  assert.equal(workerA.engine.spawnCwd, groupDir)
  assert.equal(workerB.engine.spawnCwd, groupDir)
  assert.equal(workerA.keepWarm, false)
  assert.equal(workerB.keepWarm, false)
  assert.notEqual(liveA.mcp.url, liveB.mcp.url)
})

test('CodeBuddy model probe and ephemeral open use disposable workers without stalling active sessions (#4447)', async (t) => {
  const workDir = createTempDir('dsb-cb-probe-')
  const traceDir = createTempDir('dsb-cb-probe-trace-')
  const recordFile = join(traceDir, 'rpc.jsonl')
  const { adapter, spawned } = makeCodeBuddyAdapter(t, {
    cwdFor: async () => workDir,
    probeCwd: () => workDir,
    recordFile,
    tempDirs: [workDir, traceDir],
  })

  const send = (sessionId, messages) => collect(adapter.stream(
    options(sessionId, messages, { signal: AbortSignal.timeout(15_000) }),
  ))

  const turn1 = [user('m1', 'probe-t1')]
  assert.match((await send('s-active', turn1)).text, /probe-t1/)

  const engine = spawned[0]
  const live = adapter.live.get('s-active')
  const activeWorker = engine.workerOf(live.engineSession)
  assert.ok(activeWorker, 'active session must run in a worker')
  const activePid = activeWorker.child.pid

  // Probing models while a session is live must spin up a separate disposable
  // worker instead of sending session/new into the active conversation worker.
  const origProbe = activeWorker.probeOnOwnPeer
  activeWorker.probeOnOwnPeer = () => { throw new Error('probe reused active CodeBuddy worker') }
  let models
  try {
    models = await engine.listModels({ cwd: workDir })
  } finally {
    activeWorker.probeOnOwnPeer = origProbe
  }
  assert.ok(models.length >= 2)
  assert.equal(engine.probeWorkers.size, 0)
  assert.equal(engine.workers.size, 1)

  // Ephemeral side-opens (e.g. ask()) must also isolate and exit cleanly on close.
  const side = await engine.open('ephemeral-side', { cwd: workDir, ephemeral: true })
  const sideWorker = engine.workerOf(side)
  assert.ok(sideWorker)
  assert.notEqual(sideWorker.child.pid, activePid)
  const sideChild = sideWorker.child
  await engine.closeSession(side)
  await waitExit(sideChild)
  assert.equal(engine.workers.size, 1)

  // Active session must still complete Turn 2 & Turn 3 on its original worker.
  const turn2 = [...turn1, user('m2', 'probe-t2')]
  assert.match((await send('s-active', turn2)).text, /probe-t2/)
  const turn3 = [...turn2, user('m3', 'count-sessions')]
  assert.equal((await send('s-active', turn3)).text, 'sessions: 1')
  assert.equal(engine.workerOf(adapter.live.get('s-active').engineSession).child.pid, activePid)

  const sessionNews = readRecords(recordFile).filter(entry => entry.method === 'session/new')
  const pids = new Set(sessionNews.map(entry => entry.pid))
  assert.equal(pids.size, 3, 'active session, model probe, and ephemeral open must use 3 distinct PIDs')
  assert.equal(sessionNews.filter(entry => entry.pid === activePid).length, 1)
})

test('CodeBuddy isolates per-session cwd, closes only the target process, and honors cwd changes on reopen (#4447)', async (t) => {
  const dirA = createTempDir('dsb-cb-dir-a-')
  const dirB = createTempDir('dsb-cb-dir-b-')
  const cwds = { sA: dirA, sB: dirB }
  const { adapter, spawned } = makeCodeBuddyAdapter(t, {
    cwdFor: async sessionId => cwds[sessionId] ?? dirA,
    probeCwd: () => dirA,
    tempDirs: [dirA, dirB],
  })

  const send = (sessionId, messages) => collect(adapter.stream(
    options(sessionId, messages, { signal: AbortSignal.timeout(15_000) }),
  ))

  const a1 = [user('a1', 'show-state')]
  const b1 = [user('b1', 'show-state')]
  assert.equal(parseReportedCwd((await send('sA', a1)).text), dirA)
  assert.equal(parseReportedCwd((await send('sB', b1)).text), dirB)

  const engine = spawned[0]
  const liveA = adapter.live.get('sA')
  const liveB = adapter.live.get('sB')
  const workerA = engine.workerOf(liveA.engineSession)
  const workerB = engine.workerOf(liveB.engineSession)
  assert.ok(workerA && workerB)
  assert.notEqual(workerA.child.pid, workerB.child.pid)
  assert.equal(workerA.engine.spawnCwd, dirA)
  assert.equal(workerB.engine.spawnCwd, dirB)

  // Closing sA exits only sA's child process; sB keeps running on its own PID.
  const childA = workerA.child
  const childB = workerB.child
  await adapter.closeLive(liveA, { idle: true })
  await waitExit(childA)
  assert.equal(engine.workers.size, 1)
  assert.equal(childB.exitCode, null)
  assert.equal(childB.signalCode, null)

  const b2 = [...b1, user('b2', 'show-state')]
  assert.equal(parseReportedCwd((await send('sB', b2)).text), dirB)
  assert.equal(engine.workerOf(adapter.live.get('sB').engineSession).child.pid, childB.pid)

  // Switching sA's folder and sending the next turn starts a fresh worker in dirB.
  cwds.sA = dirB
  const a2 = [...a1, user('a2', 'show-state')]
  assert.equal(parseReportedCwd((await send('sA', a2)).text), dirB)
  const nextWorkerA = engine.workerOf(adapter.live.get('sA').engineSession)
  assert.ok(nextWorkerA)
  assert.notEqual(nextWorkerA.child.pid, childA.pid)
  assert.notEqual(nextWorkerA.child.pid, childB.pid)
  assert.equal(nextWorkerA.engine.spawnCwd, dirB)
  assert.equal(engine.workers.size, 2)

  await adapter.closeLive(adapter.live.get('sA'), { idle: true })
  await adapter.closeLive(adapter.live.get('sB'), { idle: true })
  assert.equal(engine.workers.size, 0)
})
