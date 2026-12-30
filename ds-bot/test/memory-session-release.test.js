// Unit tests for memory.js rt.onSessionReleased dual-track reclamation
// (idle-unload volatile cache eviction vs permanent release including renewGen)
// and in-flight sectionForAsync() fencing.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { OWN_HEADING, memoryRules, teamRule } from '../src/host/memory-copy.js'
import { fakeContext } from './fake-ctx.js'

const fsPromises = createRequire(import.meta.url)('node:fs/promises')

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', model: 'deepseek/v4', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Writer', model: 'deepseek/v4', instructions: '', createdAt: 2 },
    b3: { id: 'b3', sessionId: 'b3', name: 'Coder', role: 'Coder', model: 'deepseek/v4', instructions: '', createdAt: 3, segments: [{ sessionId: 'b3-part-1', endedAt: 1 }] },
  },
  rooms: {
    r1: {
      id: 'r1',
      name: 'Launch',
      named: true,
      members: ['b2', 'b3'],
      admin: 'b3',
      mode: 'everyone',
      notice: '',
      sessions: { b2: 'g2', b3: 'g3' },
      seq: 1,
      log: [],
    },
  },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function start({ team = TEAM } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mem-rel-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }),
    },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId, seq: 1 } } }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessions: { messageProjections: [] },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const rt = createRuntime(ctx, {
    home,
    memoryReview: false,
    memoryReviewCatchupDelayMs: 600_000,
  })
  const section = sessionId => ctx.sections.get('bot-memory').text({ agent: { id: sessionId } })
  const runPreStep = async (sessionId, history = []) => {
    const step = ctx.listeners.get('agent/pre-step').find(listener => /memoryUpdate/.test(String(listener)))
    const agent = { id: sessionId, session: { deriveMessages: () => history } }
    return step({ agent, messages: [], step: 1, signal: AbortSignal.timeout(10_000) }, async () => ({ kind: 'enter', messages: [] }))
  }
  let disposed = false
  const stop = async () => {
    if (disposed) return
    disposed = true
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  return { ctx, home, rt, section, runPreStep, stop }
}

// Tracks every Map instance that receives `.set(key, ...)` matching `matchKey`,
// without exposing any test-only seams on `rt`.
function trackMapsForKey(t, matchKey) {
  const captured = new Set()
  const origSet = Map.prototype.set
  Map.prototype.set = function (key, value) {
    if (matchKey(key)) captured.add(this)
    return origSet.call(this, key, value)
  }
  t.after(() => { Map.prototype.set = origSet })
  return captured
}

const waitFor = async (predicate, { timeoutMs = 2000, stepMs = 5 } = {}) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
  return predicate()
}

test('idle-unload clears volatile session caches while keeping disk files and renewGen, whereas permanent release clears renewGen too', async (t) => {
  const { home, rt, section, runPreStep, stop } = start()
  t.after(stop)
  await rt.load()

  const snapDir = join(home, 'memory', 'snapshots')
  mkdirSync(snapDir, { recursive: true })
  const snapFile = join(snapDir, 'g2.md')
  const seenFile = join(snapDir, 'g2.seen')

  // Track every Map in memory.js that stores state keyed by sessionId `g2` or its snapshot path.
  // Exclude session-lifecycle / roster owner maps already populated before this point.
  const maps = trackMapsForKey(t, key => key === 'g2' || key === snapFile)

  // Seed a legacy frozen snapshot (with current rules + OWN_HEADING) and `.seen` file, then
  // drive pre-step so `ownSnapshots`, `seenTimes`, `seenAtIds`, `groupSeen`, `noChangeMemoryUpdates`
  // and `frozen` are all populated.
  const baseRules = `# Your memory\n${memoryRules(false)}\n${teamRule(false, false, false)}`
  const legacyV1 = `${baseRules}\n\n${OWN_HEADING}\n- Legacy fact V1 [a1b2c3 · 2026-01-01]`
  const legacyV2 = `${baseRules}\n\n${OWN_HEADING}\n- Legacy fact V2 [a1b2c3 · 2026-01-02]`

  // 1) Populate ownSnapshots, seenTimes, seenAtIds, groupSeen, noChangeMemoryUpdates via pre-step.
  const firstStep = await runPreStep('g2', [])
  assert.ok(firstStep.messages.some(m => m.source?.kind === 'ds-bot-own-memory'))
  assert.ok(firstStep.messages.some(m => m.source?.kind === 'ds-bot-group-memory'))
  // Run a second pre-step with the committed snapshots in history so `noChangeMemoryUpdates` caches `g2`.
  await runPreStep('g2', firstStep.messages)

  // 2) Populate `renewGen` via `renewMemory('g2')` (which also unlinks disk snapshots),
  //    then re-populate volatile caches + `frozen` so both volatile caches and `renewGen` hold `g2`.
  rt.renewMemory('g2')
  writeFileSync(snapFile, legacyV1, 'utf8')
  writeFileSync(seenFile, new Date().toISOString(), 'utf8')
  assert.match(section('g2'), /Legacy fact V1/)
  // Confirm `frozen` caches legacyV1 even when disk changes to legacyV2.
  writeFileSync(snapFile, legacyV2, 'utf8')
  assert.match(section('g2'), /Legacy fact V1/)
  // Re-run pre-step (with legacy snapshot on disk, memoryUpdateAsync populates seenTimes + noChangeMemoryUpdates).
  await runPreStep('g2', firstStep.messages)

  // Identify the `renewGen` Map (integer generation value) vs volatile Maps.
  const sessionMaps = [...maps].filter(m => m.has('g2'))
  const renewGenMaps = sessionMaps.filter(m => typeof m.get('g2') === 'number')
  const volatileMaps = sessionMaps.filter(m => typeof m.get('g2') !== 'number')
  assert.equal(renewGenMaps.length, 1, 'expected exactly one renewGen Map holding numeric generation for g2')
  assert.ok(volatileMaps.length >= 3, `expected multiple volatile session Maps (frozen/seenTimes/noChangeMemoryUpdates/...), got ${volatileMaps.length}`)
  const [renewGenMap] = renewGenMaps

  // 3) `idle-unload` must evict ALL volatile caches, keep disk files, and keep `renewGen`.
  assert.equal(rt.releaseSession('g2', { reason: 'idle-unload', force: true }), true)
  for (const map of volatileMaps) {
    assert.equal(map.has('g2'), false, 'idle-unload must evict volatile session cache entry')
  }
  assert.equal(renewGenMap.has('g2'), true, 'idle-unload must preserve renewGen for reloadable session')
  assert.equal(existsSync(snapFile), true, 'idle-unload must not unlink snapshot .md on disk')
  assert.equal(existsSync(seenFile), true, 'idle-unload must not unlink .seen on disk')

  // Reloading reads the updated V2 snapshot from disk, proving `frozen` was evicted.
  assert.match(section('g2'), /Legacy fact V2/)
  assert.equal(volatileMaps.some(m => m.has('g2')), true)

  // 4) Permanent / non-idle release must evict ALL volatile caches AND `renewGen` without needing `renewMemory()`.
  assert.equal(rt.releaseSession('g2', { reason: 'part-switched', force: true }), true)
  for (const map of [...volatileMaps, renewGenMap]) {
    assert.equal(map.has('g2'), false, 'permanent release must evict all session Maps including renewGen')
  }
  assert.equal(existsSync(snapFile), true, 'onSessionReleased must not unlink snapshot files directly')
})

test('idle-unload preserves renewGen against a racing renewMemory() + in-flight sectionForAsync()', async (t) => {
  const { home, rt, section, runPreStep, stop } = start()
  t.after(stop)
  await rt.load()

  const snapDir = join(home, 'memory', 'snapshots')
  mkdirSync(snapDir, { recursive: true })
  const snapFile = join(snapDir, 'b2.md')
  const baseRules = `# Your memory\n${memoryRules(false)}\n${teamRule(false, false, false)}`
  const staleLegacy = `${baseRules}\n\n${OWN_HEADING}\n- Stale legacy fact [aa11bb · 2026-01-01]`
  writeFileSync(snapFile, staleLegacy, 'utf8')

  // Pause the async readFile of `b2.md` inside `sectionForAsync()`.
  let paused = false
  let releaseRead
  const readGate = new Promise(resolve => { releaseRead = resolve })
  const realReadFile = fsPromises.readFile
  fsPromises.readFile = async (path, ...args) => {
    if (String(path) === snapFile && !paused) {
      paused = true
      await readGate
    }
    return realReadFile(path, ...args)
  }
  syncBuiltinESMExports()
  const restoreReadFile = () => {
    fsPromises.readFile = realReadFile
    syncBuiltinESMExports()
  }

  try {
    // Start `agent/pre-step` -> `ownSnapshotAsync` -> `sectionForAsync('b2')`.
    const preStepPromise = runPreStep('b2', [])
    assert.equal(await waitFor(() => paused), true, 'expected sectionForAsync readFile to pause')

    // Renew memory (bumps renewGen and unlinks b2.md), then fire `idle-unload` BEFORE readFile completes.
    // If `idle-unload` wrongly deleted `renewGen`, `sectionForAsync` would see `0 === 0` and repopulate `frozen`.
    rt.renewMemory('b2')
    assert.equal(rt.releaseSession('b2', { reason: 'idle-unload', force: true }), true)

    releaseRead()
    await preStepPromise
  } finally {
    releaseRead?.()
    restoreReadFile()
  }

  // `frozen` must NOT have been repopulated with the stale legacy snapshot.
  assert.doesNotMatch(section('b2'), /Stale legacy fact/)
})

test('permanent release fences an in-flight sectionForAsync() without renewMemory() and drops renewGen once drained', async (t) => {
  const { home, rt, section, runPreStep, stop } = start()
  t.after(stop)
  await rt.load()

  const sid = 'b3-part-1'
  const snapDir = join(home, 'memory', 'snapshots')
  mkdirSync(snapDir, { recursive: true })
  const snapFile = join(snapDir, `${sid}.md`)
  const baseRules = `# Your memory\n${memoryRules(false)}\n${teamRule(false, true, false)}`
  const staleLegacy = `${baseRules}\n\n${OWN_HEADING}\n- In-flight legacy fact [cc22dd · 2026-01-01]`
  writeFileSync(snapFile, staleLegacy, 'utf8')

  // Identify the exact `renewGen` Map via a throwaway probe session before starting the race.
  const probeMaps = trackMapsForKey(t, key => key === '__renewgen-probe__')
  rt.renewMemory('__renewgen-probe__')
  const [renewGenMap] = [...probeMaps].filter(m => typeof m.get('__renewgen-probe__') === 'number')
  assert.ok(renewGenMap, 'expected renewGen Map to be captured via probe')
  rt.releaseSession('__renewgen-probe__', { reason: 'part-switched', force: true })
  assert.equal(renewGenMap.has('__renewgen-probe__'), false)

  let paused = false
  let releaseRead
  const readGate = new Promise(resolve => { releaseRead = resolve })
  const realReadFile = fsPromises.readFile
  fsPromises.readFile = async (path, ...args) => {
    if (String(path) === snapFile && !paused) {
      paused = true
      await readGate
    }
    return realReadFile(path, ...args)
  }
  syncBuiltinESMExports()
  const restoreReadFile = () => {
    fsPromises.readFile = realReadFile
    syncBuiltinESMExports()
  }

  const frozenLikeMaps = new Set()
  const origSet = Map.prototype.set
  Map.prototype.set = function (key, value) {
    if (key === sid && typeof value === 'string' && value.includes('In-flight legacy fact')) {
      frozenLikeMaps.add(this)
    }
    return origSet.call(this, key, value)
  }

  try {
    const preStepPromise = runPreStep(sid, [])
    assert.equal(await waitFor(() => paused), true, 'expected sectionForAsync readFile to pause')
    assert.equal(renewGenMap.has(sid), false, 'renewGen must start empty for sid before release')

    // Fire permanent release WITHOUT calling renewMemory() while sectionForAsync is mid-read.
    assert.equal(rt.releaseSession(sid, { reason: 'part-switched', force: true }), true)
    assert.equal(renewGenMap.has(sid), true, 'permanent release during in-flight sectionForAsync must install renewGen fence')

    // Remove the disk file so any stale legacy text returned by `section(sid)` could only come from `frozen`.
    rmSync(snapFile, { force: true })

    releaseRead()
    await rt.awaitSessionRelease(sid)
    await preStepPromise
  } finally {
    Map.prototype.set = origSet
    releaseRead?.()
    restoreReadFile()
  }

  assert.doesNotMatch(section(sid), /In-flight legacy fact/, 'permanent release must prevent in-flight sectionForAsync from repopulating frozen')
  assert.equal(frozenLikeMaps.size, 0, 'in-flight sectionForAsync must not write stale legacy text into frozen')
  assert.equal(renewGenMap.has(sid), false, 'after awaitSessionRelease drains, renewGen fence must be deleted')
})

test('permanent release across bot-deleted, room-deleted, task-archived, and archived clears renewGen even after renewMemory()', async (t) => {
  const { rt, stop } = start()
  t.after(stop)
  await rt.load()

  const sids = ['retired-bot-part', 'retired-room-part', 'retired-task-part', 'retired-archived-part']
  const reasons = ['bot-deleted', 'room-deleted', 'task-archived', 'archived']
  const maps = trackMapsForKey(t, key => sids.includes(key))

  for (const sid of sids) rt.renewMemory(sid)
  const renewGenMaps = [...maps].filter(m => sids.every(sid => typeof m.get(sid) === 'number'))
  assert.equal(renewGenMaps.length, 1, 'expected renewGen Map to track all renewed sessions')
  const [renewGenMap] = renewGenMaps

  for (let i = 0; i < sids.length; i += 1) {
    assert.equal(rt.releaseSession(sids[i], { reason: reasons[i], force: true }), true)
    assert.equal(renewGenMap.has(sids[i]), false, `reason=${reasons[i]} must delete renewGen entry`)
  }
})

test('pruneMemorySnapshots also sweeps orphaned renewGen entries for non-live sessions', async (t) => {
  const { rt, stop } = start()
  t.after(stop)
  await rt.load()

  const maps = trackMapsForKey(t, key => key === 'dead-orphan-sid' || key === 'b2')
  rt.renewMemory('dead-orphan-sid')
  rt.renewMemory('b2')

  const renewGenMaps = [...maps].filter(m => typeof m.get('dead-orphan-sid') === 'number')
  assert.equal(renewGenMaps.length, 1)
  const [renewGenMap] = renewGenMaps

  await rt.pruneMemorySnapshots()
  assert.equal(renewGenMap.has('dead-orphan-sid'), false, 'pruneMemorySnapshots must sweep non-live renewGen entries')
  assert.equal(renewGenMap.has('b2'), true, 'pruneMemorySnapshots must keep live session renewGen entries')
})
