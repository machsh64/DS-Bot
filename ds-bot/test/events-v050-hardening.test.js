// v0.5.0 Events Engine hardening regression suite (Fix-3):
//   P0-4  : Cold-start automatic recoverPendingDeliveries without manual recoverPending()
//   P1-12 : Watchdog & work watch ignore idle foreground work (fg:<botId>)
//   P1-13 : activeSessionCausal / activeBotCausal cleanup on turn/end, non-running status,
//           part rollover, session release / dispose, entity delete, and lease change
//   P1-14 : writeJsonAtomic uses replaceFileSync + lease check + syncDirSync;
//           failed disk writes never diverge in-memory watches / pendingDeliveries
//   P1-15 : deliverNow isolates deliverToTarget so post-delivery bookkeeping failures
//           never enqueue into DLQ or double-deliver on recovery
//   P1-16 : probeGithub pr_state overflow loop re-throws rateLimited/authFailed,
//           uses per-PR ETags, caps detail calls, and uses state=closed batch O(1)
//   P1-17 : replayDeadLetter preserves explicit config.match for push watches (live & deleted)
//   P2-03 : internal.js clears activeSessions on error/aborted/stopped/disposed/released,
//           prunes dead entities in pollWatchdogInner, and clears all maps in dispose()
//   P2-04 : handleTargetRemoved('bot', id) disables createdBy===id watches and purges contextQueue
//   P2-05 : probeFolder caps folderSnapshot on walk.truncated keeping current + newest unseen
//   P2-06 : probeHttp redacts URL query params / userinfo in events and errors
//   P2-07 : LRU touch on cache hits for seenMailUids, seenRssIds, and seenIssueIds
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import * as eventsMod from '../src/host/events/index.js'
import { redactUrlForBot, writeJsonAtomic } from '../src/host/events/router.js'
import * as ledgerMod from '../src/host/ledger.js'
import * as storeMod from '../src/host/store.js'
import { fakeContext } from './fake-ctx.js'

async function waitFor(predicate, { timeoutMs = 5_000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await delay(intervalMs)
  }
  return Boolean(predicate())
}

function startHttpServer(t, handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const baseUrl = `http://127.0.0.1:${addr.port}`
      t.after(() => new Promise(done => server.close(() => done())))
      resolve({ server, port: addr.port, baseUrl })
    })
    server.on('error', reject)
  })
}

function makeBaseTeam(workRoot) {
  const b1Dir = join(workRoot, 'ws-b1')
  const b2Dir = join(workRoot, 'ws-b2')
  mkdirSync(b1Dir, { recursive: true })
  mkdirSync(b2Dir, { recursive: true })
  return {
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1', workDir: b1Dir, instructions: '', createdAt: 1 },
      b2: { id: 'b2', name: 'Builder', role: 'Dev', sessionId: 'b2', workDir: b2Dir, instructions: '', createdAt: 2 },
      b3: { id: 'b3', name: 'Helper', role: 'Ops', sessionId: 'b3', instructions: '', createdAt: 3 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Core Team',
        named: true,
        members: ['b1', 'b2'],
        admin: 'b1',
        mode: 'everyone',
        sessions: { b1: 'g_b1', b2: 'g_b2' },
        log: [],
        seq: 0,
        createdAt: 5,
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 1,
    _dirs: { b1Dir, b2Dir },
  }
}

function createHost(t, { home, workRoot, seed, eventsConfig = {}, readOnly = false } = {}) {
  const ownsHome = !home
  const dir = home ?? mkdtempSync(join(tmpdir(), 'dsb-ev-v050-'))
  const wRoot = workRoot ?? mkdtempSync(join(tmpdir(), 'dsb-ev-v050-ws-'))
  const team = seed ?? makeBaseTeam(wRoot)
  if (ownsHome) {
    const clean = { ...team }
    delete clean._dirs
    writeFileSync(join(dir, 'state.json'), JSON.stringify(clean))
  }

  const ctx = fakeContext()
  const followups = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, requestHeader: () => undefined, snapshotEvents: () => [] },
        followup(msg, opts) {
          followups.push({ sessionId: id, msg, opts })
        },
        steer(msg, opts) {
          followups.push({ sessionId: id, msg, opts, steer: true })
        },
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }

  let botRoute
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (opts) => {
    if (opts.path === '/api/bot') botRoute = opts
    return origRegister(opts)
  }

  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async () => ({ ok: true }),
      resolveAgent: async (sid) => ({ agent: agentOf(sid) }),
      selectModel: async () => {},
      page: async () => ({ events: [], hasMore: false }),
    },
    sessions: { flush: async () => true },
  })
  const origGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : origGet(name))

  const rt = createRuntime(ctx, {
    home: dir,
    memoryReview: false,
    events: { disableTimers: true, ...eventsConfig },
  })
  if (readOnly) {
    rt.readOnly = () => 'Locked by another host'
    rt.teamWriteLease = () => null
  }

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    await rt.ledger?.flush?.()
    await ctx.dispose()
    if (ownsHome) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      if (!workRoot) rmSync(wRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  }
  t.after(dispose)

  const call = async (endpoint, payload = {}) => {
    const res = await botRoute.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }

  const runPreStep = async (sessionId, baseMessages = []) => {
    const listeners = ctx.listeners.get('agent/pre-step') ?? []
    let idx = 0
    const next = async () => {
      if (idx >= listeners.length) return { kind: 'proceed', messages: [...baseMessages] }
      const fn = listeners[idx++]
      return await fn({ agent: { id: sessionId, session: { id: sessionId } }, signal: { aborted: false } }, next)
    }
    return await next()
  }

  return { rt, ctx, home: dir, workRoot: wRoot, dirs: team._dirs, followups, call, runPreStep, dispose }
}

// =============================================================================
// P0-4: Cold-start auto-recovery WITHOUT manually calling rt.events.recoverPending()
// =============================================================================
test('P0-4: cold-start rt.load() automatically recovers pending deliveries, orphan events, and claimed one-shot watches without manual recoverPending()', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'dsb-p0-4-cold-'))
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-p0-4-cold-ws-'))
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const team = makeBaseTeam(workRoot)
  const cleanTeam = { ...team }
  delete cleanTeam._dirs
  writeFileSync(join(sharedHome, 'state.json'), JSON.stringify(cleanTeam))

  // Host 1: create a persistent watch + a one-shot watch, simulate crashes before delivery commits.
  const h1 = createHost(t, { home: sharedHome, workRoot, seed: team })
  const origResolve1 = h1.ctx.sessionController.resolveAgent
  let crashOnOneShot = false
  h1.ctx.sessionController.resolveAgent = async (sid) => {
    if (crashOnOneShot && sid === 'b2') {
      const err = new Error('Simulated crash after one-shot claim')
      err.code = 'ELOCKLOST'
      throw err
    }
    return await origResolve1(sid)
  }
  await h1.rt.load()

  const persistentWatch = (await h1.call('events-watch-save', {
    watch: {
      name: 'Cold-start persistent watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'cold-orphan' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const oneShotWatch = (await h1.call('events-watch-save', {
    watch: {
      name: 'Cold-start one-shot watch',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'cold-once' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // 1) Orphan event appended to ledger before routing/pending write
  await h1.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'cold-orphan', name: 'ColdOrphan' },
    trust: 'external_untrusted',
    eventType: 'job.done',
    summary: 'Orphan survived cold boot',
    dedupeKey: 'p0-4-orphan-1',
  })

  // 2) Claimed one-shot watch + durable immediate pending entry
  crashOnOneShot = true
  await h1.rt.events.acceptEvent({
    source: { kind: 'api', id: 'cold-once', name: 'ColdOnce' },
    eventType: 'release.shipped',
    summary: 'One-shot survived cold boot',
    dedupeKey: 'p0-4-once-1',
  })
  assert.equal(h1.followups.length, 0)
  assert.equal(h1.rt.events.router.getWatch(oneShotWatch.id).status, 'claimed')
  assert.equal(h1.rt.events.router.listPendingDeliveries().length, 1)
  await h1.dispose()

  // Host 2: genuine cold start WITHOUT calling `h2.rt.events.recoverPending()`.
  const h2 = createHost(t, { home: sharedHome, workRoot, seed: team })
  await h2.rt.load()
  assert.equal(h2.rt.hasLoaded(), true)

  // Wait only for automatic recovery triggered by cold-start load (never invoking recoverPending).
  const deadline = Date.now() + 3_000
  while ((h2.followups.length < 2 || h2.rt.events.router.listPendingDeliveries().length > 0) && Date.now() < deadline) {
    await delay(15)
  }
  await h2.rt.events.waitForRecovery()

  const b1Msgs = h2.followups.filter(f => f.sessionId === 'b1').map(f => f.msg.content[0].text)
  const b2Msgs = h2.followups.filter(f => f.sessionId === 'b2').map(f => f.msg.content[0].text)
  assert.equal(b1Msgs.length, 1, 'cold start must auto-recover orphan ledger event to b1')
  assert.match(b1Msgs[0], /Orphan survived cold boot/)
  assert.equal(b2Msgs.length, 1, 'cold start must auto-recover claimed one-shot pending event to b2')
  assert.match(b2Msgs[0], /One-shot survived cold boot/)
  assert.equal(h2.rt.events.router.listPendingDeliveries().length, 0, 'all pending entries must be drained automatically')
  assert.equal(h2.rt.events.router.getWatch(oneShotWatch.id).status, 'completed', 'claimed one-shot watch must auto-complete')
  assert.ok(persistentWatch.id)

  // Calling syncLease() again for the same generation must NOT re-trigger recovery.
  let extraRecoveries = 0
  const origRecover = h2.rt.events.router.recoverPendingDeliveries
  h2.rt.events.router.recoverPendingDeliveries = async (...args) => {
    extraRecoveries += 1
    return await origRecover(...args)
  }
  h2.rt.events.syncLease()
  await h2.rt.events.waitForRecovery()
  assert.equal(extraRecoveries, 0, 'recovery must run strictly once per lease generation')
})

test('P0-4: store.baseLoad() firing onAdopted BEFORE storeReady=true still auto-runs recoverPendingDeliveries once, and retries cleanly after failure', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'dsb-p0-4-base-'))
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-p0-4-base-ws-'))
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const team = makeBaseTeam(workRoot)
  const cleanTeam = { ...team }
  delete cleanTeam._dirs
  writeFileSync(join(sharedHome, 'state.json'), JSON.stringify(cleanTeam))

  // Seed durable watch + orphan ledger event using full host, then dispose cleanly.
  const h1 = createHost(t, { home: sharedHome, workRoot, seed: team })
  await h1.rt.load()
  await h1.call('events-watch-save', {
    watch: {
      name: 'BaseLoad recovery watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'base-rec' }, fastPath: { coalesceMs: 0 } },
    },
  })
  await h1.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'base-rec', name: 'BaseRec' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Recovered after storeReady flip',
    dedupeKey: 'p0-4-base-1',
  })
  await h1.dispose()

  // Boot a minimal runtime (store + ledger + events ONLY, so rt.load() has NOT run yet during install).
  const bootMinimalColdHost = () => {
    const ctx = fakeContext()
    const delivered = []
    const rt = {
      ctx,
      home: sharedHome,
      statePath: join(sharedHome, 'state.json'),
      config: { home: sharedHome, events: { disableTimers: true } },
      teamTools: [],
      warn: () => {},
      autoRoomName: () => 'Group',
      retitleRoom: async () => {},
      deliver: async (opts) => { delivered.push(opts); return { ok: true } },
    }
    storeMod.install(rt)
    ledgerMod.install(rt)
    eventsMod.install(rt)
    t.after(async () => {
      await rt.ledger?.flush?.()
      await ctx.dispose()
    })
    return { rt, ctx, delivered }
  }

  // Case 1: Normal cold start where onAdopted fires BEFORE storeReady=true -> runs recovery ONCE automatically!
  const c1 = bootMinimalColdHost()
  assert.equal(c1.rt.hasLoaded(), false, 'store must start unloaded before rt.load()')
  let hasLoadedDuringAdopted = null
  c1.rt.onAdopted(() => { hasLoadedDuringAdopted = c1.rt.hasLoaded() })

  let normalAttempts = 0
  const origRecover1 = c1.rt.events.router.recoverPendingDeliveries
  c1.rt.events.router.recoverPendingDeliveries = async (...args) => {
    normalAttempts += 1
    return await origRecover1(...args)
  }

  await c1.rt.load()
  assert.equal(hasLoadedDuringAdopted, false, 'real store.baseLoad() fires onAdopted while hasLoaded() is still false')
  assert.equal(c1.rt.hasLoaded(), true)
  await c1.rt.events.waitForRecovery()
  assert.equal(normalAttempts, 1, 'cold-start load must automatically run recovery strictly once for the lease generation')
  assert.equal(c1.delivered.length, 1, 'orphan event must be delivered without manually calling recoverPending()')
  assert.match(c1.delivered[0].text, /Recovered after storeReady flip/)

  // Further syncLease() calls for the same generation must NOT re-run recovery.
  c1.rt.events.syncLease()
  await c1.rt.events.waitForRecovery()
  assert.equal(normalAttempts, 1, 'recovery must not repeat once generation succeeded')
  await c1.rt.ledger?.flush?.()
  await c1.ctx.dispose()

  // Case 2: If recovery fails transiently during cold start, recoveredGeneration resets so subsequent sync retries cleanly!
  const c2Seed = createHost(t, { home: sharedHome, workRoot, seed: team })
  await c2Seed.rt.load()
  await c2Seed.rt.events.waitForRecovery()
  await c2Seed.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'base-rec', name: 'BaseRec' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Recovered after transient failure retry',
    dedupeKey: 'p0-4-base-retry-2',
  })
  await c2Seed.dispose()

  const c2 = bootMinimalColdHost()
  let failRecovery = true
  let retryAttempts = 0
  const origRecover2 = c2.rt.events.router.recoverPendingDeliveries
  c2.rt.events.router.recoverPendingDeliveries = async (...args) => {
    retryAttempts += 1
    if (failRecovery) throw new Error('Transient disk glitch during recovery')
    return await origRecover2(...args)
  }

  await c2.rt.load()
  await c2.rt.events.waitForRecovery()
  assert.ok(retryAttempts >= 1, 'cold-start load must attempt recovery')
  assert.equal(c2.delivered.length, 0)

  // Clear transient failure -> syncLease() retries on same generation and delivers cleanly!
  const attemptsBeforeRetry = retryAttempts
  failRecovery = false
  c2.rt.events.syncLease()
  await c2.rt.events.waitForRecovery()
  assert.equal(retryAttempts, attemptsBeforeRetry + 1)
  assert.equal(c2.delivered.length, 1)
  assert.match(c2.delivered[0].text, /Recovered after transient failure retry/)

  // Subsequent syncLease() must not re-run once succeeded.
  c2.rt.events.syncLease()
  await c2.rt.events.waitForRecovery()
  assert.equal(retryAttempts, attemptsBeforeRetry + 1)
})

// =============================================================================
// P1-12: Watchdog & work watch ignore idle foreground work (`fg:<botId>`)
// =============================================================================
test('P1-12: Watchdog and work watch skip idle foreground work (fg:<botId>) while still detecting stalled running works', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const t0 = 1_700_000_000_000
  // Idle foreground works for b1 and b2 (mirrors real coordDb state when Bots are idle).
  h.rt.coordDb.createWork({
    workId: 'fg:b1',
    botId: 'b1',
    sessionId: 'b1',
    kind: 'foreground',
    status: 'idle',
    title: 'Chief foreground',
    createdAt: t0,
    updatedAt: t0,
  })
  h.rt.coordDb.createWork({
    workId: 'fg:b2',
    botId: 'b2',
    sessionId: 'b2',
    kind: 'foreground',
    status: 'idle',
    title: 'Builder foreground',
    createdAt: t0,
    updatedAt: t0,
  })
  // One genuinely stalled active task work on b1.
  const activeTask = h.rt.coordDb.createWork({
    workId: 'work_active_1',
    workRef: 'W55',
    botId: 'b1',
    sessionId: 'b1',
    kind: 'task',
    status: 'running',
    title: 'Active task',
    createdAt: t0,
    updatedAt: t0,
  }).work

  // Self-targeting watchdog on b2 (would infinitely self-wake if idle fg:b2 were treated as active).
  const wdB2 = (await h.call('events-watch-save', {
    watch: {
      name: 'Watchdog b2',
      kind: 'watchdog',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b2' },
      config: { botId: 'b2', staleAfterSec: 60, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Team-wide watchdog targeting b1.
  const wdAll = (await h.call('events-watch-save', {
    watch: {
      name: 'Watchdog all',
      kind: 'watchdog',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { staleAfterSec: 60, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Direct work watch with `stale` on idle fg:b2.
  const workWatchFg = (await h.call('events-watch-save', {
    watch: {
      name: 'Work watch fg:b2',
      kind: 'work',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { workId: 'fg:b2', events: ['stale', 'completed'], staleAfterSec: 60, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const later = Math.max(t0, activeTask.updatedAt ?? t0) + 600_000
  const rB2 = await h.rt.events.internal.pollWatch(wdB2.id, { nowMs: later })
  assert.equal(rB2.emitted, 0, 'idle foreground work fg:b2 must NEVER fire watchdog.stalled')

  const rFgWork = await h.rt.events.internal.pollWatch(workWatchFg.id, { nowMs: later })
  assert.equal(rFgWork.emitted, 0, 'idle foreground work must NEVER fire work.stale')

  const rAll = await h.rt.events.internal.pollWatch(wdAll.id, { nowMs: later })
  assert.equal(rAll.emitted, 1, 'team-wide watchdog must alert ONLY for the active task work, not idle fg works')
  assert.match(h.followups.at(-1).msg.content[0].text, /#W55/)
  assert.doesNotMatch(h.followups.at(-1).msg.content[0].text, /fg:/)

  // A genuinely stalled delegated task sitting in `idle` MUST alert once (and NOT spam on repeat poll).
  const idleTask = h.rt.coordDb.createWork({
    workId: 'work_idle_task_1',
    workRef: 'W56',
    botId: 'b3',
    sessionId: 'b3',
    kind: 'task',
    status: 'idle',
    title: 'Forgotten delegated task',
    createdAt: t0,
    updatedAt: t0,
  }).work
  const workWatchTask = (await h.call('events-watch-save', {
    watch: {
      name: 'Work watch W56',
      kind: 'work',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { workRef: 'W56', events: ['stale'], staleAfterSec: 60, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const taskLater = Math.max(t0, idleTask.updatedAt ?? t0) + 600_000
  assert.equal((await h.rt.events.internal.pollWatch(workWatchTask.id, { nowMs: taskLater })).emitted, 1, 'idle delegated task must still emit work.stale once')
  assert.equal((await h.rt.events.internal.pollWatch(workWatchTask.id, { nowMs: taskLater + 60_000 })).emitted, 0, 'idle delegated task must not spam duplicate work.stale without progress')
})

// =============================================================================
// P1-13 & P2-03: Causal chain cleanup & internal session/entity lifecycle cleanup
// =============================================================================
test('P1-13: activeSessionCausal and activeBotCausal clear on turn/end, non-running agent/status, part rollover, session release, entity delete, and lease changes', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const seedChain = async (sessionId, watchId = 'w_seed', botId = 'b1') => {
    await h.runPreStep(sessionId, [{
      role: 'user',
      content: [{ type: 'text', text: '[Internal Event] wake' }],
      source: {
        kind: 'bot',
        role: 'event',
        watchId,
        causalChain: { hopCount: 1, watchIds: [watchId], botIds: [botId, 'b2'], roomIds: [] },
      },
    }])
    assert.ok(h.rt.events.getActiveCausalChain({ sessionId, botId: 'b2' }), `chain must be seeded on ${sessionId}`)
  }

  const emitSessionEvent = (session, event) => {
    for (const fn of h.ctx.listeners.get('session/event') ?? []) {
      fn(session, event)
    }
  }

  // 1) turn/end keeps causal chain readable synchronously for sibling session/event listeners,
  //    then clears activeSessionCausal & activeBotCausal on the next microtask
  await seedChain('b2', 'w_turn_end')
  emitSessionEvent({ id: 'b2' }, { type: 'turn/end' })
  assert.ok(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), 'turn/end must keep causal chain readable for synchronous sibling listeners')
  await Promise.resolve()
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'turn/end must clear causal chain after microtask')

  // 2) non-running agent/status (idle, error, aborted, stopped) clears causal chain
  for (const status of ['idle', 'error', 'aborted', 'stopped']) {
    await seedChain('b2', `w_status_${status}`)
    h.ctx.emit('agent/status', { agent: { id: 'b2' }, status })
    assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, `agent/status=${status} must clear causal chain`)
  }

  // 3) part rollover clears previous session causal chain
  await seedChain('b2', 'w_part_rollover')
  h.rt.state.bots.b2.sessionId = 'b2-part2'
  await h.rt.save()
  const rollDeadline = Date.now() + 2_000
  while (h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }) !== null && Date.now() < rollDeadline) {
    await delay(10)
  }
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'part rollover must clear prior session causal chain')
  // Restore sessionId for subsequent assertions
  h.rt.state.bots.b2.sessionId = 'b2'
  await h.rt.save()

  // 4) rt.releaseSession (onSessionReleased) & agent/disposed clear causal chain
  await seedChain('b2', 'w_released')
  h.rt.releaseSession('b2', { reason: 'idle-unload', force: true })
  await h.rt.awaitSessionRelease?.('b2')
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'onSessionReleased must clear causal chain')

  await seedChain('b2', 'w_disposed')
  h.ctx.emit('agent/disposed', { agent: { id: 'b2' } })
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'agent/disposed must clear causal chain')

  // 5) lease takeover & lease loss clear causal chain
  await seedChain('b2', 'w_takeover')
  h.rt.events.syncLease({ forceReload: true })
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'lease takeover must clear causal chain')

  await seedChain('b2', 'w_lost')
  const origRo = h.rt.readOnly
  const origLease = h.rt.teamWriteLease
  h.rt.readOnly = () => 'Lost lock'
  h.rt.teamWriteLease = () => null
  h.rt.events.syncLease()
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'lease loss must clear causal chain')
  h.rt.readOnly = origRo
  h.rt.teamWriteLease = origLease
  h.rt.events.syncLease()

  // 6) entity deletion clears causal chain (room delete & bot delete)
  await seedChain('g_b2', 'w_room_del')
  assert.ok(h.rt.events.getActiveCausalChain({ sessionId: 'g_b2' }))
  await h.rt.deleteRoom('r1')
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'g_b2' }), null, 'room deletion must clear group session causal chain')

  await seedChain('b2', 'w_bot_del')
  await h.rt.deleteBot('b2')
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'bot deletion must clear bot causal chain')
})

test('P2-03: internal watchdog clears activeSessions on error/aborted/stopped/disposed/released and prunes dead entities', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const wd = (await h.call('events-watch-save', {
    watch: {
      name: 'All bots watchdog',
      kind: 'watchdog',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const t0 = 1_700_000_000_000
  for (const status of ['error', 'aborted', 'stopped']) {
    h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'turn/start' }, nowMs: t0 })
    h.ctx.emit('agent/status', { agent: { id: 'b2' }, status })
    const res = await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })
    assert.equal(res.emitted, 0, `status=${status} must clear activeSessions so watchdog does not falsely alert`)
  }

  // agent/disposed clears activeSessions
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'turn/start' }, nowMs: t0 })
  h.ctx.emit('agent/disposed', { agent: { id: 'b2' } })
  assert.equal((await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })).emitted, 0, 'agent/disposed must clear activeSessions')

  // onSessionReleased clears activeSessions
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'turn/start' }, nowMs: t0 })
  h.rt.releaseSession('b2', { reason: 'idle-unload', force: true })
  await h.rt.awaitSessionRelease?.('b2')
  assert.equal((await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })).emitted, 0, 'onSessionReleased must clear activeSessions')

  // Dead entity deleted directly from state without callback is pruned during pollWatchdogInner
  h.rt.events.internal.onSessionEvent({ session: { id: 'b3' }, event: { type: 'turn/start' }, nowMs: t0 })
  delete h.rt.state.bots.b3
  assert.equal((await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })).emitted, 0, 'pollWatchdogInner must prune deleted bot sessions')
})

// =============================================================================
// P1-14: writeJsonAtomic lease check + transactional rollback for watches/pending
// =============================================================================
test('P1-14: writeJsonAtomic enforces lease inside replaceFileSync check and failed writes never diverge in-memory watches or pendingDeliveries', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const created = (await h.call('events-watch-save', {
    watch: {
      name: 'Tx watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'tx-w' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const watchesPath = join(h.home, 'events', 'watches.json')
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const diskBefore = readFileSync(watchesPath, 'utf8')

  // Break watches.json with a directory so replaceFileSync fails with real OS EISDIR.
  rmSync(watchesPath, { recursive: true, force: true })
  mkdirSync(watchesPath, { recursive: true })

  // 1) saveWatch (create & update), toggleWatch, pauseWatch, completeWatch, recordWatchCheck, recordWatchHit, deleteWatch
  assert.throws(() => h.rt.events.router.saveWatch({
    name: 'Should not linger in memory',
    kind: 'push',
    target: { kind: 'bot', botId: 'b1' },
    config: { match: { sourceId: 'ghost' } },
  }, { isUser: true }))
  assert.equal(h.rt.events.router.listWatches().length, 1, 'failed create must NOT insert watch into memory')

  assert.throws(() => h.rt.events.router.toggleWatch(created.id, false, { isUser: true }))
  assert.equal(h.rt.events.router.getWatch(created.id).enabled, true, 'failed toggleWatch must NOT mutate in-memory enabled')
  assert.equal(h.rt.events.router.getWatch(created.id).version, created.version, 'failed toggleWatch must NOT bump in-memory version')

  assert.throws(() => h.rt.events.router.pauseWatch(created.id, 'manual'))
  assert.equal(h.rt.events.router.getWatch(created.id).status, 'active', 'failed pauseWatch must NOT mutate in-memory status')

  assert.throws(() => h.rt.events.router.recordWatchHit(created.id))
  assert.equal(h.rt.events.router.getWatch(created.id).hitCount, 0, 'failed recordWatchHit must NOT increment in-memory hitCount')

  assert.throws(() => h.rt.events.router.recordWatchCheck(created.id, { nowMs: 12345 }))
  assert.equal(h.rt.events.router.getWatch(created.id).lastCheckedAt, null, 'failed recordWatchCheck must NOT mutate in-memory lastCheckedAt')

  assert.throws(() => h.rt.events.router.deleteWatch(created.id, { isUser: true }))
  assert.ok(h.rt.events.router.getWatch(created.id), 'failed deleteWatch must NOT remove watch from memory')

  // Restore watches.json and confirm disk & memory are still consistent
  rmSync(watchesPath, { recursive: true, force: true })
  writeFileSync(watchesPath, diskBefore)

  // 2) Break pending-deliveries.json with a directory -> failed staging must NOT pollute in-memory pendingDeliveries
  rmSync(pendingPath, { recursive: true, force: true })
  mkdirSync(pendingPath, { recursive: true })
  assert.throws(() => h.rt.events.router.stagePlannedDeliveries(
    { id: 'ev_tx_1', summary: 'test' },
    [{
      deliveryKey: 'ev_tx_1:w:bot:b1',
      watchId: created.id,
      watchVersion: created.version,
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      mode: 'wake',
      isVirtual: false,
    }],
  ))
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0, 'failed pending write must NOT leak into in-memory pendingDeliveries')
  rmSync(pendingPath, { recursive: true, force: true })

  // 3) writeJsonAtomic re-verifies lease in replaceFileSync check and cleans up temp file on lease loss
  let checkCount = 0
  const fakeRt = {
    readOnly: () => undefined,
    teamWriteLease: () => ({ access: 'locked', epoch: 0, serial: 1 }),
    assertTeamWriteLease: () => {
      checkCount += 1
      if (checkCount >= 2) {
        throw Object.assign(new Error('lock lost during rename'), { code: 'ELOCKLOST' })
      }
    },
  }
  const targetFile = join(h.home, 'events', 'lease-check.json')
  assert.throws(
    () => writeJsonAtomic(fakeRt, targetFile, { ok: true }),
    err => err?.code === 'ELOCKLOST',
  )
  assert.equal(existsSync(targetFile), false, 'target file must not be published when lease check fails before rename')
})

// =============================================================================
// P1-15: Post-delivery bookkeeping errors never enqueue DLQ or double-deliver
// =============================================================================
test('P1-15: bookkeeping write errors after confirmed deliverToTarget do NOT write failed_dlq/DLQ and reconcile idempotently without double delivery', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const oneShot = (await h.call('events-watch-save', {
    watch: {
      name: 'One-shot bookkeeping resilience',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'bk-src' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const watchesPath = join(h.home, 'events', 'watches.json')
  const watchesBackup = readFileSync(watchesPath, 'utf8')
  const deliveredKeys = new Set()
  const origDeliver = h.rt.deliver
  h.rt.deliver = async (opts) => {
    const res = await origDeliver(opts)
    if (opts?.idempotencyKey) deliveredKeys.add(opts.idempotencyKey)
    // Right AFTER delivery to target succeeded, break watches.json so recordWatchHit + completeWatch fail!
    rmSync(watchesPath, { recursive: true, force: true })
    mkdirSync(watchesPath, { recursive: true })
    return res
  }
  const origRecordDecision = h.rt.events.ledger.recordDecision
  let failDecisionOnce = true
  h.rt.events.ledger.recordDecision = async (dec, opts) => {
    if (failDecisionOnce && dec?.outcome === 'delivered') {
      failDecisionOnce = false
      throw new Error('Simulated transient ledger write error after delivery')
    }
    return await origRecordDecision(dec, opts)
  }
  h.rt.queryDeliveryStatus = async (_sid, query) => {
    if (query?.idempotencyKey && deliveredKeys.has(query.idempotencyKey)) {
      return { status: 'completed', consumed: true, idempotencyKey: query.idempotencyKey }
    }
    return { status: 'not_found', consumed: false }
  }

  const acc = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'bk-src', name: 'BkSrc' },
    eventType: 'order.paid',
    summary: 'Paid once even if bookkeeping fails',
    dedupeKey: 'p1-15-once',
  })

  // Target received the event once; MUST NOT be treated as failed_dlq or enqueued into DLQ!
  assert.equal(h.followups.length, 1, 'target must receive the event once')
  assert.equal(acc.decisions[0]?.outcome, 'delivered', 'deliverNow must report confirmed delivery outcome, never failed_dlq')
  assert.equal(h.rt.events.router.listDeadLetters().length, 0, 'post-delivery bookkeeping error must NEVER enqueue into DLQ')
  const ev = h.rt.events.ledger.readEvent(acc.event.id)
  assert.equal(ev.decisions.some(d => d.outcome === 'failed_dlq'), false, 'must never write failed_dlq after confirmed delivery')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 1, 'pending entry must be retained when terminal bookkeeping failed')

  // Restore disk and run recovery -> reconciles decision & completes one-shot watch with ZERO duplicate delivery!
  h.rt.deliver = origDeliver
  rmSync(watchesPath, { recursive: true, force: true })
  writeFileSync(watchesPath, watchesBackup)
  await h.rt.events.recoverPending()

  assert.equal(h.followups.length, 1, 'idempotent recovery must NOT double-deliver after bookkeeping recovery')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0, 'pending entry must drain after reconciliation')
  assert.equal(h.rt.events.router.getWatch(oneShot.id).status, 'completed', 'one-shot watch must finalize to completed')
  const evAfter = h.rt.events.ledger.readEvent(acc.event.id)
  assert.ok(evAfter.decisions.some(d => d.outcome === 'delivered' && d.deduplicated === true))
})

// =============================================================================
// P1-16: probeGithub pr_state overflow caps detail calls, uses ETags, batches closed PRs,
//        and re-throws rateLimited (429) / authFailed (401)
// =============================================================================
test('P1-16: probeGithub pr_state overflow caps detail calls, uses per-PR ETags, catches closed PRs via state=closed batch, and propagates 429/401', async (t) => {
  let openList = [
    { number: 1, title: 'PR 1', state: 'open', head: { sha: 's1' }, html_url: 'https://github.com/acme/repo/pull/1', user: { login: 'dev' } },
    { number: 2, title: 'PR 2', state: 'open', head: { sha: 's2' }, html_url: 'https://github.com/acme/repo/pull/2', user: { login: 'dev' } },
  ]
  let closedList = []
  let overflowMode = 'ok'
  const hits = []

  const { baseUrl } = await startHttpServer(t, (req, res) => {
    hits.push({ url: req.url, inm: req.headers['if-none-match'] ?? '' })
    if (req.url.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(openList))
      return
    }
    if (req.url.includes('/pulls?state=closed')) {
      if (overflowMode === 'closed_429') {
        res.writeHead(429, { 'Retry-After': '30' })
        res.end('rate limited')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"closed-v1"' })
      res.end(JSON.stringify(closedList))
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(req.url)
    if (m) {
      if (overflowMode === 'detail_429') {
        res.writeHead(429, { 'Retry-After': '45' })
        res.end('rate limited')
        return
      }
      if (overflowMode === 'detail_401') {
        res.writeHead(401)
        res.end('unauthorized')
        return
      }
      const num = Number(m[1])
      const etag = `"pr-${num}-v1"`
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag })
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: etag })
      res.end(JSON.stringify({
        number: num,
        title: `PR ${num}`,
        state: 'open',
        merged: false,
        head: { sha: `s${num}` },
        html_url: `https://github.com/acme/repo/pull/${num}`,
        user: { login: 'dev' },
      }))
      return
    }
    res.writeHead(404); res.end()
  })

  const h = createHost(t, {
    eventsConfig: {
      allowLoopbackHttp: true,
      maxGithubOverflowChecksPerPoll: 2,
    },
  })
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Overflow repo PR state',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: { repo: 'acme/repo', apiBase: baseUrl, watch: ['pr_state'], maxPrs: 2, tokenSecret: '', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Poll 1: baseline
  assert.equal((await h.rt.events.pollWatch(w.id, { manual: true })).emitted, 0)

  // Seed 6 tracked open PRs (101..106) into runtime state so all 6 overflow page 1.
  const rtPath = join(h.home, 'events', 'runtime', `${w.id}.json`)
  const rtState = JSON.parse(readFileSync(rtPath, 'utf8'))
  for (let n = 101; n <= 106; n += 1) {
    rtState.trackedPrs[String(n)] = {
      number: n,
      title: `PR ${n}`,
      state: 'open',
      merged: false,
      draft: false,
      headSha: `s${n}`,
      url: `https://github.com/acme/repo/pull/${n}`,
      author: 'dev',
      actor: 'dev',
      trackedAt: 1000 + n,
    }
  }
  writeFileSync(rtPath, JSON.stringify(rtState, null, 2))

  // Mark PR #106 merged in the closed list!
  closedList = [{
    number: 106,
    title: 'PR 106',
    state: 'closed',
    merged_at: '2026-12-25T00:00:00Z',
    head: { sha: 's106' },
    html_url: 'https://github.com/acme/repo/pull/106',
    user: { login: 'dev' },
  }]

  // Poll 2: PR #106 caught via O(1) pulls?state=closed batch; per-PR detail requests strictly capped at 2!
  hits.length = 0
  const r2 = await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 10_000 })
  assert.equal(r2.emitted, 1, 'PR #106 merge must be detected immediately via state=closed batch')
  assert.match(h.followups.at(-1).msg.content[0].text, /PR #106 merged/)
  const detailHits2 = hits.filter(x => /\/pulls\/\d+$/.test(x.url))
  assert.equal(detailHits2.length, 2, 'overflow detail requests must be strictly capped at maxGithubOverflowChecksPerPoll (2)')
  assert.ok(hits.some(x => x.url.includes('/pulls?state=closed')), 'must query state=closed batch when overflow exceeds cap')

  // Poll 3 & 4: round-robin finishes remaining PRs, then Poll 5 re-checks PR #101 WITH its stored ETag (304)!
  closedList = []
  await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 20_000 })
  await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 30_000 })
  hits.length = 0
  await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 40_000 })
  const recheckedWithEtag = hits.filter(x => /\/pulls\/(101|102)$/.test(x.url) && x.inm !== '')
  assert.ok(recheckedWithEtag.length >= 1, `expected per-PR If-None-Match ETag on overflow re-check, got ${JSON.stringify(hits)}`)

  // Rate-limit 429 inside overflow detail lookup must NOT be swallowed!
  overflowMode = 'detail_429'
  hits.length = 0
  const r429 = await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 50_000 })
  assert.equal(r429.rateLimited, true, '429 in overflow loop must propagate rateLimited')
  assert.equal(hits.filter(x => /\/pulls\/\d+$/.test(x.url)).length, 1, 'must stop immediately on first 429 without firing remaining overflow requests')
  const rtAfter429 = h.rt.events.probes.readRuntime(w.id)
  assert.ok(rtAfter429.backoffUntilMs > 50_000, 'backoffUntilMs must be recorded on overflow 429')

  // Auth failure 401 inside overflow detail lookup must NOT be swallowed -> auto-pauses watch!
  overflowMode = 'detail_401'
  const r401 = await h.rt.events.pollWatch(w.id, { manual: true, nowMs: rtAfter429.backoffUntilMs + 1_000 })
  assert.equal(r401.paused, true, '401 in overflow loop must propagate authFailed and pause watch')
  assert.equal(h.rt.events.router.getWatch(w.id).status, 'error')
})

// =============================================================================
// P1-17: replayDeadLetter preserves explicit config.match for push watches
// =============================================================================
test('P1-17: replayDeadLetter restores explicit push config.match both while live and after watch deletion (while wildcard push stays restricted)', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // User creates an explicit-match push watch on b2 that subscribes to github issues (even when event targets b1).
  const pushWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'Mirror GitHub issues to b2',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: {
        match: { sourceKind: 'github', eventTypes: ['github.issue.opened'] },
        fastPath: { maxPerHour: 1, coalesceMs: 0 },
      },
    },
  })).value.watch

  // Event 1 targets b1 (external) -> fans out to b2 (consumes 1/1 hourly slot).
  await h.rt.events.acceptEvent({
    source: { kind: 'github', id: 'gh-probe', name: 'GH' },
    trust: 'external_untrusted',
    eventType: 'github.issue.opened',
    summary: 'Issue #1',
    target: { kind: 'bot', botId: 'b1' },
    dedupeKey: 'p1-17-1',
  }, { directTarget: { kind: 'bot', botId: 'b1' } })

  // Event 2 targets b1 -> trips b2 pushWatch rate_limit -> lands in DLQ with persisted match snapshot!
  await h.rt.events.acceptEvent({
    source: { kind: 'github', id: 'gh-probe', name: 'GH' },
    trust: 'external_untrusted',
    eventType: 'github.issue.opened',
    summary: 'Issue #2 (DLQ live replay)',
    target: { kind: 'bot', botId: 'b1' },
    dedupeKey: 'p1-17-2',
  }, { directTarget: { kind: 'bot', botId: 'b1' } })

  const dlq1 = h.rt.events.router.listDeadLetters().find(d => d.watchId === pushWatch.id)
  assert.ok(dlq1, 'rate-limited explicit push watch event must land in DLQ')
  assert.deepEqual(dlq1.match, { sourceKind: 'github', eventTypes: ['github.issue.opened'] })

  // Case A: Replay while live watch exists -> MUST deliver (NOT denied_source_scope)!
  const repLive = await h.rt.events.router.replayDeadLetter(dlq1.id)
  assert.equal(repLive.outcome, 'delivered', `explicit push watch replay must succeed, got: ${JSON.stringify(repLive)}`)
  assert.ok(h.followups.some(f => f.sessionId === 'b2' && f.msg.content[0].text.includes('Issue #2 (DLQ live replay)')))

  // Case B: Create a second DLQ entry, DELETE the original push watch, and replay -> MUST still succeed from entry.match!
  const ev3 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'github', id: 'gh-probe', name: 'GH' },
    trust: 'external_untrusted',
    eventType: 'github.issue.opened',
    summary: 'Issue #3 (DLQ after delete)',
    target: { kind: 'bot', botId: 'b1' },
    dedupeKey: 'p1-17-3',
  })
  const dlq2 = h.rt.events.router.recordDeadLetter(ev3, pushWatch, { reason: 'rate_limit', pauseReason: 'rate_limit' })
  assert.deepEqual(dlq2.match, { sourceKind: 'github', eventTypes: ['github.issue.opened'] })
  h.rt.events.deleteWatch(pushWatch.id, { isUser: true })

  const repDeleted = await h.rt.events.router.replayDeadLetter(dlq2.id)
  assert.equal(repDeleted.outcome, 'delivered', `replay after watch delete must restore entry.match, got: ${JSON.stringify(repDeleted)}`)
  assert.ok(h.followups.some(f => f.sessionId === 'b2' && f.msg.content[0].text.includes('Issue #3 (DLQ after delete)')))

  // Case C: Wildcard push watch (no explicit match) MUST still be blocked by external isolation on replay!
  const wildcardWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'Wildcard push',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: {}, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const dlqWild = h.rt.events.router.recordDeadLetter(ev3, wildcardWatch, { reason: 'manual' })
  assert.equal(dlqWild.match, undefined)
  const repWild = await h.rt.events.router.replayDeadLetter(dlqWild.id)
  assert.equal(repWild.outcome, 'denied_source_scope', 'wildcard push watch without explicit match must remain denied')
})

// =============================================================================
// P2-04: handleTargetRemoved('bot', id) disables createdBy===id & purges contextQueue
// =============================================================================
test('P2-04: deleting a Bot disables watches with createdBy === id and purges bot:<id> contextQueue entries', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // Bot b2 creates a room-targeted watch (target is r1, NOT b2) and a user-notify watch (target is null).
  const wRoomByB2 = await h.rt.events.saveWatch({
    name: 'Room watch created by b2',
    kind: 'push',
    mode: 'wake',
    target: { kind: 'room', roomId: 'r1' },
    config: { match: { sourceId: 'b2-room-src' }, fastPath: { coalesceMs: 0 } },
  }, { isUser: false, callerBotId: 'b2' })

  const wNotifyByB2 = await h.rt.events.saveWatch({
    name: 'Notify watch created by b2',
    kind: 'push',
    mode: 'notify',
    target: null,
    config: { match: { sourceId: 'b2-notify-src' }, fastPath: { coalesceMs: 0 } },
  }, { isUser: false, callerBotId: 'b2' })

  // Context watches for b1 and b2
  await h.rt.events.saveWatch({
    name: 'Context b2',
    kind: 'push',
    mode: 'context',
    target: { kind: 'bot', botId: 'b2' },
    config: { match: { sourceId: 'ctx-shared' }, fastPath: { coalesceMs: 0 } },
  }, { isUser: true })
  await h.rt.events.saveWatch({
    name: 'Context b1',
    kind: 'push',
    mode: 'context',
    target: { kind: 'bot', botId: 'b1' },
    config: { match: { sourceId: 'ctx-shared' }, fastPath: { coalesceMs: 0 } },
  }, { isUser: true })

  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'ctx-shared', name: 'CtxShared' },
    eventType: 'info',
    summary: 'Queued for both b1 and b2',
    dedupeKey: 'p2-04-ctx-1',
  })
  assert.equal(h.rt.events.router.listPendingContext('bot:b2', { includeHandedOff: true }).length, 1)
  assert.equal(h.rt.events.router.listPendingContext('bot:b1', { includeHandedOff: true }).length, 1)

  // Delete Bot b2
  await h.rt.deleteBot('b2')

  const afterRoomWatch = h.rt.events.router.getWatch(wRoomByB2.id)
  const afterNotifyWatch = h.rt.events.router.getWatch(wNotifyByB2.id)
  assert.equal(afterRoomWatch.enabled, false, 'watch created by deleted Bot targeting a room must be disabled')
  assert.equal(afterRoomWatch.status, 'disabled')
  assert.equal(afterRoomWatch.pauseReason, 'bot_deleted')
  assert.equal(afterNotifyWatch.enabled, false, 'notify watch created by deleted Bot must be disabled')
  assert.equal(afterNotifyWatch.pauseReason, 'bot_deleted')

  // bot:b2 contextQueue purged both in memory and on disk; bot:b1 preserved!
  assert.equal(h.rt.events.router.listPendingContext('bot:b2', { includeHandedOff: true }).length, 0)
  assert.equal(h.rt.events.router.listPendingContext('bot:b1', { includeHandedOff: true }).length, 1)
  const diskCtx = JSON.parse(readFileSync(join(h.home, 'events', 'context-queue.json'), 'utf8'))
  assert.equal(diskCtx.items.some(item => item.targetKey === 'bot:b2'), false, 'bot:b2 entries must be removed from context-queue.json')
  assert.equal(diskCtx.items.some(item => item.targetKey === 'bot:b1'), true, 'bot:b1 entries must remain in context-queue.json')
})

// =============================================================================
// P2-05: probeFolder caps folderSnapshot when walk.truncated === true
// =============================================================================
test('P2-05: probeFolder caps folderSnapshot at maxFiles * 2 on truncated walks, keeping current entries and newest unseen prev keys', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const watchedDir = join(h.dirs.b1Dir, 'big-folder')
  mkdirSync(watchedDir, { recursive: true })
  // Create 15 files so maxFiles: 10 (min clamp) triggers walk.truncated === true
  for (let i = 1; i <= 15; i += 1) {
    const filePath = join(watchedDir, `curr-${String(i).padStart(2, '0')}.txt`)
    writeFileSync(filePath, `file-${i}`)
    const ts = new Date(2_000_000 + i * 1_000)
    utimesSync(filePath, ts, ts)
  }

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Bounded truncated folder',
      kind: 'folder',
      target: { kind: 'bot', botId: 'b1' },
      config: { path: watchedDir, maxFiles: 10, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Poll 1: baseline
  await h.rt.events.pollWatch(w.id, { manual: true })

  // Seed 20 unseen historical entries with mtimeMs 100..2000 into runtime snapshot
  const rtPath = join(h.home, 'events', 'runtime', `${w.id}.json`)
  const rtState = JSON.parse(readFileSync(rtPath, 'utf8'))
  assert.equal(rtState.lastWalkStats.truncated, true)
  const walkedNow = Object.keys(rtState.folderSnapshot)
  assert.equal(walkedNow.length, 10)

  const seededPrev = { ...rtState.folderSnapshot }
  for (let i = 1; i <= 20; i += 1) {
    seededPrev[`ghost-${String(i).padStart(2, '0')}.txt`] = { size: 10, mtimeMs: i * 100 }
  }
  rtState.folderSnapshot = seededPrev
  writeFileSync(rtPath, JSON.stringify(rtState, null, 2))

  // Poll 2: truncated walk merges prev + current -> must cap at maxFiles * 2 = 20 (10 current + 10 newest unseen: ghost-11..ghost-20)
  await h.rt.events.pollWatch(w.id, { manual: true })
  const after = h.rt.events.probes.readRuntime(w.id)
  const snapKeys = Object.keys(after.folderSnapshot)
  assert.equal(snapKeys.length, 20, `folderSnapshot must be capped at maxFiles * 2 (20), got ${snapKeys.length}`)
  for (const currKey of walkedNow) {
    assert.ok(snapKeys.includes(currKey), `walked current key ${currKey} must be retained`)
  }
  assert.ok(snapKeys.includes('ghost-20.txt') && snapKeys.includes('ghost-11.txt'), 'newest unseen entries by mtimeMs must be kept')
  assert.equal(snapKeys.includes('ghost-01.txt'), false, 'oldest unseen entries must be evicted')
  assert.equal(snapKeys.includes('ghost-10.txt'), false, 'older unseen entries beyond cap must be evicted')
})

// =============================================================================
// P2-06: probeHttp redacts URL query params / userinfo in events and errors
// =============================================================================
test('P2-06: probeHttp redacts query params and userinfo from event body, meta.url, meta.feedUrl, and error messages', async (t) => {
  let mode = 'ok'
  let body = 'v1'
  let rssItems = [{ id: 'rss-1', title: 'Base item', link: 'https://news.example.com/1' }]

  const { baseUrl } = await startHttpServer(t, (req, res) => {
    if (req.url.startsWith('/feed')) {
      const xml = `<?xml version="1.0"?><rss><channel>${rssItems.map(i => `<item><guid>${i.id}</guid><title>${i.title}</title><link>${i.link}</link></item>`).join('')}</channel></rss>`
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' })
      res.end(xml)
      return
    }
    if (mode === 'down') {
      res.writeHead(503, { 'Content-Type': 'text/plain' })
      res.end('service unavailable')
      return
    }
    if (mode === '304') {
      res.writeHead(304)
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/plain', ETag: '"e1"' })
    res.end(body)
  })

  const secretToken = 'super_secret_query_tok_98765'
  const healthUrl = `${baseUrl}/status?token=${secretToken}&env=prod`
  const rssUrl = `${baseUrl}/feed?api_key=${secretToken}`
  const expectedRedactedHealth = redactUrlForBot(healthUrl)
  const expectedRedactedRss = redactUrlForBot(rssUrl)
  assert.ok(!expectedRedactedHealth.includes(secretToken))
  assert.ok(expectedRedactedHealth.endsWith('?[redacted]'))

  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await h.rt.load()

  const wBoth = (await h.call('events-watch-save', {
    watch: {
      name: 'Secret URL both',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: healthUrl, mode: 'both', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const wRss = (await h.call('events-watch-save', {
    watch: {
      name: 'Secret URL rss',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: rssUrl, mode: 'rss', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // 1) Baseline both & rss
  await h.rt.events.pollWatch(wBoth.id, { manual: true })
  await h.rt.events.pollWatch(wRss.id, { manual: true })

  // 2) Content change -> redacted URL in body & meta.url
  body = 'v2'
  assert.equal((await h.rt.events.pollWatch(wBoth.id, { manual: true })).emitted, 1)

  // 3) Health down (503) -> redacted URL
  mode = 'down'
  assert.equal((await h.rt.events.pollWatch(wBoth.id, { manual: true })).emitted, 1)

  // 4) Health recovered via 304 -> redacted URL
  mode = '304'
  assert.equal((await h.rt.events.pollWatch(wBoth.id, { manual: true })).emitted, 1)

  // 5) RSS new item -> redacted feedUrl (and fallback url when link absent)
  rssItems = [
    { id: 'rss-2', title: 'New article without link', link: '' },
    ...rssItems,
  ]
  assert.equal((await h.rt.events.pollWatch(wRss.id, { manual: true })).emitted, 1)

  // 6) Network error containing raw URL in error.message -> sanitized in health_down event AND change-mode lastError!
  const wErr = (await h.call('events-watch-save', {
    watch: {
      name: 'Secret URL err',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: healthUrl, mode: 'health', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const wChangeErr = (await h.call('events-watch-save', {
    watch: {
      name: 'Secret URL change err',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: healthUrl, mode: 'change', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  mode = 'ok'
  await h.rt.events.pollWatch(wErr.id, { manual: true })
  await h.rt.events.pollWatch(wChangeErr.id, { manual: true })
  const origReq = h.rt.config.events.request
  h.rt.config.events.request = () => {
    const req = new EventEmitter()
    req.setTimeout = () => req
    req.destroy = () => {}
    req.end = () => {
      process.nextTick(() => req.emit('error', new Error(`connect ECONNREFUSED ${healthUrl}`)))
    }
    return req
  }
  const errPoll = await h.rt.events.pollWatch(wErr.id, { manual: true })
  const changeErrPoll = await h.rt.events.pollWatch(wChangeErr.id, { manual: true })
  h.rt.config.events.request = origReq
  assert.equal(errPoll.emitted, 1)
  assert.equal(changeErrPoll.ok, false)
  assert.equal(String(changeErrPoll.error ?? '').includes(secretToken), false, 'thrown HTTP error must redact URL query params')
  assert.equal(String(h.rt.events.router.getWatch(wChangeErr.id).lastError ?? '').includes(secretToken), false, 'watch.lastError must not contain raw URL query params')

  const allEvents = h.rt.events.ledger.listEvents({ limit: 50 })
  assert.ok(allEvents.length >= 5)
  for (const ev of allEvents) {
    const serialized = JSON.stringify(ev)
    assert.equal(serialized.includes(secretToken), false, `secret query param leaked in ledger event ${ev.eventType}: ${serialized}`)
  }
  const rssEv = allEvents.find(e => e.eventType === 'http.rss_item')
  assert.equal(rssEv.meta.feedUrl, expectedRedactedRss)
  assert.equal(rssEv.meta.url, expectedRedactedRss)
  const changeEv = allEvents.find(e => e.eventType === 'http.content_changed')
  assert.equal(changeEv.meta.url, expectedRedactedHealth)
})

// =============================================================================
// P2-07: LRU touch on cache hits for seenMailUids, seenRssIds, and seenIssueIds
// =============================================================================
test('P2-07: LRU touch prevents eviction and duplicate re-emission of active items across SEEN_CAP in mail, rss, and github issues probes', async (t) => {
  let mailRows = [{ uid: 'old-mail', from: 'alice@example.com', subject: 'Long-lived unread' }]
  let rssItems = [{ id: 'old-rss', title: 'Pinned RSS entry', link: 'https://example.com/pinned' }]
  let ghIssues = [{ id: 900001, number: 1, title: 'Long-lived issue', body: 'open', user: { login: 'alice' }, labels: [], html_url: 'https://github.com/acme/lru/issues/1' }]

  const { baseUrl } = await startHttpServer(t, (req, res) => {
    if (req.url === '/rss') {
      const xml = `<?xml version="1.0"?><rss><channel>${rssItems.map(i => `<item><guid>${i.id}</guid><title>${i.title}</title><link>${i.link}</link></item>`).join('')}</channel></rss>`
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' })
      res.end(xml)
      return
    }
    if (req.url.startsWith('/repos/acme/lru/issues?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(ghIssues))
      return
    }
    res.writeHead(404); res.end()
  })

  const h = createHost(t, {
    eventsConfig: {
      allowLoopbackHttp: true,
      mailSearch: async () => ({ messages: mailRows }),
    },
  })
  await h.rt.load()

  const wMail = (await h.call('events-watch-save', {
    watch: {
      name: 'Mail LRU',
      kind: 'mail',
      target: { kind: 'bot', botId: 'b1' },
      config: { folder: 'INBOX', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const wRss = (await h.call('events-watch-save', {
    watch: {
      name: 'RSS LRU',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: `${baseUrl}/rss`, mode: 'rss', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const wGh = (await h.call('events-watch-save', {
    watch: {
      name: 'GitHub Issues LRU',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: { repo: 'acme/lru', apiBase: baseUrl, watch: ['issues'], tokenSecret: '', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Baseline all three
  assert.equal((await h.rt.events.pollWatch(wMail.id, { manual: true })).emitted, 0)
  assert.equal((await h.rt.events.pollWatch(wRss.id, { manual: true })).emitted, 0)
  assert.equal((await h.rt.events.pollWatch(wGh.id, { manual: true })).emitted, 0)

  // Fill each seen list to SEEN_CAP (2000) with the still-active item at index 0 (oldest position).
  const padSeen = (watchId, field, oldestKey, prefix) => {
    const p = join(h.home, 'events', 'runtime', `${watchId}.json`)
    const st = JSON.parse(readFileSync(p, 'utf8'))
    const arr = [oldestKey]
    for (let i = 1; i < 2000; i += 1) arr.push(`${prefix}-${i}`)
    st[field] = arr
    writeFileSync(p, JSON.stringify(st))
  }
  padSeen(wMail.id, 'seenMailUids', ':INBOX:old-mail', ':INBOX:filler')
  padSeen(wRss.id, 'seenRssIds', 'old-rss', 'rss-filler')
  padSeen(wGh.id, 'seenIssueIds', '900001', 'issue-filler')

  // Poll 1: 1 new item arrives alongside the still-present oldest item -> touches oldest item to tail!
  mailRows = [
    { uid: 'new-mail-1', from: 'bob@example.com', subject: 'New 1' },
    { uid: 'old-mail', from: 'alice@example.com', subject: 'Long-lived unread' },
  ]
  rssItems = [
    { id: 'new-rss-1', title: 'New RSS 1', link: 'https://example.com/n1' },
    { id: 'old-rss', title: 'Pinned RSS entry', link: 'https://example.com/pinned' },
  ]
  ghIssues = [
    { id: 900002, number: 2, title: 'New issue 1', body: 'new', user: { login: 'bob' }, labels: [], html_url: 'https://github.com/acme/lru/issues/2' },
    { id: 900001, number: 1, title: 'Long-lived issue', body: 'open', user: { login: 'alice' }, labels: [], html_url: 'https://github.com/acme/lru/issues/1' },
  ]
  assert.equal((await h.rt.events.pollWatch(wMail.id, { manual: true })).emitted, 1)
  assert.equal((await h.rt.events.pollWatch(wRss.id, { manual: true })).emitted, 1)
  assert.equal((await h.rt.events.pollWatch(wGh.id, { manual: true })).emitted, 1)

  // Poll 2: another new item arrives -> old item MUST still be in seen set and NOT re-emitted!
  mailRows = [
    { uid: 'new-mail-2', from: 'carol@example.com', subject: 'New 2' },
    { uid: 'old-mail', from: 'alice@example.com', subject: 'Long-lived unread' },
  ]
  rssItems = [
    { id: 'new-rss-2', title: 'New RSS 2', link: 'https://example.com/n2' },
    { id: 'old-rss', title: 'Pinned RSS entry', link: 'https://example.com/pinned' },
  ]
  ghIssues = [
    { id: 900003, number: 3, title: 'New issue 2', body: 'new', user: { login: 'carol' }, labels: [], html_url: 'https://github.com/acme/lru/issues/3' },
    { id: 900001, number: 1, title: 'Long-lived issue', body: 'open', user: { login: 'alice' }, labels: [], html_url: 'https://github.com/acme/lru/issues/1' },
  ]
  assert.equal((await h.rt.events.pollWatch(wMail.id, { manual: true })).emitted, 1, 'old-mail must not re-emit after SEEN_CAP rollover')
  assert.equal((await h.rt.events.pollWatch(wRss.id, { manual: true })).emitted, 1, 'old-rss must not re-emit after SEEN_CAP rollover')
  assert.equal((await h.rt.events.pollWatch(wGh.id, { manual: true })).emitted, 1, 'old-issue must not re-emit after SEEN_CAP rollover')
})

// =============================================================================
// B4-P1: eventsOnSessionSignal / eventsOnRoomSignal never cause unhandledRejection
// =============================================================================
test('B4-P1: eventsOnSessionSignal and eventsOnRoomSignal catch errors cleanly without unhandledRejection and suppress ELOCKLOST/read-only noise', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const warnings = []
  h.rt.warn = (...args) => warnings.push(args.map(String).join(' '))

  let unhandled = null
  const onUnhandled = (err) => { unhandled = err }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  // Create active session + room watches so signal dispatch executes router/ledger paths
  await h.call('events-watch-save', {
    watch: {
      name: 'Session signal watch',
      kind: 'session',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', events: ['turn_done'], fastPath: { coalesceMs: 0 } },
    },
  })
  await h.call('events-watch-save', {
    watch: {
      name: 'Room signal watch',
      kind: 'room',
      target: { kind: 'bot', botId: 'b1' },
      config: { roomId: 'r1', events: ['message'], fastPath: { coalesceMs: 0 } },
    },
  })

  // 1) Non-lease error inside dispatch: MUST resolve to 0, log rt.warn, and NEVER trigger unhandledRejection
  const origRecordEvent = h.rt.events.ledger.recordEvent
  h.rt.events.ledger.recordEvent = async () => {
    throw new Error('EIO: simulated ledger write failure during signal dispatch')
  }

  // Fire-and-forget (mirrors `void rt.eventsOnSessionSignal?.(...)` in turns.js / groups.js)
  void h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Done' })
  void h.rt.eventsOnRoomSignal({ type: 'message', roomId: 'r1', record: { seq: 1, from: 'b2', fromName: 'Builder', text: 'Hi' } })
  const sRes = await h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Done 2' })
  const rRes = await h.rt.eventsOnRoomSignal({ type: 'message', roomId: 'r1', record: { seq: 2, from: 'b2', fromName: 'Builder', text: 'Hi 2' } })
  await delay(20)
  assert.equal(unhandled, null, 'signal dispatch errors must NEVER leak as unhandledRejection')
  assert.equal(sRes, 0)
  assert.equal(rRes, 0)
  assert.ok(warnings.some(w => w.includes('session watch dispatch failed')), 'session dispatch error must be logged via rt.warn')
  assert.ok(warnings.some(w => w.includes('room watch dispatch failed')), 'room dispatch error must be logged via rt.warn')

  // 2) ELOCKLOST / bot/read-only errors: MUST resolve to 0 WITHOUT noisy warnings
  warnings.length = 0
  h.rt.events.ledger.recordEvent = async () => {
    throw Object.assign(new Error('lost lock'), { code: 'ELOCKLOST' })
  }
  assert.equal(await h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Done 3' }), 0)
  h.rt.events.ledger.recordEvent = async () => {
    throw Object.assign(new Error('read only'), { code: 'bot/read-only' })
  }
  assert.equal(await h.rt.eventsOnRoomSignal({ type: 'message', roomId: 'r1', record: { seq: 3, from: 'b2', fromName: 'Builder', text: 'Hi 3' } }), 0)
  await delay(20)
  assert.equal(unhandled, null)
  assert.equal(warnings.length, 0, 'ELOCKLOST and bot/read-only errors must not log noisy dispatch warnings')

  h.rt.events.ledger.recordEvent = origRecordEvent
})

// =============================================================================
// B3-P2: Code Mode PTC dispatch events refresh watchdog session activity
// =============================================================================
test('B3-P2: tool/ptc-dispatch-start and tool/ptc-dispatch refresh watchdog lastActivityAt during long run_code scripts', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const wd = (await h.call('events-watch-save', {
    watch: {
      name: 'PTC activity watchdog',
      kind: 'watchdog',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const t0 = 1_700_000_000_000
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'turn/start' }, nowMs: t0 })

  // Nested PTC tool starts at t0 + 25s -> refreshes activity, so t0 + 50s is only 25s (< 30s)
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'tool/ptc-dispatch-start' }, nowMs: t0 + 25_000 })
  assert.equal((await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 50_000 })).emitted, 0, 'tool/ptc-dispatch-start must refresh lastActivityAt')

  // Nested PTC tool finishes at t0 + 50s -> refreshes activity, so t0 + 75s is only 25s (< 30s)
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'tool/ptc-dispatch' }, nowMs: t0 + 50_000 })
  assert.equal((await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 75_000 })).emitted, 0, 'tool/ptc-dispatch must refresh lastActivityAt')

  // Once script actually stalls for > 30s (at t0 + 90s), watchdog still alerts cleanly!
  assert.equal((await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 90_000 })).emitted, 1, 'genuinely stalled PTC script must still trigger watchdog.stalled')
})

// =============================================================================
// PR #4697 Review-1 (P1): deferPendingRemoval callers (flushCoalescedEntry,
// drainDeferred, recoverPendingDeliveries) retain pending receipts and avoid
// marking folded items `coalesced_into` when post-delivery bookkeeping fails
// =============================================================================
test('PR4697-R1: coalesced, deferred, and folded recovery retain pending receipts when deliverNow post-delivery bookkeeping fails', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const deliveredKeys = new Set()
  const origDeliver = h.rt.deliver
  h.rt.deliver = async (opts) => {
    const res = await origDeliver(opts)
    if (opts?.idempotencyKey) deliveredKeys.add(opts.idempotencyKey)
    return res
  }
  h.rt.queryDeliveryStatus = async (_sid, query) => {
    if (query?.idempotencyKey && deliveredKeys.has(query.idempotencyKey)) {
      return { status: 'completed', consumed: true, idempotencyKey: query.idempotencyKey }
    }
    return { status: 'not_found', consumed: false }
  }

  // --- Subcase A: Coalesced batch (`flushCoalescedEntry`, deferPendingRemoval: true) ---
  const coalWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'Coalesced bookkeeping watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r1-coal' }, fastPath: { coalesceMs: 5_000 } },
    },
  })).value.watch

  const t0 = Date.now()
  const c1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r1-coal', name: 'R1Coal' },
    eventType: 'build.step',
    entityKey: 'job-1',
    summary: 'Step 1 (folded)',
    dedupeKey: 'pr4697-r1-c1',
  }, { nowMs: t0 })
  const c2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r1-coal', name: 'R1Coal' },
    eventType: 'build.step',
    entityKey: 'job-1',
    summary: 'Step 2 (leader)',
    dedupeKey: 'pr4697-r1-c2',
  }, { nowMs: t0 + 10 })

  const origRecordDecision = h.rt.events.ledger.recordDecision
  let failLeaderDecision = true
  h.rt.events.ledger.recordDecision = async (dec, opts) => {
    if (failLeaderDecision && dec?.outcome === 'delivered') {
      throw new Error('Simulated ledger failure after coalesced target delivery')
    }
    return await origRecordDecision(dec, opts)
  }

  // Trigger coalesced flush via recoverPendingDeliveries past dueAt while ledger decision fails!
  const firstCoalRec = await h.rt.events.router.recoverPendingDeliveries({ nowMs: t0 + 10_000 })
  assert.equal(h.followups.length, 1, 'coalesced leader must be delivered once')
  assert.ok(firstCoalRec.deferred >= 1, 'bookkeeping failure during coalesced flush must report deferred')
  const coalPendingAfterFail = h.rt.events.router.listPendingDeliveries()
  assert.equal(coalPendingAfterFail.length, 1, 'pending receipt must be RETAINED when coalesced bookkeeping fails')
  assert.equal(coalPendingAfterFail[0].targetAccepted?.outcome, 'delivered', 'durable targetAccepted receipt must remain on disk')
  assert.equal(h.rt.events.ledger.readEvent(c1.event.id).decisions.some(d => d.outcome === 'coalesced_into'), false, 'folded item must NOT be marked coalesced_into while leader decision failed')
  assert.equal(h.rt.events.ledger.readEvent(c2.event.id).decisions.some(d => d.outcome === 'delivered'), false)

  // Clear ledger failure and recover -> reconciles idempotently with ZERO duplicate delivery!
  failLeaderDecision = false
  const secondCoalRec = await h.rt.events.router.recoverPendingDeliveries({ nowMs: t0 + 15_000 })
  assert.equal(secondCoalRec.deferred, 0)
  assert.equal(h.followups.length, 1, 'coalesced recovery must NOT double-deliver')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0, 'pending receipt must drain once bookkeeping completes')
  assert.ok(h.rt.events.ledger.readEvent(c2.event.id).decisions.some(d => d.outcome === 'delivered' && d.deduplicated === true))
  assert.ok(h.rt.events.ledger.readEvent(c1.event.id).decisions.some(d => d.outcome === 'coalesced_into'))

  // --- Subcase B: Quiet-hours deferred one-shot watch (`drainDeferred`, completeWatch fails) ---
  const deferOnceWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'Deferred one-shot watch',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b2' },
      config: {
        match: { sourceId: 'r1-defer' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch

  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  const d1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r1-defer', name: 'R1Defer' },
    eventType: 'digest',
    entityKey: 'dig-1',
    summary: 'Quiet event 1',
    dedupeKey: 'pr4697-r1-d1',
  }, { nowMs: quietTs })
  const d2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r1-defer', name: 'R1Defer' },
    eventType: 'digest',
    entityKey: 'dig-1',
    summary: 'Quiet event 2',
    dedupeKey: 'pr4697-r1-d2',
  }, { nowMs: quietTs + 1_000 })

  // Break watches.json right after target delivery so completeWatch fails during drainDeferred!
  const watchesPath = join(h.home, 'events', 'watches.json')
  let watchesBackup = null
  const origDeliver2 = h.rt.deliver
  h.rt.deliver = async (opts) => {
    const res = await origDeliver2(opts)
    if (opts?.toId === 'b2') {
      watchesBackup = readFileSync(watchesPath, 'utf8')
      rmSync(watchesPath, { recursive: true, force: true })
      mkdirSync(watchesPath, { recursive: true })
    }
    return res
  }

  const morningTs = Date.UTC(2026, 11, 15, 10, 0)
  await h.rt.events.router.drainDeferred(morningTs)
  h.rt.deliver = origDeliver2

  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, 1, 'deferred leader must deliver once to b2')
  assert.equal(h.rt.events.router.getWatch(deferOnceWatch.id).status, 'claimed', 'one-shot watch remains claimed when completeWatch fails')
  const deferPending = h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === deferOnceWatch.id)
  assert.ok(deferPending.length >= 1, 'promoted pending receipt must be retained when drainDeferred bookkeeping fails')
  assert.equal(deferPending[0].targetAccepted?.outcome, 'delivered')
  assert.equal(h.rt.events.ledger.readEvent(d1.event.id).decisions.some(d => d.outcome === 'coalesced_into'), false, 'folded deferred item must not be marked coalesced_into prematurely')

  // Restore watches.json and recover -> completes one-shot watch & cleans pending with ZERO duplicate delivery!
  rmSync(watchesPath, { recursive: true, force: true })
  writeFileSync(watchesPath, watchesBackup)
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: morningTs + 5_000 })
  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, 1, 'must NOT double-deliver deferred one-shot on recovery')
  assert.equal(h.rt.events.router.getWatch(deferOnceWatch.id).status, 'completed')
  assert.equal(h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === deferOnceWatch.id).length, 0)
  assert.ok(h.rt.events.ledger.readEvent(d2.event.id).decisions.some(d => d.outcome === 'delivered'))

  // --- Subcase C: recoverPendingDeliveries with folded immediate entry when recordDecision fails ---
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const evFoldedId = h.rt.events.ledger.newEventId()
  const evLeaderId = h.rt.events.ledger.newEventId()
  const dKeyRec1 = h.rt.events.router.deliveryKeyOf(evFoldedId, coalWatch.id, 'bot:b1')
  const dKeyRec2 = h.rt.events.router.deliveryKeyOf(evLeaderId, coalWatch.id, 'bot:b1')
  const evFolded = await h.rt.events.ledger.recordEvent({
    id: evFoldedId,
    source: { kind: 'api', id: 'r1-coal', name: 'R1Coal' },
    trust: 'external_untrusted',
    eventType: 'build.step',
    entityKey: 'job-rec',
    summary: 'Folded recovery #1',
    dedupeKey: 'pr4697-r1-rec-1',
    deliveryPlan: [{
      deliveryKey: dKeyRec1,
      watchId: coalWatch.id,
      watchVersion: coalWatch.version,
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      mode: 'wake',
      isVirtual: false,
    }],
  })
  const evLeader = await h.rt.events.ledger.recordEvent({
    id: evLeaderId,
    source: { kind: 'api', id: 'r1-coal', name: 'R1Coal' },
    trust: 'external_untrusted',
    eventType: 'build.step',
    entityKey: 'job-rec',
    summary: 'Leader recovery #2',
    dedupeKey: 'pr4697-r1-rec-2',
    deliveryPlan: [{
      deliveryKey: dKeyRec2,
      watchId: coalWatch.id,
      watchVersion: coalWatch.version,
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      mode: 'wake',
      isVirtual: false,
    }],
  })
  writeFileSync(pendingPath, JSON.stringify([{
    deliveryKey: dKeyRec2,
    kind: 'immediate',
    eventId: evLeader.id,
    event: evLeader,
    watchId: coalWatch.id,
    watchVersion: coalWatch.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    coalescedCount: 2,
    folded: [{ eventId: evFolded.id, deliveryKey: dKeyRec1 }],
    foldedDeliveryKeys: [dKeyRec1],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  failLeaderDecision = true
  const b1Before = h.followups.filter(f => f.sessionId === 'b1').length
  const recFail = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, b1Before + 1)
  assert.ok(recFail.deferred >= 1 && recFail.remaining >= 1, 'recoverPendingDeliveries must report unresolved pending when bookkeeping fails')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 1, 'folded immediate pending entry must remain on disk')
  assert.equal(h.rt.events.ledger.readEvent(evFolded.id).decisions.length, 0, 'folded item must not be marked coalesced_into when leader decision failed')

  failLeaderDecision = false
  const recOk = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(recOk.deferred, 0)
  assert.equal(recOk.remaining, 0)
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, b1Before + 1, 'recovery retry must NOT double-deliver')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)
  assert.ok(h.rt.events.ledger.readEvent(evFolded.id).decisions.some(d => d.outcome === 'coalesced_into'))
  h.rt.events.ledger.recordDecision = origRecordDecision
})

// =============================================================================
// PR #4697 Review-2 (P1 + P2): GitHub open-list 304 still reconciles overflow
// PRs AND preserves `pullsClosed` & per-PR `pr:<num>` ETags
// =============================================================================
test('PR4697-R2: GitHub open-list 304 reconciles merged/closed overflow PRs and preserves pullsClosed and per-PR ETags', async (t) => {
  const openEtag = '"open-v1"'
  let closedEtag = '"closed-v1"'
  const openList = [
    { number: 1, title: 'PR 1', state: 'open', head: { sha: 's1' }, html_url: 'https://github.com/acme/repo/pull/1', user: { login: 'dev' } },
    { number: 2, title: 'PR 2', state: 'open', head: { sha: 's2' }, html_url: 'https://github.com/acme/repo/pull/2', user: { login: 'dev' } },
  ]
  let closedList = []
  const prDetails = {
    201: { number: 201, title: 'PR 201', state: 'open', merged: false, etag: '"pr-201-v1"' },
    202: { number: 202, title: 'PR 202', state: 'open', merged: false, etag: '"pr-202-v1"' },
    203: { number: 203, title: 'PR 203', state: 'open', merged: false, etag: '"pr-203-v1"' },
    204: { number: 204, title: 'PR 204', state: 'open', merged: false, etag: '"pr-204-v1"' },
  }
  const hits = []

  const { baseUrl } = await startHttpServer(t, (req, res) => {
    const inm = req.headers['if-none-match'] ?? ''
    if (req.url.includes('/pulls?state=open')) {
      const matched = inm === openEtag
      hits.push({ url: req.url, inm, status: matched ? 304 : 200 })
      if (matched) { res.writeHead(304, { ETag: openEtag }); res.end(); return }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: openEtag })
      res.end(JSON.stringify(openList))
      return
    }
    if (req.url.includes('/pulls?state=closed')) {
      const matched = inm === closedEtag
      hits.push({ url: req.url, inm, status: matched ? 304 : 200 })
      if (matched) { res.writeHead(304, { ETag: closedEtag }); res.end(); return }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: closedEtag })
      res.end(JSON.stringify(closedList))
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(req.url)
    if (m && prDetails[m[1]]) {
      const d = prDetails[m[1]]
      const matched = inm === d.etag
      hits.push({ url: req.url, inm, status: matched ? 304 : 200 })
      if (matched) { res.writeHead(304, { ETag: d.etag }); res.end(); return }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: d.etag })
      res.end(JSON.stringify({
        number: d.number,
        title: d.title,
        state: d.state,
        merged: d.merged,
        head: { sha: `s${d.number}` },
        html_url: `https://github.com/acme/repo/pull/${d.number}`,
        user: { login: 'dev' },
      }))
      return
    }
    res.writeHead(404); res.end()
  })

  const h = createHost(t, {
    eventsConfig: { allowLoopbackHttp: true, maxGithubOverflowChecksPerPoll: 2 },
  })
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: '304 overflow watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: { repo: 'acme/repo', apiBase: baseUrl, watch: ['pr_state'], maxPrs: 2, tokenSecret: '', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Poll 1: baseline page 1 (#1, #2) with openEtag '"open-v1"'
  assert.equal((await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 1_000 })).emitted, 0)

  // Seed 4 overflow open PRs (#201..#204) into runtime trackedPrs
  const rtPath = join(h.home, 'events', 'runtime', `${w.id}.json`)
  const rtState = JSON.parse(readFileSync(rtPath, 'utf8'))
  for (let n = 201; n <= 204; n += 1) {
    rtState.trackedPrs[String(n)] = {
      number: n,
      title: `PR ${n}`,
      state: 'open',
      merged: false,
      draft: false,
      headSha: `s${n}`,
      url: `https://github.com/acme/repo/pull/${n}`,
      author: 'dev',
      actor: 'dev',
      trackedAt: 500 + n,
      onOpenPage: false,
    }
  }
  writeFileSync(rtPath, JSON.stringify(rtState, null, 2))

  // Poll 2: open-list returns 304 Not Modified!
  // Overflow reconciliation STILL runs -> caches pullsClosed ETag + pr:201 & pr:202 ETags.
  hits.length = 0
  assert.equal((await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 10_000 })).emitted, 0)
  assert.equal(hits.find(x => x.url.includes('state=open'))?.status, 304, 'open-list must have returned 304')
  const rtAfterP2 = h.rt.events.probes.readRuntime(w.id)
  assert.equal(rtAfterP2.etags.pulls, openEtag)
  assert.equal(rtAfterP2.etags.pullsClosed, '"closed-v1"', 'open-list 304 must persist pullsClosed ETag')
  assert.equal(rtAfterP2.etags['pr:201'], '"pr-201-v1"', 'open-list 304 must persist per-PR overflow ETag')
  assert.equal(rtAfterP2.etags['pr:202'], '"pr-202-v1"')

  // Now PR #204 merges (in state=closed) and PR #203 closes (via detail) while page 1 is STILL 304!
  closedEtag = '"closed-v2"'
  closedList = [{
    number: 204,
    title: 'PR 204',
    state: 'closed',
    merged_at: '2026-12-25T12:00:00Z',
    head: { sha: 's204' },
    html_url: 'https://github.com/acme/repo/pull/204',
    user: { login: 'dev' },
  }]
  prDetails[203] = { ...prDetails[203], state: 'closed', etag: '"pr-203-v2"' }

  // Poll 3: open-list is STILL 304 -> MUST detect BOTH #204 merged (closed batch) AND #203 closed (detail)!
  hits.length = 0
  const r3 = await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 20_000 })
  assert.equal(hits.find(x => x.url.includes('state=open'))?.status, 304)
  assert.equal(hits.find(x => x.url.includes('state=closed'))?.inm, '"closed-v1"', 'closed batch must send cached ETag')
  assert.equal(r3.emitted, 2, 'open-list 304 must detect both closed-batch merge and detail-checked close')
  const texts3 = h.followups.slice(-2).map(f => f.msg.content[0].text).join('\n')
  assert.match(texts3, /PR #204 merged/)
  assert.match(texts3, /PR #203 closed/)

  // Poll 4: steady-state 304 on open-list (only #201, #202 remain overflow, <= cap) ->
  // MUST send If-None-Match for pr:201 & pr:202, receive 304, AND retain pullsClosed + pr:201 + pr:202 ETags!
  hits.length = 0
  assert.equal((await h.rt.events.pollWatch(w.id, { manual: true, nowMs: 30_000 })).emitted, 0)
  assert.equal(hits.find(x => x.url.endsWith('/pulls/201'))?.status, 304, 'pr:201 must hit 304 with retained ETag')
  assert.equal(hits.find(x => x.url.endsWith('/pulls/202'))?.status, 304, 'pr:202 must hit 304 with retained ETag')
  const rtAfterP4 = h.rt.events.probes.readRuntime(w.id)
  assert.equal(rtAfterP4.etags.pulls, openEtag)
  assert.equal(rtAfterP4.etags.pullsClosed, '"closed-v2"', 'steady-state 304 must NOT wipe pullsClosed ETag')
  assert.equal(rtAfterP4.etags['pr:201'], '"pr-201-v1"', 'steady-state 304 must NOT wipe pr:201 ETag')
  assert.equal(rtAfterP4.etags['pr:202'], '"pr-202-v1"', 'steady-state 304 must NOT wipe pr:202 ETag')
})

// =============================================================================
// PR #4697 Review-3 (P1): schedulePendingRecovery retries deferred_status_unknown
// automatically within the same lease generation until settled
// =============================================================================
test('PR4697-R3: cold-start recovery retries automatically with backoff in the same lease generation when queryDeliveryStatus initially returns claimed', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'dsb-pr4697-r3-'))
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-pr4697-r3-ws-'))
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const team = makeBaseTeam(workRoot)
  const cleanTeam = { ...team }
  delete cleanTeam._dirs
  writeFileSync(join(sharedHome, 'state.json'), JSON.stringify(cleanTeam))

  // Seed watch + immediate pending wake entry on disk
  const h1 = createHost(t, { home: sharedHome, workRoot, seed: team })
  await h1.rt.load()
  const w = (await h1.call('events-watch-save', {
    watch: {
      name: 'Claimed status retry watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r3-claimed' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const ev = await h1.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r3-claimed', name: 'R3Claimed' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Initially claimed then settled',
    dedupeKey: 'pr4697-r3-claimed-1',
  })
  const dKey = h1.rt.events.router.deliveryKeyOf(ev.id, w.id, 'bot:b1')
  writeFileSync(join(sharedHome, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: dKey,
    kind: 'immediate',
    eventId: ev.id,
    event: ev,
    watchId: w.id,
    watchVersion: w.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  await h1.dispose()

  // Boot fresh minimal cold host with short recoveryRetryMs (30ms) where queryDeliveryStatus
  // returns `claimed` on probes 1-2 and settles to `completed` on probe 3.
  const ctx = fakeContext()
  const delivered = []
  let statusChecks = 0
  const rt = {
    ctx,
    home: sharedHome,
    statePath: join(sharedHome, 'state.json'),
    config: { home: sharedHome, events: { recoveryRetryMs: 30 } },
    teamTools: [],
    warn: () => {},
    autoRoomName: () => 'Group',
    retitleRoom: async () => {},
    deliver: async (opts) => { delivered.push(opts); return { ok: true } },
    queryDeliveryStatus: async (_sid, query) => {
      if (query?.idempotencyKey === dKey) {
        statusChecks += 1
        if (statusChecks <= 2) return { status: 'claimed', consumed: false }
        return { status: 'completed', consumed: true }
      }
      return { status: 'not_found', consumed: false }
    },
  }
  storeMod.install(rt)
  ledgerMod.install(rt)
  eventsMod.install(rt)
  t.after(async () => {
    await rt.ledger?.flush?.()
    await ctx.dispose()
  })

  await rt.load()
  const genAtLoad = rt.events.leaseGeneration()

  // Wait WITHOUT calling recoverPending() or syncLease()! Backoff timer must settle within same generation.
  const deadline = Date.now() + 3_000
  while (rt.events.router.listPendingDeliveries().length > 0 && Date.now() < deadline) {
    await delay(20)
  }
  await rt.events.waitForRecovery()

  assert.equal(rt.events.leaseGeneration(), genAtLoad, 'retry must settle within the SAME lease generation')
  assert.ok(statusChecks >= 3, `expected >= 3 automatic status checks across retries, got ${statusChecks}`)
  assert.equal(rt.events.router.listPendingDeliveries().length, 0, 'pending delivery must settle automatically')
  assert.equal(delivered.length, 0, 'completed target must reconcile without duplicate delivery')
  const storedEv = rt.events.ledger.readEvent(ev.id)
  assert.ok(storedEv.decisions.some(d => d.deliveryKey === dKey && d.outcome === 'delivered' && d.deduplicated === true))

  // Once settled, generation is pinned: further syncLease() calls must not trigger extra recovery passes.
  let extraCalls = 0
  const origRec = rt.events.router.recoverPendingDeliveries
  rt.events.router.recoverPendingDeliveries = async (...args) => {
    extraCalls += 1
    return await origRec(...args)
  }
  rt.events.syncLease()
  await rt.events.waitForRecovery()
  assert.equal(extraCalls, 0, 'recovery must stop retrying once generation has zero unresolved items')
})

// =============================================================================
// PR #4697 Review-4 (P2): claimOneShotWatch preserves competing pending entries
// if saveWatches fails
// =============================================================================
test('PR4697-R4: claimOneShotWatch does not prune competing pending deliveries if saveWatches fails', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const oneShot = (await h.call('events-watch-save', {
    watch: {
      name: 'One-shot atomic claim',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r4-once' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const ev1 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r4-once', name: 'R4Once' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Candidate #1',
    dedupeKey: 'pr4697-r4-1',
  })
  const ev2 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r4-once', name: 'R4Once' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Competing candidate #2',
    dedupeKey: 'pr4697-r4-2',
  })
  const dKey1 = h.rt.events.router.deliveryKeyOf(ev1.id, oneShot.id, 'bot:b1')
  const dKey2 = h.rt.events.router.deliveryKeyOf(ev2.id, oneShot.id, 'bot:b1')

  h.rt.events.router.stagePlannedDeliveries(ev1, [{
    deliveryKey: dKey1,
    watchId: oneShot.id,
    watchVersion: oneShot.version,
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    mode: 'wake',
    isVirtual: false,
  }])
  h.rt.events.router.stagePlannedDeliveries(ev2, [{
    deliveryKey: dKey2,
    watchId: oneShot.id,
    watchVersion: oneShot.version,
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    mode: 'wake',
    isVirtual: false,
  }])
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 2)

  // Break watches.json with a directory so saveWatches throws EISDIR inside claimOneShotWatch!
  const watchesPath = join(h.home, 'events', 'watches.json')
  const watchesBackup = readFileSync(watchesPath, 'utf8')
  rmSync(watchesPath, { recursive: true, force: true })
  mkdirSync(watchesPath, { recursive: true })

  await assert.rejects(() => h.rt.events.router.deliverToWatch(ev1, oneShot))

  // Watch MUST still be active AND competing pending entry dKey2 MUST still exist in memory and on disk!
  assert.equal(h.rt.events.router.getWatch(oneShot.id).status, 'active')
  assert.equal(h.rt.events.router.getWatch(oneShot.id).enabled, true)
  const pendingInMem = h.rt.events.router.listPendingDeliveries()
  assert.ok(pendingInMem.some(p => p.deliveryKey === dKey2), 'competing pending entry dKey2 must remain in memory when saveWatches fails')
  const pendingOnDisk = JSON.parse(readFileSync(join(h.home, 'events', 'pending-deliveries.json'), 'utf8'))
  assert.ok(pendingOnDisk.some(p => p.deliveryKey === dKey2), 'competing pending entry dKey2 must remain on disk when saveWatches fails')

  // Restore watches.json -> delivery now claims, completes, and prunes competing pending cleanly!
  rmSync(watchesPath, { recursive: true, force: true })
  writeFileSync(watchesPath, watchesBackup)
  const okRes = await h.rt.events.router.deliverToWatch(ev1, oneShot)
  assert.equal(okRes.outcome, 'delivered')
  assert.equal(h.rt.events.router.getWatch(oneShot.id).status, 'completed')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dKey2), false, 'competing pending entry must be pruned once claim succeeds')
})

// =============================================================================
// PR #4697 R2-1 (P1): Synchronous signal dispatch + identity-guarded microtask
// clearSessionCausal on turn/end preserves causal chain loop/hop enforcement
// =============================================================================
test('PR4697-R2-1: eventsOnSessionSignal and eventsOnRoomSignal observe causal chain across turn/end in both listener orders without wiping a newer turn', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const emitSessionEvent = (session, event) => {
    for (const fn of h.ctx.listeners.get('session/event') ?? []) {
      fn(session, event)
    }
  }

  // Watch B observes b2 turn_done -> targets b1
  const wLoop = (await h.call('events-watch-save', {
    watch: {
      name: 'Session turn_done b2->b1',
      kind: 'session',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', events: ['turn_done'], fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // --- Subcase A: turn/end fires BEFORE eventsOnSessionSignal in the same tick ---
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] woke b2 from b1' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_upstream_a',
      causalChain: { hopCount: 1, watchIds: ['w_upstream_a'], botIds: ['b1', 'b2'], roomIds: [] },
    },
  }])
  emitSessionEvent({ id: 'b2' }, { type: 'turn/end' })
  const pA = h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Finished A' })
  await pA
  assert.equal(h.rt.events.router.getWatch(wLoop.id).status, 'paused', 'turn/end before eventsOnSessionSignal must still enforce detectCausalLoop')
  assert.equal(h.rt.events.router.getWatch(wLoop.id).pauseReason, 'causal_loop')
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 0)
  await Promise.resolve()
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'causal chain must clear once turn/end microtask runs')

  // --- Subcase B: eventsOnSessionSignal fires BEFORE turn/end + enforces MAX_CAUSAL_HOPS ---
  await h.call('events-watch-resume', { id: wLoop.id })
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] deep hop chain' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_hop_6',
      causalChain: { hopCount: 6, watchIds: ['w_h1', 'w_h2', 'w_h3', 'w_h4', 'w_h5', 'w_hop_6'], botIds: ['other_bot'], roomIds: [] },
    },
  }])
  // Synchronous signal call followed immediately by turn/end in the same synchronous tick
  const pB = h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Finished B' })
  emitSessionEvent({ id: 'b2' }, { type: 'turn/end' })
  await pB
  assert.equal(h.rt.events.router.getWatch(wLoop.id).status, 'paused', 'eventsOnSessionSignal before turn/end must enforce MAX_CAUSAL_HOPS synchronously')
  assert.equal(h.rt.events.router.getWatch(wLoop.id).pauseReason, 'causal_loop')
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 0)
  const bEvents = h.rt.events.ledger.listEvents({ watchId: wLoop.id, limit: 5 })
  assert.ok(
    bEvents.some(e => e.decisions?.some(d => d.outcome === 'blocked_causal_loop' && String(d.reason ?? '').includes('6 hops'))),
    'ledger decision must record MAX_CAUSAL_HOPS enforcement',
  )
  await Promise.resolve()
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null)

  // --- Subcase C: eventsOnRoomSignal observes active causal chain synchronously alongside turn/end ---
  const wRoom = (await h.call('events-watch-save', {
    watch: {
      name: 'Room message r1->b1',
      kind: 'room',
      target: { kind: 'bot', botId: 'b1' },
      config: { roomId: 'r1', events: ['message'], fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  await h.runPreStep('g_b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] group wake' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_room_src',
      causalChain: { hopCount: 1, watchIds: ['w_room_src'], botIds: ['b1', 'b2'], roomIds: ['r1'] },
    },
  }])
  const pC = h.rt.eventsOnRoomSignal({
    type: 'message',
    roomId: 'r1',
    record: { seq: 42, from: 'b2', fromName: 'Builder', text: 'Group echo' },
  })
  emitSessionEvent({ id: 'g_b2' }, { type: 'turn/end' })
  await pC
  assert.equal(h.rt.events.router.getWatch(wRoom.id).status, 'paused', 'eventsOnRoomSignal alongside turn/end must preserve causal loop detection')
  assert.equal(h.rt.events.router.getWatch(wRoom.id).pauseReason, 'causal_loop')
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 0)
  await Promise.resolve()
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'g_b2', botId: 'b2' }), null)

  // --- Subcase D: Turn 1 deferred microtask clear MUST NOT wipe Turn 2 causal chain set before M_clear runs ---
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] turn 1' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_turn_1',
      causalChain: { hopCount: 1, watchIds: ['w_turn_1'], botIds: ['b1'], roomIds: [] },
    },
  }])
  let resolveNext2 = null
  const turn2PreStep = h.rt.eventsPreStep(
    { agent: { id: 'b2' } },
    () => new Promise((resolve) => { resolveNext2 = resolve }),
  )
  while (!resolveNext2) await Promise.resolve()
  // Queue Turn 2's continuation microtask BEFORE Turn 1's turn/end clear microtask,
  // while activeSessionCausal still holds Turn 1's entry at turn/end capture time.
  resolveNext2({
    kind: 'accept',
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: '[Internal Event] turn 2' }],
      source: {
        kind: 'bot',
        role: 'event',
        watchId: 'w_turn_2',
        causalChain: { hopCount: 2, watchIds: ['w_turn_2'], botIds: ['b1'], roomIds: [] },
      },
    }],
  })
  emitSessionEvent({ id: 'b2' }, { type: 'turn/end' })
  await turn2PreStep
  await Promise.resolve()
  await Promise.resolve()
  const surviving = h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' })
  assert.ok(surviving, 'Turn 1 deferred clear microtask must NOT wipe Turn 2 causal chain')
  assert.ok(surviving.watchIds.includes('w_turn_2'), `expected Turn 2 watchId w_turn_2 to survive, got ${JSON.stringify(surviving)}`)
  assert.equal(surviving.watchIds.includes('w_turn_1'), false, 'Turn 1 watchId must not linger into Turn 2')
})

// =============================================================================
// PR #4697 R2-2 (P2): Rapid lease takeover N -> N+1 while gen N recovery is
// mid-flight immediately chains gen N+1 recovery and waitForRecovery awaits N+1
// =============================================================================
test('PR4697-R2-2: rapid lease takeover N->N+1 while gen N recovery is mid-flight chains gen N+1 immediately and waitForRecovery awaits N+1', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'dsb-pr4697-r2-takeover-'))
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-pr4697-r2-takeover-ws-'))
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const team = makeBaseTeam(workRoot)
  const cleanTeam = { ...team }
  delete cleanTeam._dirs
  writeFileSync(join(sharedHome, 'state.json'), JSON.stringify(cleanTeam))

  // Seed watch + immediate pending wake delivery on disk
  const h1 = createHost(t, { home: sharedHome, workRoot, seed: team })
  await h1.rt.load()
  const w = (await h1.call('events-watch-save', {
    watch: {
      name: 'Takeover chained recovery watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r2-takeover' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const ev = await h1.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r2-takeover', name: 'R2Takeover' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Recover across rapid lease takeover',
    dedupeKey: 'pr4697-r2-takeover-1',
  })
  const dKey = h1.rt.events.router.deliveryKeyOf(ev.id, w.id, 'bot:b1')
  writeFileSync(join(sharedHome, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: dKey,
    kind: 'immediate',
    eventId: ev.id,
    event: ev,
    watchId: w.id,
    watchVersion: w.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  await h1.dispose()

  // Boot fresh cold host with a gate that holds gen N recovery mid-flight
  const ctx = fakeContext()
  const delivered = []
  let statusCallCount = 0
  let releaseGenN = null
  let genNEntered = null
  const genNStarted = new Promise((resolve) => { genNEntered = resolve })
  const warnings = []
  const rt = {
    ctx,
    home: sharedHome,
    statePath: join(sharedHome, 'state.json'),
    config: { home: sharedHome },
    teamTools: [],
    warn: (...args) => warnings.push(args.map(String).join(' ')),
    autoRoomName: () => 'Group',
    retitleRoom: async () => {},
    deliver: async (opts) => { delivered.push(opts); return { ok: true } },
    queryDeliveryStatus: async (_sid, query) => {
      if (query?.idempotencyKey === dKey) {
        statusCallCount += 1
        if (statusCallCount === 1) {
          genNEntered()
          return await new Promise((resolve) => { releaseGenN = resolve })
        }
      }
      return { status: 'not_found', consumed: false }
    },
  }
  storeMod.install(rt)
  ledgerMod.install(rt)
  eventsMod.install(rt)
  t.after(async () => {
    await rt.ledger?.flush?.()
    await ctx.dispose()
  })

  await rt.load()
  await genNStarted
  const genN = rt.events.leaseGeneration()
  const waitBeforeTakeover = rt.events.waitForRecovery()

  // Rapidly take over gen N -> N+1 -> N+2 WHILE gen N recovery is blocked mid-flight!
  const takeoverStartedAt = Date.now()
  rt.events.syncLease({ forceReload: true })
  assert.equal(rt.events.leaseGeneration(), genN + 1, 'first takeover must advance generation to N+1')
  rt.events.syncLease({ forceReload: true })
  assert.equal(rt.events.leaseGeneration(), genN + 2, 'second rapid takeover must advance generation to N+2')

  let afterTakeoverSettled = false
  const waitAfterTakeover = rt.events.waitForRecovery().then((res) => {
    afterTakeoverSettled = true
    return res
  })
  await delay(30)
  assert.equal(afterTakeoverSettled, false, 'waitForRecovery must not resolve before gen N unwinds and latest gen completes')

  // Unblock gen N -> gen N unwinds (stale token), superseded N+1 skips cleanly, and N+2 immediately chains & delivers!
  releaseGenN({ status: 'not_found', consumed: false })
  const [resBefore, resAfter] = await Promise.all([waitBeforeTakeover, waitAfterTakeover])
  const elapsedMs = Date.now() - takeoverStartedAt

  assert.ok(elapsedMs < 2_000, `chained takeover recovery must run immediately without 5s LOCK_SYNC_MS wait (took ${elapsedMs}ms)`)
  assert.equal(statusCallCount, 2, 'gen N+2 must execute immediately after gen N unwinds while superseded gen N+1 skips')
  assert.equal(delivered.length, 1, 'pending event must be delivered exactly once under gen N+2')
  assert.equal(rt.events.router.listPendingDeliveries().length, 0, 'pending delivery must be cleared after gen N+2 recovery')
  assert.equal(resAfter?.recovered, 1, 'waitForRecovery after takeover must resolve with gen N+2 recovery result')
  assert.equal(resBefore?.recovered, 1, 'waitForRecovery captured before takeover must also await chained gen N+2 result')
  assert.equal(warnings.length, 0, `expected zero stale-generation recovery warnings, got: ${warnings.join('; ')}`)

  // Verify gen N+2 is now pinned: subsequent syncLease() must not re-run recovery.
  let extraRecoveries = 0
  const origRec = rt.events.router.recoverPendingDeliveries
  rt.events.router.recoverPendingDeliveries = async (...args) => {
    extraRecoveries += 1
    return await origRec(...args)
  }
  rt.events.syncLease()
  await rt.events.waitForRecovery()
  assert.equal(extraRecoveries, 0, 'gen N+2 must be pinned as recovered once chained recovery completes')
})

// =============================================================================
// PR #4697 R3-1 (P1): Coalesced mid-flush race never evicts flushing entry or
// copies prior targetAccepted/attemptedSessionIds onto a newer event
// =============================================================================
test('PR4697-R3-1: coalesced mid-flush race (before/after targetAccepted and during bookkeeping retry) keeps both pending entries isolated and delivers both events', async (t) => {
  const h = createHost(t, { eventsConfig: { statusRetryMs: 5_000 } })
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Coalesced mid-flush isolation watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r3-coal-race' }, fastPath: { coalesceMs: 60_000, maxPerHour: 50 } },
    },
  })).value.watch

  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const origRecordDecision = h.rt.events.ledger.recordDecision
  const origDeliver = h.rt.deliver

  // --- Subcase A: E2 arrives AFTER targetAccepted is stamped on E1 while E1 awaits recordDecision ---
  const r1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    eventType: 'build.step',
    entityKey: 'ent-race-a',
    summary: 'Batch 1 event E1',
    dedupeKey: 'pr4697-r3-e1',
  })
  const k1 = h.rt.events.router.deliveryKeyOf(r1.event.id, w.id, 'bot:b1')

  let e1DecisionEntered = null
  const e1DecisionGateReady = new Promise((resolve) => { e1DecisionEntered = resolve })
  let releaseE1Decision = null
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (rec?.deliveryKey === k1 && rec?.outcome === 'delivered') {
      e1DecisionEntered()
      await new Promise((resolve) => { releaseE1Decision = resolve })
    }
    return await origRecordDecision(rec, opts)
  }

  const flush1Promise = h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-race-a`)
  await e1DecisionGateReady
  assert.equal(h.followups.length, 1, 'E1 must have been delivered to target before suspending on recordDecision')

  // Ingest E2 for the SAME (watchId, entityKey) while E1 is mid-flush with targetAccepted stamped!
  const r2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    eventType: 'build.step',
    entityKey: 'ent-race-a',
    summary: 'Batch 2 event E2',
    dedupeKey: 'pr4697-r3-e2',
  })
  const k2 = h.rt.events.router.deliveryKeyOf(r2.event.id, w.id, 'bot:b1')
  assert.notEqual(k2, k1)

  const pendingDuringRaceA = h.rt.events.router.listPendingDeliveries()
  const pK1 = pendingDuringRaceA.find(p => p.deliveryKey === k1)
  const pK2 = pendingDuringRaceA.find(p => p.deliveryKey === k2)
  assert.ok(pK1, 'E1 pending entry must NOT be evicted by arriving E2')
  assert.equal(pK1.kind, 'immediate', 'flushing E1 pending entry must be detached as immediate')
  assert.equal(pK1.coalesceKey, undefined)
  assert.equal(pK1.targetAccepted?.deliveryKey, k1, 'E1 targetAccepted must be bound to k1')
  assert.equal(pK1.targetAccepted?.outcome, 'delivered')
  assert.ok(pK2, 'E2 must create its own separate coalescing pending entry')
  assert.equal(pK2.kind, 'coalescing')
  assert.equal(pK2.targetAccepted, undefined, 'E2 must NEVER inherit E1 targetAccepted receipt')
  assert.equal(pK2.attemptedSessionIds, undefined, 'E2 must NEVER inherit E1 attemptedSessionIds')
  const diskPendingA = JSON.parse(readFileSync(pendingPath, 'utf8'))
  assert.ok(diskPendingA.some(p => p.deliveryKey === k1), 'E1 write-ahead entry must stay persisted on disk')
  assert.ok(diskPendingA.some(p => p.deliveryKey === k2 && !p.targetAccepted), 'E2 must be persisted cleanly without targetAccepted')

  // Let E1 finish, then flush E2 -> BOTH E1 and E2 must deliver cleanly!
  releaseE1Decision()
  await flush1Promise
  h.rt.events.ledger.recordDecision = origRecordDecision

  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k1), false)
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k2), true)

  const flush2Res = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-race-a`)
  assert.equal(flush2Res?.outcome, 'delivered')
  assert.notEqual(flush2Res?.deduplicated, true, 'E2 must be genuinely delivered, NOT silently deduplicated')
  assert.equal(h.followups.length, 2, 'BOTH E1 and E2 must be delivered to target')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)

  // --- Subcase B: E4 arrives BEFORE targetAccepted is stamped while E3 awaits deliverToTarget ---
  const r3 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    eventType: 'build.step',
    entityKey: 'ent-race-b',
    summary: 'Batch 1 event E3',
    dedupeKey: 'pr4697-r3-e3',
  })
  const k3 = h.rt.events.router.deliveryKeyOf(r3.event.id, w.id, 'bot:b1')

  let e3DeliverEntered = null
  const e3DeliverReady = new Promise((resolve) => { e3DeliverEntered = resolve })
  let releaseE3Deliver = null
  h.rt.deliver = async (opts) => {
    if (opts?.idempotencyKey === k3) {
      e3DeliverEntered()
      await new Promise((resolve) => { releaseE3Deliver = resolve })
    }
    return await origDeliver(opts)
  }

  const flush3Promise = h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-race-b`)
  await e3DeliverReady

  const r4 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    eventType: 'build.step',
    entityKey: 'ent-race-b',
    summary: 'Batch 2 event E4',
    dedupeKey: 'pr4697-r3-e4',
  })
  const k4 = h.rt.events.router.deliveryKeyOf(r4.event.id, w.id, 'bot:b1')
  const pendingDuringRaceB = h.rt.events.router.listPendingDeliveries()
  assert.ok(pendingDuringRaceB.some(p => p.deliveryKey === k3 && p.kind === 'immediate'), 'E3 must stay in pendingDeliveries while mid-deliver')
  assert.ok(pendingDuringRaceB.some(p => p.deliveryKey === k4 && p.kind === 'coalescing' && !p.targetAccepted && !p.attemptedSessionIds), 'E4 must not inherit E3 attemptedSessionIds')

  releaseE3Deliver()
  await flush3Promise
  h.rt.deliver = origDeliver

  const flush4Res = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-race-b`)
  assert.equal(flush4Res?.outcome, 'delivered')
  assert.equal(h.followups.length, 4, 'BOTH E3 and E4 must deliver cleanly')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)

  // --- Subcase C: E5 hits bookkeepingComplete === false (enters coalesceRetryMap), then E6 arrives ---
  const r5 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    eventType: 'build.step',
    entityKey: 'ent-race-c',
    summary: 'Batch 1 event E5',
    dedupeKey: 'pr4697-r3-e5',
  })
  const k5 = h.rt.events.router.deliveryKeyOf(r5.event.id, w.id, 'bot:b1')

  let failK5Decision = true
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (failK5Decision && rec?.deliveryKey === k5 && rec?.outcome === 'delivered') {
      throw new Error('EIO: transient ledger write failure for E5')
    }
    return await origRecordDecision(rec, opts)
  }

  const flush5Res = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-race-c`)
  assert.equal(flush5Res?.bookkeepingComplete, false)
  assert.equal(h.followups.length, 5)
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1, 'E5 retry must be tracked in coalesceRetryMap')

  // E6 arrives for the SAME (watchId, entityKey) while E5 is waiting in coalesceRetryMap!
  const r6 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    eventType: 'build.step',
    entityKey: 'ent-race-c',
    summary: 'Batch 2 event E6',
    dedupeKey: 'pr4697-r3-e6',
  })
  const k6 = h.rt.events.router.deliveryKeyOf(r6.event.id, w.id, 'bot:b1')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 2, 'E5 retry and E6 new coalesce window must stay separate')
  const pendingC = h.rt.events.router.listPendingDeliveries()
  assert.ok(pendingC.some(p => p.deliveryKey === k5 && p.targetAccepted?.deliveryKey === k5), 'E5 targetAccepted must stay intact when E6 arrives')
  assert.ok(pendingC.some(p => p.deliveryKey === k6 && !p.targetAccepted), 'E6 must NOT fold E5 or inherit E5 targetAccepted')

  // Clear ledger error, flush E6 and recover E5 -> E5 reconciles without double-delivering, E6 delivers once!
  failK5Decision = false
  h.rt.events.ledger.recordDecision = origRecordDecision
  const flush6Res = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-race-c`)
  assert.equal(flush6Res?.outcome, 'delivered')
  assert.notEqual(flush6Res?.deduplicated, true)
  assert.equal(h.followups.length, 6, 'E6 must be delivered freshly while E5 waits to reconcile')

  const rec5 = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(rec5.deferred, 0)
  assert.equal(h.followups.length, 6, 'E5 bookkeeping reconciliation must NOT double-deliver')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 0, 'coalesceRetryMap must clear once E5 settles')
  assert.ok(h.rt.events.ledger.readEvent(r5.event.id).decisions.some(d => d.deliveryKey === k5 && d.outcome === 'delivered' && d.deduplicated === true))
  assert.ok(h.rt.events.ledger.readEvent(r6.event.id).decisions.some(d => d.deliveryKey === k6 && d.outcome === 'delivered' && d.deduplicated !== true))

  // --- Subcase D: Defense-in-depth — targetAccepted with mismatched deliveryKey is rejected ---
  const ev7 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r3-coal-race', name: 'R3CoalRace' },
    trust: 'external_untrusted',
    eventType: 'build.step',
    entityKey: 'ent-race-d',
    summary: 'Mismatched targetAccepted guard E7',
    dedupeKey: 'pr4697-r3-e7',
  })
  const k7 = h.rt.events.router.deliveryKeyOf(ev7.id, w.id, 'bot:b1')
  writeFileSync(pendingPath, JSON.stringify([{
    deliveryKey: k7,
    kind: 'immediate',
    eventId: ev7.id,
    event: ev7,
    watchId: w.id,
    watchVersion: w.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    targetAccepted: { deliveryKey: k1, outcome: 'delivered', sessionId: 'b1', at: Date.now() },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  const rec7 = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(rec7.deferred, 0)
  assert.equal(h.followups.length, 7, 'mismatched targetAccepted.deliveryKey must NOT suppress genuine delivery of E7')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)
})

// =============================================================================
// PR #4697 R3-2 (P2): agent/disposed falls back to agent?.session?.id
// =============================================================================
test('PR4697-R3-2: agent/disposed cleans up session causal chain and watchdog tracking when only agent.session.id is present', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const wd = (await h.call('events-watch-save', {
    watch: {
      name: 'Disposed fallback watchdog',
      kind: 'watchdog',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Seed activeSessionCausal / activeBotCausal AND activeSessions / sessionStatus on b2
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] active turn' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_disp_fallback',
      causalChain: { hopCount: 1, watchIds: ['w_disp_fallback'], botIds: ['b1', 'b2'], roomIds: [] },
    },
  }])
  const t0 = Date.now()
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'turn/start' }, nowMs: t0 })
  h.rt.events.internal.onAgentStatus({ agent: { id: 'b2' }, status: 'running', nowMs: t0 })
  assert.ok(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }))

  // Emit agent/disposed with ONLY agent.session.id (no top-level agent.id)
  h.ctx.emit('agent/disposed', { agent: { session: { id: 'b2' } } })

  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'agent/disposed with agent.session.id must clear causal chain')
  const wdRes = await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })
  assert.equal(wdRes.emitted, 0, 'agent/disposed with agent.session.id must clear internal activeSessions so watchdog does not alert')
})

// =============================================================================
// PR #4697 R4-1: Lease-lost promotePendingToImmediate & clearPendingForWatch
// never mutate in-memory pendingDeliveries without persisting
// =============================================================================
test('PR4697-R4-1: lease loss prevents promotePendingToImmediate and clearPendingForWatch from mutating in-memory pendingDeliveries', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Lease guard pending watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r4-lease' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch

  const r1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-lease', name: 'R4Lease' },
    eventType: 'ping',
    entityKey: 'ent-lease-1',
    summary: 'Coalesced event under active lease',
    dedupeKey: 'pr4697-r4-lease-1',
  })
  const k1 = h.rt.events.router.deliveryKeyOf(r1.event.id, w.id, 'bot:b1')
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  assert.equal(h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === k1)?.kind, 'coalescing')

  // Wrap teamWriteLease so we can deterministically drop the lease right at the
  // exact call inside promotePendingToImmediate (Subcase A) and clearPendingForWatch (Subcase B)
  // while keeping readOnly() === undefined so listPendingDeliveries() inspects raw in-memory state.
  const origTeamLease = h.rt.teamWriteLease
  const baseLease = origTeamLease()
  let dropAtCall = 0
  let leaseChecks = 0
  h.rt.teamWriteLease = () => {
    if (dropAtCall > 0) {
      leaseChecks += 1
      if (leaseChecks >= dropAtCall) {
        return Object.freeze({ ...baseLease, serial: baseLease.serial + 99 })
      }
    }
    return baseLease
  }

  // Subcase A: lease passes flushCoalescedEntry's tryCaptureToken (call 1) and drops right
  // at promotePendingToImmediate's isTokenValid(token) (call 2) -> must NOT mutate in-memory pendingDeliveries!
  const tokenA = h.rt.events.leaseFence.sync({ forceReload: true })
  assert.equal(h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === k1)?.kind, 'coalescing')
  dropAtCall = 2
  leaseChecks = 0
  const flushRes = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-lease-1`, { token: tokenA })
  dropAtCall = 0
  assert.equal(flushRes?.outcome, 'aborted_lease_lost', 'flushCoalesced must abort when lease drops before promotePendingToImmediate')
  assert.ok(leaseChecks >= 2, `expected promotePendingToImmediate to evaluate lease check, saw ${leaseChecks}`)
  const memAfterLostPromote = h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === k1)
  assert.equal(memAfterLostPromote?.kind, 'coalescing', 'in-memory pendingDeliveries must stay coalescing when lease is lost in promotePendingToImmediate')
  const diskAfterLostPromote = JSON.parse(readFileSync(pendingPath, 'utf8')).find(p => p.deliveryKey === k1)
  assert.equal(diskAfterLostPromote?.kind, 'coalescing', 'on-disk pendingDeliveries must stay coalescing when lease is lost')

  // Subcase B: lease passes pauseWatch's tryCaptureToken (call 1) + saveWatches writeFenced/writeJsonAtomic/replaceFileSync (calls 2-4),
  // then drops right at clearPendingForWatch's isTokenValid(token) (call 5) -> must NOT mutate in-memory pendingDeliveries!
  const liveToken = h.rt.events.leaseFence.sync({ forceReload: true })
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k1), true)
  dropAtCall = 5
  leaseChecks = 0
  const paused = h.rt.events.router.pauseWatch(w.id, 'manual', { token: liveToken })
  dropAtCall = 0
  assert.equal(paused?.status, 'paused')
  assert.ok(leaseChecks >= 5, `expected clearPendingForWatch to observe dropped lease on call 5, saw ${leaseChecks}`)
  const memAfterLostClear = h.rt.events.router.listPendingDeliveries()
  const diskAfterLostClear = JSON.parse(readFileSync(pendingPath, 'utf8'))
  assert.equal(
    memAfterLostClear.some(p => p.deliveryKey === k1),
    diskAfterLostClear.some(p => p.deliveryKey === k1),
    'in-memory pendingDeliveries must match disk when lease drops before clearPendingForWatch',
  )
  assert.equal(memAfterLostClear.some(p => p.deliveryKey === k1), true, 'clearPendingForWatch must not mutate in-memory pendingDeliveries without persisting')

  h.rt.teamWriteLease = origTeamLease
})

// =============================================================================
// PR #4697 R4-2: pauseWatch circuit-break preserves coalesceRetryMap to DLQ,
// retains targetAccepted receipts, orders saveWatches before DLQ, and deliverNow
// protects DLQ-write failure & one-shot recordDecision failure
// =============================================================================
test('PR4697-R4-2: pauseWatch circuit-break preserves coalesceRetryMap to DLQ, retains targetAccepted receipts, avoids phantom DLQ on saveWatches failure, and preserves pending on DLQ/ledger write failures', async (t) => {
  const h = createHost(t, { eventsConfig: { statusRetryMs: 60_000 } })
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Circuit break coalesceRetryMap watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r4-cb' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch

  const origQueryStatus = h.rt.queryDeliveryStatus
  const origRecordDecision = h.rt.events.ledger.recordDecision

  // Entity A: 2 folded events (a1, a2) -> flush hits `claimed` -> enters coalesceRetryMap (NO targetAccepted)
  const a1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-cb', name: 'R4CB' },
    eventType: 'alert',
    entityKey: 'ent-a',
    summary: 'Entity A folded #1',
    dedupeKey: 'pr4697-r4-a1',
  })
  const a2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-cb', name: 'R4CB' },
    eventType: 'alert',
    entityKey: 'ent-a',
    summary: 'Entity A leader #2',
    dedupeKey: 'pr4697-r4-a2',
  })
  const kA2 = h.rt.events.router.deliveryKeyOf(a2.event.id, w.id, 'bot:b1')

  h.rt.queryDeliveryStatus = async (_sid, q) => (
    q?.idempotencyKey === kA2
      ? { status: 'claimed', consumed: false }
      : { status: 'not_found', consumed: false }
  )
  const flushARes = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-a`)
  assert.equal(flushARes?.outcome, 'deferred_status_unknown')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1, 'Entity A must be queued in coalesceRetryMap')

  // Entity B: b1 delivers cleanly (uses the 1/hour quota + stamps targetAccepted), then recordDecision fails ->
  // enters coalesceRetryMap WITH targetAccepted!
  h.rt.queryDeliveryStatus = origQueryStatus
  const b1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-cb', name: 'R4CB' },
    eventType: 'alert',
    entityKey: 'ent-b',
    summary: 'Entity B delivered but ledger failed',
    dedupeKey: 'pr4697-r4-b1',
  })
  const kB1 = h.rt.events.router.deliveryKeyOf(b1.event.id, w.id, 'bot:b1')
  let failB1Decision = true
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (failB1Decision && rec?.deliveryKey === kB1 && rec?.outcome === 'delivered') {
      throw new Error('EIO: transient ledger write failure for b1')
    }
    return await origRecordDecision(rec, opts)
  }
  const flushBRes = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-b`)
  assert.equal(flushBRes?.bookkeepingComplete, false)
  assert.equal(h.followups.length, 1, 'Entity B must have delivered once')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 2, 'Entity A and Entity B must both be in coalesceRetryMap')

  // Entity C: buffered in coalesceMap; Entity D: flushes and trips rate_limit circuit break!
  const c1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-cb', name: 'R4CB' },
    eventType: 'alert',
    entityKey: 'ent-c',
    summary: 'Entity C buffered in coalesceMap',
    dedupeKey: 'pr4697-r4-c1',
  })
  const d1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-cb', name: 'R4CB' },
    eventType: 'alert',
    entityKey: 'ent-d',
    summary: 'Entity D rate-limit trigger',
    dedupeKey: 'pr4697-r4-d1',
  })
  const flushDRes = await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-d`)
  assert.equal(flushDRes?.outcome, 'paused_rate_limit')
  assert.equal(h.rt.events.router.getWatch(w.id).status, 'paused')

  const dlqIds = new Set(h.rt.events.router.listDeadLetters({ limit: 50 }).map(item => item.eventId))
  assert.ok(dlqIds.has(a1.event.id), 'folded event a1 from coalesceRetryMap must be preserved in DLQ')
  assert.ok(dlqIds.has(a2.event.id), 'leader event a2 from coalesceRetryMap must be preserved in DLQ')
  assert.ok(dlqIds.has(c1.event.id), 'buffered event c1 from coalesceMap must be preserved in DLQ')
  assert.ok(dlqIds.has(d1.event.id), 'trigger event d1 must be preserved in DLQ')
  assert.equal(dlqIds.has(b1.event.id), false, 'already targetAccepted event b1 must NOT be enqueued into DLQ')

  // b1's targetAccepted receipt must remain in pendingDeliveries for bookkeeping reconciliation!
  const pendingAfterCb = h.rt.events.router.listPendingDeliveries()
  assert.equal(pendingAfterCb.length, 1)
  assert.equal(pendingAfterCb[0].deliveryKey, kB1)
  assert.equal(pendingAfterCb[0].targetAccepted?.deliveryKey, kB1)

  // Clear ledger error and recover -> b1 reconciles without double-delivering!
  failB1Decision = false
  h.rt.events.ledger.recordDecision = origRecordDecision
  const recB1 = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(recB1.deferred, 0)
  assert.equal(h.followups.length, 1, 'b1 bookkeeping recovery must NOT double-deliver')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)
  assert.ok(h.rt.events.ledger.readEvent(b1.event.id).decisions.some(d => d.deliveryKey === kB1 && d.outcome === 'delivered' && d.deduplicated === true))

  // --- Subcase B: saveWatches fails during circuit-break pauseWatch -> ZERO phantom DLQ or ledger decisions ---
  const w2 = (await h.call('events-watch-save', {
    watch: {
      name: 'Circuit break saveWatches fail watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r4-cb-fail' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch
  const eBuf = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-cb-fail', name: 'R4CBFail' },
    eventType: 'alert',
    entityKey: 'ent-fail',
    summary: 'Buffered before failed saveWatches',
    dedupeKey: 'pr4697-r4-fail-1',
  })
  const watchesPath = join(h.home, 'events', 'watches.json')
  const watchesBackup = readFileSync(watchesPath, 'utf8')
  rmSync(watchesPath, { recursive: true, force: true })
  mkdirSync(watchesPath, { recursive: true })

  assert.throws(() => h.rt.events.router.pauseWatch(w2.id, 'rate_limit', { lastError: 'Rate limit' }))
  assert.equal(h.rt.events.router.getWatch(w2.id).status, 'active', 'watch must stay active when saveWatches fails')
  assert.equal(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.watchId === w2.id), false, 'failed saveWatches must NOT write phantom DLQ entries')
  assert.equal(h.rt.events.ledger.readEvent(eBuf.event.id).decisions.some(d => d.outcome === 'paused_rate_limit'), false, 'failed saveWatches must NOT write phantom paused_rate_limit decisions')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1, 'buffered coalesced item must stay intact when pauseWatch fails')

  rmSync(watchesPath, { recursive: true, force: true })
  writeFileSync(watchesPath, watchesBackup)
  // Clear w2's buffered item cleanly
  h.rt.events.router.deleteWatch(w2.id)

  // --- Subcase C: One-shot watch where recordDecision fails keeps targetAccepted receipt across completeWatch,
  //     and deliverNow DLQ persistence failure retains pending instead of writing terminal failed_dlq ---
  const wOnce = (await h.call('events-watch-save', {
    watch: {
      name: 'One-shot ledger fail watch',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r4-once-ledger' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  let failOnceLedger = true
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (failOnceLedger && rec?.watchId === wOnce.id && rec?.outcome === 'delivered') {
      throw new Error('EIO: transient ledger write error on one-shot')
    }
    return await origRecordDecision(rec, opts)
  }
  const onceEv = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-once-ledger', name: 'R4OnceLedger' },
    eventType: 'ping',
    summary: 'One-shot event with ledger fail',
    dedupeKey: 'pr4697-r4-once-1',
  })
  const kOnce = h.rt.events.router.deliveryKeyOf(onceEv.event.id, wOnce.id, 'bot:b2')
  assert.equal(h.rt.events.router.getWatch(wOnce.id).status, 'completed')
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kOnce && p.targetAccepted?.deliveryKey === kOnce),
    'completeWatch must preserve targetAccepted pending receipt when recordDecision failed',
  )
  failOnceLedger = false
  h.rt.events.ledger.recordDecision = origRecordDecision
  await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, 1, 'one-shot recovery must not double-deliver')
  assert.ok(h.rt.events.ledger.readEvent(onceEv.event.id).decisions.some(d => d.deliveryKey === kOnce && d.outcome === 'delivered' && d.deduplicated === true))

  // DLQ write failure on deliverToTarget error: must NOT record failed_dlq or remove pending!
  const wDlq = (await h.call('events-watch-save', {
    watch: {
      name: 'DLQ write failure watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r4-dlq-fail' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const dlqPath = join(h.home, 'events', 'dead-letters.json')
  const dlqBackup = existsSync(dlqPath) ? readFileSync(dlqPath, 'utf8') : null
  rmSync(dlqPath, { recursive: true, force: true })
  mkdirSync(dlqPath, { recursive: true })
  const origDeliver = h.rt.deliver
  h.rt.deliver = async (opts) => {
    if (opts?.toId === 'b2') throw new Error('Simulated delivery failure')
    return await origDeliver(opts)
  }
  const dlqEv = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r4-dlq-fail', name: 'R4DlqFail' },
    eventType: 'ping',
    summary: 'Delivery + DLQ both fail',
    dedupeKey: 'pr4697-r4-dlq-1',
  })
  const kDlq = h.rt.events.router.deliveryKeyOf(dlqEv.event.id, wDlq.id, 'bot:b2')
  assert.equal(h.rt.events.ledger.readEvent(dlqEv.event.id).decisions.some(d => d.outcome === 'failed_dlq'), false, 'must NOT record terminal failed_dlq when DLQ write failed')
  assert.ok(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kDlq), 'pending entry must stay on disk when DLQ write failed')

  // Restore dead-letters.json + deliver -> recovery cleanly delivers or writes DLQ!
  rmSync(dlqPath, { recursive: true, force: true })
  if (dlqBackup !== null) writeFileSync(dlqPath, dlqBackup)
  h.rt.deliver = origDeliver
  await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kDlq), false)
  assert.ok(h.rt.events.ledger.readEvent(dlqEv.event.id).decisions.some(d => d.deliveryKey === kDlq && d.outcome === 'delivered'))
})

// =============================================================================
// PR #4697 R5-1 (P1-1): drainDeferred preserves circuit-broken deferred events
// to DLQ (and retains them if DLQ write fails) instead of silently dropping them
// =============================================================================
test('PR4697-R5-1: drainDeferred preserves circuit-broken deferred events to DLQ and retains them on DLQ write failure while purging genuinely disabled/deleted watches', async (t) => {
  const h = createHost(t, { eventsConfig: { quietDrainMs: 60_000 } })
  await h.rt.load()

  const wCb = (await h.call('events-watch-save', {
    watch: {
      name: 'Circuit-broken deferred watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r5-defer-cb' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch

  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  const e1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r5-defer-cb', name: 'R5DeferCB' },
    eventType: 'alert',
    entityKey: 'ent-1',
    summary: 'Deferred circuit-break event #1',
    dedupeKey: 'pr4697-r5-cb-1',
  }, { nowMs: quietTs })
  const e2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r5-defer-cb', name: 'R5DeferCB' },
    eventType: 'alert',
    entityKey: 'ent-2',
    summary: 'Deferred circuit-break event #2',
    dedupeKey: 'pr4697-r5-cb-2',
  }, { nowMs: quietTs + 1_000 })
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 2)

  // Block dead-letters.json so circuit-break pauseWatch persists watches.json (`paused`, `rate_limit`, v+1)
  // while preserveEventsOnCircuitBreak fails, leaving deferredQueue & pendingDeliveries intact!
  const dlqPath = join(h.home, 'events', 'dead-letters.json')
  const dlqBackup = existsSync(dlqPath) ? readFileSync(dlqPath, 'utf8') : null
  rmSync(dlqPath, { recursive: true, force: true })
  mkdirSync(dlqPath, { recursive: true })

  h.rt.events.router.pauseWatch(wCb.id, 'rate_limit', { lastError: 'Rate limit exceeded', nowMs: quietTs + 2_000 })
  assert.equal(h.rt.events.router.getWatch(wCb.id).status, 'paused')
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 2, 'pauseWatch must retain deferredQueue when DLQ write fails')

  // drainDeferred while dead-letters.json is STILL broken MUST retain both items instead of dropping them!
  const morningTs = Date.UTC(2026, 11, 15, 10, 0)
  await h.rt.events.router.drainDeferred(morningTs)
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 2, 'drainDeferred must retain deferredQueue when DLQ preservation fails')
  assert.equal(h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === wCb.id).length, 2, 'drainDeferred must retain pendingDeliveries when DLQ preservation fails')

  // Restore dead-letters.json -> drainDeferred MUST now preserve both events to DLQ + record paused_rate_limit!
  rmSync(dlqPath, { recursive: true, force: true })
  if (dlqBackup !== null) writeFileSync(dlqPath, dlqBackup)
  const drainedCount = await h.rt.events.router.drainDeferred(morningTs + 1_000)
  assert.equal(drainedCount, 2)
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 0)
  assert.equal(h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === wCb.id).length, 0)
  const dlqIds = new Set(h.rt.events.router.listDeadLetters({ limit: 50 }).map(d => d.eventId))
  assert.ok(dlqIds.has(e1.event.id), 'circuit-broken deferred event e1 must be preserved in DLQ by drainDeferred')
  assert.ok(dlqIds.has(e2.event.id), 'circuit-broken deferred event e2 must be preserved in DLQ by drainDeferred')
  assert.ok(h.rt.events.ledger.readEvent(e1.event.id).decisions.some(d => d.outcome === 'paused_rate_limit'))
  assert.ok(h.rt.events.ledger.readEvent(e2.event.id).decisions.some(d => d.outcome === 'paused_rate_limit'))

  // Subcase B: Genuinely disabled watch with deferred item (e.g. crash/reload before pending pruned)
  // is purged WITHOUT enqueuing into DLQ.
  const wDis = (await h.call('events-watch-save', {
    watch: {
      name: 'Manually disabled deferred watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r5-defer-dis' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  const e3 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r5-defer-dis', name: 'R5DeferDis' },
    eventType: 'alert',
    entityKey: 'ent-3',
    summary: 'Deferred on manually disabled watch',
    dedupeKey: 'pr4697-r5-dis-1',
  }, { nowMs: quietTs })
  // Simulate persisted disabled watch while deferred pending remained on disk
  const watchesPath = join(h.home, 'events', 'watches.json')
  const rawWatches = JSON.parse(readFileSync(watchesPath, 'utf8'))
  const disRec = rawWatches.find(x => x.id === wDis.id)
  disRec.enabled = false
  disRec.status = 'disabled'
  disRec.version += 1
  writeFileSync(watchesPath, JSON.stringify(rawWatches, null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  await h.rt.events.router.drainDeferred(morningTs + 2_000)
  assert.equal(h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === wDis.id).length, 0)
  assert.equal(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.eventId === e3.event.id), false, 'manually disabled watch must NOT enqueue into DLQ')
})

// =============================================================================
// PR #4697 R5-2 (P1-2): markContextHandedOff refuses injection when zero staged
// claims matched and only injects durably confirmed subset on partial match
// =============================================================================
test('PR4697-R5-2: markContextHandedOff returns false when zero staged claims match and eventsPreStep injects only durably confirmed items', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  await h.call('events-watch-save', {
    watch: {
      name: 'Silent context watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r5-ctx' }, fastPath: { coalesceMs: 0 } },
    },
  })

  // --- Subcase A: All staged claims released/purged during await next() ---
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r5-ctx', name: 'R5Ctx' },
    eventType: 'note',
    summary: 'Context note 1 (released mid-next)',
    dedupeKey: 'pr4697-r5-ctx-1',
  })
  const queuedBeforeA = h.rt.events.router.listPendingContext('bot:b1', { includeHandedOff: true })
  assert.equal(queuedBeforeA.length, 1)
  const itemAId = queuedBeforeA[0].id
  // Direct API check: bogus claimId returns false
  assert.equal(h.rt.events.router.markContextHandedOff('b1', 'nonexistent-claim', [itemAId]), false)

  const userMsg = { role: 'user', content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } }
  const decA = await h.rt.eventsPreStep({ agent: { id: 'b1' } }, async () => {
    // Simulate concurrent claim release (e.g. reloadForLease -> reconcileContextClaims) during await next()!
    h.rt.events.router.releaseContextClaim('b1', null, [itemAId])
    return { kind: 'accept', messages: [userMsg] }
  })
  assert.equal(decA.messages.length, 1, 'eventsPreStep must NOT inject unconfirmed context item when claim was released during await next()')
  assert.equal(decA.messages[0], userMsg)

  // --- Subcase B: Partial match (1 of 2 staged items released during await next()) ---
  // itemA is still unclaimed in queue; enqueue itemB so both get staged in the same pre-step!
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r5-ctx', name: 'R5Ctx' },
    eventType: 'note',
    summary: 'Context note 2 (survives handoff)',
    dedupeKey: 'pr4697-r5-ctx-2',
  })
  const queuedBeforeB = h.rt.events.router.listPendingContext('bot:b1', { includeHandedOff: true })
  assert.equal(queuedBeforeB.length, 2)
  const itemBId = queuedBeforeB.find(x => x.id !== itemAId).id

  const decB = await h.rt.eventsPreStep({ agent: { id: 'b1' } }, async () => {
    // Release ONLY itemA during await next(), leaving itemB staged under the current claimId!
    h.rt.events.router.releaseContextClaim('b1', null, [itemAId])
    return { kind: 'accept', messages: [userMsg] }
  })
  assert.equal(decB.messages.length, 2, 'eventsPreStep must inject ONLY the durably confirmed itemB, not released itemA')
  assert.equal(decB.messages[1].source?.contextId, itemBId)
  const afterB = h.rt.events.router.listPendingContext('bot:b1', { includeHandedOff: true })
  assert.equal(afterB.find(x => x.id === itemBId)?.claims?.b1?.state, 'handed_off')
  assert.equal(afterB.find(x => x.id === itemAId)?.claims?.b1, undefined, 'released itemA must remain unclaimed (not falsely handed_off)')
})

// =============================================================================
// PR #4697 R5-3 (P2-3): deleteWatch, toggleWatch(false), saveWatch(disabled),
// and handleTargetRemoved preserve targetAccepted pending receipts
// =============================================================================
test('PR4697-R5-3: deleteWatch, toggleWatch, saveWatch(disabled), and handleTargetRemoved preserve targetAccepted pending receipts while pruning unaccepted entries', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const origRecordDecision = h.rt.events.ledger.recordDecision
  const cases = [
    { label: 'deleteWatch', botId: 'b1', mutate: w => h.rt.events.router.deleteWatch(w.id) },
    { label: 'toggleWatch(false)', botId: 'b1', mutate: w => h.rt.events.router.toggleWatch(w.id, false) },
    { label: 'saveWatch(disabled)', botId: 'b1', mutate: w => h.rt.events.router.saveWatch({ ...w, enabled: false }, { isUser: true }) },
    { label: 'handleTargetRemoved', botId: 'b3', mutate: () => h.rt.events.router.handleTargetRemoved('bot', 'b3') },
  ]

  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i]
    const sourceId = `r5-p23-${i}`
    const w = (await h.call('events-watch-save', {
      watch: {
        name: `P2-3 ${c.label} watch`,
        kind: 'push',
        target: { kind: 'bot', botId: c.botId },
        config: { match: { sourceId }, fastPath: { coalesceMs: 60_000 } },
      },
    })).value.watch

    // 1) Accepted event: flush delivers to target, stamps targetAccepted, then recordDecision fails!
    const accEv = await h.rt.events.acceptEvent({
      source: { kind: 'api', id: sourceId, name: c.label },
      eventType: 'ping',
      entityKey: `acc-${i}`,
      summary: `Accepted event for ${c.label}`,
      dedupeKey: `pr4697-r5-p23-acc-${i}`,
    })
    const kAcc = h.rt.events.router.deliveryKeyOf(accEv.event.id, w.id, `bot:${c.botId}`)
    let failAccDecision = true
    h.rt.events.ledger.recordDecision = async (rec, opts) => {
      if (failAccDecision && rec?.deliveryKey === kAcc && rec?.outcome === 'delivered') {
        throw new Error(`EIO: transient ledger failure for ${c.label}`)
      }
      return await origRecordDecision(rec, opts)
    }
    const flushRes = await h.rt.events.router.flushCoalesced(`${w.id}\u0000acc-${i}`)
    assert.equal(flushRes?.bookkeepingComplete, false)
    h.rt.events.ledger.recordDecision = origRecordDecision

    // 2) Unaccepted event: sits buffered in coalesceMap/pendingDeliveries with NO targetAccepted.
    const unaccEv = await h.rt.events.acceptEvent({
      source: { kind: 'api', id: sourceId, name: c.label },
      eventType: 'ping',
      entityKey: `unacc-${i}`,
      summary: `Unaccepted buffered event for ${c.label}`,
      dedupeKey: `pr4697-r5-p23-unacc-${i}`,
    })
    const kUnacc = h.rt.events.router.deliveryKeyOf(unaccEv.event.id, w.id, `bot:${c.botId}`)
    assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kAcc), true)
    assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kUnacc), true)

    const followupsBefore = h.followups.length

    // Mutate watch lifecycle (delete / toggle off / save disabled / target removed)
    c.mutate(w)

    const afterMutate = h.rt.events.router.listPendingDeliveries()
    assert.equal(afterMutate.some(p => p.deliveryKey === kUnacc), false, `${c.label} must prune unaccepted pending entry`)
    const keptAcc = afterMutate.find(p => p.deliveryKey === kAcc)
    assert.ok(keptAcc, `${c.label} must preserve targetAccepted pending receipt`)
    assert.equal(keptAcc.kind, 'immediate')
    assert.equal(keptAcc.coalesceKey, undefined)
    assert.equal(keptAcc.targetAccepted?.deliveryKey, kAcc)

    // Recovery reconciles the confirmed receipt cleanly with ZERO duplicate delivery!
    failAccDecision = false
    const rec = await h.rt.events.router.recoverPendingDeliveries()
    assert.equal(rec.deferred, 0)
    assert.equal(h.followups.length, followupsBefore, `${c.label} recovery must NOT double-deliver`)
    assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kAcc), false)
    assert.ok(
      h.rt.events.ledger.readEvent(accEv.event.id).decisions.some(d => d.deliveryKey === kAcc && d.outcome === 'delivered' && d.deduplicated === true),
      `${c.label} must reconcile targetAccepted receipt as delivered (deduplicated: true)`,
    )
  }
})

// =============================================================================
// PR #4697 R6-1 (P1): turn/end does not strip causalChain before async
// agent/status='idle', preserving detectCausalLoop for session.idle watches
// =============================================================================
test('PR4697-R6-1: active session preserves causalChain across turn/end and async ticks until agent/status idle enforces detectCausalLoop then clears cleanly', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const emitSessionEvent = (session, event) => {
    for (const fn of h.ctx.listeners.get('session/event') ?? []) {
      fn(session, event)
    }
  }

  // Watch observes b2 becoming idle -> wakes b1
  const wIdle = (await h.call('events-watch-save', {
    watch: {
      name: 'Session idle b2->b1 loop watch',
      kind: 'session',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', events: ['idle'], fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // 1) Start active turn on b2 triggered by causalChain containing b1
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'running' })
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] wake from b1' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_upstream_idle',
      causalChain: { hopCount: 1, watchIds: ['w_upstream_idle'], botIds: ['b1', 'b2'], roomIds: [] },
    },
  }])

  // 2) turn/end fires, followed by async microtask + macrotask ticks BEFORE agent/status='idle'
  emitSessionEvent({ id: 'b2' }, { type: 'turn/end' })
  await Promise.resolve()
  await new Promise(resolve => setImmediate(resolve))
  const midTeardownChain = h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' })
  assert.ok(midTeardownChain, 'causalChain must survive turn/end async teardown while session is still active')
  assert.ok(midTeardownChain.botIds.includes('b1'))

  // 3) Async teardown completes and emits agent/status='idle' -> session.idle MUST observe chain,
  //    enforce detectCausalLoop (pause wIdle, 0 wakes to b1), AND clear causalChain immediately!
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }), null, 'agent/status=idle must clear causalChain synchronously after reading it')

  const deadline = Date.now() + 2_000
  while (h.rt.events.router.getWatch(wIdle.id)?.status !== 'paused' && Date.now() < deadline) {
    await delay(10)
  }
  assert.equal(h.rt.events.router.getWatch(wIdle.id).status, 'paused', 'session.idle watch must detect causal loop across async turn/end -> idle')
  assert.equal(h.rt.events.router.getWatch(wIdle.id).pauseReason, 'causal_loop')
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 0, 'looping session.idle must NOT wake b1')

  // 4) Resume wIdle and run a subsequent unrelated clean turn -> MUST NOT inherit prior causalChain!
  await h.call('events-watch-resume', { id: wIdle.id })
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'running' })
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: 'Fresh human turn' }],
    source: { kind: 'user' },
  }])
  emitSessionEvent({ id: 'b2' }, { type: 'turn/end' })
  await new Promise(resolve => setImmediate(resolve))
  h.ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })

  const wakeDeadline = Date.now() + 2_000
  while (h.followups.filter(f => f.sessionId === 'b1').length === 0 && Date.now() < wakeDeadline) {
    await delay(10)
  }
  assert.equal(h.rt.events.router.getWatch(wIdle.id).status, 'active', 'unrelated clean turn must not inherit old causalChain')
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 1, 'clean session.idle must deliver normally to b1')
})

// =============================================================================
// PR #4697 R6-2 (P2-1): drainDeferred records terminal skipped_stale_watch
// ledger decision before removing pending for inactive/deleted watches
// =============================================================================
test('PR4697-R6-2: drainDeferred records terminal skipped_stale_watch decision before removing pending for stale deferred items', async (t) => {
  const h = createHost(t, { eventsConfig: { quietDrainMs: 60_000 } })
  await h.rt.load()

  const wStale = (await h.call('events-watch-save', {
    watch: {
      name: 'Stale deferred ledger watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r6-stale-defer' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch

  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  const ev = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r6-stale-defer', name: 'R6StaleDefer' },
    eventType: 'alert',
    entityKey: 'ent-stale',
    summary: 'Deferred event on soon-disabled watch',
    dedupeKey: 'pr4697-r6-stale-1',
  }, { nowMs: quietTs })
  const dKey = h.rt.events.router.deliveryKeyOf(ev.event.id, wStale.id, 'bot:b1')

  // Simulate disabled watch on disk while deferred pending entry remained persisted
  const watchesPath = join(h.home, 'events', 'watches.json')
  const rawWatches = JSON.parse(readFileSync(watchesPath, 'utf8'))
  const rec = rawWatches.find(x => x.id === wStale.id)
  rec.enabled = false
  rec.status = 'disabled'
  rec.version += 1
  writeFileSync(watchesPath, JSON.stringify(rawWatches, null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  // If recordDecision fails transiently, pending entry must be retained rather than silently dropped!
  const origRecordDecision = h.rt.events.ledger.recordDecision
  let failStaleDecision = true
  h.rt.events.ledger.recordDecision = async (d, opts) => {
    if (failStaleDecision && d?.deliveryKey === dKey && d?.outcome === 'skipped_stale_watch') {
      throw new Error('EIO: transient ledger failure on skipped_stale_watch')
    }
    return await origRecordDecision(d, opts)
  }
  const morningTs = Date.UTC(2026, 11, 15, 10, 0)
  await h.rt.events.router.drainDeferred(morningTs)
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dKey), true, 'must retain pending entry when skipped_stale_watch decision write fails')
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 1)

  // Clear ledger failure -> drainDeferred records skipped_stale_watch and removes pending!
  failStaleDecision = false
  h.rt.events.ledger.recordDecision = origRecordDecision
  await h.rt.events.router.drainDeferred(morningTs + 1_000)
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dKey), false)
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 0)
  assert.ok(
    h.rt.events.ledger.readEvent(ev.event.id).decisions.some(d => d.deliveryKey === dKey && d.outcome === 'skipped_stale_watch'),
    'drainDeferred must record terminal skipped_stale_watch ledger decision before removing pending',
  )
})

// =============================================================================
// PR #4697 R7-1 (P1-1): Circuit-broken watches preserve sibling immediate,
// planned, orphan, and concurrent in-flight deliveries to DLQ (never skipped_stale_watch)
// =============================================================================
test('PR4697-R7-1: circuit-break rate_limit preserves sibling immediate, planned, orphan, and concurrent in-flight deliveries to DLQ without skipped_stale_watch', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // --- Subcase A: Recovery with immediate + planned + orphan siblings when first hits rate_limit ---
  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Rate-limit sibling preservation watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r7-cb-sib' }, fastPath: { coalesceMs: 0, maxPerHour: 1 } },
    },
  })).value.watch

  // Consume the 1/hour quota first
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r7-cb-sib', name: 'R7CbSib' },
    eventType: 'alert',
    summary: 'Quota consumer #1',
    dedupeKey: 'pr4697-r7-e1',
  })
  assert.equal(h.followups.length, 1)

  const recordPlannedEv = async (label, dedupeKey) => {
    const id = h.rt.events.ledger.newEventId()
    const dKey = h.rt.events.router.deliveryKeyOf(id, w.id, 'bot:b1')
    const ev = await h.rt.events.ledger.recordEvent({
      id,
      source: { kind: 'api', id: 'r7-cb-sib', name: 'R7CbSib' },
      trust: 'external_untrusted',
      eventType: 'alert',
      summary: label,
      dedupeKey,
      deliveryPlan: [{
        deliveryKey: dKey,
        watchId: w.id,
        watchVersion: w.version,
        target: { kind: 'bot', botId: 'b1' },
        targetKey: 'bot:b1',
        mode: 'wake',
        isVirtual: false,
      }],
    })
    return { ev, dKey }
  }

  // e2 (immediate trigger), e3 (immediate sibling), e4 (planned sibling), e5 (ledger orphan with no pending row)
  const { ev: e2, dKey: k2 } = await recordPlannedEv('Immediate trigger E2', 'pr4697-r7-e2')
  const { ev: e3, dKey: k3 } = await recordPlannedEv('Immediate sibling E3', 'pr4697-r7-e3')
  const { ev: e4, dKey: k4 } = await recordPlannedEv('Planned sibling E4', 'pr4697-r7-e4')
  const { ev: e5, dKey: k5 } = await recordPlannedEv('Orphan planned E5', 'pr4697-r7-e5')

  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const now = Date.now()
  writeFileSync(pendingPath, JSON.stringify([
    {
      deliveryKey: k2,
      kind: 'immediate',
      eventId: e2.id,
      event: e2,
      watchId: w.id,
      watchVersion: w.version,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      isVirtual: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      deliveryKey: k3,
      kind: 'immediate',
      eventId: e3.id,
      event: e3,
      watchId: w.id,
      watchVersion: w.version,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      isVirtual: false,
      createdAt: now,
      updatedAt: now,
    },
    {
      deliveryKey: k4,
      kind: 'planned',
      eventId: e4.id,
      event: e4,
      watchId: w.id,
      watchVersion: w.version,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      isVirtual: false,
      createdAt: now,
      updatedAt: now,
    },
  ], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  const rec = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(rec.deferred, 0)
  assert.equal(h.rt.events.router.getWatch(w.id).status, 'paused')
  assert.equal(h.rt.events.router.getWatch(w.id).pauseReason, 'rate_limit')
  assert.equal(h.followups.length, 1, 'rate-limited recovery must not deliver any extra events')
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)

  const dlqIds = new Set(h.rt.events.router.listDeadLetters({ limit: 50 }).map(d => d.eventId))
  for (const [label, evObj, dKey] of [
    ['E2 immediate trigger', e2, k2],
    ['E3 immediate sibling', e3, k3],
    ['E4 planned sibling', e4, k4],
    ['E5 orphan planned', e5, k5],
  ]) {
    assert.ok(dlqIds.has(evObj.id), `${label} must be preserved in DLQ`)
    const decisions = h.rt.events.ledger.readEvent(evObj.id).decisions
    assert.ok(
      decisions.some(d => d.deliveryKey === dKey && d.outcome === 'paused_rate_limit'),
      `${label} must record paused_rate_limit in ledger`,
    )
    assert.equal(
      decisions.some(d => d.deliveryKey === dKey && d.outcome === 'skipped_stale_watch'),
      false,
      `${label} must NEVER be dropped as skipped_stale_watch`,
    )
  }

  // --- Subcase B: Concurrent in-flight deliverNow protected during pauseWatch & preserved in Step 1 ---
  const wConc = (await h.call('events-watch-save', {
    watch: {
      name: 'Concurrent in-flight circuit-break watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r7-cb-conc' }, fastPath: { coalesceMs: 0, maxPerHour: 1 } },
    },
  })).value.watch

  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r7-cb-conc', name: 'R7CbConc' },
    eventType: 'alert',
    summary: 'Concurrent quota consumer',
    dedupeKey: 'pr4697-r7-conc-1',
  })

  const origQuery = h.rt.queryDeliveryStatus
  let concEntered = null
  const concReady = new Promise((resolve) => { concEntered = resolve })
  let releaseConc = null
  let gateArmed = true
  let gatedKey = null
  h.rt.queryDeliveryStatus = async (_sid, q) => {
    if (gateArmed && q?.idempotencyKey?.includes(wConc.id)) {
      gateArmed = false
      gatedKey = q.idempotencyKey
      concEntered()
      await new Promise((resolve) => { releaseConc = resolve })
    }
    return { status: 'not_found', consumed: false }
  }

  // Launch concurrent delivery (suspends inside deliverNow Step 0 before Step 1 while in inFlightDeliveries!)
  const concPromise = h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r7-cb-conc', name: 'R7CbConc' },
    eventType: 'alert',
    summary: 'Concurrent in-flight event',
    dedupeKey: 'pr4697-r7-conc-2',
  })
  await concReady
  assert.ok(gatedKey)

  // Trigger rate_limit pause on the same watch while concPromise is still in-flight!
  const trigRes = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r7-cb-conc', name: 'R7CbConc' },
    eventType: 'alert',
    summary: 'Concurrent rate-limit trigger',
    dedupeKey: 'pr4697-r7-conc-3',
  })
  assert.equal(h.rt.events.router.getWatch(wConc.id).status, 'paused')
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === gatedKey),
    'pauseWatch must preserve in-flight delivery pending record via effectiveKeepKeys',
  )

  // Unblock concPromise -> deliverNow Step 1 must preserve it to DLQ (`paused_rate_limit`) instead of skipped_stale_watch!
  releaseConc()
  const concRes = await concPromise
  h.rt.queryDeliveryStatus = origQuery

  const dlqIdsB = new Set(h.rt.events.router.listDeadLetters({ limit: 50 }).map(d => d.eventId))
  assert.ok(dlqIdsB.has(trigRes.event.id), 'trigger event must be in DLQ')
  assert.ok(dlqIdsB.has(concRes.event.id), 'concurrent in-flight event must be preserved in DLQ by deliverNow Step 1')
  const concDecisions = h.rt.events.ledger.readEvent(concRes.event.id).decisions
  assert.ok(concDecisions.some(d => d.deliveryKey === gatedKey && d.outcome === 'paused_rate_limit'))
  assert.equal(concDecisions.some(d => d.deliveryKey === gatedKey && d.outcome === 'skipped_stale_watch'), false)
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === gatedKey), false)
})

// =============================================================================
// PR #4697 R7-2 (P1-2): onAdopted while rt.hasLoaded() === false defers
// forceReload until onLoad so 1ms overdue coalesce timers never fire pre-load
// =============================================================================
test('PR4697-R7-2: onAdopted while rt.hasLoaded() is false does not arm overdue coalesce timers before onLoad completes', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'dsb-pr4697-r7-adopted-'))
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-pr4697-r7-adopted-ws-'))
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const team = makeBaseTeam(workRoot)
  const cleanTeam = { ...team }
  delete cleanTeam._dirs
  writeFileSync(join(sharedHome, 'state.json'), JSON.stringify(cleanTeam))

  // Seed watch + OVERDUE coalescing pending entry on disk
  const h1 = createHost(t, { home: sharedHome, workRoot, seed: team })
  await h1.rt.load()
  const w = (await h1.call('events-watch-save', {
    watch: {
      name: 'Overdue coalesced watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r7-adopted' }, fastPath: { coalesceMs: 50 } },
    },
  })).value.watch
  const ev = await h1.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r7-adopted', name: 'R7Adopted' },
    trust: 'external_untrusted',
    eventType: 'alert',
    entityKey: 'ent-overdue',
    summary: 'Overdue coalesced event across cold start',
    dedupeKey: 'pr4697-r7-overdue-1',
  })
  const dKey = h1.rt.events.router.deliveryKeyOf(ev.id, w.id, 'bot:b1')
  const pastMs = Date.now() - 60_000
  writeFileSync(join(sharedHome, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: dKey,
    kind: 'coalescing',
    coalesceKey: `${w.id}\u0000ent-overdue`,
    eventId: ev.id,
    event: ev,
    watchId: w.id,
    watchVersion: w.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    coalescedCount: 1,
    folded: [],
    foldedDeliveryKeys: [],
    dueAt: pastMs,
    createdAt: pastMs,
    updatedAt: pastMs,
  }], null, 2))
  await h1.dispose()

  // Boot a controlled cold host where onAdopted fires BEFORE state is loaded (`hasLoaded() === false`,
  // `botOf()` returns undefined until load completes!)
  const ctx = fakeContext()
  const delivered = []
  let loaded = false
  const adoptedListeners = []
  const loadListeners = []
  const rt = {
    ctx,
    home: sharedHome,
    statePath: join(sharedHome, 'state.json'),
    config: { home: sharedHome },
    teamTools: [],
    warn: () => {},
    readOnly: () => undefined,
    teamWriteLease: () => ({ access: 'locked', epoch: 1, serial: 1 }),
    hasLoaded: () => loaded,
    onAdopted: (fn) => { adoptedListeners.push(fn); return () => {} },
    onLoad: (fn) => { loadListeners.push(fn); return () => {} },
    botOf: id => (loaded ? team.bots[id] : undefined),
    chatOf: id => (loaded ? team.bots[id]?.sessionId : undefined),
    roomOf: id => (loaded ? team.rooms[id] : undefined),
    deliver: async (opts) => { delivered.push(opts); return { ok: true } },
    queryDeliveryStatus: async () => ({ status: 'not_found', consumed: false }),
  }
  ledgerMod.install(rt)
  eventsMod.install(rt)
  t.after(async () => {
    await rt.ledger?.flush?.()
    await ctx.dispose()
  })

  // Fire onAdopted while hasLoaded() is STILL false and wait 60ms (far longer than 1ms overdue timer!)
  for (const fn of adoptedListeners) fn()
  await delay(60)
  assert.equal(rt.events.router.bufferStats().coalesceSize, 0, 'onAdopted pre-load must NOT arm 1ms coalesce timers before state loads')
  assert.equal(delivered.length, 0, 'must not attempt delivery before state is loaded')
  assert.equal(rt.events.router.listDeadLetters({ limit: 20 }).length, 0, 'overdue coalesced event must NOT fail into DLQ while botOf() is undefined')
  assert.equal(rt.events.router.listPendingDeliveries().length, 1, 'overdue coalesced pending entry must remain untouched until load')

  // Complete load -> onLoad triggers deferred forceReload + recovery and delivers cleanly!
  loaded = true
  for (const fn of loadListeners) fn()
  await rt.events.waitForRecovery()
  assert.equal(delivered.length, 1, 'overdue coalesced event must deliver cleanly once onLoad runs')
  assert.equal(rt.events.router.listDeadLetters({ limit: 20 }).length, 0)
  assert.equal(rt.events.router.listPendingDeliveries().length, 0)
})

// =============================================================================
// PR #4697 R7-3 (P1-3): Lease loss right before persistDeadLetters inside
// preserveEventsOnCircuitBreak writes ZERO phantom paused_* decisions & keeps buffers
// =============================================================================
test('PR4697-R7-3: lease loss before persistDeadLetters in preserveEventsOnCircuitBreak writes zero phantom ledger decisions and retains pending buffers', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Circuit break lease loss guard watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r7-cb-lease' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch

  const eBuf = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r7-cb-lease', name: 'R7CbLease' },
    eventType: 'alert',
    entityKey: 'ent-lease-cb',
    summary: 'Buffered event during lease loss on DLQ write',
    dedupeKey: 'pr4697-r7-lease-cb-1',
  })
  const kBuf = h.rt.events.router.deliveryKeyOf(eBuf.event.id, w.id, 'bot:b1')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1)

  // Drop lease right AFTER saveWatches finishes (calls 1-4), so preserveEventsOnCircuitBreak
  // sees lease loss before/during persistDeadLetters (call 5)!
  const origTeamLease = h.rt.teamWriteLease
  const baseLease = origTeamLease()
  const liveToken = h.rt.events.leaseFence.sync({ forceReload: true })
  let leaseChecks = 0
  h.rt.teamWriteLease = () => {
    leaseChecks += 1
    if (leaseChecks >= 5) {
      return Object.freeze({ ...baseLease, serial: baseLease.serial + 77 })
    }
    return baseLease
  }

  h.rt.events.router.pauseWatch(w.id, 'rate_limit', { lastError: 'Rate limit exceeded', token: liveToken })
  h.rt.teamWriteLease = origTeamLease
  await delay(20)

  // ZERO DLQ entries, ZERO phantom paused_rate_limit decisions, AND pending/coalesce buffers stay intact!
  assert.equal(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === kBuf),
    false,
    'lost lease must NOT write DLQ entry',
  )
  assert.equal(
    h.rt.events.ledger.readEvent(eBuf.event.id).decisions.some(d => d.outcome === 'paused_rate_limit'),
    false,
    'lost lease in preserveEventsOnCircuitBreak must NOT write phantom paused_rate_limit decision',
  )
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1, 'coalesceMap must retain entry when DLQ preservation aborts on lease loss')
  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kBuf),
    true,
    'pendingDeliveries must retain entry when DLQ preservation aborts on lease loss',
  )

  // Re-sync lease and recover -> now cleanly preserves to DLQ & records paused_rate_limit!
  h.rt.events.leaseFence.sync({ forceReload: true })
  await h.rt.events.router.flushCoalesced(`${w.id}\u0000ent-lease-cb`)
  assert.equal(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === kBuf),
    true,
    're-acquired lease must preserve buffered event to DLQ cleanly',
  )
  assert.ok(
    h.rt.events.ledger.readEvent(eBuf.event.id).decisions.some(d => d.deliveryKey === kBuf && d.outcome === 'paused_rate_limit'),
  )
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kBuf), false)
})

// =============================================================================
// PR #4697 R8-1 (P1): pauseWatch enforces watchVersion fencing on in-memory
// coalesceMap / deferredQueue buffers so stale v1 events never enter v2 DLQ
// =============================================================================
test('PR4697-R8-1: pauseWatch fences stale watchVersion entries out of DLQ for edited active watches (coalesceMap & deferredQueue)', async (t) => {
  const h = createHost(t, { eventsConfig: { quietDrainMs: 60_000 } })
  await h.rt.load()

  // --- Subcase A: coalesceMap stale v1 (target b1) vs current v2 (target b2) ---
  const wCoal = (await h.call('events-watch-save', {
    watch: {
      name: 'Edited coalesce watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r8-coal-ver' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch
  assert.equal(wCoal.version, 1)

  const eCoalV1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-coal-ver', name: 'R8CoalVer' },
    eventType: 'alert',
    entityKey: 'ent-v1',
    summary: 'Stale v1 coalesced event targeting b1',
    dedupeKey: 'pr4697-r8-coal-v1',
  })
  // Edit active watch v1 -> v2 (retaining enabled: true, changing target b1 -> b2)
  const wCoalV2 = (await h.call('events-watch-save', {
    watch: {
      id: wCoal.id,
      name: 'Edited coalesce watch',
      kind: 'push',
      enabled: true,
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r8-coal-ver' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch
  assert.equal(wCoalV2.version, 2)

  // Buffer a v2 event, consume the 1/hour quota with a v2 trigger, then trip rate_limit on a second v2 trigger
  const eCoalV2Buf = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-coal-ver', name: 'R8CoalVer' },
    eventType: 'alert',
    entityKey: 'ent-v2-buf',
    summary: 'Current v2 coalesced event targeting b2',
    dedupeKey: 'pr4697-r8-coal-v2-buf',
  })
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-coal-ver', name: 'R8CoalVer' },
    eventType: 'alert',
    entityKey: 'ent-v2-ok',
    summary: 'v2 quota consumer',
    dedupeKey: 'pr4697-r8-coal-v2-ok',
  })
  await h.rt.events.router.flushCoalesced(`${wCoal.id}\u0000ent-v2-ok`)

  const eCoalV2Trip = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-coal-ver', name: 'R8CoalVer' },
    eventType: 'alert',
    entityKey: 'ent-v2-trip',
    summary: 'v2 rate limit trigger',
    dedupeKey: 'pr4697-r8-coal-v2-trip',
  })
  const tripRes = await h.rt.events.router.flushCoalesced(`${wCoal.id}\u0000ent-v2-trip`)
  assert.equal(tripRes?.outcome, 'paused_rate_limit')

  const coalDlq = h.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wCoal.id)
  assert.equal(
    coalDlq.some(d => d.eventId === eCoalV1.event.id),
    false,
    'stale v1 coalesced event targeting b1 MUST NOT be written into DLQ under edited v2 target b2',
  )
  const v2BufDlq = coalDlq.find(d => d.eventId === eCoalV2Buf.event.id)
  assert.ok(v2BufDlq, 'current v2 buffered coalesced event must be preserved in DLQ')
  assert.equal(v2BufDlq.target?.botId, 'b2')
  assert.ok(coalDlq.some(d => d.eventId === eCoalV2Trip.event.id), 'v2 trigger event must be preserved in DLQ')
  assert.ok(
    h.rt.events.ledger.readEvent(eCoalV1.event.id).decisions.some(d => d.outcome === 'skipped_stale_watch'),
    'stale v1 coalesced event must record terminal skipped_stale_watch',
  )
  assert.equal(h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === wCoal.id).length, 0)

  // --- Subcase B: deferredQueue stale v1 (target b1) vs current v2 (target b2) ---
  const wDef = (await h.call('events-watch-save', {
    watch: {
      name: 'Edited deferred watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r8-def-ver' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  const eDefV1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-def-ver', name: 'R8DefVer' },
    eventType: 'alert',
    entityKey: 'def-v1',
    summary: 'Stale v1 deferred event targeting b1',
    dedupeKey: 'pr4697-r8-def-v1',
  }, { nowMs: quietTs })
  await h.call('events-watch-save', {
    watch: {
      id: wDef.id,
      name: 'Edited deferred watch',
      kind: 'push',
      enabled: true,
      target: { kind: 'bot', botId: 'b2' },
      config: {
        match: { sourceId: 'r8-def-ver' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })
  const eDefV2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-def-ver', name: 'R8DefVer' },
    eventType: 'alert',
    entityKey: 'def-v2',
    summary: 'Current v2 deferred event targeting b2',
    dedupeKey: 'pr4697-r8-def-v2',
  }, { nowMs: quietTs + 1_000 })

  h.rt.events.router.pauseWatch(wDef.id, 'rate_limit', { lastError: 'Rate limit exceeded', nowMs: quietTs + 2_000 })
  await waitFor(() => h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === wDef.id).length === 0)

  const defDlq = h.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wDef.id)
  assert.equal(
    defDlq.some(d => d.eventId === eDefV1.event.id),
    false,
    'stale v1 deferred event targeting b1 MUST NOT be written into DLQ under edited v2 target b2',
  )
  const v2DefDlq = defDlq.find(d => d.eventId === eDefV2.event.id)
  assert.ok(v2DefDlq, 'current v2 deferred event must be preserved in DLQ')
  assert.equal(v2DefDlq.target?.botId, 'b2')
  assert.ok(
    h.rt.events.ledger.readEvent(eDefV1.event.id).decisions.some(d => d.outcome === 'skipped_stale_watch'),
    'stale v1 deferred event must record terminal skipped_stale_watch',
  )
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 0)
  assert.equal(h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === wDef.id).length, 0)
})

// =============================================================================
// PR #4697 R8-2 (P2): deliverNow failed_dlq & delivery.overflow bookkeeping
// failures return bookkeepingComplete:false and retain pending without throwing
// =============================================================================
test('PR4697-R8-2: deliverNow failed_dlq ledger failure and delivery.overflow DLQ failure preserve pending with bookkeepingComplete:false', async (t) => {
  const h = createHost(t, { eventsConfig: { quietDrainMs: 60_000 } })
  await h.rt.load()

  const origDeliver = h.rt.deliver
  const origRecordDecision = h.rt.events.ledger.recordDecision

  // Subcase A: failed_dlq when recordDecision fails retains pending and returns bookkeepingComplete:false
  const wFail = (await h.call('events-watch-save', {
    watch: {
      name: 'Failed DLQ ledger fail watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r8-failed-dlq' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const eFail = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-failed-dlq', name: 'R8FailDlq' },
    eventType: 'alert',
    entityKey: 'ent-fail-dlq',
    summary: 'Delivery error + failed_dlq ledger error',
    dedupeKey: 'pr4697-r8-fail-dlq-1',
  })
  const kFail = h.rt.events.router.deliveryKeyOf(eFail.event.id, wFail.id, 'bot:b1')

  h.rt.deliver = async () => { throw new Error('Simulated delivery failure') }
  let failFailedDlqDecision = true
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (failFailedDlqDecision && rec?.deliveryKey === kFail && rec?.outcome === 'failed_dlq') {
      throw new Error('EIO: ledger write failure on failed_dlq')
    }
    return await origRecordDecision(rec, opts)
  }
  const flushFailRes = await h.rt.events.router.flushCoalesced(`${wFail.id}\u0000ent-fail-dlq`)
  assert.equal(flushFailRes?.outcome, 'failed_dlq')
  assert.equal(flushFailRes?.bookkeepingComplete, false, 'failed_dlq ledger failure must return bookkeepingComplete:false')
  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kFail),
    true,
    'pending entry must stay on disk when failed_dlq ledger write fails',
  )

  failFailedDlqDecision = false
  h.rt.events.ledger.recordDecision = origRecordDecision
  h.rt.deliver = origDeliver
  await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kFail), false)

  // Subcase B: delivery.overflow when dead-letters.json is blocked returns bookkeepingComplete:false
  // without throwing out of drainDeferred and without writing phantom paused_context_queue_full decision
  const wCtx = (await h.call('events-watch-save', {
    watch: {
      name: 'Overflow deferred context watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b2' },
      config: {
        match: { sourceId: 'r8-ctx-overflow' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  await h.call('events-watch-save', {
    watch: {
      name: 'Context queue filler watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r8-ctx-fill' }, fastPath: { coalesceMs: 0, maxPerHour: 100 } },
    },
  })

  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  const eOv = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-ctx-overflow', name: 'R8CtxOv' },
    eventType: 'note',
    entityKey: 'ov-1',
    summary: 'Deferred context event hitting overflow',
    dedupeKey: 'pr4697-r8-ov-1',
  }, { nowMs: quietTs })
  const kOv = h.rt.events.router.deliveryKeyOf(eOv.event.id, wCtx.id, 'bot:b2')

  // Fill bot:b2's contextQueue to its cap (default 50)
  for (let i = 0; i < 50; i += 1) {
    await h.rt.events.acceptEvent({
      source: { kind: 'api', id: 'r8-ctx-fill', name: 'R8CtxFill' },
      eventType: 'note',
      entityKey: `fill-${i}`,
      summary: `Fill context #${i}`,
      dedupeKey: `pr4697-r8-fill-${i}`,
    }, { nowMs: quietTs + 100 + i })
  }
  assert.equal(h.rt.events.router.listPendingContext('bot:b2').length, 50)

  const dlqPath = join(h.home, 'events', 'dead-letters.json')
  const dlqBackup = existsSync(dlqPath) ? readFileSync(dlqPath, 'utf8') : null
  rmSync(dlqPath, { recursive: true, force: true })
  mkdirSync(dlqPath, { recursive: true })

  const morningTs = Date.UTC(2026, 11, 15, 10, 0)
  // Must NOT throw out of drainDeferred!
  await h.rt.events.router.drainDeferred(morningTs)
  assert.equal(
    h.rt.events.ledger.readEvent(eOv.event.id).decisions.some(d => d.outcome === 'paused_context_queue_full'),
    false,
    'failed DLQ persistence on context overflow must NOT record phantom paused_context_queue_full decision',
  )
  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kOv && p.kind === 'immediate'),
    true,
    'pending entry must be promoted to immediate and stay on disk when context overflow DLQ persistence fails',
  )
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 1, 'promoted overflow item must remain tracked as a deferred retry until DLQ write succeeds')

  rmSync(dlqPath, { recursive: true, force: true })
  if (dlqBackup !== null) writeFileSync(dlqPath, dlqBackup)
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: morningTs + 1_000 })
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kOv), false)
  assert.ok(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === kOv))
  assert.ok(h.rt.events.ledger.readEvent(eOv.event.id).decisions.some(d => d.deliveryKey === kOv && d.outcome === 'paused_context_queue_full'))
})

// =============================================================================
// PR #4697 R8-3 (P2): dispatchForWatch persists pending-deliveries BEFORE
// mutating deferredQueue or coalesceMap so disk errors leave zero phantom state
// =============================================================================
test('PR4697-R8-3: dispatchForWatch persists pending-deliveries before committing deferredQueue or coalesceMap state', async (t) => {
  const h = createHost(t, { eventsConfig: { quietDrainMs: 60_000 } })
  await h.rt.load()

  const wDef = (await h.call('events-watch-save', {
    watch: {
      name: 'Deferred persist-first watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r8-pf-def' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  const wCoal = (await h.call('events-watch-save', {
    watch: {
      name: 'Coalesce persist-first watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r8-pf-coal' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch

  // Seed 1 valid coalescing window so we can ALSO verify fold-into-existing rollback safety
  const eExist = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r8-pf-coal', name: 'R8PfCoal' },
    eventType: 'alert',
    entityKey: 'ent-exist',
    summary: 'Existing valid coalescing event',
    dedupeKey: 'pr4697-r8-pf-exist',
  })
  const kExist = h.rt.events.router.deliveryKeyOf(eExist.event.id, wCoal.id, 'bot:b1')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1)

  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const pendingBackup = readFileSync(pendingPath, 'utf8')
  rmSync(pendingPath, { recursive: true, force: true })
  mkdirSync(pendingPath, { recursive: true })

  // 1) Quiet-hours deferred upsertPending fails -> deferredQueue MUST stay empty!
  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  await assert.rejects(
    () => h.rt.events.router.deliverToWatch(
      { id: 'evt_r8_def_fail', eventType: 'alert', entityKey: 'd1', summary: 'def fail', source: { kind: 'api', id: 'r8-pf-def' }, trust: 'external_untrusted' },
      wDef,
      { nowMs: quietTs },
    ),
  )
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 0, 'failed deferred upsertPending must not leave phantom deferredQueue entry')

  // 2) New coalesce window upsertPending fails -> coalesceMap MUST remain size 1 (no phantom new window or timer)!
  await assert.rejects(
    () => h.rt.events.router.deliverToWatch(
      { id: 'evt_r8_coal_new_fail', eventType: 'alert', entityKey: 'ent-new', summary: 'coal new fail', source: { kind: 'api', id: 'r8-pf-coal' }, trust: 'external_untrusted' },
      wCoal,
    ),
  )
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1, 'failed new coalescing upsertPending must not add phantom coalesceMap entry')

  // 3) Folding into existing coalesce window fails -> existing window MUST keep original deliveryKey & count === 1!
  await assert.rejects(
    () => h.rt.events.router.deliverToWatch(
      { id: 'evt_r8_coal_fold_fail', eventType: 'alert', entityKey: 'ent-exist', summary: 'coal fold fail', source: { kind: 'api', id: 'r8-pf-coal' }, trust: 'external_untrusted' },
      wCoal,
    ),
  )

  rmSync(pendingPath, { recursive: true, force: true })
  writeFileSync(pendingPath, pendingBackup)
  // Flushing ent-exist must deliver ONLY eExist (count === 1, NOT the failed fold event!)
  const flushRes = await h.rt.events.router.flushCoalesced(`${wCoal.id}\u0000ent-exist`)
  assert.equal(flushRes?.outcome, 'delivered')
  assert.equal(h.followups.length, 1)
  assert.ok(h.rt.events.ledger.readEvent(eExist.event.id).decisions.some(d => d.deliveryKey === kExist && d.outcome === 'delivered'))
  assert.equal(JSON.stringify(h.followups[0].msg).includes('coal fold fail'), false, 'failed fold must not mutate existing coalesce window latestEvent')
})

// =============================================================================
// PR #4697 R8-4 (P2): recoverPendingDeliveries Phase 2 flushes a detached
// overdue coalescing entry directly without flushing an unrelated newer window
// =============================================================================
test('PR4697-R8-4: recoverPendingDeliveries flushes detached overdue coalescing entry without prematurely flushing newer window sharing coalesceKey', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'Detached coalescing recovery watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r8-detached' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch

  const ev1 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r8-detached', name: 'R8Detached' },
    trust: 'external_untrusted',
    eventType: 'alert',
    entityKey: 'shared-ent',
    summary: 'Older detached overdue event E1',
    dedupeKey: 'pr4697-r8-det-1',
  })
  const ev2 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r8-detached', name: 'R8Detached' },
    trust: 'external_untrusted',
    eventType: 'alert',
    entityKey: 'shared-ent',
    summary: 'Newer future open window event E2',
    dedupeKey: 'pr4697-r8-det-2',
  })
  const k1 = h.rt.events.router.deliveryKeyOf(ev1.id, w.id, 'bot:b1')
  const k2 = h.rt.events.router.deliveryKeyOf(ev2.id, w.id, 'bot:b1')
  const cKey = `${w.id}\u0000shared-ent`
  const nowMs = Date.now()

  // Persist BOTH entries sharing coalesceKey: k1 is overdue, k2 is 60s in the future.
  // reloadForLease builds coalesceMap[cKey] -> k2, leaving k1 detached!
  writeFileSync(join(h.home, 'events', 'pending-deliveries.json'), JSON.stringify([
    {
      deliveryKey: k1,
      kind: 'coalescing',
      coalesceKey: cKey,
      eventId: ev1.id,
      event: ev1,
      watchId: w.id,
      watchVersion: w.version,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      isVirtual: false,
      coalescedCount: 1,
      folded: [],
      foldedDeliveryKeys: [],
      dueAt: nowMs - 30_000,
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
    },
    {
      deliveryKey: k2,
      kind: 'coalescing',
      coalesceKey: cKey,
      eventId: ev2.id,
      event: ev2,
      watchId: w.id,
      watchVersion: w.version,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      isVirtual: false,
      coalescedCount: 1,
      folded: [],
      foldedDeliveryKeys: [],
      dueAt: nowMs + 60_000,
      createdAt: nowMs,
      updatedAt: nowMs,
    },
  ], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  const rec = await h.rt.events.router.recoverPendingDeliveries({ nowMs })
  assert.equal(rec.recovered, 1)
  assert.equal(h.followups.length, 1, 'only detached overdue E1 must deliver; newer future E2 window must NOT be flushed early')
  assert.ok(JSON.stringify(h.followups[0].msg).includes('Older detached overdue event E1'))
  const remaining = h.rt.events.router.listPendingDeliveries()
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].deliveryKey, k2, 'newer future coalescing window E2 must remain untouched in pendingDeliveries')
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1, 'newer future coalescing window E2 must remain armed in coalesceMap')
})

// =============================================================================
// PR #4697 R8-5 (P2 + hardening): part_switch try/finally cleanup, roomOwners
// watchdog pruning, GitHub non-array 200 & overflow trackedAt preservation,
// stuck gen-N recoveryInFlight unwind cap, and agent/disposed live-agent guard
// =============================================================================
test('PR4697-R8-5: internal part_switch try/finally, roomOwners pruning, GitHub overflow trackedAt/non-array guard, stuck recovery unwind cap, and agent/disposed live-agent guard', async (t) => {
  // --- 1) internal.js: part_switch try/finally cleanup + rt.roomOwners pruning ---
  const h = createHost(t)
  await h.rt.load()
  const wd = (await h.call('events-watch-save', {
    watch: {
      name: 'R8 internal watchdog',
      kind: 'watchdog',
      target: { kind: 'bot', botId: 'b2' },
      config: { staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Seed a session watch for part_switch so onSessionSignal tries to dispatch & throws
  await h.call('events-watch-save', {
    watch: {
      name: 'Part switch watcher',
      kind: 'session',
      target: { kind: 'bot', botId: 'b2' },
      config: { botId: 'b1', events: ['part_switch'], fastPath: { coalesceMs: 0 } },
    },
  })

  const t0 = Date.now()
  const oldChat = h.rt.chatOf('b1')
  // Baseline knownChatSessions before switching b1's chat session
  await h.rt.events.internal.onStateSaved({ nowMs: t0 })
  h.rt.events.internal.onSessionEvent({ session: { id: oldChat }, event: { type: 'turn/start' }, nowMs: t0 })
  await h.runPreStep(oldChat, [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] active turn' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_part_err',
      causalChain: { hopCount: 1, watchIds: ['w_part_err'], botIds: ['b2', 'b1'], roomIds: [] },
    },
  }])
  assert.ok(h.rt.events.getActiveCausalChain({ sessionId: oldChat, botId: 'b1' }))

  // Switch b1's chat session and force recordEvent to throw inside onSessionSignal('part_switch')
  const newChat = `${oldChat}_p2`
  h.rt.state.bots.b1.sessionId = newChat
  h.rt.chatOwners.set(newChat, 'b1')
  const origRecordEvent = h.rt.events.ledger.recordEvent
  h.rt.events.ledger.recordEvent = async () => { throw new Error('Simulated part_switch ledger error') }
  await assert.rejects(() => h.rt.events.internal.onStateSaved({ nowMs: t0 + 1_000 }))
  h.rt.events.ledger.recordEvent = origRecordEvent

  // Even after onSessionSignal threw, oldChat MUST be purged from causal chain AND activeSessions!
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: oldChat, botId: 'b1' }), null, 'part_switch finally must still clear old session causal chain')
  const wdAfterPartErr = await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })
  assert.equal(wdAfterPartErr.emitted, 0, 'part_switch finally must still delete old session from activeSessions')

  // rt.roomOwners tracking + deleted-room pruning
  h.rt.roomOwners = new Map([['room_sess_r1', 'r1']])
  h.rt.events.internal.onSessionEvent({ session: { id: 'room_sess_r1' }, event: { type: 'turn/start' }, nowMs: t0 })
  delete h.rt.state.rooms.r1
  h.rt.roomOwners.delete('room_sess_r1')
  const wdAfterRoomDel = await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 120_000 })
  assert.equal(wdAfterRoomDel.emitted, 0, 'watchdog must prune activeSessions entry whose room was recorded via rt.roomOwners and later deleted')

  // --- 2) agent/disposed live-agent ownership check ---
  const liveAgentObj = { id: 'b2', tag: 'live-new' }
  const staleAgentObj = { id: 'b2', tag: 'stale-old' }
  const agentsMap = new Map([['b2', liveAgentObj]])
  const origCtxGet = h.ctx.get
  h.ctx.get = key => (key === 'agents' ? agentsMap : origCtxGet?.(key))
  await h.runPreStep('b2', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] new live agent turn' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: 'w_live_agent',
      causalChain: { hopCount: 1, watchIds: ['w_live_agent'], botIds: ['b1', 'b2'], roomIds: [] },
    },
  }])
  h.ctx.emit('agent/disposed', { agent: staleAgentObj })
  assert.ok(
    h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }),
    'agent/disposed for a stale replaced agent instance must NOT clear the new live agent causal chain',
  )
  h.ctx.emit('agent/disposed', { agent: liveAgentObj })
  assert.equal(
    h.rt.events.getActiveCausalChain({ sessionId: 'b2', botId: 'b2' }),
    null,
    'agent/disposed for the current live agent instance MUST clear causal chain',
  )
  h.ctx.get = origCtxGet

  // --- 3) probes.js: GitHub non-array 200 & overflow detail check must not bump trackedAt ahead of page-1 PRs ---
  let ghMode = '304-with-overflow-update'
  let detailHits = 0
  let nonArrayHits = 0
  const { baseUrl: ghR8Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      if (ghMode === 'non-array-200') {
        nonArrayHits += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: 'unexpected object payload' }))
        return
      }
      res.writeHead(304, { ETag: '"etag-open-v1"' })
      res.end()
      return
    }
    if (s.includes('/pulls/3')) {
      detailHits += 1
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"pr3-v2"' })
      res.end(JSON.stringify({
        number: 3,
        title: 'Overflow C updated title',
        state: 'open',
        merged: false,
        draft: false,
        head: { sha: 'c2' },
        html_url: 'https://github.com/acme/r8-repo/pull/3',
        user: { login: 'carol' },
      }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('[]')
  })
  const hGh = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await hGh.rt.load()
  const ghWatch = (await hGh.call('events-watch-save', {
    watch: {
      name: 'GH R8 overflow & non-array watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r8-repo',
        apiBase: ghR8Url,
        watch: ['pr_state'],
        maxPrs: 2,
        tokenSecret: '',
        fastPath: { coalesceMs: 0 },
      },
    },
  })).value.watch
  // Seed legacy pre-openPageTracked runtime state: PR 1 & 2 on page 1 (trackedAt 2000/1900),
  // PR 3 as overflow (trackedAt 1000, onOpenPage: false).
  const rtStatePath = join(hGh.home, 'events', 'runtime', `${ghWatch.id}.json`)
  mkdirSync(join(hGh.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(rtStatePath, JSON.stringify({
    baselined: true,
    etags: { pulls: '"etag-open-v1"' },
    trackedPrs: {
      '1': { number: 1, title: 'Page1 A', state: 'open', merged: false, draft: false, headSha: 'a1', url: 'https://github.com/acme/r8-repo/pull/1', author: 'alice', actor: 'alice', trackedAt: 2000 },
      '2': { number: 2, title: 'Page1 B', state: 'open', merged: false, draft: false, headSha: 'b1', url: 'https://github.com/acme/r8-repo/pull/2', author: 'bob', actor: 'bob', trackedAt: 1900 },
      '3': { number: 3, title: 'Overflow C', state: 'open', merged: false, draft: false, headSha: 'c1', url: 'https://github.com/acme/r8-repo/pull/3', author: 'carol', actor: 'carol', trackedAt: 1000, onOpenPage: false },
    },
  }, null, 2))
  // Poll 1: 304 on open-list + 200 on overflow PR #3 -> PR #3 updates title & preserves trackedAt=1000!
  await hGh.rt.events.probes.pollWatch(ghWatch.id, { nowMs: 50_000 })
  assert.equal(detailHits, 1, 'overflow PR #3 detail endpoint must have been fetched on 304')
  const afterPoll1 = JSON.parse(readFileSync(rtStatePath, 'utf8'))
  assert.equal(afterPoll1.trackedPrs['3'].title, 'Overflow C updated title')
  assert.equal(afterPoll1.trackedPrs['3'].trackedAt, 1000, 'overflow detail check must preserve prior trackedAt instead of overtaking page-1 PRs')
  assert.equal(afterPoll1.trackedPrs['3'].onOpenPage, false)

  // Poll 2: unexpected non-array 200 payload -> MUST preserve all 3 trackedPrs without false-closing!
  ghMode = 'non-array-200'
  const resNonArr = await hGh.rt.events.probes.pollWatch(ghWatch.id, { nowMs: 60_000 })
  assert.equal(nonArrayHits, 1)
  assert.equal(resNonArr.emitted, 0, 'non-array 200 response must not emit false closed/merged events')
  const afterPoll2 = JSON.parse(readFileSync(rtStatePath, 'utf8'))
  assert.deepEqual(Object.keys(afterPoll2.trackedPrs).sort(), ['1', '2', '3'])

  // --- 4) index.js: stuck gen-N recoveryInFlight cannot permanently wedge gen N+1 takeover ---
  const h2 = createHost(t, { eventsConfig: { staleRecoveryUnwindMs: 30 } })
  await h2.rt.load()
  const wStuck = (await h2.call('events-watch-save', {
    watch: {
      name: 'Stuck gen recovery watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r8-stuck-rec' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const evStuck = await h2.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r8-stuck-rec', name: 'R8Stuck' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Pending event across stuck gen-N recovery',
    dedupeKey: 'pr4697-r8-stuck-1',
  })
  const kStuck = h2.rt.events.router.deliveryKeyOf(evStuck.id, wStuck.id, 'bot:b1')
  writeFileSync(join(h2.home, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: kStuck,
    kind: 'immediate',
    eventId: evStuck.id,
    event: evStuck,
    watchId: wStuck.id,
    watchVersion: wStuck.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    coalescedCount: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))

  let queryCalls = 0
  let releaseNever = null
  const origQuery2 = h2.rt.queryDeliveryStatus
  h2.rt.queryDeliveryStatus = async () => {
    queryCalls += 1
    if (queryCalls === 1) {
      // Simulate permanently hung gen-1 recovery query
      return await new Promise((resolve) => { releaseNever = () => resolve({ status: 'not_found', consumed: false }) })
    }
    return { status: 'not_found', consumed: false }
  }
  t.after(() => { releaseNever?.() })

  // Trigger gen-1 takeover (starts hung recovery)
  const gen1 = h2.rt.events.leaseGeneration()
  h2.rt.events.syncLease({ forceReload: true })
  assert.equal(h2.rt.events.leaseGeneration(), gen1 + 1)
  await waitFor(() => queryCalls === 1)
  assert.equal(queryCalls, 1, 'gen-1 recovery must have started and blocked on hung queryDeliveryStatus')

  // Trigger gen-2 takeover -> bounded staleRecoveryUnwindMs (30ms) MUST allow gen-2 to proceed and deliver!
  const tStart = Date.now()
  h2.rt.events.syncLease({ forceReload: true })
  assert.equal(h2.rt.events.leaseGeneration(), gen1 + 2)
  await h2.rt.events.waitForRecovery()
  const elapsed = Date.now() - tStart
  h2.rt.queryDeliveryStatus = origQuery2
  assert.ok(elapsed < 2_000, `gen-2 recovery must not hang behind stuck gen-1 (took ${elapsed}ms)`)
  assert.equal(h2.followups.length, 1, 'gen-2 recovery must deliver pending event despite stuck gen-1')
  assert.equal(h2.rt.events.router.listPendingDeliveries().length, 0)
})

// =============================================================================
// PR #4697 R9-1 (P1): pauseWatch circuit-break keeps already-attempted and
// contextQueue/notifyAlerts deliveries out of DLQ so recovery reconciles them
// via Step 0 checkTargetAlreadyAccepted without double-delivery
// =============================================================================
test('PR4697-R9-1: pauseWatch circuit-break keeps attemptedSessionIds and contextQueue/notifyAlerts deliveries out of DLQ for idempotent Step 0 reconciliation', async (t) => {
  const h = createHost(t, { eventsConfig: { statusRetryMs: 60_000 } })
  await h.rt.load()

  // --- Subcase A: pending entry with attemptedSessionIds (unsettled wake attempt) ---
  const wWake = (await h.call('events-watch-save', {
    watch: {
      name: 'R9 attempted wake watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r9-attempt' }, fastPath: { coalesceMs: 0, maxPerHour: 1 } },
    },
  })).value.watch
  const evAttempt = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r9-attempt', name: 'R9Attempt' },
    trust: 'external_untrusted',
    eventType: 'alert',
    entityKey: 'ent-attempt',
    summary: 'Wake event already handed to target before crash',
    dedupeKey: 'pr4697-r9-attempt-1',
  })
  const kAttempt = h.rt.events.router.deliveryKeyOf(evAttempt.id, wWake.id, 'bot:b1')
  writeFileSync(join(h.home, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: kAttempt,
    kind: 'immediate',
    eventId: evAttempt.id,
    event: evAttempt,
    watchId: wWake.id,
    watchVersion: wWake.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    coalescedCount: 1,
    attemptedSessionIds: ['b1'],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  // Circuit-break wWake via pauseWatch -> MUST keep kAttempt out of DLQ!
  h.rt.events.router.pauseWatch(wWake.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  await delay(20)
  assert.equal(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === kAttempt),
    false,
    'pending entry with attemptedSessionIds must NOT be swept into DLQ on circuit-break pauseWatch',
  )
  assert.equal(
    h.rt.events.ledger.readEvent(evAttempt.id).decisions.some(d => d.outcome === 'paused_rate_limit'),
    false,
    'pending entry with attemptedSessionIds must NOT record paused_rate_limit before Step 0 reconciliation',
  )
  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kAttempt),
    true,
    'pending entry with attemptedSessionIds must remain in pendingDeliveries for Step 0 reconciliation',
  )

  // Recovery queries target status -> target confirms delivered -> reconciles without double-delivery!
  const origQuery = h.rt.queryDeliveryStatus
  h.rt.queryDeliveryStatus = async (_sid, q) => (
    q?.idempotencyKey === kAttempt
      ? { status: 'delivered', consumed: true }
      : { status: 'not_found', consumed: false }
  )
  const recWake = await h.rt.events.router.recoverPendingDeliveries()
  h.rt.queryDeliveryStatus = origQuery
  assert.equal(recWake.deferred, 0)
  assert.equal(h.followups.length, 0, 'Step 0 reconciliation must NOT double-deliver kAttempt')
  assert.equal(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === kAttempt), false)
  assert.ok(
    h.rt.events.ledger.readEvent(evAttempt.id).decisions.some(d => d.deliveryKey === kAttempt && d.outcome === 'delivered' && d.deduplicated === true),
    'kAttempt must reconcile as delivered (deduplicated) instead of DLQ',
  )
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kAttempt), false)

  // --- Subcase B: pending entries already durable in contextQueue or notifyAlerts (without targetAccepted) ---
  const wCtx = (await h.call('events-watch-save', {
    watch: {
      name: 'R9 context queued watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r9-ctx-rec' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const wNotif = (await h.call('events-watch-save', {
    watch: {
      name: 'R9 notify alert watch',
      kind: 'push',
      mode: 'notify',
      target: null,
      config: { match: { sourceId: 'r9-notif-rec' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  // Fail recordDecision right after delivery to contextQueue / notifyAlerts so items are durable
  // in context-queue.json & notify-alerts.json, then clear targetAccepted on disk to simulate
  // a crash between target write and markPendingTargetAccepted!
  const origRecordDecision = h.rt.events.ledger.recordDecision
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (rec?.outcome === 'context_queued' || rec?.outcome === 'notified') {
      throw new Error('Simulated crash before ledger decision')
    }
    return await origRecordDecision(rec, opts)
  }
  const eCtx = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r9-ctx-rec', name: 'R9CtxRec' },
    eventType: 'note',
    summary: 'Context event durable before markPendingTargetAccepted',
    dedupeKey: 'pr4697-r9-ctx-1',
  })
  const eNotif = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r9-notif-rec', name: 'R9NotifRec' },
    eventType: 'note',
    summary: 'Notify event durable before markPendingTargetAccepted',
    dedupeKey: 'pr4697-r9-notif-1',
  })
  h.rt.events.ledger.recordDecision = origRecordDecision

  const kCtx = h.rt.events.router.deliveryKeyOf(eCtx.event.id, wCtx.id, 'bot:b2')
  const kNotif = h.rt.events.router.deliveryKeyOf(eNotif.event.id, wNotif.id, 'user')
  // Strip targetAccepted from pending-deliveries.json to simulate crash BEFORE markPendingTargetAccepted
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const stripped = JSON.parse(readFileSync(pendingPath, 'utf8')).map((item) => {
    const copy = { ...item }
    delete copy.targetAccepted
    return copy
  })
  writeFileSync(pendingPath, JSON.stringify(stripped, null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  h.rt.events.router.pauseWatch(wCtx.id, 'context_queue_full', { lastError: 'Context queue full' })
  h.rt.events.router.pauseWatch(wNotif.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  await delay(20)

  const dlqKeys = new Set(h.rt.events.router.listDeadLetters({ limit: 50 }).map(d => d.deliveryKey))
  assert.equal(dlqKeys.has(kCtx), false, 'contextQueue-durable delivery must NOT be dead-lettered by pauseWatch')
  assert.equal(dlqKeys.has(kNotif), false, 'notifyAlerts-durable delivery must NOT be dead-lettered by pauseWatch')
  const keptPendingKeys = new Set(h.rt.events.router.listPendingDeliveries().map(p => p.deliveryKey))
  assert.ok(keptPendingKeys.has(kCtx), 'kCtx must stay pending for Step 0 reconciliation')
  assert.ok(keptPendingKeys.has(kNotif), 'kNotif must stay pending for Step 0 reconciliation')

  const recBoth = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(recBoth.deferred, 0)
  assert.ok(h.rt.events.ledger.readEvent(eCtx.event.id).decisions.some(d => d.deliveryKey === kCtx && d.outcome === 'context_queued' && d.deduplicated === true))
  assert.ok(h.rt.events.ledger.readEvent(eNotif.event.id).decisions.some(d => d.deliveryKey === kNotif && d.outcome === 'notified' && d.deduplicated === true))
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)
})

// =============================================================================
// PR #4697 R9-2 (P2s): dispatchPlanEntry principal-denial one-shot completion,
// claimed one-shot recovery sweep across private Bot shard, and
// onPausedTrailingEvent fan-out to non-paused matching push watches
// =============================================================================
test('PR4697-R9-2: dispatchPlanEntry principal-denial completes claimed one-shot, private-shard claimed one-shot sweep finalizes, and onPausedTrailingEvent fans out to matching push watches', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // --- 1) dispatchPlanEntry principal-denial completes claimed one-shot watch ---
  const wOnceDenied = (await h.call('events-watch-save', {
    watch: {
      name: 'Claimed one-shot principal denied',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r9-once-deny' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const evDeny = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r9-once-deny', name: 'R9OnceDeny' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Revoked principal planned event',
    dedupeKey: 'pr4697-r9-deny-1',
    meta: { principalScoped: true, keyId: 'revoked_key_r9' },
  })
  const kDeny = h.rt.events.router.deliveryKeyOf(evDeny.id, wOnceDenied.id, 'bot:b1')
  const watchesPath = join(h.home, 'events', 'watches.json')
  const wList1 = JSON.parse(readFileSync(watchesPath, 'utf8'))
  const denyRec = wList1.find(w => w.id === wOnceDenied.id)
  denyRec.enabled = false
  denyRec.status = 'claimed'
  denyRec.claimedDeliveryKey = kDeny
  writeFileSync(watchesPath, JSON.stringify(wList1, null, 2))
  writeFileSync(join(h.home, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: kDeny,
    kind: 'planned',
    eventId: evDeny.id,
    event: evDeny,
    watchId: wOnceDenied.id,
    watchVersion: denyRec.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  h.rt.apiPrincipalByKeyId = () => null
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(h.rt.events.router.getWatch(wOnceDenied.id).status, 'completed', 'claimed one-shot denied by principal in dispatchPlanEntry must finalize to completed')
  assert.ok(h.rt.events.ledger.readEvent(evDeny.id).decisions.some(d => d.deliveryKey === kDeny && d.outcome === 'denied_source_scope'))
  delete h.rt.apiPrincipalByKeyId

  // --- 2) claimed one-shot recovery sweep finds terminal decision in private Bot shard when target=user & createdBy=user ---
  h.rt.state.bots.bPriv = {
    id: 'bPriv',
    name: 'PrivateBot',
    sessionId: 'bPriv',
    private: true,
    workspace: h.workRoot,
  }
  const wPrivSweep = (await h.call('events-watch-save', {
    watch: {
      name: 'User one-shot with private shard decision',
      kind: 'push',
      once: true,
      mode: 'notify',
      target: null,
      config: { match: { sourceId: 'r9-priv-sweep' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const evPriv = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r9-priv-sweep', name: 'R9PrivSweep' },
    trust: 'external_untrusted',
    eventType: 'ping',
    summary: 'Private shard event for user one-shot watch',
    dedupeKey: 'pr4697-r9-priv-sweep-1',
    privateBotId: 'bPriv',
  }, { privateBotId: 'bPriv' })
  const kPriv = h.rt.events.router.deliveryKeyOf(evPriv.id, wPrivSweep.id, 'user')
  await h.rt.events.ledger.recordDecision({
    eventId: evPriv.id,
    deliveryKey: kPriv,
    watchId: wPrivSweep.id,
    subId: wPrivSweep.id,
    outcome: 'notified',
    target: { kind: 'user' },
  }, { privateBotId: 'bPriv' })
  const wList2 = JSON.parse(readFileSync(watchesPath, 'utf8'))
  const privRec = wList2.find(w => w.id === wPrivSweep.id)
  privRec.enabled = false
  privRec.status = 'claimed'
  privRec.claimedDeliveryKey = kPriv
  writeFileSync(watchesPath, JSON.stringify(wList2, null, 2))
  writeFileSync(join(h.home, 'events', 'pending-deliveries.json'), '[]\n')
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(h.rt.events.router.getWatch(wPrivSweep.id).status, 'completed', 'claimed one-shot recovery sweep must check private Bot shards when privId is undefined')

  // --- 3) onPausedTrailingEvent fans out trailing polled events to independent enabled push watches ---
  const { baseUrl: ghR9Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title: `PR ${n}`,
        state: 'closed',
        merged: true,
        merged_at: '2026-12-26T10:00:00Z',
        draft: false,
        head: { sha: `s${n}` },
        html_url: `https://github.com/acme/r9-fanout/pull/${n}`,
        user: { login: 'dev' },
        merged_by: { login: 'dev' },
      }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('[]')
  })
  const hFan = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await hFan.rt.load()
  const wGhSrc = (await hFan.call('events-watch-save', {
    watch: {
      name: 'GH source watch (maxPerHour=1)',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r9-fanout',
        apiBase: ghR9Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch
  await hFan.call('events-watch-save', {
    watch: {
      name: 'Independent push fan-out watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceKind: 'github', sourceId: wGhSrc.id }, fastPath: { coalesceMs: 0 } },
    },
  })

  // Seed baseline with 3 open PRs; next poll closes all 3 in one batch!
  const rtStatePath = join(hFan.home, 'events', 'runtime', `${wGhSrc.id}.json`)
  mkdirSync(join(hFan.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(rtStatePath, JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '10': { number: 10, title: 'PR 10', state: 'open', merged: false, draft: false, headSha: 's10', url: 'https://github.com/acme/r9-fanout/pull/10', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '11': { number: 11, title: 'PR 11', state: 'open', merged: false, draft: false, headSha: 's11', url: 'https://github.com/acme/r9-fanout/pull/11', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
      '12': { number: 12, title: 'PR 12', state: 'open', merged: false, draft: false, headSha: 's12', url: 'https://github.com/acme/r9-fanout/pull/12', author: 'carol', actor: 'carol', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))
  const b2Before = hFan.followups.filter(f => f.sessionId === 'b2').length
  await hFan.rt.events.probes.pollWatch(wGhSrc.id, { nowMs: Date.now() })
  assert.equal(hFan.rt.events.router.getWatch(wGhSrc.id).status, 'paused', 'source watch must pause on rate_limit after PR 10 & PR 11')
  const ghDlq = hFan.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wGhSrc.id)
  assert.equal(ghDlq.length, 2, 'PR 11 (trigger) and PR 12 (trailing) must both be in source watch DLQ')
  const b2After = hFan.followups.filter(f => f.sessionId === 'b2').length
  assert.equal(b2After - b2Before, 3, 'independent push watch must receive ALL 3 PR events including trailing PR 12 after source watch paused')
})

// =============================================================================
// PR #4697 R10-1 (Both P1s in flushCoalescedEntry):
//  (a) deleted watch with unaccepted attemptedSessionIds settles cleanly to
//      skipped_stale_watch without throwing on liveWatch.mode or looping
//  (b) revoked/narrowed API principal on coalesced retry with unaccepted
//      attemptedSessionIds rejects with denied_source_scope instead of delivering
// =============================================================================
test('PR4697-R10-1: flushCoalescedEntry with unaccepted attemptedSessionIds settles cleanly on deleted watch and enforces revoked principal recoveryAccess', async (t) => {
  const h = createHost(t, { eventsConfig: { statusRetryMs: 60_000 } })
  await h.rt.load()

  // --- Subcase A: deleted coalescing watch with unaccepted attemptedSessionIds ---
  const wDel = (await h.call('events-watch-save', {
    watch: {
      name: 'Deleted coalesced attempt watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r10-del-coal' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const eFold = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r10-del-coal', name: 'R10Del' },
    eventType: 'alert',
    entityKey: 'ent-del',
    summary: 'Folded event before watch delete',
    dedupeKey: 'pr4697-r10-del-1',
  })
  const eLead = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r10-del-coal', name: 'R10Del' },
    eventType: 'alert',
    entityKey: 'ent-del',
    summary: 'Leader event before watch delete',
    dedupeKey: 'pr4697-r10-del-2',
  })
  const kFold = h.rt.events.router.deliveryKeyOf(eFold.event.id, wDel.id, 'bot:b1')
  const kLead = h.rt.events.router.deliveryKeyOf(eLead.event.id, wDel.id, 'bot:b1')

  // Simulate an unsettled prior attempt (attemptedSessionIds set on disk, target status = claimed initially -> enters coalesceRetryMap)
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const rawPendingA = JSON.parse(readFileSync(pendingPath, 'utf8'))
  const recA = rawPendingA.find(p => p.deliveryKey === kLead)
  recA.attemptedSessionIds = ['b1']
  writeFileSync(pendingPath, JSON.stringify(rawPendingA, null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  const origQuery = h.rt.queryDeliveryStatus
  let queryMode = 'claimed'
  h.rt.queryDeliveryStatus = async () => (
    queryMode === 'claimed'
      ? { status: 'claimed', consumed: false }
      : { status: 'not_found', consumed: false }
  )
  const firstRec = await h.rt.events.router.recoverPendingDeliveries({ nowMs: Date.now() + 120_000 })
  assert.ok(firstRec.deferred >= 1, 'claimed target status must defer and keep entry in coalesceRetryMap')

  // Now delete the watch while kLead is in coalesceRetryMap with attemptedSessionIds,
  // then target confirms not_found -> recoverPendingDeliveries MUST settle to skipped_stale_watch (NO throw, NO loop)!
  h.rt.events.router.deleteWatch(wDel.id)
  queryMode = 'not_found'
  const recDel = await h.rt.events.router.recoverPendingDeliveries({ nowMs: Date.now() + 240_000 })
  h.rt.queryDeliveryStatus = origQuery
  assert.equal(recDel.deferred, 0, 'deleted watch with unaccepted attemptedSessionIds must not loop or remain deferred')
  assert.equal(h.followups.length, 0, 'deleted watch must not deliver')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kLead), false)
  assert.ok(h.rt.events.ledger.readEvent(eLead.event.id).decisions.some(d => d.deliveryKey === kLead && d.outcome === 'skipped_stale_watch'))
  assert.ok(h.rt.events.ledger.readEvent(eFold.event.id).decisions.some(d => d.deliveryKey === kFold && d.outcome === 'skipped_stale_watch'))

  // --- Subcase B: revoked API principal on coalescing retry with unaccepted attemptedSessionIds ---
  const wPrin = (await h.call('events-watch-save', {
    watch: {
      name: 'Revoked principal coalesced retry watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r10-revoked-coal' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  let principalActive = true
  h.rt.apiPrincipalByKeyId = keyId => (
    keyId === 'key_r10_revokable' && principalActive
      ? { keyId, hasScope: () => true, canAccessBot: () => true }
      : null
  )
  const ePrin = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r10-revoked-coal', name: 'R10Revoked' },
    eventType: 'alert',
    entityKey: 'ent-prin',
    summary: 'Principal-scoped coalesced event',
    dedupeKey: 'pr4697-r10-prin-1',
    meta: { principalScoped: true, keyId: 'key_r10_revokable' },
  })
  const kPrin = h.rt.events.router.deliveryKeyOf(ePrin.event.id, wPrin.id, 'bot:b2')
  // Stamp attemptedSessionIds (simulating unsettled prior attempt where target did NOT accept)
  const rawPendingB = JSON.parse(readFileSync(pendingPath, 'utf8'))
  const recB = rawPendingB.find(p => p.deliveryKey === kPrin)
  recB.attemptedSessionIds = ['b2']
  writeFileSync(pendingPath, JSON.stringify(rawPendingB, null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  // Revoke principal BEFORE coalesced retry flushes; target reports not_found -> MUST reject with denied_source_scope!
  principalActive = false
  const recPrin = await h.rt.events.router.recoverPendingDeliveries({ nowMs: Date.now() + 120_000 })
  delete h.rt.apiPrincipalByKeyId
  assert.equal(recPrin.deferred, 0, 'revoked API principal coalesced retry must settle cleanly without deferring')
  assert.equal(h.followups.length, 0, 'revoked API principal must NEVER deliver to target')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kPrin), false)
  assert.ok(h.rt.events.ledger.readEvent(ePrin.event.id).decisions.some(d => d.deliveryKey === kPrin && d.outcome === 'denied_source_scope'))
})

// =============================================================================
// PR #4697 R10-2 (P2s): pauseWatch preserves non-terminal folded items even when
// leader is terminal and preserves legacy private-Bot folded shard resolution;
// onPausedTrailingEvent persists primary plan entry so crash before DLQ recovers
// =============================================================================
test('PR4697-R10-2: pauseWatch preserves non-terminal folded items on terminal leader with private shard fallback, and onPausedTrailingEvent persists primary deliveryPlan for crash recovery', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // --- 1) pauseWatch: leader already terminal, folded legacy private item non-terminal -> still preserved to DLQ ---
  h.rt.state.bots.bPriv10 = {
    id: 'bPriv10',
    name: 'PrivateBot10',
    sessionId: 'bPriv10',
    private: true,
    workspace: h.workRoot,
  }
  const wFoldTerm = (await h.call('events-watch-save', {
    watch: {
      name: 'Private folded watch on terminal leader',
      kind: 'push',
      target: { kind: 'bot', botId: 'bPriv10' },
      config: { match: { sourceId: 'r10-fold-term' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const evFoldPriv = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r10-fold-term', name: 'R10FoldTerm' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Legacy private folded event',
    dedupeKey: 'pr4697-r10-fold-priv-1',
    privateBotId: 'bPriv10',
  }, { privateBotId: 'bPriv10' })
  const evLeadPriv = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r10-fold-term', name: 'R10FoldTerm' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Terminal leader private event',
    dedupeKey: 'pr4697-r10-fold-priv-2',
    privateBotId: 'bPriv10',
  }, { privateBotId: 'bPriv10' })
  const kFoldPriv = h.rt.events.router.deliveryKeyOf(evFoldPriv.id, wFoldTerm.id, 'bot:bPriv10')
  const kLeadPriv = h.rt.events.router.deliveryKeyOf(evLeadPriv.id, wFoldTerm.id, 'bot:bPriv10')
  await h.rt.events.ledger.recordDecision({
    eventId: evLeadPriv.id,
    deliveryKey: kLeadPriv,
    watchId: wFoldTerm.id,
    subId: wFoldTerm.id,
    outcome: 'paused_rate_limit',
    target: { kind: 'bot', botId: 'bPriv10' },
  }, { privateBotId: 'bPriv10' })
  // Seed pending entry with terminal leader and legacy folded item (omitting eventPrivateBotId!)
  writeFileSync(join(h.home, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: kLeadPriv,
    kind: 'immediate',
    eventId: evLeadPriv.id,
    event: evLeadPriv,
    watchId: wFoldTerm.id,
    watchVersion: wFoldTerm.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'bPriv10' },
    targetKey: 'bot:bPriv10',
    privateBotId: 'bPriv10',
    isVirtual: false,
    coalescedCount: 2,
    folded: [{ eventId: evFoldPriv.id, deliveryKey: kFoldPriv, privateBotId: 'bPriv10' }],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  h.rt.events.router.pauseWatch(wFoldTerm.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  await waitFor(() => h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === wFoldTerm.id).length === 0)
  const dlqItems = h.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wFoldTerm.id)
  assert.equal(dlqItems.some(d => d.deliveryKey === kLeadPriv), false, 'already terminal leader must not be duplicated into DLQ')
  const foldedDlq = dlqItems.find(d => d.deliveryKey === kFoldPriv)
  assert.ok(foldedDlq, 'non-terminal folded item on a terminal leader pending entry must be preserved into DLQ')
  assert.equal(foldedDlq.summary, 'Legacy private folded event', 'legacy private folded entry without eventPrivateBotId must still resolve its private shard')

  // --- 2) onPausedTrailingEvent persists primary plan entry in record.deliveryPlan for crash recovery ---
  const { baseUrl: ghR10Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title: `PR ${n}`,
        state: 'closed',
        merged: true,
        merged_at: '2026-12-26T12:00:00Z',
        draft: false,
        head: { sha: `r10s${n}` },
        html_url: `https://github.com/acme/r10-crash/pull/${n}`,
        user: { login: 'dev' },
        merged_by: { login: 'dev' },
      }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('[]')
  })
  const hCrash = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await hCrash.rt.load()
  const wCrashSrc = (await hCrash.call('events-watch-save', {
    watch: {
      name: 'GH trailing crash-recovery watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r10-crash',
        apiBase: ghR10Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch
  const rtCrashPath = join(hCrash.home, 'events', 'runtime', `${wCrashSrc.id}.json`)
  mkdirSync(join(hCrash.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(rtCrashPath, JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '20': { number: 20, title: 'PR 20', state: 'open', merged: false, draft: false, headSha: 'r10s20', url: 'https://github.com/acme/r10-crash/pull/20', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '21': { number: 21, title: 'PR 21', state: 'open', merged: false, draft: false, headSha: 'r10s21', url: 'https://github.com/acme/r10-crash/pull/21', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
      '22': { number: 22, title: 'PR 22', state: 'open', merged: false, draft: false, headSha: 'r10s22', url: 'https://github.com/acme/r10-crash/pull/22', author: 'carol', actor: 'carol', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))
  // Simulate crash right AFTER recordEvent on trailing PR 22 by throwing in recordDeadLetter!
  const origRecordDlq = hCrash.rt.events.router.recordDeadLetter
  let trailingFailOnce = true
  hCrash.rt.events.router.recordDeadLetter = (...args) => {
    if (trailingFailOnce && args[0]?.summary?.includes('PR #22')) {
      trailingFailOnce = false
      throw new Error('Simulated crash between recordEvent and recordDeadLetter on trailing PR 22')
    }
    return origRecordDlq(...args)
  }
  await hCrash.rt.events.probes.pollWatch(wCrashSrc.id, { nowMs: Date.now() })
  hCrash.rt.events.router.recordDeadLetter = origRecordDlq

  // Before recovery, PR 22 is recorded in ledger with deliveryPlan containing wCrashSrc, NOT in DLQ yet
  assert.equal(
    hCrash.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.summary?.includes('PR #22')),
    false,
    'simulated crash must have aborted before recordDeadLetter for PR #22',
  )
  // Cold-start / orphan recovery MUST recover PR #22 via its persisted primary deliveryPlan entry into DLQ!
  await hCrash.rt.events.router.recoverPendingDeliveries()
  assert.equal(
    hCrash.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.summary?.includes('PR #22') && d.pauseReason === 'rate_limit'),
    true,
    'orphan recovery must recover crashed trailing event into DLQ via persisted primary deliveryPlan entry',
  )
})

// =============================================================================
// PR #4697 R11-1 (P1 Path A + Path B):
//  - Path A: drainDeferred promotes deferred batch to kind:'immediate' BEFORE
//    deliverNow, AND rebuildPendingIndexes promotes legacy kind:'deferred' entries
//    with attemptedSessionIds/targetAccepted so inactive-watch restarts reconcile
//    via Phase 2 instead of permanently stranding in pending-deliveries.json.
//  - Path B: bookkeepingComplete:false after targetAccepted does NOT re-push E1
//    into deferredQueue, so a subsequent same-entity E2 never folds delivered E1.
// =============================================================================
test('PR4697-R11-1: drainDeferred promotes to immediate before delivery (Path A inactive-watch restart + Path B no same-entity re-folding after bookkeepingComplete:false)', async (t) => {
  const h = createHost(t, { eventsConfig: { quietDrainMs: 60_000, statusRetryMs: 60_000 } })
  await h.rt.load()

  // --- Path A: legacy kind:'deferred' with attemptedSessionIds/targetAccepted on an inactive watch across reload/restart ---
  const wInactive = (await h.call('events-watch-save', {
    watch: {
      name: 'R11 Path A deferred watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r11-path-a' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  const evA1 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r11-path-a', name: 'R11PathA' },
    trust: 'external_untrusted',
    eventType: 'alert',
    entityKey: 'ent-path-a',
    summary: 'Legacy deferred entry attempted before crash while watch paused',
    dedupeKey: 'pr4697-r11-path-a-1',
  })
  const kA1 = h.rt.events.router.deliveryKeyOf(evA1.id, wInactive.id, 'bot:b1')

  // Simulate persisted paused watch + legacy kind:'deferred' entry that already recorded attemptedSessionIds
  const watchesPath = join(h.home, 'events', 'watches.json')
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const rawWatches = JSON.parse(readFileSync(watchesPath, 'utf8'))
  const recW = rawWatches.find(x => x.id === wInactive.id)
  recW.enabled = false
  recW.status = 'paused'
  recW.pauseReason = 'rate_limit'
  recW.version += 1
  writeFileSync(watchesPath, JSON.stringify(rawWatches, null, 2))
  writeFileSync(pendingPath, JSON.stringify([{
    deliveryKey: kA1,
    kind: 'deferred',
    eventId: evA1.id,
    event: evA1,
    watchId: wInactive.id,
    watchVersion: wInactive.version,
    mode: 'wake',
    target: { kind: 'bot', botId: 'b1' },
    targetKey: 'bot:b1',
    isVirtual: false,
    coalescedCount: 1,
    attemptedSessionIds: ['b1'],
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
  }], null, 2))

  // Reload for lease (triggers rebuildPendingIndexes) -> must promote kA1 out of deferredQueue!
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 0, 'rebuildPendingIndexes must NOT load attempted deferred entry into deferredQueue')
  assert.equal(h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === kA1)?.kind, 'immediate')

  // Target confirms delivered -> Phase 2 reconciles cleanly (not stranded, no duplicate delivery)!
  const origQuery = h.rt.queryDeliveryStatus
  h.rt.queryDeliveryStatus = async (_sid, q) => (
    q?.idempotencyKey === kA1
      ? { status: 'delivered', consumed: true }
      : { status: 'not_found', consumed: false }
  )
  const recA = await h.rt.events.router.recoverPendingDeliveries()
  h.rt.queryDeliveryStatus = origQuery
  assert.equal(recA.deferred, 0)
  assert.equal(recA.remaining, 0)
  assert.equal(h.followups.length, 0, 'Path A recovery must reconcile without double-delivering')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kA1), false, 'Path A pending entry must not be stranded')
  assert.ok(h.rt.events.ledger.readEvent(evA1.id).decisions.some(d => d.deliveryKey === kA1 && d.outcome === 'delivered' && d.deduplicated === true))

  // --- Path B: drainDeferred bookkeepingComplete:false followed by same-entity E2 ---
  const wB = (await h.call('events-watch-save', {
    watch: {
      name: 'R11 Path B deferred watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: {
        match: { sourceId: 'r11-path-b' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  const quietTs = Date.UTC(2026, 11, 14, 23, 30)
  const morningTs = Date.UTC(2026, 11, 15, 10, 0)

  const eB1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r11-path-b', name: 'R11PathB' },
    eventType: 'alert',
    entityKey: 'shared-b',
    summary: 'Deferred E1 delivered before transient ledger failure',
    dedupeKey: 'pr4697-r11-path-b-1',
  }, { nowMs: quietTs })
  const kB1 = h.rt.events.router.deliveryKeyOf(eB1.event.id, wB.id, 'bot:b2')

  const origRecordDecision = h.rt.events.ledger.recordDecision
  let failB1Ledger = true
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (failB1Ledger && rec?.deliveryKey === kB1 && rec?.outcome === 'delivered') {
      throw new Error('EIO: transient ledger failure on E1')
    }
    return await origRecordDecision(rec, opts)
  }
  await h.rt.events.router.drainDeferred(morningTs)
  const pendingB1 = h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === kB1)
  assert.equal(pendingB1?.kind, 'immediate', 'drainDeferred must promote E1 to kind:immediate BEFORE deliverNow')
  assert.equal(pendingB1?.targetAccepted?.deliveryKey, kB1)
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 1, 'promoted E1 is isolated in deferred retry tracking (not re-foldable in deferredQueue)')
  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, 1)

  // Before E1 reconciles, same-entity E2 arrives during next quiet hours and drains -> MUST NOT fold E1!
  failB1Ledger = false
  h.rt.events.ledger.recordDecision = origRecordDecision
  const eB2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r11-path-b', name: 'R11PathB' },
    eventType: 'alert',
    entityKey: 'shared-b',
    summary: 'Second deferred E2 on same entityKey',
    dedupeKey: 'pr4697-r11-path-b-2',
  }, { nowMs: Date.UTC(2026, 11, 15, 23, 30) })
  const kB2 = h.rt.events.router.deliveryKeyOf(eB2.event.id, wB.id, 'bot:b2')
  await h.rt.events.router.drainDeferred(Date.UTC(2026, 11, 16, 10, 0))
  await h.rt.events.router.recoverPendingDeliveries()

  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length, 2, 'E1 and E2 must each deliver exactly once')
  const dB1 = h.rt.events.ledger.readEvent(eB1.event.id).decisions
  assert.equal(dB1.some(d => d.outcome === 'coalesced_into'), false, 'already-delivered E1 must NEVER be recorded as coalesced_into E2')
  assert.ok(dB1.some(d => d.deliveryKey === kB1 && d.outcome === 'delivered' && d.deduplicated === true))
  assert.ok(h.rt.events.ledger.readEvent(eB2.event.id).decisions.some(d => d.deliveryKey === kB2 && d.outcome === 'delivered'))
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)
})

// =============================================================================
// PR #4697 R11-2 (P2): Steady-state immediate delivery returning
// bookkeepingComplete:false or deferred_status_unknown auto-retries in-process
// on the SAME lease generation without restart or lease takeover
// =============================================================================
test('PR4697-R11-2: steady-state immediate delivery returning bookkeepingComplete:false or deferred_status_unknown retries in-process on the same lease generation', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 30 } })
  await h.rt.load()
  // Confirm initial startup recovery already settled on this generation
  await h.rt.events.waitForRecovery()
  const genStart = h.rt.events.leaseGeneration()

  const wImm = (await h.call('events-watch-save', {
    watch: {
      name: 'R11 steady-state immediate retry watch',
      kind: 'push',
      once: true,
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r11-steady-imm' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const origRecordDecision = h.rt.events.ledger.recordDecision
  let failOnce = true
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (failOnce && rec?.watchId === wImm.id && rec?.outcome === 'delivered') {
      failOnce = false
      throw new Error('EIO: transient steady-state ledger write error')
    }
    return await origRecordDecision(rec, opts)
  }

  const ev = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r11-steady-imm', name: 'R11SteadyImm' },
    eventType: 'ping',
    summary: 'Steady-state immediate delivery with transient ledger error',
    dedupeKey: 'pr4697-r11-steady-1',
  })
  const dKey = h.rt.events.router.deliveryKeyOf(ev.event.id, wImm.id, 'bot:b1')
  assert.equal(h.followups.length, 1)
  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dKey),
    true,
    'pending receipt must remain right after transient ledger failure',
  )

  // Wait for automatic in-process backoff retry (NO manual recoverPendingDeliveries, NO lease change!)
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline && h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dKey)) {
    await delay(25)
  }
  h.rt.events.ledger.recordDecision = origRecordDecision

  assert.equal(h.rt.events.leaseGeneration(), genStart, 'must reconcile on the SAME lease generation without takeover')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dKey), false, 'automatic in-process retry must reconcile and remove pending entry')
  assert.equal(h.followups.length, 1, 'automatic retry must NOT double-deliver')
  assert.equal(h.rt.events.router.getWatch(wImm.id).status, 'completed')
  assert.ok(h.rt.events.ledger.readEvent(ev.event.id).decisions.some(d => d.deliveryKey === dKey && d.outcome === 'delivered' && d.deduplicated === true))
})

// =============================================================================
// PR #4697 R11-3 & R11-4 (P2s):
//  - reconcilingContextClaims token-guarded Map prevents slow stale-generation
//    reconciliation from deleting a new generation's active in-flight guard
//  - internal.onAgentStatus & onAssistantStream support agent.session.id fallback
// =============================================================================
test('PR4697-R11-3: reconcilingContextClaims token-guarded Map isolates lease generations and internal.onAgentStatus/onAssistantStream honor agent.session.id fallback', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // --- 1) reconcilingContextClaims token-guarded Map ---
  await h.call('events-watch-save', {
    watch: {
      name: 'R11 context reconcile guard watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r11-ctx-guard' }, fastPath: { coalesceMs: 0 } },
    },
  })
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r11-ctx-guard', name: 'R11CtxGuard' },
    eventType: 'note',
    summary: 'Context item for claim reconciliation guard',
    dedupeKey: 'pr4697-r11-ctx-1',
  })
  const userMsg = { role: 'user', content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } }
  await h.rt.eventsPreStep({ agent: { id: 'b1' } }, async () => ({ kind: 'accept', messages: [userMsg] }))
  // Simulate pre-step completion/abort leaving an uncommitted handed_off claim eligible for reconciliation.
  h.rt.events.router.clearHandedOffContextFlightsForSession('b1')

  const origQuery = h.rt.queryDeliveryStatus
  let queryCalls = 0
  let releaseGen1 = null
  let releaseGen2 = null
  const gen1Entered = new Promise((r) => { releaseGen1 = { entered: r } })
  const gen2Entered = new Promise((r) => { releaseGen2 = { entered: r } })
  h.rt.queryDeliveryStatus = async () => {
    queryCalls += 1
    const idx = queryCalls
    if (idx === 1) {
      releaseGen1.entered()
      return await new Promise((resolve) => { releaseGen1.resolve = resolve })
    }
    if (idx === 2) {
      releaseGen2.entered()
      return await new Promise((resolve) => { releaseGen2.resolve = resolve })
    }
    return { status: 'not_found', consumed: false }
  }

  // Gen 1 starts reconcileContextClaims and blocks in queryDeliveryStatus
  const token1 = h.rt.events.leaseFence.sync()
  const run1 = h.rt.events.router.reconcileContextClaims({ token: token1, sessionId: 'b1' })
  await gen1Entered

  // Takeover to Gen 2 (clears reconcilingContextClaims) -> Gen 2 starts reconcileContextClaims and blocks
  const token2 = h.rt.events.syncLease({ forceReload: true })
  const run2 = h.rt.events.router.reconcileContextClaims({ token: token2, sessionId: 'b1' })
  await gen2Entered
  assert.equal(queryCalls, 2)

  // Now Gen 1's slow promise settles and runs its finally block!
  releaseGen1.resolve({ status: 'not_found', consumed: false })
  await run1

  // Gen 2 is STILL in flight -> calling reconcileContextClaims again on Gen 2 MUST NOT launch a 3rd overlapping query!
  const overlapRun = await h.rt.events.router.reconcileContextClaims({ token: token2, sessionId: 'b1' })
  assert.equal(queryCalls, 2, 'slow stale Gen 1 finally block must NOT delete Gen 2 active reconcilingContextClaims guard')
  assert.equal(overlapRun.confirmed, 0)
  assert.equal(overlapRun.released, 0)

  releaseGen2.resolve({ status: 'delivered', consumed: true })
  const res2 = await run2
  h.rt.queryDeliveryStatus = origQuery
  assert.equal(res2.confirmed, 1)

  // --- 2) internal.onAgentStatus & onAssistantStream agent.session.id fallback ---
  const idleWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'R11 session idle fallback watch',
      kind: 'session',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', events: ['idle'], fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  assert.ok(idleWatch.id)
  const wdWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'R11 watchdog session.id fallback',
      kind: 'watchdog',
      target: { kind: 'bot', botId: 'b1' },
      config: { staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const t0 = Date.now()
  const b1Before = h.followups.filter(f => f.sessionId === 'b1').length
  // Use ONLY agent.session.id (no top-level agent.id!)
  h.rt.events.internal.onAgentStatus({ agent: { session: { id: 'b2' } }, status: 'running', nowMs: t0 })
  h.rt.events.internal.onAssistantStream({ agent: { session: { id: 'b2' } }, nowMs: t0 + 10_000 })
  // Not stale at t0 + 35s because onAssistantStream refreshed lastActivityAt to t0 + 10s!
  const wdMid = await h.rt.events.internal.pollWatch(wdWatch.id, { nowMs: t0 + 35_000 })
  assert.equal(wdMid.emitted, 0, 'onAssistantStream with agent.session.id must refresh lastActivityAt')

  // Transition to idle with ONLY agent.session.id -> must clear activeSessions AND emit session.idle!
  h.rt.events.internal.onAgentStatus({ agent: { session: { id: 'b2' } }, status: 'idle', nowMs: t0 + 36_000 })
  await waitFor(() => h.followups.filter(f => f.sessionId === 'b1').length - b1Before >= 1)
  const wdAfterIdle = await h.rt.events.internal.pollWatch(wdWatch.id, { nowMs: t0 + 180_000 })
  assert.equal(wdAfterIdle.emitted, 0, 'onAgentStatus idle with agent.session.id must delete activeSessions')
  assert.equal(
    h.followups.filter(f => f.sessionId === 'b1').length - b1Before,
    1,
    'onAgentStatus idle with agent.session.id must emit session.idle watch event',
  )
})

// =============================================================================
// PR #4697 R12-1 (P1 + Helium P2): pauseWatch DLQ/ledger failure triggers
// recovery & retains pending; resumeWatch fails closed on broken DLQ and
// preserves prior-version pending items into DLQ before bumping to active
// =============================================================================
test('PR4697-R12-1: pauseWatch DLQ failure triggers recovery and resumeWatch fails closed or preserves prior-version buffered events to DLQ instead of dropping as skipped_stale_watch', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  // --- Subcase A: pauseWatch fails DLQ write -> resumeWatch fails closed while DLQ broken,
  //     then preserves buffered E2 into DLQ on resumeWatch once DLQ is writable ---
  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'R12 pause/resume DLQ preservation watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r12-pr-dlq' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch

  const e2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r12-pr-dlq', name: 'R12PrDlq' },
    eventType: 'alert',
    entityKey: 'ent-buf-2',
    summary: 'Buffered E2 before pauseWatch DLQ failure',
    dedupeKey: 'pr4697-r12-pr-e2',
  })
  const k2 = h.rt.events.router.deliveryKeyOf(e2.event.id, w.id, 'bot:b1')

  // Block dead-letters.json so pauseWatch persists paused v2 while DLQ write fails
  const dlqPath = join(h.home, 'events', 'dead-letters.json')
  const dlqBackup = existsSync(dlqPath) ? readFileSync(dlqPath, 'utf8') : null
  rmSync(dlqPath, { recursive: true, force: true })
  mkdirSync(dlqPath, { recursive: true })

  h.rt.events.router.pauseWatch(w.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  assert.equal(h.rt.events.router.getWatch(w.id).status, 'paused')
  assert.equal(h.rt.events.router.getWatch(w.id).version, 2)
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k2), true, 'pending E2 must be retained when pauseWatch DLQ write fails')

  // resumeWatch MUST fail closed while dead-letters.json is still broken (watch stays paused v2!)
  assert.throws(() => h.rt.events.router.resumeWatch(w.id))
  assert.equal(h.rt.events.router.getWatch(w.id).status, 'paused', 'resumeWatch must fail closed if prior-version DLQ preservation still fails')
  assert.equal(h.rt.events.router.getWatch(w.id).version, 2)

  // Restore dead-letters.json -> resumeWatch preserves E2 to DLQ BEFORE bumping watch to active v3!
  rmSync(dlqPath, { recursive: true, force: true })
  if (dlqBackup !== null) writeFileSync(dlqPath, dlqBackup)
  const resumed = h.rt.events.router.resumeWatch(w.id)
  assert.equal(resumed.status, 'active')
  assert.equal(resumed.version, 3)
  await waitFor(() => !h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k2))
  assert.ok(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === k2 && d.pauseReason === 'rate_limit'),
    'resumeWatch must preserve prior-version buffered E2 into DLQ',
  )
  assert.ok(
    h.rt.events.ledger.readEvent(e2.event.id).decisions.some(d => d.deliveryKey === k2 && d.outcome === 'paused_rate_limit'),
    'resumeWatch must record paused_rate_limit decision (not skipped_stale_watch)',
  )
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k2), false)

  // --- Subcase B: pauseWatch DLQ succeeds synchronously, async recordDecision rejects ->
  //     pending stays on disk (NOT prematurely cleared) and recovery reconciles as paused_rate_limit ---
  const wLed = (await h.call('events-watch-save', {
    watch: {
      name: 'R12 pauseWatch async ledger fail watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r12-pr-led' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const eLed = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r12-pr-led', name: 'R12PrLed' },
    eventType: 'alert',
    entityKey: 'ent-led',
    summary: 'Buffered event with transient recordDecision error on pauseWatch',
    dedupeKey: 'pr4697-r12-led-1',
  })
  const kLed = h.rt.events.router.deliveryKeyOf(eLed.event.id, wLed.id, 'bot:b1')

  const origRecordDecision = h.rt.events.ledger.recordDecision
  let failPauseDecision = true
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (failPauseDecision && rec?.deliveryKey === kLed && rec?.outcome === 'paused_rate_limit') {
      throw new Error('EIO: transient ledger failure during pauseWatch flush')
    }
    return await origRecordDecision(rec, opts)
  }
  h.rt.events.router.pauseWatch(wLed.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  await waitFor(() => h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === kLed)?.kind === 'immediate')
  assert.ok(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === kLed), 'DLQ entry persisted synchronously')
  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kLed),
    true,
    'pending entry must NOT be cleared when async pauseWatch recordDecision fails',
  )

  failPauseDecision = false
  h.rt.events.ledger.recordDecision = origRecordDecision
  await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kLed), false)
  assert.ok(
    h.rt.events.ledger.readEvent(eLed.event.id).decisions.some(d => d.deliveryKey === kLed && d.outcome === 'paused_rate_limit'),
    'recovery must reconcile missing paused_rate_limit decision cleanly',
  )
})

// =============================================================================
// PR #4697 R12-2 (P1): deliverNowInner pauseWatch non-lock disk error suppresses
// false pause alerts/DLQ/decisions, keeps pending, and auto-retries in-process
// =============================================================================
test('PR4697-R12-2: deliverNowInner pauseWatch disk error suppresses false onCircuitBreak alert/DLQ/decision, retains pending, and retries in-process', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 30 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'R12 rate-limit watches.json disk fail watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r12-pause-eio' }, fastPath: { coalesceMs: 0, maxPerHour: 1 } },
    },
  })).value.watch

  // Consume the 1/hour quota
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r12-pause-eio', name: 'R12PauseEio' },
    eventType: 'ping',
    summary: 'Quota slot #1',
    dedupeKey: 'pr4697-r12-eio-1',
  })
  assert.equal(h.followups.length, 1)

  // Block watches.json so pauseWatch throws EIO/EISDIR when event #2 hits rate_limit
  const watchesPath = join(h.home, 'events', 'watches.json')
  const watchesBackup = readFileSync(watchesPath, 'utf8')
  rmSync(watchesPath, { recursive: true, force: true })
  mkdirSync(watchesPath, { recursive: true })

  const alertsBefore = h.rt.events.pauseAlerts.length
  const e2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r12-pause-eio', name: 'R12PauseEio' },
    eventType: 'ping',
    summary: 'Quota slot #2 triggering failed pauseWatch',
    dedupeKey: 'pr4697-r12-eio-2',
  })
  const k2 = h.rt.events.router.deliveryKeyOf(e2.event.id, w.id, 'bot:b1')

  // Watch stays active; ZERO false pause alert, ZERO DLQ, ZERO paused_rate_limit decision; pending stays on disk!
  assert.equal(h.rt.events.router.getWatch(w.id).status, 'active', 'watch must stay active when watches.json write fails')
  assert.equal(h.rt.events.pauseAlerts.length, alertsBefore, 'failed pauseWatch must NOT emit false pause alert')
  assert.equal(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === k2), false, 'failed pauseWatch must NOT write premature DLQ entry')
  assert.equal(h.rt.events.ledger.readEvent(e2.event.id).decisions.some(d => d.outcome === 'paused_rate_limit'), false, 'failed pauseWatch must NOT write false paused_rate_limit decision')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k2), true, 'pending entry must stay on disk for retry')

  // Restore watches.json -> automatic in-process backoff retry MUST pause the watch, persist DLQ, and settle pending!
  rmSync(watchesPath, { recursive: true, force: true })
  writeFileSync(watchesPath, watchesBackup)
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline && h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k2)) {
    await delay(25)
  }
  assert.equal(h.rt.events.router.getWatch(w.id).status, 'paused')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k2), false)
  assert.ok(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === k2 && d.pauseReason === 'rate_limit'))
  assert.ok(h.rt.events.ledger.readEvent(e2.event.id).decisions.some(d => d.deliveryKey === k2 && d.outcome === 'paused_rate_limit'))
})

// =============================================================================
// PR #4697 R12-3, R12-4, R12-5 (P2s):
//  - rebuildPendingIndexes & mergePendingEntry honor contextQueue/notifyAlerts
//    receipts on legacy coalescing entries
//  - onPausedTrailingEvent skips DLQ for causal_loop, passes explicit deliveryKey,
//    and handles deduplicated retries with missing-fanout recovery
//  - recoverPendingDeliveries includes target on !targetWatch & !recoveryAccess
//    reconciled decisions so canBotReadEvent succeeds
// =============================================================================
test('PR4697-R12-3: legacy coalescing contextQueue receipt isolation, onPausedTrailingEvent causal_loop/dedupe handling, and recoverPendingDeliveries decision target for read_event', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // --- 1) Legacy coalescing entry with contextQueue receipt (no targetAccepted/attemptedSessionIds) ---
  const wCtx = (await h.call('events-watch-save', {
    watch: {
      name: 'R12 legacy coalescing context watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r12-leg-ctx' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const eLeg1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r12-leg-ctx', name: 'R12LegCtx' },
    eventType: 'note',
    entityKey: 'ent-leg',
    summary: 'Legacy coalesced context event #1',
    dedupeKey: 'pr4697-r12-leg-1',
  })
  const kLeg1 = h.rt.events.router.deliveryKeyOf(eLeg1.event.id, wCtx.id, 'bot:b1')
  // Seed context-queue.json with kLeg1 (simulating legacy crash after contextQueue write, before targetAccepted)
  const ctxPath = join(h.home, 'events', 'context-queue.json')
  writeFileSync(ctxPath, JSON.stringify({
    items: [{
      id: 'ctx_r12_leg_1',
      deliveryKey: kLeg1,
      eventId: eLeg1.event.id,
      watchId: wCtx.id,
      targetKey: 'bot:b1',
      title: 'Legacy coalesced context event #1',
      summary: 'Legacy coalesced context event #1',
      at: Date.now(),
    }],
    consumedKeys: [],
  }, null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  // A new event on the SAME entityKey/coalesceKey arrives -> must NOT replace/evict kLeg1!
  const eLeg2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r12-leg-ctx', name: 'R12LegCtx' },
    eventType: 'note',
    entityKey: 'ent-leg',
    summary: 'New coalesced context event #2',
    dedupeKey: 'pr4697-r12-leg-2',
  })
  const kLeg2 = h.rt.events.router.deliveryKeyOf(eLeg2.event.id, wCtx.id, 'bot:b1')
  const pendAfterLeg2 = h.rt.events.router.listPendingDeliveries()
  assert.ok(pendAfterLeg2.some(p => p.deliveryKey === kLeg1), 'legacy contextQueue-backed coalescing entry must NOT be evicted by new event on same coalesceKey')
  assert.ok(pendAfterLeg2.some(p => p.deliveryKey === kLeg2), 'new coalescing window must coexist independently')

  // --- 2) recoverPendingDeliveries writes target on !targetWatch & !recoveryAccess reconciled decisions ---
  const wRead1 = (await h.call('events-watch-save', {
    watch: {
      name: 'R12 deleted watch read_event reconciliation',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r12-read-del' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const evDelRead = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r12-read-del', name: 'R12ReadDel' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Delivered before watch delete',
    dedupeKey: 'pr4697-r12-read-del-1',
  })
  const kDelRead = h.rt.events.router.deliveryKeyOf(evDelRead.id, wRead1.id, 'bot:b1')

  const wRead2 = (await h.call('events-watch-save', {
    watch: {
      name: 'R12 revoked principal read_event reconciliation',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r12-read-rev' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const evRevRead = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r12-read-rev', name: 'R12ReadRev' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Delivered before principal revoke',
    dedupeKey: 'pr4697-r12-read-rev-1',
    meta: { principalScoped: true, keyId: 'revoked_r12_read' },
  })
  const kRevRead = h.rt.events.router.deliveryKeyOf(evRevRead.id, wRead2.id, 'bot:b2')

  // Seed both as accepted immediate pending entries, then delete wRead1 & revoke principal for wRead2
  writeFileSync(join(h.home, 'events', 'pending-deliveries.json'), JSON.stringify([
    {
      deliveryKey: kDelRead,
      kind: 'immediate',
      eventId: evDelRead.id,
      event: evDelRead,
      watchId: wRead1.id,
      watchVersion: wRead1.version,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      isVirtual: false,
      targetAccepted: { deliveryKey: kDelRead, outcome: 'delivered', sessionId: 'b1', at: Date.now() },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    {
      deliveryKey: kRevRead,
      kind: 'immediate',
      eventId: evRevRead.id,
      event: evRevRead,
      watchId: wRead2.id,
      watchVersion: wRead2.version,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b2' },
      targetKey: 'bot:b2',
      isVirtual: false,
      targetAccepted: { deliveryKey: kRevRead, outcome: 'delivered', sessionId: 'b2', at: Date.now() },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  ], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  h.rt.events.router.deleteWatch(wRead1.id)
  h.rt.apiPrincipalByKeyId = () => null
  await h.rt.events.router.recoverPendingDeliveries()
  delete h.rt.apiPrincipalByKeyId

  const decDel = h.rt.events.ledger.readEvent(evDelRead.id).decisions.find(d => d.deliveryKey === kDelRead)
  assert.deepEqual(decDel?.target, { kind: 'bot', botId: 'b1' }, '!targetWatch reconciled decision must include fallbackTarget for canBotReadEvent')
  const decRev = h.rt.events.ledger.readEvent(evRevRead.id).decisions.find(d => d.deliveryKey === kRevRead)
  assert.deepEqual(decRev?.target, { kind: 'bot', botId: 'b2' }, '!recoveryAccess reconciled decision must include targetWatch.target for canBotReadEvent')

  // --- 3) onPausedTrailingEvent: causal_loop skips DLQ, and deduplicated retry recovers missing fanout ---
  const { baseUrl: ghR12Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title: `PR ${n}`,
        state: 'closed',
        merged: true,
        merged_at: '2026-12-26T14:00:00Z',
        draft: false,
        head: { sha: `r12s${n}` },
        html_url: `https://github.com/acme/r12-trail/pull/${n}`,
        user: { login: 'dev' },
        merged_by: { login: 'dev' },
      }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('[]')
  })
  const hTrail = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await hTrail.rt.load()
  const wLoopSrc = (await hTrail.call('events-watch-save', {
    watch: {
      name: 'GH causal_loop trailing watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r12-trail',
        apiBase: ghR12Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 50 },
      },
    },
  })).value.watch
  // Trigger causal_loop on PR 30 by injecting a cyclic causalChain on PR 30's recorded event so
  // probes.pollWatch hits blocked_causal_loop on PR 30 and routes trailing PR 31 to onPausedTrailingEvent(causal_loop).
  const origTrailRecord = hTrail.rt.events.ledger.recordEvent
  hTrail.rt.events.ledger.recordEvent = async (evIn, opts) => {
    const augmented = evIn?.summary?.includes('PR #30')
      ? { ...evIn, causalChain: { hopCount: 2, watchIds: [wLoopSrc.id], botIds: ['b1'], roomIds: [] } }
      : evIn
    return await origTrailRecord(augmented, opts)
  }
  const rtTrailPath = join(hTrail.home, 'events', 'runtime', `${wLoopSrc.id}.json`)
  mkdirSync(join(hTrail.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(rtTrailPath, JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '30': { number: 30, title: 'PR 30', state: 'open', merged: false, draft: false, headSha: 'r12s30', url: 'https://github.com/acme/r12-trail/pull/30', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '31': { number: 31, title: 'PR 31', state: 'open', merged: false, draft: false, headSha: 'r12s31', url: 'https://github.com/acme/r12-trail/pull/31', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))
  await hTrail.rt.events.probes.pollWatch(wLoopSrc.id, { nowMs: Date.now() })
  hTrail.rt.events.ledger.recordEvent = origTrailRecord
  assert.equal(hTrail.rt.events.router.getWatch(wLoopSrc.id).pauseReason, 'causal_loop')
  assert.equal(
    hTrail.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wLoopSrc.id).length,
    0,
    'causal_loop trailing events must NOT be written into DLQ',
  )

  // Verify deduplicated onPausedTrailingEvent recovers an incomplete fanout target:
  const wDupSrc = (await hTrail.call('events-watch-save', {
    watch: {
      name: 'GH deduped trailing fanout watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r12-trail',
        apiBase: ghR12Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch
  await hTrail.call('events-watch-save', {
    watch: {
      name: 'Independent push fanout for deduped trailing',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceKind: 'github', sourceId: wDupSrc.id }, fastPath: { coalesceMs: 0 } },
    },
  })
  const rtDupPath = join(hTrail.home, 'events', 'runtime', `${wDupSrc.id}.json`)
  const dupSeed = JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '40': { number: 40, title: 'PR 40', state: 'open', merged: false, draft: false, headSha: 'r12s40', url: 'https://github.com/acme/r12-trail/pull/40', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '41': { number: 41, title: 'PR 41', state: 'open', merged: false, draft: false, headSha: 'r12s41', url: 'https://github.com/acme/r12-trail/pull/41', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
      '42': { number: 42, title: 'PR 42', state: 'open', merged: false, draft: false, headSha: 'r12s42', url: 'https://github.com/acme/r12-trail/pull/42', author: 'carol', actor: 'carol', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2)
  writeFileSync(rtDupPath, dupSeed)
  // First poll: simulate failure inside executeDeliveryPlan on trailing PR 42 so PR 42 is in ledger with deliveryPlan,
  // source watch has DLQ + paused_rate_limit, and b2 fanout was NOT executed yet!
  const origExecPlan = hTrail.rt.events.router.executeDeliveryPlan
  let failFanoutOnce = true
  hTrail.rt.events.router.executeDeliveryPlan = async (ev, plan, opts) => {
    if (failFanoutOnce && ev?.summary?.includes('PR #42')) {
      failFanoutOnce = false
      throw new Error('Simulated crash before trailing fanout executeDeliveryPlan')
    }
    return await origExecPlan(ev, plan, opts)
  }
  await hTrail.rt.events.probes.pollWatch(wDupSrc.id, { nowMs: Date.now() })
  hTrail.rt.events.router.executeDeliveryPlan = origExecPlan
  assert.equal(hTrail.followups.filter(f => f.sessionId === 'b2' && JSON.stringify(f.msg).includes('PR #42')).length, 0)

  // Resume source watch, restore runtime seed (repeating exact same dedupeKeys!), and consume quota again ->
  // second poll hits withDedupeGuard deduplicated=true on trailing PR #42 and recovers missing b2 fanout!
  await hTrail.rt.events.router.recoverPendingDeliveries()
  assert.equal(
    hTrail.followups.filter(f => f.sessionId === 'b2' && JSON.stringify(f.msg).includes('PR #42')).length,
    1,
    'missing fanout target on trailing event must be recovered cleanly via persisted deliveryPlan',
  )
})

// =============================================================================
// PR #4697 R13-1 (P1-1): saveWatch & toggleWatch(false) on circuit-broken watch
// ALWAYS preserve unpreserved pre-pause events to DLQ (fail-closed if DLQ fails)
// and keep preserved keys in pendingDeliveries until async recordDecision commits
// =============================================================================
test('PR4697-R13-1: saveWatch edit and toggleWatch(false) on circuit-broken watch preserve unpreserved pending events to DLQ and do not wipe pending before ledger flush', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const dlqPath = join(h.home, 'events', 'dead-letters.json')
  const blockDlq = () => {
    const backup = existsSync(dlqPath) ? readFileSync(dlqPath, 'utf8') : null
    rmSync(dlqPath, { recursive: true, force: true })
    mkdirSync(dlqPath, { recursive: true })
    return () => {
      rmSync(dlqPath, { recursive: true, force: true })
      if (backup !== null) writeFileSync(dlqPath, backup)
    }
  }

  // --- Subcase A: saveWatch edit on circuit-broken watch (enabled forced false by isCircuitPaused) ---
  const wEdit = (await h.call('events-watch-save', {
    watch: {
      name: 'R13 saveWatch circuit-broken watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r13-edit-cb' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch

  const eEdit = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r13-edit-cb', name: 'R13EditCb' },
    eventType: 'alert',
    entityKey: 'ent-edit-1',
    summary: 'Unpreserved event before saveWatch edit on circuit-broken watch',
    dedupeKey: 'pr4697-r13-edit-1',
  })
  const kEdit = h.rt.events.router.deliveryKeyOf(eEdit.event.id, wEdit.id, 'bot:b1')

  let restoreDlq = blockDlq()
  h.rt.events.router.pauseWatch(wEdit.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  assert.equal(h.rt.events.router.getWatch(wEdit.id).status, 'paused')
  assert.equal(h.rt.events.router.getWatch(wEdit.id).version, 2)
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kEdit), true)

  // Editing while DLQ is broken MUST fail closed (watch stays v2 paused, pending intact)
  assert.throws(() => h.rt.events.router.saveWatch({
    id: wEdit.id,
    name: 'R13 saveWatch circuit-broken watch',
    kind: 'push',
    enabled: true,
    target: { kind: 'bot', botId: 'b1' },
    config: { match: { sourceId: 'r13-edit-cb' }, fastPath: { coalesceMs: 60_000, maxPerHour: 10 } },
  }, { isUser: true }))
  assert.equal(h.rt.events.router.getWatch(wEdit.id).version, 2)
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kEdit), true)

  // Restore DLQ, gate async recordDecision so we prove clearPendingForWatch does NOT wipe kEdit prematurely!
  restoreDlq()
  const origRecordDecision = h.rt.events.ledger.recordDecision
  let releaseDecision = null
  const decisionGate = new Promise((resolve) => { releaseDecision = resolve })
  let decisionEntered = false
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (rec?.deliveryKey === kEdit && rec?.outcome === 'paused_rate_limit') {
      decisionEntered = true
      await decisionGate
    }
    return await origRecordDecision(rec, opts)
  }

  const edited = h.rt.events.router.saveWatch({
    id: wEdit.id,
    name: 'R13 saveWatch circuit-broken watch',
    kind: 'push',
    enabled: true,
    target: { kind: 'bot', botId: 'b1' },
    config: { match: { sourceId: 'r13-edit-cb' }, fastPath: { coalesceMs: 60_000, maxPerHour: 10 } },
  }, { isUser: true })
  assert.equal(edited.status, 'paused', 'circuit-broken watch remains paused across saveWatch edit')
  assert.equal(edited.enabled, false)
  assert.equal(edited.version, 3)
  assert.ok(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === kEdit && d.pauseReason === 'rate_limit'),
    'saveWatch on circuit-broken watch MUST preserve unpreserved event into DLQ',
  )
  assert.equal(decisionEntered, true)
  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kEdit),
    true,
    'clearPendingForWatch inside saveWatch must NOT wipe kEdit before async recordDecision commits',
  )

  releaseDecision()
  h.rt.events.ledger.recordDecision = origRecordDecision
  await waitFor(() => !h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kEdit))
  assert.ok(
    h.rt.events.ledger.readEvent(eEdit.event.id).decisions.some(d => d.deliveryKey === kEdit && d.outcome === 'paused_rate_limit'),
    'async circuit-break decision must commit paused_rate_limit',
  )
  assert.equal(
    h.rt.events.ledger.readEvent(eEdit.event.id).decisions.some(d => d.deliveryKey === kEdit && d.outcome === 'skipped_stale_watch'),
    false,
  )

  // --- Subcase B: toggleWatch(id, false) disabling a circuit-broken watch ---
  const wTog = (await h.call('events-watch-save', {
    watch: {
      name: 'R13 toggleWatch(false) circuit-broken watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r13-tog-cb' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch
  const eTog = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r13-tog-cb', name: 'R13TogCb' },
    eventType: 'alert',
    entityKey: 'ent-tog-1',
    summary: 'Unpreserved event before toggleWatch(false) on circuit-broken watch',
    dedupeKey: 'pr4697-r13-tog-1',
  })
  const kTog = h.rt.events.router.deliveryKeyOf(eTog.event.id, wTog.id, 'bot:b1')

  restoreDlq = blockDlq()
  h.rt.events.router.pauseWatch(wTog.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  assert.throws(() => h.rt.events.router.toggleWatch(wTog.id, false, { isUser: true }))
  assert.equal(h.rt.events.router.getWatch(wTog.id).status, 'paused')
  assert.equal(h.rt.events.router.getWatch(wTog.id).version, 2)

  restoreDlq()
  const disabled = h.rt.events.router.toggleWatch(wTog.id, false, { isUser: true })
  assert.equal(disabled.status, 'disabled')
  assert.equal(disabled.version, 3)
  await waitFor(() => !h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kTog))
  assert.ok(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === kTog && d.pauseReason === 'rate_limit'),
    'toggleWatch(false) on circuit-broken watch MUST preserve unpreserved event into DLQ',
  )
  assert.ok(
    h.rt.events.ledger.readEvent(eTog.event.id).decisions.some(d => d.deliveryKey === kTog && d.outcome === 'paused_rate_limit'),
  )
})

// =============================================================================
// PR #4697 R13-2 (P1-2): dispatchForWatch does NOT pre-stamp attemptedSessionIds
// on unattempted immediate pending entries so circuit-break DLQ & disable cleanup work
// =============================================================================
test('PR4697-R13-2: unattempted immediate pending entries do not pre-stamp attemptedSessionIds and are preserved to DLQ on pauseWatch / cleared on disable', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const w = (await h.call('events-watch-save', {
    watch: {
      name: 'R13 immediate no-premature-attempt watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r13-imm-attempt' }, fastPath: { coalesceMs: 0, maxPerHour: 10 } },
    },
  })).value.watch

  // Force Step 0 checkTargetAlreadyAccepted to return uncertain (`claimed`) BEFORE deliverToTarget runs
  const origQuery = h.rt.queryDeliveryStatus
  h.rt.queryDeliveryStatus = async () => ({ status: 'claimed', consumed: false })
  const e1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r13-imm-attempt', name: 'R13ImmAttempt' },
    eventType: 'alert',
    summary: 'Immediate event deferred in Step 0 before deliverToTarget',
    dedupeKey: 'pr4697-r13-imm-1',
  })
  h.rt.queryDeliveryStatus = origQuery
  const k1 = h.rt.events.router.deliveryKeyOf(e1.event.id, w.id, 'bot:b1')
  const pending1 = h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === k1)
  assert.ok(pending1, 'unattempted immediate event must remain pending after deferred_status_unknown')
  assert.equal(pending1.attemptedSessionIds, undefined, 'dispatchForWatch MUST NOT stamp attemptedSessionIds before deliverToTarget')

  // Circuit-break pauseWatch MUST preserve E1 into DLQ (NOT skip it as already attempted!)
  h.rt.events.router.pauseWatch(w.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  await waitFor(() => !h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k1))
  assert.ok(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === k1 && d.pauseReason === 'rate_limit'),
    'unattempted immediate pending entry MUST be preserved into DLQ on circuit-break pauseWatch',
  )
  assert.ok(
    h.rt.events.ledger.readEvent(e1.event.id).decisions.some(d => d.deliveryKey === k1 && d.outcome === 'paused_rate_limit'),
  )

  // Resume and confirm an unattempted immediate entry on a manually disabled watch is cleanly purged by clearPendingForWatch
  h.rt.events.router.resumeWatch(w.id)
  h.rt.queryDeliveryStatus = async () => ({ status: 'claimed', consumed: false })
  const e2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r13-imm-attempt', name: 'R13ImmAttempt' },
    eventType: 'alert',
    summary: 'Immediate event before manual disable',
    dedupeKey: 'pr4697-r13-imm-2',
  })
  h.rt.queryDeliveryStatus = origQuery
  const k2 = h.rt.events.router.deliveryKeyOf(e2.event.id, w.id, 'bot:b1')
  assert.equal(h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === k2)?.attemptedSessionIds, undefined)
  h.rt.events.router.toggleWatch(w.id, false, { isUser: true })
  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k2),
    false,
    'clearPendingForWatch must remove unattempted immediate pending entry on manual disable',
  )
})

// =============================================================================
// PR #4697 R13-3 (P2-1 + P2-2 + P2-4):
//   (1) dispatchPlanEntryInner & flushCoalescedEntry reconcile existingCbDlq as
//       paused_* instead of skipped_stale_watch after crash during resumeWatch;
//   (2) preserveEventsOnCircuitBreak passes includeFolded:false so folded items
//       always get their own independent paused_* ledger decision;
//   (3) drainDeferred does NOT propagate circuit-break DLQ to remaining entities
//       when pauseWatch fails leaving the watch active.
// =============================================================================
test('PR4697-R13-3: existingCbDlq reconciliation in planned/coalesced recovery, includeFolded:false on circuit-break decisions, and drainDeferred pauseWatch failure guard', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 60_000, quietDrainMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  // --- (1) existingCbDlq reconciliation in dispatchPlanEntryInner & flushCoalescedEntry ---
  const wRec = (await h.call('events-watch-save', {
    watch: {
      name: 'R13 existingCbDlq planned & coalesced recovery watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r13-cb-dlq-rec' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  // Bump watch to active v3 (simulating v1 -> paused v2 -> resumed active v3)
  h.rt.events.router.pauseWatch(wRec.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  h.rt.events.router.resumeWatch(wRec.id)
  assert.equal(h.rt.events.router.getWatch(wRec.id).version, 3)

  const evPlan = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r13-cb-dlq-rec', name: 'R13CbRec' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Planned event persisted in DLQ before crash during resumeWatch',
    dedupeKey: 'pr4697-r13-plan-1',
  })
  const evCoalFold = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r13-cb-dlq-rec', name: 'R13CbRec' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Folded coalesced event persisted in DLQ before crash',
    dedupeKey: 'pr4697-r13-coal-fold',
  })
  const evCoalLead = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r13-cb-dlq-rec', name: 'R13CbRec' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Leader coalesced event persisted in DLQ before crash',
    dedupeKey: 'pr4697-r13-coal-lead',
  })
  const kPlan = h.rt.events.router.deliveryKeyOf(evPlan.id, wRec.id, 'bot:b1')
  const kFold = h.rt.events.router.deliveryKeyOf(evCoalFold.id, wRec.id, 'bot:b1')
  const kLead = h.rt.events.router.deliveryKeyOf(evCoalLead.id, wRec.id, 'bot:b1')

  // Seed DLQ entries for all 3 (as if preservePendingBeforeCircuitBreakTransition wrote dead-letters.json before crash)
  h.rt.events.router.recordDeadLetter(evPlan, wRec, { deliveryKey: kPlan, pauseReason: 'rate_limit', reason: 'Rate limit exceeded' })
  h.rt.events.router.recordDeadLetter(evCoalLead, wRec, { deliveryKey: kLead, pauseReason: 'rate_limit', reason: 'Rate limit exceeded' })
  h.rt.events.router.recordDeadLetter(evCoalFold, wRec, { deliveryKey: kFold, pauseReason: 'rate_limit', reason: 'Rate limit exceeded' })

  // Seed pending-deliveries.json with stale v1 `planned` + `coalescing` entries (due immediately)
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const pastMs = Date.now() - 10_000
  writeFileSync(pendingPath, JSON.stringify([
    {
      deliveryKey: kPlan,
      kind: 'planned',
      eventId: evPlan.id,
      event: evPlan,
      watchId: wRec.id,
      watchVersion: 1,
      mode: 'wake',
      target: wRec.target,
      targetKey: 'bot:b1',
      isVirtual: false,
      createdAt: pastMs,
      updatedAt: pastMs,
    },
    {
      deliveryKey: kLead,
      kind: 'coalescing',
      coalesceKey: `${wRec.id}\u0000ent-r13-coal`,
      eventId: evCoalLead.id,
      event: evCoalLead,
      watchId: wRec.id,
      watchVersion: 1,
      mode: 'wake',
      target: wRec.target,
      targetKey: 'bot:b1',
      isVirtual: false,
      coalescedCount: 2,
      folded: [{ eventId: evCoalFold.id, deliveryKey: kFold }],
      foldedDeliveryKeys: [kFold],
      dueAt: pastMs,
      createdAt: pastMs,
      updatedAt: pastMs,
    },
  ], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  await h.rt.events.router.recoverPendingDeliveries()

  assert.ok(
    h.rt.events.ledger.readEvent(evPlan.id).decisions.some(d => d.deliveryKey === kPlan && d.outcome === 'paused_rate_limit'),
    'planned recovery with existingCbDlq must record paused_rate_limit (not skipped_stale_watch)',
  )
  assert.equal(h.rt.events.ledger.readEvent(evPlan.id).decisions.some(d => d.outcome === 'skipped_stale_watch'), false)
  assert.ok(
    h.rt.events.ledger.readEvent(evCoalLead.id).decisions.some(d => d.deliveryKey === kLead && d.outcome === 'paused_rate_limit'),
    'coalesced leader recovery with existingCbDlq must record paused_rate_limit',
  )
  assert.ok(
    h.rt.events.ledger.readEvent(evCoalFold.id).decisions.some(d => d.deliveryKey === kFold && d.outcome === 'paused_rate_limit'),
    'coalesced folded recovery with existingCbDlq must record its own independent paused_rate_limit decision',
  )
  assert.equal(h.rt.events.ledger.readEvent(evCoalLead.id).decisions.some(d => d.outcome === 'skipped_stale_watch'), false)
  assert.equal(h.rt.events.router.listPendingDeliveries().length, 0)

  // --- (2) P2-4: preserveEventsOnCircuitBreak uses includeFolded:false for independent folded decisions ---
  const wFoldInd = (await h.call('events-watch-save', {
    watch: {
      name: 'R13 includeFolded false watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r13-fold-ind' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const evInd1 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r13-fold-ind', name: 'R13FoldInd' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Folded event with leader foldedDeliveryKeys already recorded',
    dedupeKey: 'pr4697-r13-ind-1',
  })
  const evInd2 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r13-fold-ind', name: 'R13FoldInd' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Leader event already terminal',
    dedupeKey: 'pr4697-r13-ind-2',
  })
  const kInd1 = h.rt.events.router.deliveryKeyOf(evInd1.id, wFoldInd.id, 'bot:b1')
  const kInd2 = h.rt.events.router.deliveryKeyOf(evInd2.id, wFoldInd.id, 'bot:b1')
  // Pre-seed kInd1 in DLQ (so persistDeadLetters returns inserted: false) AND record leader decision referencing foldedDeliveryKeys:[kInd1]
  h.rt.events.router.recordDeadLetter(evInd1, wFoldInd, { deliveryKey: kInd1, pauseReason: 'rate_limit', reason: 'Rate limit exceeded' })
  await h.rt.events.ledger.recordDecision({
    eventId: evInd2.id,
    deliveryKey: kInd2,
    watchId: wFoldInd.id,
    subId: wFoldInd.id,
    outcome: 'paused_rate_limit',
    reason: 'Rate limit exceeded',
    target: wFoldInd.target,
    foldedDeliveryKeys: [kInd1],
  })
  writeFileSync(pendingPath, JSON.stringify([{
    deliveryKey: kInd2,
    kind: 'immediate',
    eventId: evInd2.id,
    event: evInd2,
    watchId: wFoldInd.id,
    watchVersion: wFoldInd.version,
    mode: 'wake',
    target: wFoldInd.target,
    targetKey: 'bot:b1',
    isVirtual: false,
    coalescedCount: 2,
    folded: [{ eventId: evInd1.id, deliveryKey: kInd1 }],
    foldedDeliveryKeys: [kInd1],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  h.rt.events.router.pauseWatch(wFoldInd.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  await waitFor(() => h.rt.events.ledger.readEvent(evInd1.id).decisions.some(d => d.deliveryKey === kInd1 && d.outcome === 'paused_rate_limit'))
  assert.ok(
    h.rt.events.ledger.readEvent(evInd1.id).decisions.some(d => d.deliveryKey === kInd1 && d.outcome === 'paused_rate_limit'),
    'preserveEventsOnCircuitBreak must record independent paused_rate_limit decision for folded item even when leader foldedDeliveryKeys includes it',
  )

  // --- (3) P2-2: drainDeferred does NOT falsely DLQ remaining entities when pauseWatch fails ---
  const baseDay = new Date()
  const qHour = baseDay.getUTCHours()
  const pad2 = n => String(n).padStart(2, '0')
  const qStart = `${pad2(qHour)}:00`
  const qEnd = `${pad2(qHour)}:30`
  const inQuietTs = Date.UTC(baseDay.getUTCFullYear(), baseDay.getUTCMonth(), baseDay.getUTCDate(), qHour, 5)
  const postQuietTs = Date.UTC(baseDay.getUTCFullYear(), baseDay.getUTCMonth(), baseDay.getUTCDate(), qHour, 35)
  const wDefFail2 = (await h.call('events-watch-save', {
    watch: {
      name: 'R13 drainDeferred pauseWatch fail watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r13-def-pf2' },
        fastPath: { coalesceMs: 0, maxPerHour: 1, quietHours: { start: qStart, end: qEnd, tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  // Queue 3 entities during quiet hours with maxPerHour: 1; on drainDeferred outside quiet hours,
  // ent-a delivers (consuming the 1/hr slot), ent-b hits rate_limit while watches.json fails
  // (leaving the watch active), and ent-c MUST NOT receive phantom DLQ / paused_rate_limit!
  const eDefA = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r13-def-pf2', name: 'R13DefPf2' },
    eventType: 'alert',
    entityKey: 'ent-a',
    summary: 'Deferred entity A (consumes quota)',
    dedupeKey: 'pr4697-r13-pf2-a',
  }, { nowMs: inQuietTs })
  const eDefB = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r13-def-pf2', name: 'R13DefPf2' },
    eventType: 'alert',
    entityKey: 'ent-b',
    summary: 'Deferred entity B (trips rate_limit while watches.json blocked)',
    dedupeKey: 'pr4697-r13-pf2-b',
  }, { nowMs: inQuietTs + 1_000 })
  const eDefC = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r13-def-pf2', name: 'R13DefPf2' },
    eventType: 'alert',
    entityKey: 'ent-c',
    summary: 'Deferred entity C (must NOT be falsely dead-lettered)',
    dedupeKey: 'pr4697-r13-pf2-c',
  }, { nowMs: inQuietTs + 2_000 })

  // Block watches.json so pauseWatch fails during drainDeferred!
  const watchesPath = join(h.home, 'events', 'watches.json')
  const watchesBackup = readFileSync(watchesPath, 'utf8')
  rmSync(watchesPath, { recursive: true, force: true })
  mkdirSync(watchesPath, { recursive: true })
  try {
    await h.rt.events.router.drainDeferred(postQuietTs)
  } finally {
    rmSync(watchesPath, { recursive: true, force: true })
    writeFileSync(watchesPath, watchesBackup)
  }

  assert.equal(h.rt.events.router.getWatch(wDefFail2.id).status, 'active', 'watch remains active when watches.json failed')
  assert.ok(
    h.rt.events.ledger.readEvent(eDefA.event.id).decisions.some(d => d.outcome === 'delivered'),
    'entity A must deliver and consume the 1/hr quota slot',
  )
  const dlqPf2 = h.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wDefFail2.id)
  assert.equal(dlqPf2.length, 0, 'neither entity B nor entity C may receive phantom DLQ entries when pauseWatch failed')
  assert.equal(
    h.rt.events.ledger.readEvent(eDefB.event.id).decisions.some(d => d.outcome === 'paused_rate_limit'),
    false,
    'entity B must NOT record paused_rate_limit when pauseWatch failed',
  )
  assert.equal(
    h.rt.events.ledger.readEvent(eDefC.event.id).decisions.some(d => d.outcome === 'paused_rate_limit'),
    false,
    'drainDeferred must NOT propagate phantom paused_rate_limit to remaining deferred entity C when pauseWatch failed',
  )
  const kDefB = h.rt.events.router.deliveryKeyOf(eDefB.event.id, wDefFail2.id, 'bot:b1')
  const kDefC = h.rt.events.router.deliveryKeyOf(eDefC.event.id, wDefFail2.id, 'bot:b1')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kDefB), true, 'entity B must stay pending for retry')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kDefC), true, 'entity C must stay pending for retry')
})

// =============================================================================
// PR #4697 R13-4 (P2-3 + P2-5):
//   (1) pollWatch does NOT increment trailingDeadLettered on causal_loop (dlqEntry === null);
//   (2) onPausedTrailingEvent honors watchObj.only filter (skipping primary DLQ / paused_*
//       decision for filtered events while still fanning out to independent push watches).
// =============================================================================
test('PR4697-R13-4: pollWatch trailingDeadLettered counts only actual DLQ writes and onPausedTrailingEvent honors watchObj.only filter', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await h.rt.load()

  const { baseUrl: ghR13Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      const title = n === 52 ? 'Routine docs chore' : `Urgent outage fix #${n}`
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title,
        state: 'closed',
        merged: true,
        draft: false,
        html_url: `https://github.com/acme/r13-trail/pull/${n}`,
        user: { login: 'dev' },
        head: { sha: `r13s${n}` },
      }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  // --- (1) P2-3: causal_loop trailing event has dlqEntry:null -> trailingDeadLettered === 0 ---
  const wLoop = (await h.call('events-watch-save', {
    watch: {
      name: 'GH causal_loop trailingDeadLettered watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r13-trail',
        apiBase: ghR13Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 10 },
      },
    },
  })).value.watch
  mkdirSync(join(h.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(join(h.home, 'events', 'runtime', `${wLoop.id}.json`), JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '60': { number: 60, title: 'PR 60', state: 'open', merged: false, draft: false, headSha: 'r13s60', url: 'https://github.com/acme/r13-trail/pull/60', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '61': { number: 61, title: 'PR 61', state: 'open', merged: false, draft: false, headSha: 'r13s61', url: 'https://github.com/acme/r13-trail/pull/61', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))
  let firstLoop = true
  const origExec = h.rt.events.router.executeDeliveryPlan
  h.rt.events.router.executeDeliveryPlan = async (ev, plan, opts) => {
    if (firstLoop && plan.some(e => e.watchId === wLoop.id)) {
      firstLoop = false
      h.rt.events.router.pauseWatch(wLoop.id, 'causal_loop', { lastError: 'Causal loop detected', token: opts?.token })
      return [{ watchId: wLoop.id, outcome: 'blocked_causal_loop', pauseReason: 'causal_loop', reason: 'Causal loop detected' }]
    }
    return await origExec(ev, plan, opts)
  }
  const loopPollRes = await h.rt.events.probes.pollWatch(wLoop.id, { nowMs: Date.now() })
  h.rt.events.router.executeDeliveryPlan = origExec
  assert.equal(loopPollRes.trailingDeadLettered, 0, 'causal_loop trailing event writes no DLQ entry so trailingDeadLettered must be 0')
  assert.equal(h.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wLoop.id).length, 0)

  // --- (2) P2-5: onPausedTrailingEvent honors watchObj.only filter ---
  const wOnly = (await h.call('events-watch-save', {
    watch: {
      name: 'GH only-filtered trailing watch',
      kind: 'github',
      only: ['urgent'],
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r13-trail',
        apiBase: ghR13Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch
  await h.call('events-watch-save', {
    watch: {
      name: 'Independent push fanout for only-filtered trailing',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceKind: 'github', sourceId: wOnly.id }, fastPath: { coalesceMs: 0 } },
    },
  })
  writeFileSync(join(h.home, 'events', 'runtime', `${wOnly.id}.json`), JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '50': { number: 50, title: 'Urgent outage fix #50', state: 'open', merged: false, draft: false, headSha: 'r13s50', url: 'https://github.com/acme/r13-trail/pull/50', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '51': { number: 51, title: 'Urgent outage fix #51', state: 'open', merged: false, draft: false, headSha: 'r13s51', url: 'https://github.com/acme/r13-trail/pull/51', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
      '52': { number: 52, title: 'Routine docs chore', state: 'open', merged: false, draft: false, headSha: 'r13s52', url: 'https://github.com/acme/r13-trail/pull/52', author: 'carol', actor: 'carol', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))
  const onlyPollRes = await h.rt.events.probes.pollWatch(wOnly.id, { nowMs: Date.now() })
  assert.equal(onlyPollRes.trailingDeadLettered, 0, 'trailing event filtered out by watchObj.only must not increment trailingDeadLettered')
  const onlyDlq = h.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wOnly.id)
  assert.equal(onlyDlq.length, 1, 'only PR #51 (matching only) should be in primary DLQ; PR #52 (non-matching) must NOT enter DLQ')
  assert.match(onlyDlq[0].summary, /PR #51/)
  assert.equal(onlyDlq.some(d => d.summary.includes('PR #52')), false)
  // Independent push watch targeting b2 STILL receives trailing PR #52!
  assert.equal(
    h.followups.filter(f => f.sessionId === 'b2' && JSON.stringify(f.msg).includes('PR #52')).length,
    1,
    'independent push watch must still receive trailing event filtered out by primary watch only keywords',
  )
})

// =============================================================================
// PR #4697 R14-1 (P1 Helium): pauseWatch delayed settlePromise removes ONLY
// pre-pause snapshot pending keys and NEVER wipes post-resume events E2
// =============================================================================
test('PR4697-R14-1: pauseWatch delayed settlePromise removes only pre-pause pending keys and never deletes post-resume coalesced/deferred events', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 60_000, quietDrainMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  // --- Subcase A: post-resume coalesced event E2 survives pauseWatch async ledger flush ---
  const wCoal = (await h.call('events-watch-save', {
    watch: {
      name: 'R14 pause-resume coalesce race watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r14-pr-coal' }, fastPath: { coalesceMs: 60_000, maxPerHour: 10 } },
    },
  })).value.watch

  const e1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r14-pr-coal', name: 'R14PrCoal' },
    eventType: 'alert',
    entityKey: 'ent-pre-pause',
    summary: 'Pre-pause E1',
    dedupeKey: 'pr4697-r14-coal-e1',
  })
  const k1 = h.rt.events.router.deliveryKeyOf(e1.event.id, wCoal.id, 'bot:b1')

  // Gate recordDecision for E1 so pauseWatch's settlePromise stays in flight during resumeWatch + E2!
  const origRecordDecision = h.rt.events.ledger.recordDecision
  let releaseE1Decision = null
  const e1DecisionGate = new Promise((resolve) => { releaseE1Decision = resolve })
  let e1DecisionEntered = false
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (rec?.deliveryKey === k1 && rec?.outcome === 'paused_rate_limit') {
      e1DecisionEntered = true
      await e1DecisionGate
    }
    return await origRecordDecision(rec, opts)
  }

  h.rt.events.router.pauseWatch(wCoal.id, 'rate_limit', { lastError: 'Rate limit exceeded' })
  assert.equal(e1DecisionEntered, true)
  assert.equal(h.rt.events.router.getWatch(wCoal.id).status, 'paused')

  // Resume watch BEFORE E1's async ledger flush finishes, then enqueue brand-new event E2!
  h.rt.events.router.resumeWatch(wCoal.id)
  assert.equal(h.rt.events.router.getWatch(wCoal.id).status, 'active')
  const e2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r14-pr-coal', name: 'R14PrCoal' },
    eventType: 'alert',
    entityKey: 'ent-post-resume',
    summary: 'Post-resume E2 that must survive pauseWatch settlePromise',
    dedupeKey: 'pr4697-r14-coal-e2',
  })
  const k2 = h.rt.events.router.deliveryKeyOf(e2.event.id, wCoal.id, 'bot:b1')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k2), true)
  assert.equal(h.rt.events.router.bufferStats().coalesceSize, 1)

  // Release E1's ledger flush -> k1 must be removed, while k2 stays intact in pendingDeliveries AND coalesceMap!
  releaseE1Decision()
  h.rt.events.ledger.recordDecision = origRecordDecision
  await waitFor(() => !h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k1))

  assert.equal(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === k2),
    true,
    'post-resume E2 must NOT be removed from pendingDeliveries when pauseWatch settlePromise finishes',
  )
  assert.equal(
    h.rt.events.router.bufferStats().coalesceSize,
    1,
    'post-resume E2 coalesceMap entry and timer must remain intact',
  )
  const flushE2 = await h.rt.events.router.flushCoalesced(`${wCoal.id}\u0000ent-post-resume`)
  assert.equal(flushE2?.outcome, 'delivered', 'post-resume E2 must flush and deliver cleanly')

  // --- Subcase B: post-resume deferred event E3 survives pauseWatch async ledger flush ---
  const nowDate = new Date()
  const qH = nowDate.getUTCHours()
  const pad2 = n => String(n).padStart(2, '0')
  const qStart = `${pad2(qH)}:00`
  const qEnd = `${pad2(qH)}:59`
  const quietNow = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate(), qH, 10)
  const wDef = (await h.call('events-watch-save', {
    watch: {
      name: 'R14 pause-resume deferred race watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r14-pr-def' },
        fastPath: { coalesceMs: 0, maxPerHour: 10, quietHours: { start: qStart, end: qEnd, tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch

  const eDef1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r14-pr-def', name: 'R14PrDef' },
    eventType: 'alert',
    entityKey: 'def-pre-pause',
    summary: 'Pre-pause deferred E1',
    dedupeKey: 'pr4697-r14-def-e1',
  }, { nowMs: quietNow })
  const kDef1 = h.rt.events.router.deliveryKeyOf(eDef1.event.id, wDef.id, 'bot:b1')

  let releaseDefDecision = null
  const defDecisionGate = new Promise((resolve) => { releaseDefDecision = resolve })
  h.rt.events.ledger.recordDecision = async (rec, opts) => {
    if (rec?.deliveryKey === kDef1 && rec?.outcome === 'paused_rate_limit') {
      await defDecisionGate
    }
    return await origRecordDecision(rec, opts)
  }
  h.rt.events.router.pauseWatch(wDef.id, 'rate_limit', { lastError: 'Rate limit exceeded', nowMs: quietNow + 1_000 })
  h.rt.events.router.resumeWatch(wDef.id)
  const eDef2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r14-pr-def', name: 'R14PrDef' },
    eventType: 'alert',
    entityKey: 'def-post-resume',
    summary: 'Post-resume deferred E2',
    dedupeKey: 'pr4697-r14-def-e2',
  }, { nowMs: quietNow + 2_000 })
  const kDef2 = h.rt.events.router.deliveryKeyOf(eDef2.event.id, wDef.id, 'bot:b1')

  releaseDefDecision()
  h.rt.events.ledger.recordDecision = origRecordDecision
  await waitFor(() => !h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kDef1))
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kDef2), true)
  assert.equal(h.rt.events.router.bufferStats().deferredItems, 1, 'post-resume deferredQueue item must survive pauseWatch settlePromise')
})

// =============================================================================
// PR #4697 R14-2 (P2 Neon):
//   (1) pollWatchdogInner resolves late-populated roomId & botId for room fencing;
//   (2) schedulePendingRecovery keeps activeRecoveryExecution barrier across
//       rapid multi-generation lease flapping (Gen 1 -> Gen 2 -> Gen 3).
// =============================================================================
test('PR4697-R14-2: pollWatchdogInner enforces late-resolved roomId/botId fencing and schedulePendingRecovery preserves unwind barrier across double lease flap', async (t) => {
  const h = createHost(t, { eventsConfig: { staleRecoveryUnwindMs: 150, recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  // --- (1) pollWatchdogInner late-resolved roomId & botId ---
  // Create a room with only b2 as member (NOT b1!)
  h.rt.state.rooms.rPriv = { id: 'rPriv', name: 'Private Room', members: ['b2'], sessionId: 'rPriv-sess' }
  const origRoomOf = h.rt.roomOf
  h.rt.roomOf = id => (id === 'rPriv' ? h.rt.state.rooms.rPriv : origRoomOf(id))

  // Emit agent/status running BEFORE groupOwners registers the session -> info.roomId & info.botId are null
  const t0 = Date.now()
  h.rt.events.internal.onAgentStatus({ agent: { id: 'late-grp-sess' }, status: 'running', nowMs: t0 })
  // Now populate groupOwners after activity was recorded
  h.rt.groupOwners.set('late-grp-sess', { roomId: 'rPriv', botId: 'b2' })

  const wNonMember = (await h.call('events-watch-save', {
    watch: {
      name: 'R14 watchdog non-member b1',
      kind: 'watchdog',
      target: { kind: 'bot', botId: 'b1' },
      config: { staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const wMember = (await h.call('events-watch-save', {
    watch: {
      name: 'R14 watchdog member b2',
      kind: 'watchdog',
      target: { kind: 'bot', botId: 'b2' },
      config: { staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const nonMemberPoll = await h.rt.events.internal.pollWatch(wNonMember.id, { nowMs: t0 + 60_000 })
  assert.equal(nonMemberPoll.emitted, 0, 'non-member Bot watchdog MUST be fenced by late-resolved roomId')

  const b2Before = h.followups.filter(f => f.sessionId === 'b2').length
  const memberPoll = await h.rt.events.internal.pollWatch(wMember.id, { nowMs: t0 + 60_000 })
  assert.equal(memberPoll.emitted, 1, 'member Bot watchdog must receive stalled event with late-resolved roomId/botId')
  assert.equal(h.followups.filter(f => f.sessionId === 'b2').length - b2Before, 1)
  const wdEv = h.rt.events.ledger.listEvents({ limit: 50 }).find(e => e.watchId === wMember.id && e.eventType === 'watchdog.stalled')
  assert.equal(wdEv?.meta?.roomId, 'rPriv')
  assert.equal(wdEv?.meta?.botId, 'b2')
  h.rt.roomOf = origRoomOf

  // --- (2) schedulePendingRecovery double lease flapping keeps exec1 unwind barrier ---
  const wFlap = (await h.call('events-watch-save', {
    watch: {
      name: 'R14 double lease flap watch',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r14-flap' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const evFlap = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r14-flap', name: 'R14Flap' },
    trust: 'external_untrusted',
    eventType: 'alert',
    summary: 'Double lease flap pending item',
    dedupeKey: 'pr4697-r14-flap-1',
  })
  const kFlap = h.rt.events.router.deliveryKeyOf(evFlap.id, wFlap.id, 'bot:b1')
  writeFileSync(join(h.home, 'events', 'pending-deliveries.json'), JSON.stringify([{
    deliveryKey: kFlap,
    kind: 'immediate',
    eventId: evFlap.id,
    event: evFlap,
    watchId: wFlap.id,
    watchVersion: wFlap.version,
    mode: 'wake',
    target: wFlap.target,
    targetKey: 'bot:b1',
    isVirtual: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }], null, 2))

  let queryCount = 0
  let releaseGen1 = null
  const gen1Started = new Promise((resolve) => {
    const origQuery = h.rt.queryDeliveryStatus
    h.rt.queryDeliveryStatus = async () => {
      queryCount += 1
      if (queryCount === 1) {
        resolve()
        return await new Promise((r) => { releaseGen1 = r })
      }
      return { status: 'not_found', consumed: false }
    }
    t.after(() => { h.rt.queryDeliveryStatus = origQuery })
  })

  // Gen 1 takeover starts exec1 and blocks in queryDeliveryStatus
  h.rt.events.syncLease({ forceReload: true })
  await gen1Started
  assert.equal(queryCount, 1)

  // Rapid double lease flap: Gen 2 then immediately Gen 3 while exec1 is STILL blocked!
  h.rt.events.syncLease({ forceReload: true })
  h.rt.events.syncLease({ forceReload: true })
  // Yield microtasks & a short 25ms slice (< 150ms unwind cap): Gen 3 MUST still wait on exec1!
  await delay(25)
  assert.equal(queryCount, 1, 'Gen 3 must still race against active exec1 rather than bypassed Gen 2 waiter')

  // Release exec1 -> Gen 3 immediately proceeds and delivers kFlap!
  releaseGen1({ status: 'not_found', consumed: false })
  await h.rt.events.waitForRecovery()
  assert.equal(queryCount >= 2, true, 'Gen 3 recovery must proceed immediately once exec1 settles')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === kFlap), false)
})

// =============================================================================
// PR #4697 R14-3 (P2 Neon + P2 Helium):
//   (1) onPausedTrailingEvent dedupe recovery resumes non-in-flight `immediate`
//       fan-out entries (aligned with acceptEvent's scheduledKeys);
//   (2) writeJsonAtomic returns { published: true, durable } and warns without
//       rolling back in-memory state if post-publish syncDirSync fails.
// =============================================================================
test('PR4697-R14-3: onPausedTrailingEvent dedupe recovery resumes unfinished immediate fan-out entries and writeJsonAtomic succeeds cleanly with strict syncDirSync', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true, recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const { baseUrl: ghR14Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title: `PR ${n}`,
        state: 'closed',
        merged: true,
        draft: false,
        html_url: `https://github.com/acme/r14-dedupe/pull/${n}`,
        user: { login: 'dev' },
        head: { sha: `r14s${n}` },
      }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  const wSrc = (await h.call('events-watch-save', {
    watch: {
      name: 'R14 GH source watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r14-dedupe',
        apiBase: ghR14Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch
  const wFan = (await h.call('events-watch-save', {
    watch: {
      name: 'R14 secondary push fanout',
      kind: 'push',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceKind: 'github', sourceId: wSrc.id }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const rtPath = join(h.home, 'events', 'runtime', `${wSrc.id}.json`)
  mkdirSync(join(h.home, 'events', 'runtime'), { recursive: true })
  const seed = JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '70': { number: 70, title: 'PR 70', state: 'open', merged: false, draft: false, headSha: 'r14s70', url: 'https://github.com/acme/r14-dedupe/pull/70', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '71': { number: 71, title: 'PR 71', state: 'open', merged: false, draft: false, headSha: 'r14s71', url: 'https://github.com/acme/r14-dedupe/pull/71', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
      '72': { number: 72, title: 'PR 72', state: 'open', merged: false, draft: false, headSha: 'r14s72', url: 'https://github.com/acme/r14-dedupe/pull/72', author: 'carol', actor: 'carol', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2)
  writeFileSync(rtPath, seed)

  // First poll: force wFan delivery of trailing PR #72 to defer as non-in-flight `kind: 'immediate'` pending
  const origQuery = h.rt.queryDeliveryStatus
  h.rt.queryDeliveryStatus = async (sid) => (sid === 'b2' ? { status: 'claimed', consumed: false } : { status: 'not_found', consumed: false })
  await h.rt.events.probes.pollWatch(wSrc.id, { nowMs: Date.now() })
  h.rt.queryDeliveryStatus = origQuery

  const fanPending = h.rt.events.router.listPendingDeliveries().find(p => p.watchId === wFan.id)
  assert.ok(fanPending && fanPending.kind === 'immediate', 'wFan trailing entry must be staged as non-in-flight immediate pending')
  assert.equal(h.followups.filter(f => f.sessionId === 'b2' && JSON.stringify(f.msg).includes('PR #72')).length, 0)

  // Now simulate idempotent retry of the poll (resume wSrc, restore seed, consume 1/hr quota on PR 70, trip on PR 71,
  // and hit guardRes.deduplicated === true on trailing PR #72):
  // PR #72's unfinished `kind: 'immediate'` fan-out entry MUST resume immediately instead of being skipped!
  h.rt.events.router.resumeWatch(wSrc.id)
  writeFileSync(rtPath, seed)
  await h.rt.events.acceptEvent({
    source: { kind: 'github', id: wSrc.id, name: wSrc.name },
    eventType: 'github.pr.updated',
    summary: 'Quota refill consumer for retry',
    dedupeKey: 'pr4697-r14-quota-refill',
  }, { watch: h.rt.events.router.getWatch(wSrc.id) })
  // Poll with PR 69 triggering rate_limit pause FIRST (integer key '69' < '72') and PR 72 hitting
  // onPausedTrailingEvent's guardRes.deduplicated branch SECOND!
  writeFileSync(rtPath, JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '69': { number: 69, title: 'PR 69', state: 'open', merged: false, draft: false, headSha: 'r14s69', url: 'https://github.com/acme/r14-dedupe/pull/69', author: 'dave', actor: 'dave', trackedAt: 1000, onOpenPage: true },
      '72': { number: 72, title: 'PR 72', state: 'open', merged: false, draft: false, headSha: 'r14s72', url: 'https://github.com/acme/r14-dedupe/pull/72', author: 'carol', actor: 'carol', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))
  await h.rt.events.probes.pollWatch(wSrc.id, { nowMs: Date.now() })
  assert.equal(h.rt.events.router.getWatch(wSrc.id).status, 'paused', 'PR #69 must trip rate_limit before trailing PR #72 runs')
  assert.ok(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.watchId === wSrc.id && d.summary.includes('PR #69')),
    'PR #69 must be the rate-limit trigger',
  )
  assert.equal(
    h.followups.filter(f => f.sessionId === 'b2' && JSON.stringify(f.msg).includes('PR #72')).length,
    1,
    'onPausedTrailingEvent dedupe retry must immediately resume non-in-flight immediate fan-out entry',
  )

  // Verify writeJsonAtomic succeeds cleanly with strict syncDirSync propagation
  const outFile = join(h.home, 'events', 'r14-atomic-ok.json')
  writeJsonAtomic(h.rt, outFile, { ok: true })
  assert.deepEqual(JSON.parse(readFileSync(outFile, 'utf8')), { ok: true })
})

// =============================================================================
// PR #4697 R15-1 (P1-1): onPausedTrailingEvent suppresses secondary push watch
// targeting the same targetKey as the paused primary watch AND preserves
// quietFor WeakMap so only-filtered secondary push watches keep their `aside`
// =============================================================================
test('PR4697-R15-1: onPausedTrailingEvent enforces primaryHandledTargets and preserves quietFor aside for secondary push watches', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await h.rt.load()

  const { baseUrl: ghR15Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title: `Standard update #${n}`,
        state: 'closed',
        merged: true,
        draft: false,
        html_url: `https://github.com/acme/r15-iso/pull/${n}`,
        user: { login: 'dev' },
        head: { sha: `r15s${n}` },
      }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  const wSrc = (await h.call('events-watch-save', {
    watch: {
      name: 'R15 GH primary watch on b1',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r15-iso',
        apiBase: ghR15Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch
  // Secondary push watch targeting the EXACT SAME Bot b1 -> MUST be suppressed when wSrc matches & pauses!
  await h.call('events-watch-save', {
    watch: {
      name: 'R15 same-target secondary push on b1',
      kind: 'push',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceKind: 'github', sourceId: wSrc.id }, fastPath: { coalesceMs: 0 } },
    },
  })
  // Secondary push watch targeting a DIFFERENT Bot b2 with `only: ['critical']` -> MUST record aside via quietFor!
  const wOtherOnly = (await h.call('events-watch-save', {
    watch: {
      name: 'R15 other-target only-filtered push on b2',
      kind: 'push',
      only: ['critical'],
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceKind: 'github', sourceId: wSrc.id }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  mkdirSync(join(h.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(join(h.home, 'events', 'runtime', `${wSrc.id}.json`), JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '80': { number: 80, title: 'Standard update #80', state: 'open', merged: false, draft: false, headSha: 'r15s80', url: 'https://github.com/acme/r15-iso/pull/80', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '81': { number: 81, title: 'Standard update #81', state: 'open', merged: false, draft: false, headSha: 'r15s81', url: 'https://github.com/acme/r15-iso/pull/81', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
      '82': { number: 82, title: 'Standard update #82', state: 'open', merged: false, draft: false, headSha: 'r15s82', url: 'https://github.com/acme/r15-iso/pull/82', author: 'carol', actor: 'carol', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))

  const pollRes = await h.rt.events.probes.pollWatch(wSrc.id, { nowMs: Date.now() })
  assert.equal(pollRes.paused, true)
  assert.equal(pollRes.trailingDeadLettered, 1)

  const srcDlq = h.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wSrc.id)
  assert.ok(srcDlq.some(d => d.summary.includes('PR #82')), 'trailing PR #82 must be preserved in primary watch DLQ')

  // Secondary push watch on SAME target b1 MUST NOT wake b1 with PR #82 (no circuit-break bypass / duplicate!)
  assert.equal(
    h.followups.filter(f => f.sessionId === 'b1' && JSON.stringify(f.msg).includes('PR #82')).length,
    0,
    'secondary push watch targeting same bot:b1 must be suppressed by primaryHandledTargets during onPausedTrailingEvent',
  )
  // Secondary push watch on DIFFERENT target b2 filtered by `only` MUST preserve PR #82 in its `aside`!
  const otherAside = h.rt.events.router.getWatch(wOtherOnly.id)?.aside
  assert.ok(
    otherAside?.items?.some(item => item.title.includes('PR #82')),
    'only-filtered secondary push watch must record trailing PR #82 in aside via intact quietFor WeakMap',
  )
})

// =============================================================================
// PR #4697 R15-2 (P1-2): onPausedTrailingEvent durably records `!passesPrimaryOnly`
// trailing events into watchObj.aside and writes terminal `filtered_only` decision
// (never misleading `no_match`)
// =============================================================================
test('PR4697-R15-2: onPausedTrailingEvent preserves only-filtered trailing events in primary watch.aside and records terminal filtered_only decision', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await h.rt.load()

  const { baseUrl: ghR15OnlyUrl } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      const title = n === 92 ? 'Routine chore #92' : `Urgent incident #${n}`
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title,
        state: 'closed',
        merged: true,
        draft: false,
        html_url: `https://github.com/acme/r15-only/pull/${n}`,
        user: { login: 'dev' },
        head: { sha: `r15o${n}` },
      }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  const wOnly = (await h.call('events-watch-save', {
    watch: {
      name: 'R15 only-filtered primary watch',
      kind: 'github',
      only: ['urgent'],
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r15-only',
        apiBase: ghR15OnlyUrl,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch

  mkdirSync(join(h.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(join(h.home, 'events', 'runtime', `${wOnly.id}.json`), JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '90': { number: 90, title: 'Urgent incident #90', state: 'open', merged: false, draft: false, headSha: 'r15o90', url: 'https://github.com/acme/r15-only/pull/90', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '91': { number: 91, title: 'Urgent incident #91', state: 'open', merged: false, draft: false, headSha: 'r15o91', url: 'https://github.com/acme/r15-only/pull/91', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
      '92': { number: 92, title: 'Routine chore #92', state: 'open', merged: false, draft: false, headSha: 'r15o92', url: 'https://github.com/acme/r15-only/pull/92', author: 'carol', actor: 'carol', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))

  const pollRes = await h.rt.events.probes.pollWatch(wOnly.id, { nowMs: Date.now() })
  assert.equal(pollRes.paused, true)
  assert.equal(pollRes.trailingDeadLettered, 0)

  // PR #92 MUST be durably recorded in wOnly.aside!
  const wOnlyAfter = h.rt.events.router.getWatch(wOnly.id)
  assert.ok(
    wOnlyAfter?.aside?.items?.some(item => item.title.includes('PR #92')),
    'only-filtered trailing PR #92 must be preserved in primary watch.aside instead of lost',
  )
  // Ledger decision for PR #92 MUST be `filtered_only`, NEVER misleading `no_match`!
  const ev92 = h.rt.events.ledger.listEvents({ limit: 50 }).find(e => e.summary?.includes('PR #92'))
  assert.ok(ev92, 'PR #92 must be recorded in ledger')
  const ev92Decisions = h.rt.events.ledger.readEvent(ev92.id).decisions
  assert.ok(
    ev92Decisions.some(d => d.watchId === wOnly.id && d.outcome === 'filtered_only'),
    'PR #92 must record terminal filtered_only decision for primary watch',
  )
  assert.equal(
    ev92Decisions.some(d => d.outcome === 'no_match'),
    false,
    'PR #92 must NOT record misleading no_match decision',
  )
  // Running recovery must treat filtered_only as terminal and NOT add no_match
  await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(
    h.rt.events.ledger.readEvent(ev92.id).decisions.some(d => d.outcome === 'no_match'),
    false,
    'filtered_only must be recognized as terminal by ledger orphan recovery',
  )
})

// =============================================================================
// PR #4697 R15-3 (P1-3): markContextHandedOff keeps activeInFlightContextClaims
// protected across async time-context.js pre-step gap until confirm/rollback/
// turn/end / terminal status / agent/disposed / onSessionReleased / next pre-step
// =============================================================================
test('PR4697-R15-3: markContextHandedOff protects handed-off claims from concurrent reconcileContextClaims until terminal or next pre-step cleanup', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  await h.call('events-watch-save', {
    watch: {
      name: 'R15 context handed_off flight guard watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r15-ctx-flight' }, fastPath: { coalesceMs: 0 } },
    },
  })
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r15-ctx-flight', name: 'R15CtxFlight' },
    eventType: 'note',
    summary: 'Context item shielded across async pre-step gap',
    dedupeKey: 'pr4697-r15-ctx-1',
  })

  const origQuery = h.rt.queryDeliveryStatus
  h.rt.queryDeliveryStatus = async () => ({ status: 'not_found', consumed: false })
  t.after(() => { h.rt.queryDeliveryStatus = origQuery })

  const userMsg = { role: 'user', content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } }

  // 1) Run eventsPreStep -> markContextHandedOff returns injected message while DSH has NOT yet committed user/message
  const dec1 = await h.rt.eventsPreStep({ agent: { id: 'b1' } }, async () => ({ kind: 'accept', messages: [userMsg] }))
  assert.equal(dec1.messages.length, 2, 'eventsPreStep must hand off context item')
  assert.equal(h.rt.events.router.listPendingContext('bot:b1').length, 0)

  // Background Phase 0 recovery OR session reconcile during async time-context.js gap MUST NOT release the live claim!
  const midRecGlobal = await h.rt.events.router.reconcileContextClaims()
  assert.equal(midRecGlobal.released, 0, 'global reconcileContextClaims must NOT release live handed_off claim before user/message commits')
  const midRecSess = await h.rt.events.router.reconcileContextClaims({ sessionId: 'b1' })
  assert.equal(midRecSess.released, 0, 'session reconcileContextClaims must NOT release live handed_off claim mid-pre-step')
  assert.equal(h.rt.events.router.listPendingContext('bot:b1').length, 0)

  // 2) turn/end clears b1 handed-off flight and reconciles uncommitted claim cleanly!
  for (const listener of h.ctx.listeners.get('session/event') ?? []) {
    listener({ id: 'b1' }, { type: 'turn/end' })
  }
  await waitFor(() => h.rt.events.router.listPendingContext('bot:b1').length === 1)
  assert.equal(h.rt.events.router.listPendingContext('bot:b1').length, 1, 'turn/end must clear flight guard and release uncommitted claim')

  // 3) Re-claim via eventsPreStep -> shielded again -> agent/disposed clears flight & releases cleanly!
  const dec2 = await h.rt.eventsPreStep({ agent: { id: 'b1' } }, async () => ({ kind: 'accept', messages: [userMsg] }))
  assert.equal(dec2.messages.length, 2)
  assert.equal((await h.rt.events.router.reconcileContextClaims()).released, 0)
  for (const listener of h.ctx.listeners.get('agent/disposed') ?? []) {
    listener({ agent: { id: 'b1' } })
  }
  await waitFor(() => h.rt.events.router.listPendingContext('bot:b1').length === 1)
  assert.equal(h.rt.events.router.listPendingContext('bot:b1').length, 1, 'agent/disposed must clear flight guard and release uncommitted claim')

  // 4) Re-claim via eventsPreStep -> shielded again -> next eventsPreStep on b1 clears prior flight, reconciles, and re-injects!
  const dec3 = await h.rt.eventsPreStep({ agent: { id: 'b1' } }, async () => ({ kind: 'accept', messages: [userMsg] }))
  assert.equal(dec3.messages.length, 2)
  assert.equal((await h.rt.events.router.reconcileContextClaims()).released, 0)
  const dec4 = await h.rt.eventsPreStep({ agent: { id: 'b1' } }, async () => ({ kind: 'accept', messages: [userMsg] }))
  assert.equal(dec4.messages.length, 2, 'next eventsPreStep on same session must clear prior handed-off flight, reconcile, and re-inject')
})

// =============================================================================
// PR #4697 R15-4 (P2-1): pollWatch aborts without dead-lettering trailing events
// or advancing workingRtState cursor when pauseWatch fails to persist watches.json
// =============================================================================
test('PR4697-R15-4: pollWatch aborts without dead-lettering trailing events or advancing cursor when pauseWatch fails on watches.json', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true, recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const { baseUrl: ghR15FailUrl } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title: `PR #${n}`,
        state: 'closed',
        merged: true,
        draft: false,
        html_url: `https://github.com/acme/r15-pf/pull/${n}`,
        user: { login: 'dev' },
        head: { sha: `r15pf${n}` },
      }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  const wFail = (await h.call('events-watch-save', {
    watch: {
      name: 'R15 pollWatch pauseWatch-fail watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r15-pf',
        apiBase: ghR15FailUrl,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch

  // Consume the 1/hr quota slot cleanly first
  await h.rt.events.acceptEvent({
    source: { kind: 'github', id: wFail.id, name: wFail.name },
    eventType: 'github.pr.updated',
    summary: 'Consume quota slot',
    dedupeKey: 'pr4697-r15-pf-quota',
  }, { watch: h.rt.events.router.getWatch(wFail.id) })

  const rtPath = join(h.home, 'events', 'runtime', `${wFail.id}.json`)
  mkdirSync(join(h.home, 'events', 'runtime'), { recursive: true })
  const initialRt = {
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '101': { number: 101, title: 'PR #101', state: 'open', merged: false, draft: false, headSha: 'r15pf101', url: 'https://github.com/acme/r15-pf/pull/101', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '102': { number: 102, title: 'PR #102', state: 'open', merged: false, draft: false, headSha: 'r15pf102', url: 'https://github.com/acme/r15-pf/pull/102', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
    },
  }
  writeFileSync(rtPath, JSON.stringify(initialRt, null, 2))

  // Block watches.json so pauseWatch throws EISDIR when PR #101 hits rate_limit
  const watchesPath = join(h.home, 'events', 'watches.json')
  const watchesBackup = readFileSync(watchesPath, 'utf8')
  rmSync(watchesPath, { recursive: true, force: true })
  mkdirSync(watchesPath, { recursive: true })
  let failedPollRes
  try {
    failedPollRes = await h.rt.events.probes.pollWatch(wFail.id, { nowMs: Date.now() })
  } finally {
    rmSync(watchesPath, { recursive: true, force: true })
    writeFileSync(watchesPath, watchesBackup)
  }

  assert.equal(failedPollRes.ok, false, 'pollWatch must abort when pauseWatch failed to persist')
  assert.equal(h.rt.events.router.getWatch(wFail.id).status, 'active', 'watch stays active when watches.json failed')
  assert.equal(
    h.rt.events.router.listDeadLetters({ limit: 50 }).filter(d => d.watchId === wFail.id).length,
    0,
    'trailing PR #102 MUST NOT be dead-lettered when pauseWatch failed',
  )
  const rtAfterFailedPoll = JSON.parse(readFileSync(rtPath, 'utf8'))
  assert.equal(
    Object.keys(rtAfterFailedPoll.trackedPrs).length,
    2,
    'runtime cursor MUST NOT advance past PR #101/#102 when pauseWatch failed',
  )

  // Now that watches.json is writable again, next poll pauses cleanly and preserves trailing PR #102 to DLQ!
  const retryPollRes = await h.rt.events.probes.pollWatch(wFail.id, { nowMs: Date.now() })
  assert.equal(retryPollRes.ok, true)
  assert.equal(retryPollRes.paused, true)
  assert.equal(retryPollRes.trailingDeadLettered, 1)
  assert.ok(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.watchId === wFail.id && d.summary.includes('PR #102')),
    'retry poll after watches.json recovery must preserve PR #102 into DLQ',
  )
})

// =============================================================================
// PR #4697 R16-1 (P1-1 + P1-2):
//   (1) writeJsonAtomic treats post-publish syncDirSync failure as published+warn
//       (matching store.js) so callers never roll back memory after disk publish;
//   (2) onPausedTrailingEvent persists watch.aside BEFORE committing terminal
//       filtered_only ledger decision (and refuses to seal filtered_only if
//       watches.json fails during recordAside)
// =============================================================================
test('PR4697-R16-1: writeJsonAtomic warns without post-publish rollback on syncDirSync error, and onPausedTrailingEvent persists watch.aside before filtered_only decision', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true, recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  // --- Part A (P1-1): writeJsonAtomic post-publish syncDirSync error returns published:true + warns ---
  const warnings = []
  const origWarn = h.rt.warn
  h.rt.warn = (...args) => { warnings.push(args.map(String).join(' ')) }
  t.after(() => { h.rt.warn = origWarn })

  const atomicDir = join(h.home, 'events', 'r16-atomic-dir')
  mkdirSync(atomicDir, { recursive: true })
  const atomicPath = join(atomicDir, 'state.json')
  const normalRes = writeJsonAtomic(h.rt, atomicPath, { step: 1 })
  assert.equal(normalRes.published, true)
  assert.equal(JSON.parse(readFileSync(atomicPath, 'utf8')).step, 1)

  // On non-root POSIX, chmod 0o300 (-wx) allows write+rename (replaceFileSync succeeds) while
  // openSync(dir, 'r') in syncDirSync throws EACCES. Verify writeJsonAtomic publishes, warns,
  // returns { published: true, durable: false }, and does NOT throw or diverge in-memory DLQ!
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    chmodSync(atomicDir, 0o300)
    try {
      const warnCountBefore = warnings.length
      const postErrRes = writeJsonAtomic(h.rt, atomicPath, { step: 2 })
      assert.equal(postErrRes.published, true, 'post-publish syncDirSync failure must still report published: true')
      assert.equal(postErrRes.durable, false, 'post-publish syncDirSync failure must report durable: false')
      assert.ok(warnings.length > warnCountBefore, 'post-publish syncDirSync failure must emit durability warning')
    } finally {
      chmodSync(atomicDir, 0o700)
    }
    assert.equal(JSON.parse(readFileSync(atomicPath, 'utf8')).step, 2)

    // Verify transactional mutator (recordDeadLetter) stays in sync with disk even when
    // eventsDir has 0o300 (syncDirSync EACCES after replaceFileSync).
    const eventsDir = join(h.home, 'events')
    const wDlq = (await h.call('events-watch-save', {
      watch: {
        name: 'R16 atomic DLQ consistency watch',
        kind: 'push',
        target: { kind: 'bot', botId: 'b1' },
        config: { match: { sourceId: 'r16-atomic-dlq' } },
      },
    })).value.watch
    chmodSync(eventsDir, 0o300)
    try {
      h.rt.events.router.recordDeadLetter(
        { id: 'ev-r16-dlq-1', source: { kind: 'api', id: 'r16-atomic-dlq', name: 'R16' }, eventType: 'alert', summary: 'DLQ item 1' },
        wDlq,
        { deliveryKey: 'dk-r16-dlq-1', pauseReason: 'rate_limit', reason: 'rate limit' },
      )
    } finally {
      chmodSync(eventsDir, 0o700)
    }
    assert.ok(
      h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === 'dk-r16-dlq-1'),
      'in-memory deadLetters must stay committed after post-publish syncDirSync warning',
    )
    // Subsequent write must NOT clobber dk-r16-dlq-1 on disk
    h.rt.events.router.recordDeadLetter(
      { id: 'ev-r16-dlq-2', source: { kind: 'api', id: 'r16-atomic-dlq', name: 'R16' }, eventType: 'alert', summary: 'DLQ item 2' },
      wDlq,
      { deliveryKey: 'dk-r16-dlq-2', pauseReason: 'rate_limit', reason: 'rate limit' },
    )
    const diskDlq = JSON.parse(readFileSync(join(eventsDir, 'dead-letters.json'), 'utf8'))
    assert.ok(diskDlq.some(d => d.deliveryKey === 'dk-r16-dlq-1'), 'first DLQ item must NOT be clobbered on disk')
    assert.ok(diskDlq.some(d => d.deliveryKey === 'dk-r16-dlq-2'), 'second DLQ item must be present on disk')
  }

  // --- Part B (P1-2): onPausedTrailingEvent persists watch.aside BEFORE recording filtered_only ---
  const { baseUrl: ghR16Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title: n === 201 ? 'urgent: PR #201' : 'chore: PR #202 filtered by only',
        state: 'closed',
        merged: true,
        draft: false,
        html_url: `https://github.com/acme/r16-only/pull/${n}`,
        user: { login: 'dev' },
        head: { sha: `r16sha${n}` },
      }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  const wOnly = (await h.call('events-watch-save', {
    watch: {
      name: 'R16 only-aside ordering watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      only: ['urgent'],
      config: {
        repo: 'acme/r16-only',
        apiBase: ghR16Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch

  // Exhaust 1/hr quota slot
  await h.rt.events.acceptEvent({
    source: { kind: 'github', id: wOnly.id, name: wOnly.name },
    eventType: 'github.pr.updated',
    summary: 'urgent: consume quota',
    dedupeKey: 'pr4697-r16-only-quota',
  }, { watch: h.rt.events.router.getWatch(wOnly.id) })

  const rtPath = join(h.home, 'events', 'runtime', `${wOnly.id}.json`)
  mkdirSync(join(h.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(rtPath, JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '201': { number: 201, title: 'urgent: PR #201', state: 'open', merged: false, draft: false, headSha: 'r16sha201', url: 'https://github.com/acme/r16-only/pull/201', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '202': { number: 202, title: 'chore: PR #202 filtered by only', state: 'open', merged: false, draft: false, headSha: 'r16sha202', url: 'https://github.com/acme/r16-only/pull/202', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))

  // Spy on recordDecision to assert watch.aside ALREADY has PR #202 at the exact moment filtered_only commits!
  let asideAlreadyPersistedAtDecisionTime = false
  const origRecordDecision = h.rt.events.ledger.recordDecision
  h.rt.events.ledger.recordDecision = async (dec, opts) => {
    if (dec?.watchId === wOnly.id && dec?.outcome === 'filtered_only') {
      const liveW = h.rt.events.router.getWatch(wOnly.id)
      asideAlreadyPersistedAtDecisionTime = Boolean(
        liveW?.aside?.items?.some(it => it.title?.includes('PR #202')),
      )
    }
    return await origRecordDecision(dec, opts)
  }
  try {
    const pollRes = await h.rt.events.probes.pollWatch(wOnly.id, { nowMs: Date.now() })
    assert.equal(pollRes.ok, true)
    assert.equal(pollRes.paused, true)
  } finally {
    h.rt.events.ledger.recordDecision = origRecordDecision
  }
  assert.equal(
    asideAlreadyPersistedAtDecisionTime,
    true,
    'watch.aside MUST be durably persisted BEFORE terminal filtered_only ledger decision commits',
  )

  // Also test write failure during recordAside: filtered_only MUST NOT commit if watches.json fails!
  const watchesPath = join(h.home, 'events', 'watches.json')
  const origRecordAside = h.rt.events.router.recordAside
  t.after(() => { h.rt.events.router.recordAside = origRecordAside })

  const wOnly2 = (await h.call('events-watch-save', {
    watch: {
      name: 'R16 only-aside failure retry watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      only: ['urgent'],
      config: {
        repo: 'acme/r16-only',
        apiBase: ghR16Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch
  await h.rt.events.acceptEvent({
    source: { kind: 'github', id: wOnly2.id, name: wOnly2.name },
    eventType: 'github.pr.updated',
    summary: 'urgent: consume quota 2',
    dedupeKey: 'pr4697-r16-only2-quota',
  }, { watch: h.rt.events.router.getWatch(wOnly2.id) })

  const rtPath2 = join(h.home, 'events', 'runtime', `${wOnly2.id}.json`)
  writeFileSync(rtPath2, JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '201': { number: 201, title: 'urgent: PR #201', state: 'open', merged: false, draft: false, headSha: 'r16sha201', url: 'https://github.com/acme/r16-only/pull/201', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '202': { number: 202, title: 'chore: PR #202 filtered by only', state: 'open', merged: false, draft: false, headSha: 'r16sha202', url: 'https://github.com/acme/r16-only/pull/202', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))
  let blockOnce = true
  h.rt.events.router.recordAside = (wid, ev, opts) => {
    if (wid === wOnly2.id && blockOnce) {
      blockOnce = false
      const backupNow = readFileSync(watchesPath, 'utf8')
      rmSync(watchesPath, { recursive: true, force: true })
      mkdirSync(watchesPath, { recursive: true })
      try {
        return origRecordAside(wid, ev, opts)
      } finally {
        rmSync(watchesPath, { recursive: true, force: true })
        writeFileSync(watchesPath, backupNow)
      }
    }
    return origRecordAside(wid, ev, opts)
  }
  const failAsidePoll = await h.rt.events.probes.pollWatch(wOnly2.id, { nowMs: Date.now() })
  assert.equal(failAsidePoll.ok, false, 'pollWatch must fail when primary recordAside fails on watches.json')
  const ev202 = h.rt.events.ledger.listEvents({ limit: 50 }).find(e => e.watchId === wOnly2.id && e.summary?.includes('PR #202'))
  assert.ok(ev202, 'PR #202 event was recorded before recordAside failed')
  assert.equal(
    h.rt.events.ledger.readEvent(ev202.id).decisions.some(d => d.watchId === wOnly2.id && d.outcome === 'filtered_only'),
    false,
    'filtered_only MUST NOT commit when recordAside threw before recordDecision',
  )
  assert.equal(
    h.rt.events.router.getWatch(wOnly2.id)?.aside?.items?.some(it => it.title?.includes('PR #202')) ?? false,
    false,
    'failed recordAside did not partially pollute watch.aside',
  )
})

// =============================================================================
// PR #4697 R16-2 (P1-3): Single-target deliveryPlan stages pendingDeliveries so
// attemptedSessionIds and targetAccepted receipts persist for crash recovery
// =============================================================================
test('PR4697-R16-2: single-target deliveryPlan stages pendingDeliveries with attemptedSessionIds and targetAccepted receipts for zero-duplicate crash recovery', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const wSingle = (await h.call('events-watch-save', {
    watch: {
      name: 'R16 single-target staging watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r16-single-stage' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  let sawAttemptedInsideDeliver = false
  const origDeliver = h.rt.deliver
  let deliverCount = 0
  h.rt.deliver = async (...args) => {
    deliverCount += 1
    const pendingNow = h.rt.events.router.listPendingDeliveries()
    sawAttemptedInsideDeliver = pendingNow.some(
      p => p.watchId === wSingle.id && Array.isArray(p.attemptedSessionIds) && p.attemptedSessionIds.includes('b1'),
    )
    return await origDeliver(...args)
  }
  t.after(() => { h.rt.deliver = origDeliver })

  // Fail recordDecision ONCE right after target accepts so we verify persisted targetAccepted receipt
  const origRecordDecision = h.rt.events.ledger.recordDecision
  let failOnce = true
  h.rt.events.ledger.recordDecision = async (dec, opts) => {
    if (failOnce && dec?.watchId === wSingle.id && dec?.outcome === 'delivered') {
      failOnce = false
      throw Object.assign(new Error('transient ledger disk error'), { code: 'EIO' })
    }
    return await origRecordDecision(dec, opts)
  }
  t.after(() => { h.rt.events.ledger.recordDecision = origRecordDecision })

  const acceptRes = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r16-single-stage', name: 'R16Single' },
    eventType: 'ping',
    summary: 'Single-target crash receipt event',
    dedupeKey: 'pr4697-r16-single-1',
  })
  assert.equal(deliverCount, 1, 'initial delivery must run once')
  assert.equal(
    sawAttemptedInsideDeliver,
    true,
    'single-target delivery must already have staged pendingDeliveries with attemptedSessionIds before rt.deliver',
  )

  const dKey = h.rt.events.router.deliveryKeyOf(acceptRes.event.id, wSingle.id, 'bot:b1')
  const pendingRec = h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === dKey)
  assert.ok(pendingRec, 'single-target pending receipt must remain on disk when recordDecision fails')
  assert.ok(pendingRec.attemptedSessionIds?.includes('b1'), 'attemptedSessionIds must be persisted on pending receipt')
  assert.equal(pendingRec.targetAccepted?.deliveryKey, dKey, 'targetAccepted.deliveryKey must match')
  assert.equal(pendingRec.targetAccepted?.outcome, 'delivered', 'targetAccepted.outcome must be persisted')

  // Simulate session rollover where queryDeliveryStatus cannot find the old session log:
  // recovery MUST reconcile solely from persisted targetAccepted receipt with ZERO duplicate delivery!
  const origQuery = h.rt.queryDeliveryStatus
  h.rt.queryDeliveryStatus = async () => ({ status: 'not_found', consumed: false })
  t.after(() => { h.rt.queryDeliveryStatus = origQuery })

  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  const rec = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(rec.deferred, 0, 'recovery must settle cleanly from persisted targetAccepted receipt')
  assert.equal(deliverCount, 1, 'recovery must NOT double-deliver single-target event')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dKey), false)
  assert.ok(
    h.rt.events.ledger.readEvent(acceptRes.event.id).decisions.some(d => d.deliveryKey === dKey && d.outcome === 'delivered'),
    'recovery must commit terminal delivered decision',
  )
})

// =============================================================================
// PR #4697 R16-3 (P1-4): Distinct scoped API principals never fold together in
// coalesce or quiet-hours queues, and legacy mixed-principal batches enforce
// createRecoveryAccessChecker per individual event
// =============================================================================
test('PR4697-R16-3: distinct API principals do not fold together in coalesce/deferred queues, and legacy mixed-principal batches check principal revocation per event', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 60_000, quietDrainMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const activeKeys = new Set(['k1_valid', 'k2_revokable'])
  h.rt.apiPrincipalByKeyId = keyId => (
    activeKeys.has(keyId)
      ? { keyId, hasScope: () => true, canAccessBot: () => true }
      : null
  )
  t.after(() => { delete h.rt.apiPrincipalByKeyId })

  // --- Part A1: Coalescing watch with two distinct principals sharing entityKey ---
  const wCoal = (await h.call('events-watch-save', {
    watch: {
      name: 'R16 multi-principal coalesce watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r16-mp-coal' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch

  const eC1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r16-mp-coal', name: 'R16MP' },
    eventType: 'job',
    entityKey: 'shared-job-1',
    summary: 'Authorized K1 coalesced event',
    dedupeKey: 'pr4697-r16-mp-c1',
    meta: { principalScoped: true, keyId: 'k1_valid' },
  })
  const eC2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r16-mp-coal', name: 'R16MP' },
    eventType: 'job',
    entityKey: 'shared-job-1',
    summary: 'Revokable K2 coalesced event',
    dedupeKey: 'pr4697-r16-mp-c2',
    meta: { principalScoped: true, keyId: 'k2_revokable' },
  })
  // Verify two distinct pending coalescing entries (NOT folded together!)
  const coalPending = h.rt.events.router.listPendingDeliveries().filter(p => p.watchId === wCoal.id)
  assert.equal(coalPending.length, 2, 'events from distinct scoped principals must NOT fold into one coalesce entry')

  // Revoke k2 while k1 stays valid -> flush both
  activeKeys.delete('k2_revokable')
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: Date.now() + 120_000 })
  assert.ok(
    h.rt.events.ledger.readEvent(eC1.event.id).decisions.some(d => d.watchId === wCoal.id && d.outcome === 'delivered'),
    'authorized K1 coalesced event MUST be delivered when K2 is revoked',
  )
  assert.ok(
    h.rt.events.ledger.readEvent(eC2.event.id).decisions.some(d => d.watchId === wCoal.id && d.outcome === 'denied_source_scope'),
    'revoked K2 coalesced event MUST be denied_source_scope',
  )

  // --- Part A2: Quiet-hours deferred watch with two distinct principals sharing entityKey ---
  activeKeys.add('k2_revokable')
  const wDef = (await h.call('events-watch-save', {
    watch: {
      name: 'R16 multi-principal quiet-hours defer watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b2' },
      config: {
        match: { sourceId: 'r16-mp-defer' },
        fastPath: {
          coalesceMs: 0,
          quietHours: { start: '00:00', end: '06:00', tz: 'UTC', action: 'defer' },
        },
      },
    },
  })).value.watch
  const baseUtcDay = Date.now() - (Date.now() % 86_400_000)
  const quietMs = baseUtcDay + (2 * 3_600_000)
  const awakeMs = baseUtcDay + (10 * 3_600_000)
  const eD1 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r16-mp-defer', name: 'R16MPD' },
    eventType: 'job',
    entityKey: 'shared-def-1',
    summary: 'Authorized K1 deferred event',
    dedupeKey: 'pr4697-r16-mp-d1',
    meta: { principalScoped: true, keyId: 'k1_valid' },
  }, { nowMs: quietMs })
  const eD2 = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r16-mp-defer', name: 'R16MPD' },
    eventType: 'job',
    entityKey: 'shared-def-1',
    summary: 'Revokable K2 deferred event',
    dedupeKey: 'pr4697-r16-mp-d2',
    meta: { principalScoped: true, keyId: 'k2_revokable' },
  }, { nowMs: quietMs })
  activeKeys.delete('k2_revokable')
  await h.rt.events.router.drainDeferred(awakeMs)
  assert.ok(
    h.rt.events.ledger.readEvent(eD1.event.id).decisions.some(d => d.watchId === wDef.id && d.outcome === 'delivered'),
    'authorized K1 deferred event MUST be delivered when K2 is revoked',
  )
  assert.ok(
    h.rt.events.ledger.readEvent(eD2.event.id).decisions.some(d => d.watchId === wDef.id && d.outcome === 'denied_source_scope'),
    'revoked K2 deferred event MUST be denied_source_scope',
  )

  // --- Part B1 & B2: Legacy mixed-principal persisted coalesced batches in pending-deliveries.json ---
  const wLegacy = (await h.call('events-watch-save', {
    watch: {
      name: 'R16 legacy mixed-principal batch watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r16-mp-legacy' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const nowB = Date.now()
  // Case B1: K1 (valid) folded under K2 (revoked) leader -> K2 denied, K1 promoted & delivered!
  const evB1Valid = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r16-mp-legacy', name: 'R16Leg' },
    eventType: 'job',
    entityKey: 'leg-1',
    summary: 'Legacy folded K1 valid',
    dedupeKey: 'pr4697-r16-leg-b1-valid',
    meta: { principalScoped: true, keyId: 'k1_valid' },
  }, { nowMs: nowB })
  const evB1Revoked = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r16-mp-legacy', name: 'R16Leg' },
    eventType: 'job',
    entityKey: 'leg-1',
    summary: 'Legacy leader K2 revoked',
    dedupeKey: 'pr4697-r16-leg-b1-revoked',
    meta: { principalScoped: true, keyId: 'k2_revokable' },
  }, { nowMs: nowB })
  // Case B2: K2 (revoked) folded under K1 (valid) leader -> K2 denied (NOT coalesced_into!), K1 delivered!
  const evB2Revoked = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r16-mp-legacy', name: 'R16Leg' },
    eventType: 'job',
    entityKey: 'leg-2',
    summary: 'Legacy folded K2 revoked',
    dedupeKey: 'pr4697-r16-leg-b2-revoked',
    meta: { principalScoped: true, keyId: 'k2_revokable' },
  }, { nowMs: nowB })
  const evB2Valid = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r16-mp-legacy', name: 'R16Leg' },
    eventType: 'job',
    entityKey: 'leg-2',
    summary: 'Legacy leader K1 valid',
    dedupeKey: 'pr4697-r16-leg-b2-valid',
    meta: { principalScoped: true, keyId: 'k1_valid' },
  }, { nowMs: nowB })

  const dkB1Valid = h.rt.events.router.deliveryKeyOf(evB1Valid.id, wLegacy.id, 'bot:b1')
  const dkB1Revoked = h.rt.events.router.deliveryKeyOf(evB1Revoked.id, wLegacy.id, 'bot:b1')
  const dkB2Revoked = h.rt.events.router.deliveryKeyOf(evB2Revoked.id, wLegacy.id, 'bot:b1')
  const dkB2Valid = h.rt.events.router.deliveryKeyOf(evB2Valid.id, wLegacy.id, 'bot:b1')

  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  writeFileSync(pendingPath, JSON.stringify([
    {
      deliveryKey: dkB1Revoked,
      kind: 'coalescing',
      coalesceKey: `${wLegacy.id}\u0000leg-1`,
      eventId: evB1Revoked.id,
      event: evB1Revoked,
      watchId: wLegacy.id,
      watchVersion: wLegacy.version,
      mode: 'wake',
      target: wLegacy.target,
      isVirtual: false,
      targetKey: 'bot:b1',
      privateBotId: null,
      coalescedCount: 2,
      folded: [{ eventId: evB1Valid.id, deliveryKey: dkB1Valid, privateBotId: null, eventPrivateBotId: null }],
      foldedDeliveryKeys: [dkB1Valid],
      dueAt: nowB - 1000,
      createdAt: nowB - 2000,
      updatedAt: nowB - 1000,
    },
    {
      deliveryKey: dkB2Valid,
      kind: 'coalescing',
      coalesceKey: `${wLegacy.id}\u0000leg-2`,
      eventId: evB2Valid.id,
      event: evB2Valid,
      watchId: wLegacy.id,
      watchVersion: wLegacy.version,
      mode: 'wake',
      target: wLegacy.target,
      isVirtual: false,
      targetKey: 'bot:b1',
      privateBotId: null,
      coalescedCount: 2,
      folded: [{ eventId: evB2Revoked.id, deliveryKey: dkB2Revoked, privateBotId: null, eventPrivateBotId: null }],
      foldedDeliveryKeys: [dkB2Revoked],
      dueAt: nowB - 1000,
      createdAt: nowB - 2000,
      updatedAt: nowB - 1000,
    },
  ], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  const recLeg = await h.rt.events.router.recoverPendingDeliveries({ nowMs: nowB + 5000 })
  assert.equal(recLeg.deferred, 0)
  // Case B1: K2 leader denied, K1 folded promoted and delivered!
  assert.ok(h.rt.events.ledger.readEvent(evB1Revoked.id).decisions.some(d => d.deliveryKey === dkB1Revoked && d.outcome === 'denied_source_scope'))
  assert.ok(h.rt.events.ledger.readEvent(evB1Valid.id).decisions.some(d => d.deliveryKey === dkB1Valid && d.outcome === 'delivered'))
  // Case B2: K2 folded denied (NOT coalesced_into), K1 leader delivered!
  const b2RevDecs = h.rt.events.ledger.readEvent(evB2Revoked.id).decisions
  assert.ok(b2RevDecs.some(d => d.deliveryKey === dkB2Revoked && d.outcome === 'denied_source_scope'))
  assert.equal(b2RevDecs.some(d => d.outcome === 'coalesced_into'), false, 'revoked folded event must NEVER be closed as coalesced_into')
  assert.ok(h.rt.events.ledger.readEvent(evB2Valid.id).decisions.some(d => d.deliveryKey === dkB2Valid && d.outcome === 'delivered'))
})

// =============================================================================
// PR #4697 R16-4 (P2-1 + P2-2 + P2-3):
//   (1) markContextHandedOff with mismatched claimId never untracks another
//       active claim's flight guard;
//   (2) pollWatchdogInner ignores & prunes unowned non-team DSH sessions;
//   (3) flushCoalescedEntry DLQ reconciliation records per-item folded outcomes
//       BEFORE leader decision and omits distinct-outcome folded keys from leader
// =============================================================================
test('PR4697-R16-4: mismatched markContextHandedOff preserves live claim flight guard, watchdog prunes unowned non-team sessions, and coalesced DLQ reconciliation orders folded decisions before leader', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  // --- Part A (P2-1): mismatched markContextHandedOff must NOT strip active claim C2's flight guard ---
  await h.call('events-watch-save', {
    watch: {
      name: 'R16 mismatched claim guard watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r16-claim-guard' }, fastPath: { coalesceMs: 0 } },
    },
  })
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r16-claim-guard', name: 'R16CG' },
    eventType: 'note',
    summary: 'Protected context claim C2',
    dedupeKey: 'pr4697-r16-cg-1',
  })
  const origQuery = h.rt.queryDeliveryStatus
  h.rt.queryDeliveryStatus = async () => ({ status: 'not_found', consumed: false })
  t.after(() => { h.rt.queryDeliveryStatus = origQuery })

  const claim2 = h.rt.events.router.claimContextForSession('b1')
  assert.equal(claim2.items.length, 1)
  const itemId = claim2.items[0].id
  // Stale call with unrelated claimId MUST return false AND leave C2's flight guard intact!
  const staleRes = h.rt.events.router.markContextHandedOff('b1', 'cc_stale_unrelated_claim', [itemId])
  assert.equal(staleRes, false)
  const recAfterStale = await h.rt.events.router.reconcileContextClaims({ sessionId: 'b1' })
  assert.equal(recAfterStale.released, 0, 'mismatched markContextHandedOff MUST NOT untrack live claim C2 flight guard')
  // Cleanly hand off C2 with real claimId
  assert.equal(h.rt.events.router.markContextHandedOff('b1', claim2.claimId, [itemId]), true)

  // --- Part B (P2-2): pollWatchdogInner ignores and prunes unowned non-team DSH sessions ---
  const wdGlobal = (await h.call('events-watch-save', {
    watch: {
      name: 'R16 global watchdog',
      kind: 'watchdog',
      target: { kind: 'bot', botId: 'b1' },
      config: { stallMs: 1_000 },
    },
  })).value.watch
  const t0 = Date.now()
  for (const listener of h.ctx.listeners.get('session/event') ?? []) {
    listener({ id: 'plain-non-team-dsh-session' }, { type: 'turn/start' })
  }
  for (const listener of h.ctx.listeners.get('agent/status') ?? []) {
    listener({ agent: { id: 'plain-non-team-dsh-session' }, status: 'running' })
  }
  const wdRes = await h.rt.events.internal.pollWatch(wdGlobal.id, { nowMs: t0 + 120_000 })
  assert.equal(wdRes.emitted, 0, 'pollWatchdogInner MUST ignore & prune unowned non-team DSH sessions')

  // --- Part C (P2-3): flushCoalescedEntry records folded DLQ outcome BEFORE leader and omits distinct key ---
  const wDlqOrd = (await h.call('events-watch-save', {
    watch: {
      name: 'R16 DLQ order watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r16-dlq-ord' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const nowC = Date.now()
  const evFold = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r16-dlq-ord', name: 'R16Ord' },
    eventType: 'alert',
    entityKey: 'ord-1',
    summary: 'Folded item already in rate_limit DLQ',
    dedupeKey: 'pr4697-r16-ord-fold',
  }, { nowMs: nowC })
  const evLead = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r16-dlq-ord', name: 'R16Ord' },
    eventType: 'alert',
    entityKey: 'ord-1',
    summary: 'Leader item without DLQ',
    dedupeKey: 'pr4697-r16-ord-lead',
  }, { nowMs: nowC })
  const dkFold = h.rt.events.router.deliveryKeyOf(evFold.id, wDlqOrd.id, 'bot:b2')
  const dkLead = h.rt.events.router.deliveryKeyOf(evLead.id, wDlqOrd.id, 'bot:b2')

  // Persist DLQ entry ONLY for folded item, disable watch so entry is ineligible, then recover
  h.rt.events.router.recordDeadLetter(evFold, wDlqOrd, {
    deliveryKey: dkFold,
    pauseReason: 'rate_limit',
    reason: 'rate limit',
    nowMs: nowC,
  })
  await h.call('events-watch-toggle', { id: wDlqOrd.id, enabled: false })

  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  writeFileSync(pendingPath, JSON.stringify([
    {
      deliveryKey: dkLead,
      kind: 'coalescing',
      coalesceKey: `${wDlqOrd.id}\u0000ord-1`,
      eventId: evLead.id,
      event: evLead,
      watchId: wDlqOrd.id,
      watchVersion: wDlqOrd.version,
      mode: 'wake',
      target: wDlqOrd.target,
      isVirtual: false,
      targetKey: 'bot:b2',
      privateBotId: null,
      coalescedCount: 2,
      folded: [{ eventId: evFold.id, deliveryKey: dkFold, privateBotId: null, eventPrivateBotId: null }],
      foldedDeliveryKeys: [dkFold],
      dueAt: nowC - 1000,
      createdAt: nowC - 2000,
      updatedAt: nowC - 1000,
    },
  ], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  const recordedOrder = []
  const origRecDec = h.rt.events.ledger.recordDecision
  h.rt.events.ledger.recordDecision = async (dec, opts) => {
    if (dec?.watchId === wDlqOrd.id) {
      recordedOrder.push({ deliveryKey: dec.deliveryKey, outcome: dec.outcome, foldedDeliveryKeys: dec.foldedDeliveryKeys ?? null })
    }
    return await origRecDec(dec, opts)
  }
  try {
    await h.rt.events.router.recoverPendingDeliveries({ nowMs: nowC + 5000 })
  } finally {
    h.rt.events.ledger.recordDecision = origRecDec
  }
  assert.equal(recordedOrder.length, 2, 'must record both folded paused_rate_limit and leader skipped_stale_watch')
  assert.equal(recordedOrder[0].deliveryKey, dkFold, 'folded DLQ decision MUST commit BEFORE leader decision')
  assert.equal(recordedOrder[0].outcome, 'paused_rate_limit')
  assert.equal(recordedOrder[1].deliveryKey, dkLead)
  assert.equal(recordedOrder[1].outcome, 'skipped_stale_watch')
  assert.equal(
    recordedOrder[1].foldedDeliveryKeys?.includes(dkFold) ?? false,
    false,
    'leader skipped_stale_watch MUST NOT include distinct-outcome DLQ folded key in foldedDeliveryKeys',
  )
})

// =============================================================================
// PR #4697 R17-1 (P1): onPausedTrailingEvent persists primaryPlanEntry even when
// `!passesPrimaryOnly` so crash/error before recordAside recovers watch.aside +
// filtered_only on BOTH cold-start recovery and post-resume acceptEvent dedupe
// (and delivers if user removed/broadened `only` before resuming)
// =============================================================================
test('PR4697-R17-1: onPausedTrailingEvent persists onlyFiltered primaryPlanEntry so cold-start recovery and post-resume acceptEvent dedupe recover watch.aside or deliver when only is removed', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true, recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const { baseUrl: ghR17Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title: n % 2 === 1 ? `urgent: PR #${n}` : `chore: PR #${n} filtered by only`,
        state: 'closed',
        merged: true,
        draft: false,
        html_url: `https://github.com/acme/r17-only/pull/${n}`,
        user: { login: 'dev' },
        head: { sha: `r17sha${n}` },
      }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  const watchesPath = join(h.home, 'events', 'watches.json')
  const origRecordAside = h.rt.events.router.recordAside
  t.after(() => { h.rt.events.router.recordAside = origRecordAside })

  async function setupFailedTrailingOnlyWatch(label, repoSlug, prOdd, prEven) {
    const w = (await h.call('events-watch-save', {
      watch: {
        name: label,
        kind: 'github',
        target: { kind: 'bot', botId: 'b1' },
        only: ['urgent'],
        config: {
          repo: `acme/${repoSlug}`,
          apiBase: ghR17Url,
          watch: ['pr_state'],
          maxPrs: 10,
          tokenSecret: '',
          fastPath: { coalesceMs: 0, maxPerHour: 1 },
        },
      },
    })).value.watch
    await h.rt.events.acceptEvent({
      source: { kind: 'github', id: w.id, name: w.name },
      eventType: 'github.pr.updated',
      summary: `urgent: exhaust quota ${label}`,
      dedupeKey: `pr4697-r17-quota-${repoSlug}`,
    }, { watch: h.rt.events.router.getWatch(w.id) })

    const rtPath = join(h.home, 'events', 'runtime', `${w.id}.json`)
    mkdirSync(join(h.home, 'events', 'runtime'), { recursive: true })
    writeFileSync(rtPath, JSON.stringify({
      baselined: true,
      openPageTracked: true,
      etags: {},
      trackedPrs: {
        [String(prOdd)]: { number: prOdd, title: `urgent: PR #${prOdd}`, state: 'open', merged: false, draft: false, headSha: `r17sha${prOdd}`, url: `https://github.com/acme/r17-only/pull/${prOdd}`, author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
        [String(prEven)]: { number: prEven, title: `chore: PR #${prEven} filtered by only`, state: 'open', merged: false, draft: false, headSha: `r17sha${prEven}`, url: `https://github.com/acme/r17-only/pull/${prEven}`, author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
      },
    }, null, 2))

    let failOnce = true
    h.rt.events.router.recordAside = (wid, ev, opts) => {
      if (wid === w.id && failOnce) {
        failOnce = false
        const backup = readFileSync(watchesPath, 'utf8')
        rmSync(watchesPath, { recursive: true, force: true })
        mkdirSync(watchesPath, { recursive: true })
        try {
          return origRecordAside(wid, ev, opts)
        } finally {
          rmSync(watchesPath, { recursive: true, force: true })
          writeFileSync(watchesPath, backup)
        }
      }
      return origRecordAside(wid, ev, opts)
    }

    const failedPoll = await h.rt.events.probes.pollWatch(w.id, { nowMs: Date.now() })
    h.rt.events.router.recordAside = origRecordAside
    assert.equal(failedPoll.ok, false, `${label}: pollWatch must fail when recordAside fails`)
    assert.equal(h.rt.events.router.getWatch(w.id).status, 'paused', `${label}: watch paused on PR #${prOdd}`)
    const evTrail = h.rt.events.ledger.listEvents({ limit: 100 }).find(e => e.watchId === w.id && e.summary?.includes(`PR #${prEven}`))
    assert.ok(evTrail, `${label}: trailing PR #${prEven} must be recorded in ledger`)
    assert.ok(
      Array.isArray(evTrail.deliveryPlan) && evTrail.deliveryPlan.some(p => p.watchId === w.id && p.onlyFiltered === true),
      `${label}: persisted deliveryPlan must include primary watch with onlyFiltered: true`,
    )
    assert.equal(
      h.rt.events.ledger.readEvent(evTrail.id).decisions.some(d => d.watchId === w.id),
      false,
      `${label}: trailing PR #${prEven} must have no terminal decision yet`,
    )
    return { watch: w, evTrail }
  }

  // --- Subcase A: Cold-start recoverPendingDeliveries restores watch.aside + filtered_only ---
  const { watch: wCold, evTrail: evCold } = await setupFailedTrailingOnlyWatch('R17 cold recovery only', 'r17-cold', 301, 302)
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  const recCold = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(recCold.deferred, 0)
  assert.ok(
    h.rt.events.router.getWatch(wCold.id)?.aside?.items?.some(it => it.title?.includes('PR #302')),
    'cold-start recovery must restore PR #302 into watch.aside',
  )
  const coldDecs = h.rt.events.ledger.readEvent(evCold.id).decisions
  assert.ok(coldDecs.some(d => d.watchId === wCold.id && d.outcome === 'filtered_only'), 'cold-start recovery must commit filtered_only')
  assert.equal(coldDecs.some(d => d.outcome === 'no_match'), false, 'cold-start recovery must NEVER seal no_match')

  // --- Subcase B: Resume keeping `only` -> next pollWatch hits acceptEvent dedupe -> restores watch.aside + filtered_only ---
  const { watch: wKeep, evTrail: evKeep } = await setupFailedTrailingOnlyWatch('R17 resume keep only', 'r17-keep', 303, 304)
  await h.call('events-watch-resume', { id: wKeep.id })
  const followupsBeforeKeep = h.followups.length
  const pollKeep = await h.rt.events.probes.pollWatch(wKeep.id, { nowMs: Date.now() })
  assert.equal(pollKeep.ok, true)
  assert.ok(
    h.rt.events.router.getWatch(wKeep.id)?.aside?.items?.some(it => it.title?.includes('PR #304')),
    'post-resume acceptEvent dedupe keeping only must restore PR #304 into watch.aside',
  )
  const keepDecs = h.rt.events.ledger.readEvent(evKeep.id).decisions
  assert.ok(keepDecs.some(d => d.watchId === wKeep.id && d.outcome === 'filtered_only'))
  assert.equal(keepDecs.some(d => d.outcome === 'no_match'), false)
  assert.equal(
    h.followups.slice(followupsBeforeKeep).some(f => JSON.stringify(f.msg ?? '').includes('PR #304')),
    false,
    'only-filtered PR #304 must not wake target when only is kept',
  )

  // --- Subcase C: Edit watch removing `only` + resume -> next pollWatch hits acceptEvent dedupe -> DELIVERS PR #306 ---
  const { watch: wBroad, evTrail: evBroad } = await setupFailedTrailingOnlyWatch('R17 resume remove only', 'r17-broad', 305, 306)
  await h.call('events-watch-save', { watch: { id: wBroad.id, only: [] } })
  await h.call('events-watch-resume', { id: wBroad.id })
  const followupsBeforeBroad = h.followups.length
  const pollBroad = await h.rt.events.probes.pollWatch(wBroad.id, { nowMs: Date.now() })
  assert.equal(pollBroad.ok, true)
  const broadDecs = h.rt.events.ledger.readEvent(evBroad.id).decisions
  assert.ok(
    broadDecs.some(d => d.watchId === wBroad.id && d.outcome === 'delivered'),
    'post-resume acceptEvent dedupe after removing `only` MUST deliver PR #306 instead of dropping as stale/no_match',
  )
  assert.equal(broadDecs.some(d => d.outcome === 'skipped_stale_watch' || d.outcome === 'no_match'), false)
  assert.ok(
    h.followups.slice(followupsBeforeBroad).some(f => JSON.stringify(f.msg ?? '').includes('PR #306')),
    'target bot must receive PR #306 after only filter is removed before resume',
  )
})

// =============================================================================
// PR #4697 R17-2 (P2): preservePendingBeforeCircuitBreakTransition tracks
// `circuitBreakFromVersion` so un-flushed pending entries survive repeated edits
// and disable toggles while ledger writes transiently fail
// =============================================================================
test('PR4697-R17-2: circuitBreakFromVersion preserves un-flushed pending entries across double edits and toggleWatch(false) until terminal ledger decision commits', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const wDbl = (await h.call('events-watch-save', {
    watch: {
      name: 'R17 double-edit circuit-break watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r17-dbl-cb' }, fastPath: { coalesceMs: 60_000, maxPerHour: 1 } },
    },
  })).value.watch
  assert.equal(wDbl.version, 1)

  // Event E0 consumes the 1/hr quota slot immediately via flushCoalesced
  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r17-dbl-cb', name: 'R17Dbl' },
    eventType: 'alert',
    entityKey: 'slot-0',
    summary: 'Consume quota slot 0',
    dedupeKey: 'pr4697-r17-dbl-e0',
  })
  await h.rt.events.router.flushCoalesced(`${wDbl.id}\u0000slot-0`)

  // Buffer E1 (watchVersion: 1) in coalesceMap, and buffer E2 (watchVersion: 1) to trip rate_limit
  const e1 = (await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r17-dbl-cb', name: 'R17Dbl' },
    eventType: 'alert',
    entityKey: 'buffered-e1',
    summary: 'Buffered E1 awaiting ledger flush',
    dedupeKey: 'pr4697-r17-dbl-e1',
  })).event
  const dkE1 = h.rt.events.router.deliveryKeyOf(e1.id, wDbl.id, 'bot:b1')

  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r17-dbl-cb', name: 'R17Dbl' },
    eventType: 'alert',
    entityKey: 'trip-e2',
    summary: 'Trip rate_limit E2',
    dedupeKey: 'pr4697-r17-dbl-e2',
  })

  // Fail recordDecision transiently for E1's paused_rate_limit so E1 stays in pendingDeliveries
  let failE1Ledger = true
  let e1FailCount = 0
  const origRecordDecision = h.rt.events.ledger.recordDecision
  h.rt.events.ledger.recordDecision = async (dec, opts) => {
    if (failE1Ledger && dec?.deliveryKey === dkE1 && dec?.outcome === 'paused_rate_limit') {
      e1FailCount += 1
      throw Object.assign(new Error('transient ledger EIO on E1'), { code: 'EIO' })
    }
    return await origRecordDecision(dec, opts)
  }
  t.after(() => { h.rt.events.ledger.recordDecision = origRecordDecision })

  // Flush E2 -> trips rate_limit -> pauseWatch bumps v1 -> v2 with circuitBreakFromVersion: 1
  await h.rt.events.router.flushCoalesced(`${wDbl.id}\u0000trip-e2`)
  assert.equal(await waitFor(() => e1FailCount >= 1), true, 'pauseWatch must attempt E1 ledger flush')
  await Promise.resolve()

  const wV2 = h.rt.events.router.getWatch(wDbl.id)
  assert.equal(wV2.status, 'paused')
  assert.equal(wV2.version, 2)
  assert.equal(wV2.circuitBreakFromVersion, 1, 'pauseWatch must persist circuitBreakFromVersion = 1')
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkE1),
    'E1 must remain in pendingDeliveries after transient ledger failure',
  )
  assert.ok(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === dkE1),
    'E1 DLQ copy must be persisted',
  )

  // Edit 1 while paused (v2 -> v3): circuitBreakFromVersion stays 1, E1 stays in pendingDeliveries!
  const beforeEdit1 = e1FailCount
  const wV3 = (await h.call('events-watch-save', {
    watch: { id: wDbl.id, name: 'R17 double-edit v3' },
  })).value.watch
  assert.equal(await waitFor(() => e1FailCount > beforeEdit1), true, 'edit 1 must retry E1 ledger flush')
  await Promise.resolve()
  assert.equal(wV3.status, 'paused')
  assert.equal(wV3.version, 3)
  assert.equal(wV3.circuitBreakFromVersion, 1, 'edit 1 must preserve circuitBreakFromVersion = 1')
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkE1),
    'E1 must survive edit 1 (v2 -> v3) while ledger flush is still failing',
  )

  // Edit 2 while paused (v3 -> v4): priorVersion is STILL 1 (NOT v3 - 1 = 2!), so E1 survives!
  const beforeEdit2 = e1FailCount
  const wV4 = (await h.call('events-watch-save', {
    watch: { id: wDbl.id, name: 'R17 double-edit v4' },
  })).value.watch
  assert.equal(await waitFor(() => e1FailCount > beforeEdit2), true, 'edit 2 must retry E1 ledger flush')
  await Promise.resolve()
  assert.equal(wV4.status, 'paused')
  assert.equal(wV4.version, 4)
  assert.equal(wV4.circuitBreakFromVersion, 1, 'edit 2 must preserve circuitBreakFromVersion = 1')
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkE1),
    'E1 must survive edit 2 (v3 -> v4) while ledger flush is still failing',
  )

  // Disable via toggleWatch(false) (v4 -> v5): E1 MUST STILL survive while ledger flush fails!
  const beforeToggle = e1FailCount
  await h.call('events-watch-toggle', { id: wDbl.id, enabled: false })
  assert.equal(await waitFor(() => e1FailCount > beforeToggle), true, 'toggleWatch(false) must retry E1 ledger flush')
  await Promise.resolve()
  assert.equal(h.rt.events.router.getWatch(wDbl.id).status, 'disabled')
  assert.equal(h.rt.events.router.getWatch(wDbl.id).circuitBreakFromVersion, undefined)
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkE1),
    'E1 must survive toggleWatch(false) after double edit until its terminal ledger decision commits',
  )

  // Now ledger recovers: recovery MUST commit terminal paused_rate_limit and clear E1 from pendingDeliveries!
  failE1Ledger = false
  const rec = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(rec.deferred, 0)
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkE1), false)
  assert.ok(
    h.rt.events.ledger.readEvent(e1.id).decisions.some(d => d.deliveryKey === dkE1 && d.outcome === 'paused_rate_limit'),
    'recovery must commit terminal paused_rate_limit decision for E1 once ledger recovers',
  )
})

// =============================================================================
// PR #4697 R18-1 (P1-1): existingCbDlq reconciliation in deliverNowInner must
// NOT stamp foldedDeliveryKeys onto leader pause decision before folded events
// are preserved to DLQ
// =============================================================================
test('PR4697-R18-1: existingCbDlq reconciliation omits foldedDeliveryKeys so folded events are preserved to DLQ and recorded independently even across retry', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const wCb = (await h.call('events-watch-save', {
    watch: {
      name: 'R18 existingCbDlq folded watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r18-cb-fold' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch

  const now = Date.now()
  const ev1 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r18-cb-fold', name: 'R18Cb' },
    eventType: 'alert',
    entityKey: 'cb-ent-1',
    summary: 'Folded E1 not yet in DLQ',
    dedupeKey: 'pr4697-r18-cb-e1',
  }, { nowMs: now })
  const ev2 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r18-cb-fold', name: 'R18Cb' },
    eventType: 'alert',
    entityKey: 'cb-ent-1',
    summary: 'Leader E2 already in DLQ',
    dedupeKey: 'pr4697-r18-cb-e2',
  }, { nowMs: now })
  const dk1 = h.rt.events.router.deliveryKeyOf(ev1.id, wCb.id, 'bot:b1')
  const dk2 = h.rt.events.router.deliveryKeyOf(ev2.id, wCb.id, 'bot:b1')

  // Simulate crash after E2 was written to DLQ (not E1) and watch was subsequently disabled (so eligible=false, isCircuitBroken=false)
  h.rt.events.router.recordDeadLetter(ev2, wCb, {
    deliveryKey: dk2,
    pauseReason: 'rate_limit',
    reason: 'rate limit',
    nowMs: now,
  })
  await h.call('events-watch-toggle', { id: wCb.id, enabled: false })

  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  writeFileSync(pendingPath, JSON.stringify([{
    deliveryKey: dk2,
    kind: 'immediate',
    eventId: ev2.id,
    event: ev2,
    watchId: wCb.id,
    watchVersion: wCb.version,
    mode: 'wake',
    target: wCb.target,
    isVirtual: false,
    targetKey: 'bot:b1',
    privateBotId: null,
    coalescedCount: 2,
    folded: [{ eventId: ev1.id, deliveryKey: dk1, privateBotId: null, eventPrivateBotId: null }],
    foldedDeliveryKeys: [dk1],
    dueAt: now - 1000,
    createdAt: now - 2000,
    updatedAt: now - 1000,
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  // Block dead-letters.json on first recovery so preserveEventsOnCircuitBreak(E1) fails AFTER E2 commits its existingCbDlq decision!
  const dlqPath = join(h.home, 'events', 'dead-letters.json')
  const origRecordDecision = h.rt.events.ledger.recordDecision
  let dlqBackup = null
  let e2DecisionPayload = null
  h.rt.events.ledger.recordDecision = async (dec, opts) => {
    const out = await origRecordDecision(dec, opts)
    if (dec?.deliveryKey === dk2 && dec?.outcome === 'paused_rate_limit' && dlqBackup === null) {
      e2DecisionPayload = dec
      dlqBackup = readFileSync(dlqPath, 'utf8')
      rmSync(dlqPath, { recursive: true, force: true })
      mkdirSync(dlqPath, { recursive: true })
    }
    return out
  }
  let rec1
  try {
    rec1 = await h.rt.events.router.recoverPendingDeliveries({ nowMs: now + 5000 })
  } finally {
    h.rt.events.ledger.recordDecision = origRecordDecision
    if (dlqBackup !== null) {
      rmSync(dlqPath, { recursive: true, force: true })
      writeFileSync(dlqPath, dlqBackup)
    }
  }

  assert.ok(e2DecisionPayload, 'leader E2 existingCbDlq decision must have committed')
  assert.equal(
    e2DecisionPayload.foldedDeliveryKeys,
    undefined,
    'existingCbDlq leader decision MUST NOT include foldedDeliveryKeys before E1 is in DLQ',
  )
  assert.equal(
    h.rt.events.ledger.hasTerminalDecision(dk1, { eventId: ev1.id, watchId: wCb.id, targetKey: 'bot:b1', nowMs: now + 5000 }),
    false,
    'folded E1 MUST NOT be marked terminal while DLQ preservation failed',
  )
  assert.ok(rec1.deferred >= 1, 'failed folded DLQ preservation must leave recovery deferred')
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dk2),
    'pending entry must remain for retry after folded DLQ write failed',
  )

  // Retry recovery once dead-letters.json is writable: E1 MUST be persisted to DLQ and get its own paused_rate_limit decision!
  const rec2 = await h.rt.events.router.recoverPendingDeliveries({ nowMs: now + 6000 })
  assert.equal(rec2.deferred, 0)
  assert.ok(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === dk1),
    'retry recovery must persist folded E1 into dead-letters.json',
  )
  assert.ok(
    h.rt.events.ledger.readEvent(ev1.id).decisions.some(d => d.deliveryKey === dk1 && d.outcome === 'paused_rate_limit'),
    'retry recovery must commit independent paused_rate_limit decision for folded E1',
  )
})

// =============================================================================
// PR #4697 R18-2 (P1-2): Uncaught write errors in drainDeferred and
// flushCoalescedEntry must not strand remaining deferred entities or folded items
// =============================================================================
test('PR4697-R18-2: transient write errors in drainDeferred and flushCoalescedEntry restore unvisited deferred entities and requeue failed batches for in-process retry', async (t) => {
  const h = createHost(t, { eventsConfig: { recoveryRetryMs: 60_000, quietDrainMs: 60_000, statusRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  // --- Part A: drainDeferred transient error on E1 (saveRateHits EISDIR) must not strand E2 & E3 ---
  const wDef = (await h.call('events-watch-save', {
    watch: {
      name: 'R18 drainDeferred resilience watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r18-drain-err' },
        fastPath: {
          coalesceMs: 0,
          quietHours: { start: '00:00', end: '06:00', tz: 'UTC', action: 'defer' },
        },
      },
    },
  })).value.watch

  const baseUtcDay = Date.now() - (Date.now() % 86_400_000)
  const quietMs = baseUtcDay + (2 * 3_600_000)
  const awakeMs = baseUtcDay + (10 * 3_600_000)

  const e1 = (await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r18-drain-err', name: 'R18Drain' },
    eventType: 'job',
    entityKey: 'ent-1',
    summary: 'Deferred entity 1',
    dedupeKey: 'pr4697-r18-drain-1',
  }, { nowMs: quietMs })).event
  const e2 = (await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r18-drain-err', name: 'R18Drain' },
    eventType: 'job',
    entityKey: 'ent-2',
    summary: 'Deferred entity 2',
    dedupeKey: 'pr4697-r18-drain-2',
    meta: { principalScoped: true, keyId: 'k_r18_drain' },
  }, { nowMs: quietMs })).event
  const e3 = (await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r18-drain-err', name: 'R18Drain' },
    eventType: 'job',
    entityKey: 'ent-3',
    summary: 'Deferred entity 3',
    dedupeKey: 'pr4697-r18-drain-3',
  }, { nowMs: quietMs })).event

  // Block rate-hits.json during drainDeferred so saveRateHits throws EISDIR inside deliverNow on E1
  // (caught & requeued), AND force an unexpected throw before promotion on E2 (inside
  // createRecoveryAccessChecker -> apiPrincipalByKeyId) so E2 & E3 hit the finally restore!
  const rateHitsPath = join(h.home, 'events', 'rate-hits.json')
  const rateHitsBackup = existsSync(rateHitsPath) ? readFileSync(rateHitsPath, 'utf8') : null
  rmSync(rateHitsPath, { recursive: true, force: true })
  mkdirSync(rateHitsPath, { recursive: true })
  let throwOnE2 = true
  h.rt.apiPrincipalByKeyId = (kid) => {
    if (kid === 'k_r18_drain') {
      if (throwOnE2) {
        throwOnE2 = false
        throw Object.assign(new Error('unexpected transient principal lookup error'), { code: 'EIO' })
      }
      return { keyId: kid, hasScope: () => true, canAccessBot: () => true }
    }
    return null
  }
  t.after(() => { delete h.rt.apiPrincipalByKeyId })
  try {
    await assert.rejects(() => h.rt.events.router.drainDeferred(awakeMs), /unexpected transient principal lookup error/)
  } finally {
    rmSync(rateHitsPath, { recursive: true, force: true })
    if (rateHitsBackup !== null) writeFileSync(rateHitsPath, rateHitsBackup)
  }

  // Now transient disk errors are cleared: E1 (promoted + requeued) AND E2 & E3 (restored into deferredQueue!)
  // MUST ALL deliver cleanly on the SAME lease generation without restart!
  const recAfterDrainErr = await h.rt.events.router.recoverPendingDeliveries({ nowMs: awakeMs + 1000 })
  assert.equal(recAfterDrainErr.deferred, 0)
  for (const ev of [e1, e2, e3]) {
    assert.ok(
      h.rt.events.ledger.readEvent(ev.id).decisions.some(d => d.watchId === wDef.id && d.outcome === 'delivered'),
      `deferred ${ev.summary} MUST NOT be stranded after transient drainDeferred error`,
    )
  }

  // --- Part B: flushCoalescedEntry catches recordFoldedTerminalOutcomes error and requeues ---
  const wCoal = (await h.call('events-watch-save', {
    watch: {
      name: 'R18 flushCoalescedEntry folded error watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r18-coal-err' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const c1 = (await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r18-coal-err', name: 'R18Coal' },
    eventType: 'ping',
    entityKey: 'coal-ent',
    summary: 'Coalesced C1',
    dedupeKey: 'pr4697-r18-coal-1',
  })).event
  const c2 = (await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r18-coal-err', name: 'R18Coal' },
    eventType: 'ping',
    entityKey: 'coal-ent',
    summary: 'Coalesced C2',
    dedupeKey: 'pr4697-r18-coal-2',
  })).event

  const origRecDec = h.rt.events.ledger.recordDecision
  let failFoldOnce = true
  h.rt.events.ledger.recordDecision = async (dec, opts) => {
    if (failFoldOnce && dec?.eventId === c1.id && dec?.outcome === 'coalesced_into') {
      failFoldOnce = false
      throw Object.assign(new Error('transient ledger EIO on coalesced_into'), { code: 'EIO' })
    }
    return await origRecDec(dec, opts)
  }
  let flushRes
  try {
    flushRes = await h.rt.events.router.flushCoalesced(`${wCoal.id}\u0000coal-ent`)
  } finally {
    h.rt.events.ledger.recordDecision = origRecDec
  }
  assert.equal(flushRes?.bookkeepingComplete, false, 'flushCoalescedEntry must catch recordFoldedTerminalOutcomes error and return bookkeepingComplete: false')
  const dkC2 = h.rt.events.router.deliveryKeyOf(c2.id, wCoal.id, 'bot:b2')
  assert.ok(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkC2), 'pending must remain intact until folded decision commits')
  const recCoal = await h.rt.events.router.recoverPendingDeliveries()
  assert.equal(recCoal.deferred, 0)
  assert.ok(
    h.rt.events.ledger.readEvent(c1.id).decisions.some(d => d.watchId === wCoal.id && d.outcome === 'coalesced_into'),
    'recovery must commit coalesced_into for C1 without losing pending',
  )
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkC2), false)
})

// =============================================================================
// PR #4697 R18-3 (P2-1..P2-5):
//   - P2-1: claimed one-shot legacy deferred entry promotes to immediate
//   - P2-2: Phase 2 deleted-watch immediate path reconciles existingCbDlq + folded
//   - P2-3: isCoalesceWindowOwned + detached prior coalesce window never folded
//   - P2-4: partial-denial !nextLeader records terminal fallback for unreadable folded
//   - P2-5: onPausedTrailingEvent records denied_source_scope (not filtered_only) when denied
// =============================================================================
test('PR4697-R18-3: legacy claimed deferred one-shot promotes, deleted-watch DLQ reconciles folded, detached coalesce window does not fold, unreadable folded gets fallback decision, and denied trailing records denied_source_scope', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true, recoveryRetryMs: 60_000, quietDrainMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const watchesPath = join(h.home, 'events', 'watches.json')
  const now = Date.now()

  // --- P2-1: legacy claimed one-shot deferred entry (no attemptedSessionIds) promotes & delivers ---
  const wOnceDef = (await h.call('events-watch-save', {
    watch: {
      name: 'R18 legacy claimed deferred one-shot',
      kind: 'push',
      mode: 'wake',
      persistent: false,
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r18-once-def' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const evOnce = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r18-once-def', name: 'R18Once' },
    eventType: 'ping',
    summary: 'Claimed deferred one-shot event',
    dedupeKey: 'pr4697-r18-once-def',
  }, { nowMs: now })
  const dkOnce = h.rt.events.router.deliveryKeyOf(evOnce.id, wOnceDef.id, 'bot:b1')

  // Mutate watches.json to status: 'claimed' and pending-deliveries.json to legacy kind: 'deferred'
  const rawWatches1 = JSON.parse(readFileSync(watchesPath, 'utf8'))
  const wRec1 = rawWatches1.find(w => w.id === wOnceDef.id)
  wRec1.enabled = false
  wRec1.status = 'claimed'
  wRec1.claimedDeliveryKey = dkOnce
  writeFileSync(watchesPath, JSON.stringify(rawWatches1, null, 2))
  writeFileSync(pendingPath, JSON.stringify([{
    deliveryKey: dkOnce,
    kind: 'deferred',
    eventId: evOnce.id,
    event: evOnce,
    watchId: wOnceDef.id,
    watchVersion: wOnceDef.version,
    mode: 'wake',
    target: wOnceDef.target,
    isVirtual: false,
    targetKey: 'bot:b1',
    privateBotId: null,
    coalescedCount: 1,
    createdAt: now - 1000,
    updatedAt: now - 1000,
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  const recOnce = await h.rt.events.router.recoverPendingDeliveries({ nowMs: now + 1000 })
  assert.equal(recOnce.deferred, 0)
  assert.equal(h.rt.events.router.getWatch(wOnceDef.id).status, 'completed', 'claimed legacy deferred one-shot must deliver & complete')
  assert.ok(h.rt.events.ledger.readEvent(evOnce.id).decisions.some(d => d.deliveryKey === dkOnce && d.outcome === 'delivered'))

  // --- P2-2: Phase 2 deleted-watch immediate path reconciles existingCbDlq and preserves folded to DLQ ---
  const wDel = (await h.call('events-watch-save', {
    watch: {
      name: 'R18 deleted-watch DLQ watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r18-del-dlq' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const evDelFold = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r18-del-dlq', name: 'R18Del' },
    eventType: 'alert',
    summary: 'Deleted-watch folded E1',
    dedupeKey: 'pr4697-r18-del-e1',
  }, { nowMs: now })
  const evDelLead = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r18-del-dlq', name: 'R18Del' },
    eventType: 'alert',
    summary: 'Deleted-watch leader E2',
    dedupeKey: 'pr4697-r18-del-e2',
  }, { nowMs: now })
  const dkDelFold = h.rt.events.router.deliveryKeyOf(evDelFold.id, wDel.id, 'bot:b2')
  const dkDelLead = h.rt.events.router.deliveryKeyOf(evDelLead.id, wDel.id, 'bot:b2')
  h.rt.events.router.recordDeadLetter(evDelLead, wDel, {
    deliveryKey: dkDelLead,
    pauseReason: 'rate_limit',
    reason: 'rate limit',
    nowMs: now,
  })
  await h.call('events-watch-delete', { id: wDel.id })
  writeFileSync(pendingPath, JSON.stringify([{
    deliveryKey: dkDelLead,
    kind: 'immediate',
    eventId: evDelLead.id,
    event: evDelLead,
    watchId: wDel.id,
    watchVersion: wDel.version,
    mode: 'wake',
    target: wDel.target,
    isVirtual: false,
    targetKey: 'bot:b2',
    privateBotId: null,
    coalescedCount: 2,
    folded: [{ eventId: evDelFold.id, deliveryKey: dkDelFold, privateBotId: null, eventPrivateBotId: null }],
    foldedDeliveryKeys: [dkDelFold],
    dueAt: now - 1000,
    createdAt: now - 2000,
    updatedAt: now - 1000,
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  const recDel = await h.rt.events.router.recoverPendingDeliveries({ nowMs: now + 2000 })
  assert.equal(recDel.deferred, 0)
  assert.ok(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === dkDelFold), 'deleted-watch Phase 2 must preserve folded E1 to DLQ')
  assert.ok(h.rt.events.ledger.readEvent(evDelLead.id).decisions.some(d => d.deliveryKey === dkDelLead && d.outcome === 'paused_rate_limit'))
  assert.ok(h.rt.events.ledger.readEvent(evDelFold.id).decisions.some(d => d.deliveryKey === dkDelFold && d.outcome === 'paused_rate_limit'))

  // --- P2-3: detached prior coalesce entry (with attemptedSessionIds) is NOT folded under new arrival and recovers even before dueAt ---
  const wCoalOwn = (await h.call('events-watch-save', {
    watch: {
      name: 'R18 coalesce ownership watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r18-coal-own' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const evOwn1 = (await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r18-coal-own', name: 'R18Own' },
    eventType: 'ping',
    entityKey: 'own-ent',
    summary: 'Prior attempted C1',
    dedupeKey: 'pr4697-r18-own-1',
  })).event
  const dkOwn1 = h.rt.events.router.deliveryKeyOf(evOwn1.id, wCoalOwn.id, 'bot:b1')
  // Stamp attemptedSessionIds onto C1 while dueAt is still in the future (600s out) and
  // reload so C1 sits detached in pendingDeliveries (and when E2 arrives, C2 owns coalesceMap[key]
  // while C1 does not own coalesceMap[key]).
  const rawPendOwn = JSON.parse(readFileSync(pendingPath, 'utf8'))
  const recOwn1 = rawPendOwn.find(p => p.deliveryKey === dkOwn1)
  recOwn1.attemptedSessionIds = ['b1']
  recOwn1.dueAt = now + 600_000
  writeFileSync(pendingPath, JSON.stringify(rawPendOwn, null, 2))
  // Stub queryDeliveryStatus BEFORE reload so rebuildPendingIndexes's 1ms retry timer on C1
  // (or recoverPendingDeliveries) sees deterministic not_found and delivers cleanly!
  const origQueryOwn = h.rt.queryDeliveryStatus
  h.rt.queryDeliveryStatus = async () => ({ status: 'not_found', consumed: false })
  t.after(() => { h.rt.queryDeliveryStatus = origQueryOwn })
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  // Arrive E2 on same entityKey -> must NOT fold C1 into E2.folded and must open a fresh C2 window!
  const evOwn2 = (await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r18-coal-own', name: 'R18Own' },
    eventType: 'ping',
    entityKey: 'own-ent',
    summary: 'Fresh window C2',
    dedupeKey: 'pr4697-r18-own-2',
  })).event
  const dkOwn2 = h.rt.events.router.deliveryKeyOf(evOwn2.id, wCoalOwn.id, 'bot:b1')
  const pendOwn2 = h.rt.events.router.listPendingDeliveries().find(p => p.deliveryKey === dkOwn2)
  assert.ok(pendOwn2, 'C2 must open a fresh coalesce window')
  assert.equal(pendOwn2.folded?.length ?? 0, 0, 'C2 must NOT fold already-attempted C1 into C2.folded')

  // recoverPendingDeliveries BEFORE C1's original future dueAt expires MUST recover detached C1
  // while leaving C2's fresh coalesce window undisturbed!
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: now + 5000 })
  assert.equal(
    await waitFor(() => h.rt.events.ledger.readEvent(evOwn1.id).decisions.some(d => d.deliveryKey === dkOwn1 && d.outcome === 'delivered')),
    true,
    'detached C1 must be recovered even before original dueAt because coalesceMap now belongs to C2',
  )
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkOwn2),
    'C2 fresh window must remain undisturbed until its own dueAt',
  )

  // --- P2-4: partial-denial !nextLeader records terminal fallback decision for unreadable folded item ---
  const wUnr = (await h.call('events-watch-save', {
    watch: {
      name: 'R18 unreadable folded fallback watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r18-unr-fold' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  h.rt.apiPrincipalByKeyId = () => null
  t.after(() => { delete h.rt.apiPrincipalByKeyId })
  const evUnrLead = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r18-unr-fold', name: 'R18Unr' },
    eventType: 'ping',
    entityKey: 'unr-ent',
    summary: 'Revoked leader with unreadable folded item',
    dedupeKey: 'pr4697-r18-unr-lead',
    meta: { principalScoped: true, keyId: 'revoked_r18_unr' },
  }, { nowMs: now })
  const dkUnrLead = h.rt.events.router.deliveryKeyOf(evUnrLead.id, wUnr.id, 'bot:b1')
  const dkUnrMissing = h.rt.events.router.deliveryKeyOf('ev_missing_rotated_r18', wUnr.id, 'bot:b1')
  writeFileSync(pendingPath, JSON.stringify([{
    deliveryKey: dkUnrLead,
    kind: 'coalescing',
    coalesceKey: `${wUnr.id}\u0000unr-ent`,
    eventId: evUnrLead.id,
    event: evUnrLead,
    watchId: wUnr.id,
    watchVersion: wUnr.version,
    mode: 'wake',
    target: wUnr.target,
    isVirtual: false,
    targetKey: 'bot:b1',
    privateBotId: null,
    coalescedCount: 2,
    folded: [{ eventId: 'ev_missing_rotated_r18', deliveryKey: dkUnrMissing, privateBotId: null, eventPrivateBotId: null }],
    foldedDeliveryKeys: [dkUnrMissing],
    dueAt: now - 1000,
    createdAt: now - 2000,
    updatedAt: now - 1000,
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: now + 5000 })
  delete h.rt.apiPrincipalByKeyId
  assert.equal(
    h.rt.events.ledger.hasTerminalDecision(dkUnrMissing, {
      eventId: 'ev_missing_rotated_r18',
      watchId: wUnr.id,
      targetKey: 'bot:b1',
      nowMs: now + 5000,
      includeFolded: false,
    }),
    true,
    'unreadable folded item in partial-denial !nextLeader branch MUST record a terminal fallback decision',
  )

  // --- P2-5: onPausedTrailingEvent records denied_source_scope (not filtered_only) when canWatchReceiveEvent denies ---
  const { baseUrl: ghR18DenyUrl } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title: n === 401 ? 'urgent: PR #401' : 'chore: PR #402 denied scope',
        state: 'closed',
        merged: true,
        draft: false,
        html_url: `https://github.com/acme/r18-deny/pull/${n}`,
        user: { login: 'dev' },
        head: { sha: `r18d${n}` },
      }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  const wDeny2 = (await h.call('events-watch-save', {
    watch: {
      name: 'R18 denied-scope trailing only watch',
      kind: 'github',
      only: ['urgent'],
      target: { kind: 'bot', botId: 'b2' },
      config: {
        repo: 'acme/r18-deny',
        apiBase: ghR18DenyUrl,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch
  // Consume 1/hr quota
  await h.rt.events.acceptEvent({
    source: { kind: 'github', id: wDeny2.id, name: wDeny2.name },
    eventType: 'github.pr.updated',
    summary: 'urgent: exhaust quota deny',
    dedupeKey: 'pr4697-r18-deny-quota',
  }, { watch: h.rt.events.router.getWatch(wDeny2.id) })
  const rawW2 = JSON.parse(readFileSync(watchesPath, 'utf8'))
  const wDeny2Rec = rawW2.find(w => w.id === wDeny2.id)
  wDeny2Rec.createdBy = 'b1'
  writeFileSync(watchesPath, JSON.stringify(rawW2, null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  const rtDenyPath = join(h.home, 'events', 'runtime', `${wDeny2.id}.json`)
  mkdirSync(join(h.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(rtDenyPath, JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '401': { number: 401, title: 'urgent: PR #401', state: 'open', merged: false, draft: false, headSha: 'r18d401', url: 'https://github.com/acme/r18-deny/pull/401', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '402': { number: 402, title: 'chore: PR #402 denied scope', state: 'open', merged: false, draft: false, headSha: 'r18d402', url: 'https://github.com/acme/r18-deny/pull/402', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))
  // Flip b2.private = true right after PR #401 records paused_rate_limit so PR #402's
  // onPausedTrailingEvent sees createdBy='b1' -> private target b2 (denied by canWatchReceiveEvent).
  const origRecDecDeny = h.rt.events.ledger.recordDecision
  h.rt.events.ledger.recordDecision = async (dec, opts) => {
    const out = await origRecDecDeny(dec, opts)
    if (dec?.watchId === wDeny2.id && dec?.outcome === 'paused_rate_limit') {
      h.rt.state.bots.b2.private = true
    }
    return out
  }
  try {
    const denyPollRes = await h.rt.events.probes.pollWatch(wDeny2.id, { nowMs: Date.now() })
    assert.equal(denyPollRes.ok, true)
  } finally {
    h.rt.events.ledger.recordDecision = origRecDecDeny
    h.rt.state.bots.b2.private = false
  }
  const ev402 = h.rt.events.ledger.listEvents({ limit: 100, privateBotId: 'b2' }).find(e => e.watchId === wDeny2.id && e.summary?.includes('PR #402'))
    ?? h.rt.events.ledger.listEvents({ limit: 100 }).find(e => e.watchId === wDeny2.id && e.summary?.includes('PR #402'))
  assert.ok(ev402, 'PR #402 must be recorded in ledger')
  const ev402Decs = h.rt.events.ledger.readEvent(ev402.id, { privateBotId: ev402.privateBotId ?? undefined, includeShared: !ev402.privateBotId }).decisions
  assert.ok(
    ev402Decs.some(d => d.watchId === wDeny2.id && d.outcome === 'denied_source_scope'),
    'onPausedTrailingEvent MUST record denied_source_scope when canWatchReceiveEvent denies access',
  )
  assert.equal(
    ev402Decs.some(d => d.watchId === wDeny2.id && d.outcome === 'filtered_only'),
    false,
    'onPausedTrailingEvent MUST NOT record misleading filtered_only when access is denied',
  )
  assert.equal(
    h.rt.events.router.getWatch(wDeny2.id)?.aside?.items?.some(it => it.title?.includes('PR #402')) ?? false,
    false,
    'denied trailing event must NOT enter watch.aside',
  )
})

// =============================================================================
// PR #4697 R19-1 (P1): Paused trailing event staged in pendingDeliveries and
// tagged pausedTrailing: true so neither recordDeadLetter failure nor crash
// before stagePlannedDeliveries + resumeWatch drops it as skipped_stale_watch
// =============================================================================
test('PR4697-R19-1: paused trailing event survives recordDeadLetter failure via staged pending on resumeWatch and survives pre-stage crash + resumeWatch via pausedTrailing recovery', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true, recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const { baseUrl: ghR19Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title: `PR #${n}`,
        state: 'closed',
        merged: true,
        draft: false,
        html_url: `https://github.com/acme/r19-trail/pull/${n}`,
        user: { login: 'dev' },
        head: { sha: `r19sha${n}` },
      }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  // --- Subcase A: recordDeadLetter fails after stagePlannedDeliveries -> resumeWatch preserves ev2 into DLQ ---
  const wStage = (await h.call('events-watch-save', {
    watch: {
      name: 'R19 staged trailing watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r19-stage',
        apiBase: ghR19Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch
  await h.rt.events.acceptEvent({
    source: { kind: 'github', id: wStage.id, name: wStage.name },
    eventType: 'github.pr.updated',
    summary: 'Exhaust quota A',
    dedupeKey: 'pr4697-r19-quota-a',
  }, { watch: h.rt.events.router.getWatch(wStage.id) })

  mkdirSync(join(h.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(join(h.home, 'events', 'runtime', `${wStage.id}.json`), JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '501': { number: 501, title: 'PR #501', state: 'open', merged: false, draft: false, headSha: 'r19sha501', url: 'https://github.com/acme/r19-trail/pull/501', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '502': { number: 502, title: 'PR #502', state: 'open', merged: false, draft: false, headSha: 'r19sha502', url: 'https://github.com/acme/r19-trail/pull/502', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))

  const origRecordDlq = h.rt.events.router.recordDeadLetter
  let failDlqOnce = true
  h.rt.events.router.recordDeadLetter = (ev, w, opts) => {
    if (failDlqOnce && w?.id === wStage.id && ev?.summary?.includes('PR #502')) {
      failDlqOnce = false
      throw Object.assign(new Error('transient DLQ disk error'), { code: 'EIO' })
    }
    return origRecordDlq(ev, w, opts)
  }
  let pollFailA
  try {
    pollFailA = await h.rt.events.probes.pollWatch(wStage.id, { nowMs: Date.now() })
  } finally {
    h.rt.events.router.recordDeadLetter = origRecordDlq
  }
  assert.equal(pollFailA.ok, false, 'pollWatch must fail when trailing recordDeadLetter throws')
  const ev502 = h.rt.events.ledger.listEvents({ limit: 100 }).find(e => e.watchId === wStage.id && e.summary?.includes('PR #502'))
  assert.ok(ev502, 'PR #502 was persisted to ledger before recordDeadLetter failed')
  const dk502 = h.rt.events.router.deliveryKeyOf(ev502.id, wStage.id, 'bot:b1')
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dk502 && p.pausedTrailing === true),
    'PR #502 MUST be staged in pendingDeliveries with pausedTrailing: true before recordDeadLetter runs',
  )

  // Resume watch BEFORE recovery runs -> preservePendingBeforeCircuitBreakTransition MUST preserve PR #502 to DLQ!
  await h.call('events-watch-resume', { id: wStage.id })
  assert.ok(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === dk502),
    'resumeWatch MUST preserve staged paused-trailing PR #502 into dead-letters.json',
  )
  assert.equal(
    await waitFor(() => h.rt.events.ledger.readEvent(ev502.id).decisions.some(d => d.deliveryKey === dk502 && d.outcome === 'paused_rate_limit')),
    true,
    'resumeWatch pre-transition flush must commit paused_rate_limit for PR #502 (never skipped_stale_watch)',
  )

  // --- Subcase B: Crash between recordEvent and stagePlannedDeliveries -> resumeWatch -> next poll delivers PR #504! ---
  const wCrash = (await h.call('events-watch-save', {
    watch: {
      name: 'R19 pre-stage crash trailing watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r19-crash',
        apiBase: ghR19Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch
  await h.rt.events.acceptEvent({
    source: { kind: 'github', id: wCrash.id, name: wCrash.name },
    eventType: 'github.pr.updated',
    summary: 'Exhaust quota B',
    dedupeKey: 'pr4697-r19-quota-b',
  }, { watch: h.rt.events.router.getWatch(wCrash.id) })

  writeFileSync(join(h.home, 'events', 'runtime', `${wCrash.id}.json`), JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '503': { number: 503, title: 'PR #503', state: 'open', merged: false, draft: false, headSha: 'r19sha503', url: 'https://github.com/acme/r19-trail/pull/503', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '504': { number: 504, title: 'PR #504', state: 'open', merged: false, draft: false, headSha: 'r19sha504', url: 'https://github.com/acme/r19-trail/pull/504', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))

  const origStage = h.rt.events.router.stagePlannedDeliveries
  let failStageOnce = true
  h.rt.events.router.stagePlannedDeliveries = (ev, plan, opts) => {
    if (failStageOnce && ev?.watchId === wCrash.id && ev?.summary?.includes('PR #504')) {
      failStageOnce = false
      throw Object.assign(new Error('simulated crash between recordEvent and stagePlannedDeliveries'), { code: 'EIO' })
    }
    return origStage(ev, plan, opts)
  }
  let pollFailB
  try {
    pollFailB = await h.rt.events.probes.pollWatch(wCrash.id, { nowMs: Date.now() })
  } finally {
    h.rt.events.router.stagePlannedDeliveries = origStage
  }
  assert.equal(pollFailB.ok, false)
  const ev504 = h.rt.events.ledger.listEvents({ limit: 100 }).find(e => e.watchId === wCrash.id && e.summary?.includes('PR #504'))
  assert.ok(ev504, 'PR #504 recorded in ledger before pre-stage crash')
  const dk504 = h.rt.events.router.deliveryKeyOf(ev504.id, wCrash.id, 'bot:b1')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dk504), false)
  assert.equal(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === dk504), false)

  // Resume watch BEFORE recovery runs -> next poll re-emits PR #504 hitting acceptEvent dedupe -> MUST DELIVER!
  await h.call('events-watch-resume', { id: wCrash.id })
  const followupsBeforeB = h.followups.length
  const pollResumeB = await h.rt.events.probes.pollWatch(wCrash.id, { nowMs: Date.now() })
  assert.equal(pollResumeB.ok, true)
  const decs504 = h.rt.events.ledger.readEvent(ev504.id).decisions
  assert.ok(
    decs504.some(d => d.deliveryKey === dk504 && d.outcome === 'delivered'),
    'post-resume dedupe for un-DLQ pausedTrailing PR #504 MUST deliver instead of tombstoning skipped_stale_watch',
  )
  assert.equal(decs504.some(d => d.outcome === 'skipped_stale_watch'), false)
  assert.ok(h.followups.slice(followupsBeforeB).some(f => JSON.stringify(f.msg ?? '').includes('PR #504')))
})

// =============================================================================
// PR #4697 R19-2 (P2-1 + P2-2 + P2-4):
//   - P2-1: pollWatch paused trailing loop re-checks live watch across awaits
//   - P2-2: pausedTrailing recovery preserves blocked_causal_loop / denied_source_scope
//   - P2-4: pauseWatch skips DLQ for folded items of an already-delivered leader
// =============================================================================
test('PR4697-R19-2: pollWatch trailing loop aborts on concurrent watch delete, pausedTrailing preserves causal_loop/denied outcomes, and pauseWatch skips DLQ for folded items of delivered leader', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true, recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  // --- P2-1: Concurrent watch delete during trailing PR #602 aborts BEFORE PR #603 writes phantom DLQ ---
  const { baseUrl: ghR19P2Url } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const m = /\/pulls\/(\d+)$/.exec(s)
    if (m) {
      const n = Number(m[1])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: n,
        title: `PR #${n}`,
        state: 'closed',
        merged: true,
        draft: false,
        html_url: `https://github.com/acme/r19-p2/pull/${n}`,
        user: { login: 'dev' },
        head: { sha: `r19p2sha${n}` },
      }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  const wMid = (await h.call('events-watch-save', {
    watch: {
      name: 'R19 concurrent delete trailing watch',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/r19-p2',
        apiBase: ghR19P2Url,
        watch: ['pr_state'],
        maxPrs: 10,
        tokenSecret: '',
        fastPath: { coalesceMs: 0, maxPerHour: 1 },
      },
    },
  })).value.watch
  await h.rt.events.acceptEvent({
    source: { kind: 'github', id: wMid.id, name: wMid.name },
    eventType: 'github.pr.updated',
    summary: 'Exhaust quota P2-1',
    dedupeKey: 'pr4697-r19-p2-quota',
  }, { watch: h.rt.events.router.getWatch(wMid.id) })

  mkdirSync(join(h.home, 'events', 'runtime'), { recursive: true })
  writeFileSync(join(h.home, 'events', 'runtime', `${wMid.id}.json`), JSON.stringify({
    baselined: true,
    openPageTracked: true,
    etags: {},
    trackedPrs: {
      '601': { number: 601, title: 'PR #601', state: 'open', merged: false, draft: false, headSha: 'r19p2sha601', url: 'https://github.com/acme/r19-p2/pull/601', author: 'alice', actor: 'alice', trackedAt: 1000, onOpenPage: true },
      '602': { number: 602, title: 'PR #602', state: 'open', merged: false, draft: false, headSha: 'r19p2sha602', url: 'https://github.com/acme/r19-p2/pull/602', author: 'bob', actor: 'bob', trackedAt: 1000, onOpenPage: true },
      '603': { number: 603, title: 'PR #603', state: 'open', merged: false, draft: false, headSha: 'r19p2sha603', url: 'https://github.com/acme/r19-p2/pull/603', author: 'carol', actor: 'carol', trackedAt: 1000, onOpenPage: true },
    },
  }, null, 2))

  // Delete wMid during PR #602's recordDecision await!
  const origRecDec = h.rt.events.ledger.recordDecision
  let deletedMidLoop = false
  h.rt.events.ledger.recordDecision = async (dec, opts) => {
    const out = await origRecDec(dec, opts)
    if (!deletedMidLoop && dec?.watchId === wMid.id && dec?.outcome === 'paused_rate_limit') {
      const evObj = h.rt.events.ledger.readEvent(dec.eventId)
      if (evObj?.summary?.includes('PR #602')) {
        deletedMidLoop = true
        h.rt.events.router.deleteWatch(wMid.id, { isUser: true })
      }
    }
    return out
  }
  let midPollRes
  try {
    midPollRes = await h.rt.events.probes.pollWatch(wMid.id, { nowMs: Date.now() })
  } finally {
    h.rt.events.ledger.recordDecision = origRecDec
  }
  assert.equal(deletedMidLoop, true)
  assert.equal(midPollRes.skipped, 'stale_watch')
  assert.equal(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.watchId === wMid.id && d.summary?.includes('PR #603')),
    false,
    'deleted watch MUST NOT write phantom DLQ entry for trailing PR #603',
  )
  assert.equal(
    h.rt.events.ledger.listEvents({ limit: 100 }).some(e => e.watchId === wMid.id && e.summary?.includes('PR #603')),
    false,
    'trailing loop MUST break before recording PR #603 once watch is deleted',
  )

  // --- P2-2: pausedTrailing recovery on causal_loop paused watch records blocked_causal_loop (not skipped_stale_watch) ---
  const wLoop = (await h.call('events-watch-save', {
    watch: {
      name: 'R19 causal_loop trailing recovery watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r19-loop-rec' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  h.rt.events.router.pauseWatch(wLoop.id, 'causal_loop', { lastError: 'Loop detected' })
  const nowLoop = Date.now()
  const evLoopId = h.rt.events.ledger.newEventId()
  const dkLoop = h.rt.events.router.deliveryKeyOf(evLoopId, wLoop.id, 'bot:b1')
  await h.rt.events.ledger.recordEvent({
    id: evLoopId,
    watchId: wLoop.id,
    source: { kind: 'api', id: 'r19-loop-rec', name: 'R19Loop' },
    eventType: 'ping',
    summary: 'Causal loop trailing event',
    dedupeKey: 'pr4697-r19-loop-1',
    deliveryPlan: [{
      deliveryKey: dkLoop,
      watchId: wLoop.id,
      watchVersion: wLoop.version,
      target: wLoop.target,
      targetKey: 'bot:b1',
      mode: 'wake',
      isVirtual: false,
      privateBotId: null,
      isPrimaryWatch: true,
      pausedTrailing: true,
      pausedReason: 'causal_loop',
    }],
  }, { nowMs: nowLoop })
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: nowLoop + 1000 })
  assert.ok(
    h.rt.events.ledger.readEvent(evLoopId).decisions.some(d => d.deliveryKey === dkLoop && d.outcome === 'blocked_causal_loop'),
    'pausedTrailing recovery on causal_loop paused watch MUST commit blocked_causal_loop (not skipped_stale_watch)',
  )

  // --- P2-4: pauseWatch skips DLQ for folded item of an already-delivered leader ---
  const wFoldDel = (await h.call('events-watch-save', {
    watch: {
      name: 'R19 delivered-leader folded pauseWatch guard',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b2' },
      config: { match: { sourceId: 'r19-fold-del' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const nowF = Date.now()
  const evF = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r19-fold-del', name: 'R19FD' },
    eventType: 'ping',
    summary: 'Folded F under already-delivered leader L',
    dedupeKey: 'pr4697-r19-fd-f',
  }, { nowMs: nowF })
  const evL = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r19-fold-del', name: 'R19FD' },
    eventType: 'ping',
    summary: 'Already-delivered leader L',
    dedupeKey: 'pr4697-r19-fd-l',
  }, { nowMs: nowF })
  const dkF = h.rt.events.router.deliveryKeyOf(evF.id, wFoldDel.id, 'bot:b2')
  const dkL = h.rt.events.router.deliveryKeyOf(evL.id, wFoldDel.id, 'bot:b2')
  // Commit terminal `delivered` ONLY for leader L (without foldedDeliveryKeys), leave L+F in pendingDeliveries without attemptedSessionIds/targetAccepted
  await h.rt.events.ledger.recordDecision({
    eventId: evL.id,
    deliveryKey: dkL,
    watchId: wFoldDel.id,
    subId: wFoldDel.id,
    outcome: 'delivered',
    target: wFoldDel.target,
  }, { nowMs: nowF })
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  writeFileSync(pendingPath, JSON.stringify([{
    deliveryKey: dkL,
    kind: 'immediate',
    eventId: evL.id,
    event: evL,
    watchId: wFoldDel.id,
    watchVersion: wFoldDel.version,
    mode: 'wake',
    target: wFoldDel.target,
    isVirtual: false,
    targetKey: 'bot:b2',
    privateBotId: null,
    coalescedCount: 2,
    folded: [{ eventId: evF.id, deliveryKey: dkF, privateBotId: null, eventPrivateBotId: null }],
    foldedDeliveryKeys: [dkF],
    dueAt: nowF - 1000,
    createdAt: nowF - 2000,
    updatedAt: nowF - 1000,
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  // Trigger circuit-break pauseWatch -> MUST NOT write F into dead-letters.json and MUST preserve L's pending for Phase 2!
  h.rt.events.router.pauseWatch(wFoldDel.id, 'rate_limit', { lastError: 'Rate limit hit', nowMs: nowF + 500 })
  assert.equal(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === dkF),
    false,
    'pauseWatch MUST NOT write folded F into dead-letters.json when leader L is already delivered',
  )
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkL),
    'pauseWatch must retain L pending entry so recovery seals F via leaderDecision',
  )
  // Recovery seals F as coalesced_into L and prunes pending!
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: nowF + 1000 })
  assert.ok(
    h.rt.events.ledger.readEvent(evF.id).decisions.some(d => d.deliveryKey === dkF && d.outcome === 'coalesced_into' && d.reason === dkL),
    'recovery must seal folded F as coalesced_into delivered leader L',
  )
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkL), false)
})

// =============================================================================
// PR #4697 R20-1 (P1 + P2-1..P2-4):
//   - P1: saveWatch on a claimed one-shot watch transitions status 'claimed' ->
//         'disabled' (or 'active' when enabled:true), never persisting corrupt
//         { status: 'claimed', claimedDeliveryKey: undefined }
//   - P2-1: pauseWatch excludes onlyFiltered: true staged pending entries from
//           circuit-break DLQ and skipped_stale_watch pruning
//   - P2-2: probeGithub ignores ETag on non-array 200 responses (pulls & pullsClosed)
//   - P2-3: probeHttp RSS redacts item.link credentials/query params in meta.url
//   - P2-4: activeAgentSessions aligns with ACTIVE_AGENT_STATUSES so unknown
//           agent/status values do not block turn/end causal cleanup
// =============================================================================
test('PR4697-R20-1: saveWatch transitions claimed one-shot cleanly, pauseWatch excludes onlyFiltered pending, GitHub ignores bad-200 ETag, RSS redacts item.link, and unknown agent/status does not pin causal chain', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true, recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const watchesPath = join(h.home, 'events', 'watches.json')
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const now = Date.now()

  // --- P1: saveWatch on a durable claimed one-shot watch NEVER persists { status: 'claimed', claimedDeliveryKey: undefined } ---
  const wClaim1 = (await h.call('events-watch-save', {
    watch: {
      name: 'R20 claimed one-shot metadata edit',
      kind: 'push',
      mode: 'wake',
      persistent: false,
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r20-claim-1' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const wClaim2 = (await h.call('events-watch-save', {
    watch: {
      name: 'R20 claimed one-shot explicit disable',
      kind: 'push',
      mode: 'wake',
      persistent: false,
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r20-claim-2' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const wClaim3 = (await h.call('events-watch-save', {
    watch: {
      name: 'R20 claimed one-shot re-enable',
      kind: 'push',
      mode: 'wake',
      persistent: false,
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r20-claim-3' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const rawW = JSON.parse(readFileSync(watchesPath, 'utf8'))
  for (const wid of [wClaim1.id, wClaim2.id, wClaim3.id]) {
    const rec = rawW.find(w => w.id === wid)
    rec.enabled = false
    rec.status = 'claimed'
    rec.claimedDeliveryKey = `dk_${wid}`
  }
  writeFileSync(watchesPath, JSON.stringify(rawW, null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  const saveWatchOrFail = async (watch) => {
    const res = await h.call('events-watch-save', { watch })
    assert.ok(res?.value?.watch, `events-watch-save failed: ${JSON.stringify(res)}`)
    return res.value.watch
  }
  const savedEdit = await saveWatchOrFail({ id: wClaim1.id, name: 'Edited while claimed' })
  assert.equal(savedEdit.status, 'disabled', 'metadata edit on claimed watch must transition status to disabled instead of corrupt claimed-without-key')
  assert.equal(savedEdit.claimedDeliveryKey, undefined)
  assert.equal(savedEdit.intervalSec, null, 'normalizeWatchRecord must preserve null intervalSec instead of coercing null -> 0')
  assert.equal(savedEdit.lastCheckedAt, null, 'normalizeWatchRecord must preserve null lastCheckedAt')
  assert.equal(savedEdit.lastEventAt, null, 'normalizeWatchRecord must preserve null lastEventAt')
  const savedDisable = await saveWatchOrFail({ id: wClaim2.id, enabled: false })
  assert.equal(savedDisable.status, 'disabled', 'enabled:false on claimed watch must transition status to disabled')
  assert.equal(savedDisable.claimedDeliveryKey, undefined)
  const savedEnable = await saveWatchOrFail({ id: wClaim3.id, enabled: true })
  assert.equal(savedEnable.status, 'active', 'enabled:true on claimed watch must transition status to active')
  assert.equal(savedEnable.claimedDeliveryKey, undefined)

  const diskWatches = JSON.parse(readFileSync(watchesPath, 'utf8'))
  for (const wid of [wClaim1.id, wClaim2.id, wClaim3.id]) {
    const rec = diskWatches.find(w => w.id === wid)
    assert.notEqual(rec.status, 'claimed', 'watches.json must NEVER persist corrupt claimed record without claimedDeliveryKey')
  }

  // --- P2-1: pauseWatch excludes onlyFiltered: true staged pending entries from DLQ and stale pruning ---
  const wOnlyPause = (await h.call('events-watch-save', {
    watch: {
      name: 'R20 pauseWatch onlyFiltered guard',
      kind: 'push',
      mode: 'wake',
      only: ['urgent'],
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r20-only-pause' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const evOnlyPend = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r20-only-pause', name: 'R20Only' },
    eventType: 'ping',
    summary: 'Routine chore filtered by only',
    dedupeKey: 'pr4697-r20-only-1',
  }, { nowMs: now })
  const dkOnlyPend = h.rt.events.router.deliveryKeyOf(evOnlyPend.id, wOnlyPause.id, 'bot:b1')
  writeFileSync(pendingPath, JSON.stringify([{
    deliveryKey: dkOnlyPend,
    kind: 'planned',
    eventId: evOnlyPend.id,
    event: evOnlyPend,
    watchId: wOnlyPause.id,
    watchVersion: wOnlyPause.version,
    mode: 'wake',
    target: wOnlyPause.target,
    isVirtual: false,
    isPrimaryWatch: true,
    onlyFiltered: true,
    pausedTrailing: true,
    targetKey: 'bot:b1',
    privateBotId: null,
    coalescedCount: 1,
    dueAt: now,
    createdAt: now,
    updatedAt: now,
  }], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  h.rt.events.router.pauseWatch(wOnlyPause.id, 'rate_limit', { lastError: 'Rate limit hit', nowMs: now + 100 })
  assert.equal(
    h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === dkOnlyPend),
    false,
    'pauseWatch MUST NOT write onlyFiltered staged entry into dead-letters.json',
  )
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkOnlyPend && p.onlyFiltered === true),
    'pauseWatch must keep onlyFiltered staged entry pending for recovery',
  )
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: now + 200 })
  assert.ok(
    h.rt.events.router.getWatch(wOnlyPause.id)?.aside?.items?.some(it => it.title?.includes('Routine chore')),
    'recovery must persist onlyFiltered entry into watch.aside',
  )
  assert.ok(
    h.rt.events.ledger.readEvent(evOnlyPend.id).decisions.some(d => d.deliveryKey === dkOnlyPend && d.outcome === 'filtered_only'),
    'recovery must commit filtered_only (not paused_rate_limit or skipped_stale_watch)',
  )

  // --- P2-2: probeGithub does NOT cache ETag on malformed non-array 200 response ---
  let ghOpenCalls = 0
  let sawBadEtagInIfNoneMatch = false
  const { baseUrl: ghBadEtagUrl } = await startHttpServer(t, (req, res) => {
    const s = req.url ?? ''
    if (s.includes('/pulls?state=open')) {
      ghOpenCalls += 1
      if (req.headers['if-none-match'] === '"bad-200-etag"') sawBadEtagInIfNoneMatch = true
      if (ghOpenCalls === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"bad-200-etag"' })
        res.end(JSON.stringify({ message: 'degraded proxy object' }))
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"good-array-etag"' })
        res.end('[]')
      }
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  const wGhEtag = (await h.call('events-watch-save', {
    watch: {
      name: 'R20 GitHub bad-200 ETag guard',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: { repo: 'acme/r20-etag', apiBase: ghBadEtagUrl, watch: ['pr_state'], maxPrs: 5, tokenSecret: '' },
    },
  })).value.watch
  await h.rt.events.probes.pollWatch(wGhEtag.id, { nowMs: now })
  await h.rt.events.probes.pollWatch(wGhEtag.id, { nowMs: now + 60_000 })
  assert.equal(sawBadEtagInIfNoneMatch, false, 'probeGithub must NOT cache ETag from non-array 200 response')

  // --- P2-3: probeHttp RSS redacts item.link userinfo & query credentials in meta.url ---
  let rssStep = 0
  const { baseUrl: rssUrl } = await startHttpServer(t, (_req, res) => {
    rssStep += 1
    res.writeHead(200, { 'Content-Type': 'application/rss+xml' })
    const extraItem = rssStep >= 2
      ? '<item><guid>r20-rss-2</guid><title>Secret Feed Item</title><link>https://alice:topsecret@feeds.example.com/item?api_key=sk_live_999&amp;token=abc#frag</link></item>'
      : ''
    res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>R20</title><item><guid>r20-rss-1</guid><title>Baseline</title><link>https://feeds.example.com/base</link></item>${extraItem}</channel></rss>`)
  })
  const wRss = (await h.call('events-watch-save', {
    watch: {
      name: 'R20 RSS link redaction watch',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: `${rssUrl}/feed.xml`, mode: 'rss', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  await h.rt.events.probes.pollWatch(wRss.id, { nowMs: now })
  const rssPoll2 = await h.rt.events.probes.pollWatch(wRss.id, { nowMs: now + 60_000 })
  assert.equal(rssPoll2.ok, true)
  const rssEv = h.rt.events.ledger.listEvents({ limit: 50 }).find(e => e.watchId === wRss.id && e.title === 'Secret Feed Item')
  assert.ok(rssEv, 'RSS item event must be recorded')
  assert.equal(rssEv.meta?.url, 'https://feeds.example.com/item?[redacted]', 'RSS meta.url must redact userinfo, query credentials, and hash')

  // --- P2-4: unknown agent/status does NOT pin activeAgentSessions or block turn/end causal cleanup ---
  const wCausal = (await h.call('events-watch-save', {
    watch: {
      name: 'R20 unknown status causal cleanup watch',
      kind: 'session',
      target: { kind: 'bot', botId: 'b2' },
      config: { botId: 'b1', events: ['turn_done'], fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  // Seed causal chain on b1 via runPreStep with an incoming wake message carrying causalChain
  await h.runPreStep('b1', [{
    role: 'user',
    content: [{ type: 'text', text: '[Internal Event] seeded chain on b1' }],
    source: {
      kind: 'bot',
      role: 'event',
      watchId: wCausal.id,
      causalChain: { hopCount: 2, watchIds: [wCausal.id], botIds: ['b1', 'b2'], roomIds: [] },
    },
  }])
  assert.ok(
    h.rt.events.getActiveCausalChain({ sessionId: 'b1', botId: 'b1' }),
    'causalChain must be active on b1 after runPreStep',
  )
  // Emit unknown non-active status ('waiting_approval'), then turn/end -> MUST NOT pin activeAgentSessions!
  for (const listener of h.ctx.listeners.get('agent/status') ?? []) {
    listener({ agent: { id: 'b1' }, status: 'waiting_approval' })
  }
  for (const listener of h.ctx.listeners.get('session/event') ?? []) {
    listener({ id: 'b1' }, { type: 'turn/end' })
  }
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(
    h.rt.events.getActiveCausalChain({ sessionId: 'b1', botId: 'b1' }),
    null,
    'turn/end must clear causalChain after unknown agent/status instead of pinning activeAgentSessions',
  )
  // Now emit a fresh unrelated turn_done signal on b1: causal chain MUST be cleared (hopCount 0 -> delivered, NOT blocked_causal_loop)!
  const followupsBeforeClean = h.followups.length
  await h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b1', sessionId: 'b1', reply: 'Fresh clean turn' })
  assert.ok(
    h.followups.length > followupsBeforeClean,
    'unknown agent/status must NOT pin activeAgentSessions or leak stale causalChain across turn/end',
  )
  assert.equal(h.rt.events.router.getWatch(wCausal.id).status, 'active', 'clean turn_done must not trip causal_loop')
})

// =============================================================================
// PR #4697 R21-1 (P1-1, P1-2, P2-1, P2-2, P2-3):
//   - P1-1: RSS/Atom empty-title fallback & URL-shaped meta.itemId redacted via redactUrlForBot
//   - P1-2 & P2-1: preservePendingBeforeCircuitBreakTransition splits keepPendingKeys vs
//                  removeAfterFlushKeys (never drops settled non-pause folded leaders),
//                  preserves onlyFiltered staged entries when staying circuit-paused, and
//                  records denied_source_scope for !canWatchReceiveEvent buffered entries
//   - P2-2: deleteWatch preserves inFlightDeliveries inside clearPendingForWatch
//   - P2-3: drainDeferred checks promotePendingToImmediate return value instead of dropping items
// =============================================================================
test('PR4697-R21-1: RSS empty-title/itemId redaction, preservePending split keep/remove sets, deleteWatch in-flight guard, and drainDeferred unpromoted guard', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true, recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const watchesPath = join(h.home, 'events', 'watches.json')
  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const now = Date.now()

  // --- P1-1: RSS empty-title fallback + URL-shaped guid/itemId redaction (and Atom parity) ---
  let feedStep = 0
  const { baseUrl: feedUrl } = await startHttpServer(t, (_req, res) => {
    feedStep += 1
    res.writeHead(200, { 'Content-Type': 'application/rss+xml' })
    const item2 = feedStep >= 2
      ? '<item><guid>https://bob:topsecret@feeds.example.com/guid?secret=999</guid><title></title><link>https://bob:topsecret@feeds.example.com/post?token=xyz#h</link></item>'
      : ''
    res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>R21</title><item><guid>base-1</guid><title>Base</title><link>https://feeds.example.com/base</link></item>${item2}</channel></rss>`)
  })
  const wFeed = (await h.call('events-watch-save', {
    watch: {
      name: 'R21 RSS redaction',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: `${feedUrl}/feed.xml`, mode: 'rss', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  await h.rt.events.probes.pollWatch(wFeed.id, { nowMs: now })
  const poll2 = await h.rt.events.probes.pollWatch(wFeed.id, { nowMs: now + 60_000 })
  assert.equal(poll2.ok, true)
  const evFeed = h.rt.events.ledger.listEvents({ limit: 50 }).find(e => e.watchId === wFeed.id)
  assert.ok(evFeed, 'RSS empty-title item must be emitted')
  const combined = `${evFeed.title}\n${evFeed.summary}\n${evFeed.body}\n${evFeed.meta?.url}\n${evFeed.meta?.itemId}`
  assert.equal(combined.includes('topsecret'), false, 'RSS event/meta must NEVER leak userinfo password')
  assert.equal(combined.includes('token=xyz'), false, 'RSS event/meta must NEVER leak link query token')
  assert.equal(combined.includes('secret=999'), false, 'RSS event/meta must NEVER leak guid query secret')
  assert.equal(evFeed.title, 'https://feeds.example.com/post?[redacted]')
  assert.equal(evFeed.meta?.url, 'https://feeds.example.com/post?[redacted]')
  assert.equal(evFeed.meta?.itemId, 'https://feeds.example.com/guid?[redacted]')
  // Third poll with identical item must dedupe cleanly via raw item.id in seenRssIds
  const poll3 = await h.rt.events.probes.pollWatch(wFeed.id, { nowMs: now + 120_000 })
  assert.equal(poll3.ok, true)
  assert.equal(poll3.emitted, 0, 'seenRssIds must still deduplicate redacted URL itemId cleanly')
  assert.equal(h.rt.events.ledger.listEvents({ limit: 50 }).filter(e => e.watchId === wFeed.id).length, 1)

  // --- P1-2 & P2-1: preservePendingBeforeCircuitBreakTransition keeps settled non-pause folded leader A + onlyFiltered C while flushing B and denying D ---
  const wCb = (await h.call('events-watch-save', {
    watch: {
      name: 'R21 circuit-break transition watch',
      kind: 'push',
      mode: 'wake',
      only: ['urgent'],
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r21-cb' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  // Pause watch to v2 with circuitBreakFromVersion: 1
  const rawW = JSON.parse(readFileSync(watchesPath, 'utf8'))
  const wRec = rawW.find(w => w.id === wCb.id)
  wRec.enabled = false
  wRec.status = 'paused'
  wRec.pauseReason = 'rate_limit'
  wRec.version = 2
  wRec.circuitBreakFromVersion = 1
  writeFileSync(watchesPath, JSON.stringify(rawW, null, 2))

  // Entry A: leader L already settled 'delivered', folded F unsettled
  const evL = await h.rt.events.ledger.recordEvent({ source: { kind: 'api', id: 'r21-cb', name: 'R21' }, eventType: 'ping', summary: 'urgent leader L', dedupeKey: 'r21-cb-L' }, { nowMs: now })
  const evF = await h.rt.events.ledger.recordEvent({ source: { kind: 'api', id: 'r21-cb', name: 'R21' }, eventType: 'ping', summary: 'urgent folded F', dedupeKey: 'r21-cb-F' }, { nowMs: now + 1 })
  const dkL = h.rt.events.router.deliveryKeyOf(evL.id, wCb.id, 'bot:b1')
  const dkF = h.rt.events.router.deliveryKeyOf(evF.id, wCb.id, 'bot:b1')
  await h.rt.events.ledger.recordDecision({ eventId: evL.id, deliveryKey: dkL, watchId: wCb.id, subId: wCb.id, target: wCb.target, outcome: 'delivered', reason: 'delivered_prior' }, { nowMs: now + 2 })
  // Entry B: unpreserved candidate triggering flushPromise
  const evB = await h.rt.events.ledger.recordEvent({ source: { kind: 'api', id: 'r21-cb', name: 'R21' }, eventType: 'ping', summary: 'urgent candidate B', dedupeKey: 'r21-cb-B' }, { nowMs: now + 3 })
  const dkB = h.rt.events.router.deliveryKeyOf(evB.id, wCb.id, 'bot:b1')
  // Entry C: onlyFiltered staged trailing entry
  const evC = await h.rt.events.ledger.recordEvent({ source: { kind: 'api', id: 'r21-cb', name: 'R21' }, eventType: 'ping', summary: 'routine filtered C', dedupeKey: 'r21-cb-C' }, { nowMs: now + 4 })
  const dkC = h.rt.events.router.deliveryKeyOf(evC.id, wCb.id, 'bot:b1')
  // Entry D: private-Bot-scoped event failing canWatchReceiveEvent for b1
  const evD = await h.rt.events.ledger.recordEvent({ source: { kind: 'api', id: 'r21-cb', name: 'R21' }, sourceScope: { kind: 'bot', botId: 'b2', private: true }, eventType: 'ping', summary: 'urgent private D', dedupeKey: 'r21-cb-D' }, { nowMs: now + 5 })
  const dkD = h.rt.events.router.deliveryKeyOf(evD.id, wCb.id, 'bot:b1')

  writeFileSync(pendingPath, JSON.stringify([
    {
      deliveryKey: dkL, kind: 'immediate', eventId: evL.id, event: evL, watchId: wCb.id, watchVersion: 1,
      mode: 'wake', target: wCb.target, targetKey: 'bot:b1', privateBotId: null, coalescedCount: 2,
      folded: [{ eventId: evF.id, deliveryKey: dkF, eventPrivateBotId: null }],
      dueAt: now, createdAt: now, updatedAt: now,
    },
    {
      deliveryKey: dkB, kind: 'immediate', eventId: evB.id, event: evB, watchId: wCb.id, watchVersion: 1,
      mode: 'wake', target: wCb.target, targetKey: 'bot:b1', privateBotId: null, coalescedCount: 1,
      dueAt: now, createdAt: now, updatedAt: now,
    },
    {
      deliveryKey: dkC, kind: 'planned', eventId: evC.id, event: evC, watchId: wCb.id, watchVersion: 1,
      mode: 'wake', target: wCb.target, targetKey: 'bot:b1', privateBotId: null, coalescedCount: 1,
      isPrimaryWatch: true, onlyFiltered: true, pausedTrailing: true,
      dueAt: now, createdAt: now, updatedAt: now,
    },
    {
      deliveryKey: dkD, kind: 'immediate', eventId: evD.id, event: evD, watchId: wCb.id, watchVersion: 1,
      mode: 'wake', target: wCb.target, targetKey: 'bot:b1', privateBotId: null, coalescedCount: 1,
      dueAt: now, createdAt: now, updatedAt: now,
    },
  ], null, 2))
  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())

  // Edit watch while keeping it circuit-paused (v2 -> v3)
  const saveRes = await h.call('events-watch-save', { watch: { id: wCb.id, name: 'R21 edited paused' } })
  assert.ok(saveRes?.value?.watch, 'saveWatch on paused watch must succeed')
  for (let i = 0; i < 80 && h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkB); i += 1) {
    await new Promise(r => setTimeout(r, 10))
  }

  // B flushed to DLQ and removed from pending
  assert.ok(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === dkB), 'candidate B must be written to DLQ')
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkB), false, 'flushed candidate B removed from pending')
  // A MUST stay in pendingDeliveries (NOT removed by settlePromise!) and F MUST NOT be in DLQ
  assert.ok(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkL), 'settled non-pause folded leader A MUST remain in pendingDeliveries after sibling flush')
  assert.equal(h.rt.events.router.listDeadLetters({ limit: 50 }).some(d => d.deliveryKey === dkF), false, 'folded F of delivered leader must not be in DLQ')
  // C (onlyFiltered) MUST remain in pendingDeliveries
  assert.ok(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkC && p.onlyFiltered === true), 'onlyFiltered entry C must remain in pendingDeliveries when watch stays circuit-paused')
  // D (!canWatchReceiveEvent) MUST record denied_source_scope
  assert.ok(h.rt.events.ledger.readEvent(evD.id).decisions.some(d => d.deliveryKey === dkD && d.outcome === 'denied_source_scope'), 'denied entry D must record denied_source_scope')

  // Recovery seals F as coalesced_into L and records aside + filtered_only for C
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: now + 500 })
  assert.ok(h.rt.events.ledger.readEvent(evF.id).decisions.some(d => d.deliveryKey === dkF && d.outcome === 'coalesced_into' && d.reason === dkL), 'recovery seals F as coalesced_into L')
  assert.ok(h.rt.events.ledger.readEvent(evC.id).decisions.some(d => d.deliveryKey === dkC && d.outcome === 'filtered_only'), 'recovery records filtered_only for C')
  assert.ok(h.rt.events.router.getWatch(wCb.id)?.aside?.items?.some(it => it.title?.includes('routine filtered C')), 'recovery persists C to watch.aside')

  // --- P2-2: deleteWatch preserves active inFlightDeliveries inside clearPendingForWatch ---
  const wDel = (await h.call('events-watch-save', {
    watch: {
      name: 'R21 deleteWatch in-flight guard',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r21-del' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const origQueryDel = h.rt.queryDeliveryStatus
  let delEntered = null
  const delReady = new Promise((resolve) => { delEntered = resolve })
  let releaseDel = null
  let gatedDelKey = null
  h.rt.queryDeliveryStatus = async (_sid, q) => {
    if (!gatedDelKey && q?.idempotencyKey?.includes(wDel.id)) {
      gatedDelKey = q.idempotencyKey
      delEntered()
      await new Promise((resolve) => { releaseDel = resolve })
    }
    return { status: 'not_found', consumed: false }
  }
  try {
    const ingestPromise = h.rt.events.acceptEvent({
      source: { kind: 'api', id: 'r21-del', name: 'R21Del' },
      eventType: 'ping',
      summary: 'r21-inflight-marker',
      dedupeKey: 'r21-del-1',
    })
    await delReady
    assert.ok(gatedDelKey, 'delivery must be suspended in flight before target acceptance')
    assert.ok(
      h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === gatedDelKey),
      'in-flight delivery must have pending entry before deleteWatch',
    )
    await h.call('events-watch-delete', { id: wDel.id })
    assert.ok(
      h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === gatedDelKey),
      'deleteWatch must preserve active inFlightDeliveries entry inside clearPendingForWatch',
    )
    releaseDel()
    await ingestPromise
  } finally {
    h.rt.queryDeliveryStatus = origQueryDel
  }

  // --- P2-3: drainDeferred checks promotePendingToImmediate and re-upserts evicted pending row instead of dropping ---
  const wDef = (await h.call('events-watch-save', {
    watch: {
      name: 'R21 drainDeferred unpromoted guard',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        match: { sourceId: 'r21-def' },
        fastPath: { coalesceMs: 0, quietHours: { start: '23:00', end: '07:00', tz: 'UTC', action: 'defer' } },
      },
    },
  })).value.watch
  // Quiet-hours active at 23:30 UTC -> defers into deferredQueue + pendingDeliveries
  const quietNow = Date.UTC(2026, 11, 27, 23, 30, 0)
  const defRes = await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r21-def', name: 'R21Def' },
    eventType: 'ping',
    entityKey: 'r21-def-ent',
    summary: 'deferred item for unpromoted check',
    dedupeKey: 'r21-def-1',
  }, { nowMs: quietNow })
  const defPending = h.rt.events.router.listPendingDeliveries().find(p => p.watchId === wDef.id && p.kind === 'deferred')
  assert.ok(defPending, `expected deferred pending entry, got ${JSON.stringify(defRes)}`)
  // Remove the pending row while keeping the item in in-memory deferredQueue (simulating PENDING_DELIVERIES_MAX eviction)
  const tok = h.rt.events.leaseFence.sync()
  h.rt.events.router.removePendingKeys([defPending.deliveryKey], tok)
  assert.equal(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === defPending.deliveryKey), false)
  // Quiet hours end at 07:30 UTC -> even if deliverNow returns deferred_status_unknown,
  // promotePendingToImmediate atomically re-upserts the evicted pending row as 'immediate'
  // so it is NEVER silently dropped.
  const afterQuietNow = Date.UTC(2026, 11, 28, 7, 30, 0)
  const origQueryDef = h.rt.queryDeliveryStatus
  let failOnce = true
  h.rt.queryDeliveryStatus = async (sid, q) => {
    if (failOnce && q?.idempotencyKey === defPending.deliveryKey) {
      failOnce = false
      throw new Error('simulated transient queryDeliveryStatus failure')
    }
    return origQueryDef ? origQueryDef(sid, q) : { status: 'not_found', consumed: false }
  }
  try {
    await h.rt.events.router.drainDeferred(afterQuietNow, tok)
  } finally {
    h.rt.queryDeliveryStatus = origQueryDef
  }
  assert.equal(failOnce, false, 'drainDeferred must attempt delivery after re-upserting evicted pending row')
  assert.ok(
    h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === defPending.deliveryKey && p.kind === 'immediate'),
    'evicted deferred item must be re-upserted as immediate in pendingDeliveries so deferred_status_unknown never drops it',
  )
  // Recovery now delivers the preserved immediate entry cleanly
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: afterQuietNow + 500 })
  assert.ok(
    h.rt.events.ledger.readEvent(defPending.eventId).decisions.some(d => d.deliveryKey === defPending.deliveryKey && d.outcome === 'delivered'),
    're-upserted deferred item must eventually deliver cleanly on recovery',
  )
})

// =============================================================================
// PR #4697 R22-1 (P2): rollbackEventsPreStep restores activeSessionCausal and
// activeBotCausal without clobbering a newer turn's causal chain.
// =============================================================================
test('PR4697-R22-1: rollbackEventsPreStep restores activeSessionCausal/activeBotCausal on abort without clobbering newer turns', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true, recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const wCtx = (await h.call('events-watch-save', {
    watch: {
      name: 'R22 context causal watch',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r22-ctx' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  await h.rt.events.acceptEvent({
    source: { kind: 'api', id: 'r22-ctx', name: 'R22Ctx' },
    eventType: 'ping',
    summary: 'context event with causal chain',
    dedupeKey: 'r22-ctx-1',
  })
  assert.equal(h.rt.events.router.listPendingContext().filter(i => i.watchId === wCtx.id).length, 1)

  // Step 1: eventsPreStep hands off context item and populates activeSessionCausal + activeBotCausal
  const dec1 = await h.rt.eventsPreStep(
    { agent: { id: 'b1', session: { id: 'b1' } }, signal: { aborted: false } },
    async () => ({ kind: 'proceed', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }] }),
  )
  const injected1 = dec1.messages.find(m => m?.source?.contextClaimId)
  assert.ok(injected1, 'eventsPreStep must inject handed-off context message')
  assert.ok(
    h.rt.events.getActiveCausalChain({ sessionId: 'b1', botId: 'b1' }),
    'eventsPreStep must populate active causal chain for handed-off context watch',
  )

  // Step 2: Abort after eventsPreStep -> rollbackEventsPreStep releases claim AND clears causal chain!
  h.rt.rollbackEventsPreStep('b1', dec1)
  assert.equal(
    h.rt.events.getActiveCausalChain({ sessionId: 'b1', botId: 'b1' }),
    null,
    'rollbackEventsPreStep must clear activeSessionCausal and activeBotCausal recorded by aborted pre-step',
  )
  assert.equal(
    h.rt.events.router.listPendingContext().filter(i => i.watchId === wCtx.id && !i.claimId).length,
    1,
    'rollbackEventsPreStep must release handed-off context claim back to unclaimed',
  )

  // Step 3: Newer pre-step overwrites causal chain -> late rollback of older decision must NOT clobber newer chain!
  const decA = await h.rt.eventsPreStep(
    { agent: { id: 'b1', session: { id: 'b1' } }, signal: { aborted: false } },
    async () => ({ kind: 'proceed', messages: [{ role: 'user', content: [{ type: 'text', text: 'turn A' }], source: { kind: 'user', causalChain: { hopCount: 1, rootEventId: 'ev_A', watchIds: ['wA'] } } }] }),
  )
  const decB = await h.rt.eventsPreStep(
    { agent: { id: 'b1', session: { id: 'b1' } }, signal: { aborted: false } },
    async () => ({ kind: 'proceed', messages: [{ role: 'user', content: [{ type: 'text', text: 'turn B' }], source: { kind: 'user', causalChain: { hopCount: 1, rootEventId: 'ev_B', watchIds: ['wB'] } } }] }),
  )
  assert.equal(h.rt.events.getActiveCausalChain({ sessionId: 'b1', botId: 'b1' })?.rootEventId, 'ev_B')
  h.rt.rollbackEventsPreStep('b1', decA)
  assert.equal(
    h.rt.events.getActiveCausalChain({ sessionId: 'b1', botId: 'b1' })?.rootEventId,
    'ev_B',
    'stale rollbackEventsPreStep must never clobber a newer turn causal chain',
  )
  // Rolling back decB restores decA's causal chain cleanly
  h.rt.rollbackEventsPreStep('b1', decB)
  assert.ok(
    h.rt.events.getActiveCausalChain({ sessionId: 'b1', botId: 'b1' })?.watchIds?.includes('wA'),
    'rolling back latest pre-step restores prior active causal chain',
  )
})

// =============================================================================
// PR #4697 R23-1 (P1 + P2):
//   - P1: Deleted circuit-broken Watch recovery preserves authentic watchKind &
//         createdBy from DLQ / pending metadata (never spoofs 'user'/'push'),
//         so Bot creator mail offFor isolation still denies unauthorized folded
//         events AND non-push internal watches preserve valid folded room events.
//   - P2: findDecisionByDeliveryKey aligns with hasTerminalDecision for folded
//         and legacy (eventId, watchId, targetKey) matches.
// =============================================================================
test('PR4697-R23-1: deleted circuit-broken Watch recovery honors authentic watchKind/createdBy and findDecisionByDeliveryKey matches hasTerminalDecision', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true, recoveryRetryMs: 60_000 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const dlqPath = join(h.home, 'events', 'dead-letters.json')
  const now = Date.now()

  // --- P1 Case A: Bot-created mail Watch deleted after leader hit rate_limit DLQ, and
  // creator bot 'b2' is in connectors.mail.offFor -> folded mail event MUST be denied
  // (denied_source_scope) and NEVER laundered into dead-letters.json with createdBy:'user'!
  h.rt.state.connectors = { ...(h.rt.state.connectors ?? {}), mail: { offFor: ['b2'] } }
  const mailEv1 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'mail', id: 'mail-1', name: 'Mail' },
    eventType: 'mail.message',
    summary: 'folded mail event while b2 offFor',
    dedupeKey: 'r23-mail-1',
  }, { nowMs: now })
  const mailEv2 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'mail', id: 'mail-1', name: 'Mail' },
    eventType: 'mail.message',
    summary: 'leader mail event',
    dedupeKey: 'r23-mail-2',
  }, { nowMs: now + 1 })
  const delMailWatchId = 'wch_r23_deleted_mail'
  const dkMail1 = h.rt.events.router.deliveryKeyOf(mailEv1.id, delMailWatchId, 'bot:b1')
  const dkMail2 = h.rt.events.router.deliveryKeyOf(mailEv2.id, delMailWatchId, 'bot:b1')

  // --- P1 Case B: Internal non-push 'room' Watch (no config.match) deleted after leader
  // hit rate_limit DLQ -> folded room event MUST be preserved to DLQ with watchKind:'room'
  // and createdBy:'b1' (NOT falsely denied by wildcard-push restriction!).
  const roomEv1 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'room', id: 'r1', name: 'Core Team' },
    trust: 'internal',
    sourceScope: { kind: 'room', roomId: 'r1' },
    eventType: 'room.message',
    summary: 'folded room event on deleted non-push watch',
    dedupeKey: 'r23-room-1',
  }, { nowMs: now + 2 })
  const roomEv2 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'room', id: 'r1', name: 'Core Team' },
    trust: 'internal',
    sourceScope: { kind: 'room', roomId: 'r1' },
    eventType: 'room.message',
    summary: 'leader room event on deleted non-push watch',
    dedupeKey: 'r23-room-2',
  }, { nowMs: now + 3 })
  const delRoomWatchId = 'wch_r23_deleted_room'
  const dkRoom1 = h.rt.events.router.deliveryKeyOf(roomEv1.id, delRoomWatchId, 'bot:b1')
  const dkRoom2 = h.rt.events.router.deliveryKeyOf(roomEv2.id, delRoomWatchId, 'bot:b1')
  // Also record terminal paused_rate_limit on dkRoom2 to exercise the terminal-leader branch (router.js:7822)
  await h.rt.events.ledger.recordDecision({
    eventId: roomEv2.id,
    deliveryKey: dkRoom2,
    watchId: delRoomWatchId,
    subId: delRoomWatchId,
    outcome: 'paused_rate_limit',
    reason: 'rate limit exceeded',
    target: { kind: 'bot', botId: 'b1' },
  }, { nowMs: now + 4 })

  // --- P2: Leader terminal decision matched ONLY via legacy (eventId, watchId, targetKey)
  // fallback (different deliveryKey string!) -> findDecisionByDeliveryKey MUST match
  // hasTerminalDecision and preserve folded item into DLQ instead of defaulting to 'delivered'!
  const p2Watch = (await h.call('events-watch-save', {
    watch: {
      name: 'R23 P2 fallback watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r23-p2' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const p2Ev1 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r23-p2', name: 'R23P2' },
    eventType: 'ping',
    summary: 'folded event under legacy fallback paused leader',
    dedupeKey: 'r23-p2-1',
  }, { nowMs: now + 5 })
  const p2Ev2 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r23-p2', name: 'R23P2' },
    eventType: 'ping',
    summary: 'leader event with legacy decision key',
    dedupeKey: 'r23-p2-2',
  }, { nowMs: now + 6 })
  const dkP2_1 = h.rt.events.router.deliveryKeyOf(p2Ev1.id, p2Watch.id, 'bot:b1')
  const dkP2_2 = h.rt.events.router.deliveryKeyOf(p2Ev2.id, p2Watch.id, 'bot:b1')
  // Record paused_rate_limit with a DIFFERENT deliveryKey string (legacy format) matching via (eventId, watchId, targetKey)
  await h.rt.events.ledger.recordDecision({
    eventId: p2Ev2.id,
    deliveryKey: `legacy_alt:${p2Ev2.id}:${p2Watch.id}`,
    watchId: p2Watch.id,
    subId: p2Watch.id,
    outcome: 'paused_rate_limit',
    reason: 'legacy pause',
    target: { kind: 'bot', botId: 'b1' },
  }, { nowMs: now + 7 })

  writeFileSync(dlqPath, JSON.stringify([
    {
      id: 'dlq_r23_mail_leader',
      deliveryKey: dkMail2,
      eventId: mailEv2.id,
      watchId: delMailWatchId,
      watchKind: 'mail',
      createdBy: 'b2',
      watchName: 'Deleted bot mail watch',
      target: { kind: 'bot', botId: 'b1' },
      mode: 'wake',
      pauseReason: 'rate_limit',
      reason: 'rate limit exceeded',
      time: now + 4,
    },
    {
      id: 'dlq_r23_room_leader',
      deliveryKey: dkRoom2,
      eventId: roomEv2.id,
      watchId: delRoomWatchId,
      watchKind: 'room',
      createdBy: 'b1',
      watchName: 'Deleted room watch',
      target: { kind: 'bot', botId: 'b1' },
      mode: 'wake',
      pauseReason: 'rate_limit',
      reason: 'rate limit exceeded',
      time: now + 4,
    },
  ], null, 2))
  writeFileSync(pendingPath, JSON.stringify([
    {
      deliveryKey: dkMail2,
      kind: 'immediate',
      eventId: mailEv2.id,
      event: mailEv2,
      watchId: delMailWatchId,
      watchVersion: 1,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      privateBotId: null,
      coalescedCount: 2,
      folded: [{ eventId: mailEv1.id, deliveryKey: dkMail1, eventPrivateBotId: null }],
      dueAt: now,
      createdAt: now,
      updatedAt: now,
    },
    {
      deliveryKey: dkRoom2,
      kind: 'immediate',
      eventId: roomEv2.id,
      event: roomEv2,
      watchId: delRoomWatchId,
      watchVersion: 1,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      privateBotId: null,
      coalescedCount: 2,
      folded: [{ eventId: roomEv1.id, deliveryKey: dkRoom1, eventPrivateBotId: null }],
      dueAt: now,
      createdAt: now,
      updatedAt: now,
    },
    {
      deliveryKey: dkP2_2,
      kind: 'immediate',
      eventId: p2Ev2.id,
      event: p2Ev2,
      watchId: p2Watch.id,
      watchVersion: 1,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      privateBotId: null,
      coalescedCount: 2,
      folded: [{ eventId: p2Ev1.id, deliveryKey: dkP2_1, eventPrivateBotId: null }],
      dueAt: now,
      createdAt: now,
      updatedAt: now,
    },
  ], null, 2))

  h.rt.events.router.reloadForLease(h.rt.events.leaseFence.sync())
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: now + 500 })

  const dlqs = h.rt.events.router.listDeadLetters({ limit: 50 })
  // P1 Case A: mailEv1 MUST NOT be in DLQ (denied_source_scope because createdBy:'b2' is in mail.offFor)
  assert.equal(dlqs.some(d => d.deliveryKey === dkMail1), false, 'deleted bot-created mail watch must NOT bypass mail.offFor via spoofed createdBy:user')
  assert.ok(
    h.rt.events.ledger.readEvent(mailEv1.id).decisions.some(d => d.deliveryKey === dkMail1 && d.outcome === 'denied_source_scope'),
    'folded mail event under offFor bot creator must record denied_source_scope',
  )
  // P1 Case B: roomEv1 MUST be preserved in DLQ with authentic watchKind:'room' and createdBy:'b1'
  const roomFoldedDlq = dlqs.find(d => d.deliveryKey === dkRoom1)
  assert.ok(roomFoldedDlq, 'folded room event on deleted non-push room watch must be preserved in DLQ (not denied as wildcard push)')
  assert.equal(roomFoldedDlq.watchKind, 'room')
  assert.equal(roomFoldedDlq.createdBy, 'b1')
  // P2: p2Ev1 MUST be preserved in DLQ as paused_rate_limit (NOT misclassified as coalesced_into delivered!)
  assert.ok(dlqs.some(d => d.deliveryKey === dkP2_1), 'legacy-fallback paused leader must preserve folded event into DLQ')
  assert.equal(
    h.rt.events.ledger.readEvent(p2Ev1.id).decisions.some(d => d.deliveryKey === dkP2_1 && d.outcome === 'coalesced_into'),
    false,
    'folded event under legacy-fallback paused leader must NOT be marked coalesced_into delivered',
  )
})

// =============================================================================
// PR #4697 R24-1 (P1 + P2-1 + P2-2):
//   - P1: pauseWatch & preservePendingBeforeCircuitBreakTransition honor the
//         settled-leader guard for entries reloaded into coalesceMap/deferredQueue
//         (never DLQ already-settled non-circuit-break events like blocked_causal_loop).
//   - P2-1: GitHub overflow closed-batch defers merged self-authored PRs lacking
//           merged_by to single-PR /pulls/{num} so collaborator merges are not dropped.
//   - P2-2: dispatchPlanEntryInner reconciles an already-persisted trailing circuit-break
//           DLQ entry BEFORE re-evaluating liveWatch.only.
// =============================================================================
test('PR4697-R24-1: circuit-break honors settled leaders reloaded in coalesceMap, GitHub overflow resolves merged_by, and trailing DLQ precedes only filter', async (t) => {
  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true, recoveryRetryMs: 60_000, maxGithubOverflowChecksPerPoll: 2 } })
  await h.rt.load()
  await h.rt.events.waitForRecovery()

  const pendingPath = join(h.home, 'events', 'pending-deliveries.json')
  const dlqPath = join(h.home, 'events', 'dead-letters.json')
  const now = Date.now()

  // --- P1: Coalescing entry reloaded into coalesceMap whose leader already settled as
  // `blocked_causal_loop` (no target receipt) MUST NOT be written to DLQ on pauseWatch!
  const wCoalesce = (await h.call('events-watch-save', {
    watch: {
      name: 'R24 coalesce settled leader watch',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r24-c' }, fastPath: { coalesceMs: 60_000 } },
    },
  })).value.watch
  const cEv1 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r24-c', name: 'R24C' },
    eventType: 'ping',
    summary: 'folded under causal-blocked leader',
    dedupeKey: 'r24-c-1',
  }, { nowMs: now })
  const cEv2 = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r24-c', name: 'R24C' },
    eventType: 'ping',
    summary: 'causal-blocked leader',
    dedupeKey: 'r24-c-2',
  }, { nowMs: now + 1 })
  const dkC1 = h.rt.events.router.deliveryKeyOf(cEv1.id, wCoalesce.id, 'bot:b1')
  const dkC2 = h.rt.events.router.deliveryKeyOf(cEv2.id, wCoalesce.id, 'bot:b1')
  await h.rt.events.ledger.recordDecision({
    eventId: cEv2.id,
    deliveryKey: dkC2,
    watchId: wCoalesce.id,
    subId: wCoalesce.id,
    outcome: 'blocked_causal_loop',
    reason: 'causal loop blocked',
    target: { kind: 'bot', botId: 'b1' },
  }, { nowMs: now + 2 })

  // --- P2-2: Trailing circuit-break event already in dead-letters.json before user added
  // `only` filter and resumed watch -> recovery reconciles paused_rate_limit instead of
  // recording filtered_only + watch.aside alongside the DLQ entry!
  const wTrail = (await h.call('events-watch-save', {
    watch: {
      name: 'R24 trailing DLQ before only watch',
      kind: 'push',
      mode: 'wake',
      only: 'urgent-keyword-only',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'r24-t' }, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const tEv = await h.rt.events.ledger.recordEvent({
    source: { kind: 'api', id: 'r24-t', name: 'R24T' },
    eventType: 'ping',
    summary: 'routine trailing event already in DLQ',
    dedupeKey: 'r24-t-1',
  }, { nowMs: now + 3 })
  const dkT = h.rt.events.router.deliveryKeyOf(tEv.id, wTrail.id, 'bot:b1')

  writeFileSync(dlqPath, JSON.stringify([
    {
      id: 'dlq_r24_trailing',
      deliveryKey: dkT,
      eventId: tEv.id,
      watchId: wTrail.id,
      watchKind: 'push',
      createdBy: 'user',
      watchName: wTrail.name,
      target: { kind: 'bot', botId: 'b1' },
      mode: 'wake',
      pauseReason: 'rate_limit',
      reason: 'rate limit exceeded',
      time: now + 3,
    },
  ], null, 2))
  writeFileSync(pendingPath, JSON.stringify([
    {
      deliveryKey: dkC2,
      kind: 'coalescing',
      coalesceKey: `${wCoalesce.id}\u0000r24-c-ent`,
      eventId: cEv2.id,
      event: cEv2,
      watchId: wCoalesce.id,
      watchVersion: 1,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      privateBotId: null,
      coalescedCount: 2,
      folded: [{ eventId: cEv1.id, deliveryKey: dkC1, eventPrivateBotId: null }],
      dueAt: now + 60_000,
      createdAt: now,
      updatedAt: now,
    },
    {
      deliveryKey: dkT,
      kind: 'planned',
      eventId: tEv.id,
      event: tEv,
      watchId: wTrail.id,
      watchVersion: 1,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      targetKey: 'bot:b1',
      privateBotId: null,
      coalescedCount: 1,
      isPrimaryWatch: true,
      pausedTrailing: true,
      dueAt: now,
      createdAt: now,
      updatedAt: now,
    },
  ], null, 2))

  // Reload pending -> puts dkC2 into coalesceMap!
  const tok = h.rt.events.leaseFence.sync()
  h.rt.events.router.reloadForLease(tok)
  // Trigger circuit-break pause on wCoalesce BEFORE recovery runs
  h.rt.events.router.pauseWatch(wCoalesce.id, 'rate_limit', { lastError: 'rate limit hit', nowMs: now + 10, token: tok })

  // Neither cEv2 nor cEv1 may appear in dead-letters.json; pending entry remains for recovery!
  const dlqsAfterPause = h.rt.events.router.listDeadLetters({ limit: 50 })
  assert.equal(dlqsAfterPause.some(d => d.deliveryKey === dkC2 || d.deliveryKey === dkC1), false, 'reloaded coalesceMap settled leader and its folded item MUST NOT be dead-lettered on pauseWatch')
  assert.ok(h.rt.events.router.listPendingDeliveries().some(p => p.deliveryKey === dkC2), 'settled leader pending row must remain for recovery')

  // Now run recovery: seals cEv1 under blocked_causal_loop AND reconciles dkT as paused_rate_limit (NOT filtered_only!)
  await h.rt.events.router.recoverPendingDeliveries({ nowMs: now + 500 })
  assert.ok(
    h.rt.events.ledger.readEvent(cEv1.id).decisions.some(d => d.deliveryKey === dkC1 && d.outcome === 'blocked_causal_loop'),
    'recovery must seal folded cEv1 as blocked_causal_loop matching its settled leader dkC2',
  )
  assert.equal(
    h.rt.events.ledger.readEvent(cEv2.id).decisions.some(d => d.outcome === 'paused_rate_limit'),
    false,
    'causal-blocked leader must never gain conflicting paused_rate_limit decision',
  )
  assert.ok(
    h.rt.events.ledger.readEvent(tEv.id).decisions.some(d => d.deliveryKey === dkT && d.outcome === 'paused_rate_limit'),
    'trailing event already in DLQ must reconcile to paused_rate_limit even after watch.only was added',
  )
  assert.equal(
    h.rt.events.ledger.readEvent(tEv.id).decisions.some(d => d.deliveryKey === dkT && d.outcome === 'filtered_only'),
    false,
    'trailing event already in DLQ must NOT be recorded as filtered_only',
  )
  assert.equal(
    Boolean(h.rt.events.router.getWatch(wTrail.id)?.aside?.items?.some(it => it.title?.includes('routine trailing event already in DLQ'))),
    false,
    'trailing event already in DLQ must NOT be added to watch.aside',
  )

  // --- P2-1: GitHub overflow closed-batch defers merged self-authored PR lacking merged_by
  // to single-PR /pulls/{num} so collaborator merge is emitted under default ignoreSelf: true.
  let pollPhase = 1
  const singlePrFetches = []
  const ghServer = await startHttpServer(t, (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    res.writeHead(200, { 'content-type': 'application/json' })
    if (u.pathname === '/user') {
      res.end(JSON.stringify({ login: 'owner-bot' }))
      return
    }
    if (u.pathname === '/repos/acme/app/pulls') {
      const state = u.searchParams.get('state')
      if (state === 'open') {
        if (pollPhase === 1) {
          // Baseline: PRs 1..4 all open (PR 1 authored by owner-bot)
          res.end(JSON.stringify([
            { number: 4, title: 'PR 4', state: 'open', draft: false, html_url: 'https://github.com/acme/app/pull/4', user: { login: 'colleague' }, head: { sha: 's4' } },
            { number: 3, title: 'PR 3', state: 'open', draft: false, html_url: 'https://github.com/acme/app/pull/3', user: { login: 'colleague' }, head: { sha: 's3' } },
            { number: 2, title: 'PR 2', state: 'open', draft: false, html_url: 'https://github.com/acme/app/pull/2', user: { login: 'colleague' }, head: { sha: 's2' } },
            { number: 1, title: 'Self PR merged by colleague', state: 'open', draft: false, html_url: 'https://github.com/acme/app/pull/1', user: { login: 'owner-bot' }, head: { sha: 's1' } },
          ]))
        } else {
          // Poll 2: PRs 5..7 push PRs 1, 2, 3 off page 1 (overflowOpen.length = 3 > overflowCap = 2!)
          res.end(JSON.stringify([
            { number: 7, title: 'PR 7', state: 'open', draft: false, html_url: 'https://github.com/acme/app/pull/7', user: { login: 'colleague' }, head: { sha: 's7' } },
            { number: 6, title: 'PR 6', state: 'open', draft: false, html_url: 'https://github.com/acme/app/pull/6', user: { login: 'colleague' }, head: { sha: 's6' } },
            { number: 5, title: 'PR 5', state: 'open', draft: false, html_url: 'https://github.com/acme/app/pull/5', user: { login: 'colleague' }, head: { sha: 's5' } },
            { number: 4, title: 'PR 4', state: 'open', draft: false, html_url: 'https://github.com/acme/app/pull/4', user: { login: 'colleague' }, head: { sha: 's4' } },
          ]))
        }
        return
      }
      if (state === 'closed') {
        // Real GitHub list-pulls response omits `merged_by`:
        // - PR 1: self-authored ('owner-bot'), merged by 'colleague' -> MUST emit (not suppressed)
        // - PR 2: collaborator-authored ('colleague'), merged by 'owner-bot' -> MUST be suppressed by ignoreActors!
        res.end(JSON.stringify([
          { number: 1, title: 'Self PR merged by colleague', state: 'closed', merged_at: '2026-12-27T10:00:00Z', draft: false, html_url: 'https://github.com/acme/app/pull/1', user: { login: 'owner-bot' }, head: { sha: 's1' } },
          { number: 2, title: 'Colleague PR merged by self', state: 'closed', merged_at: '2026-12-27T10:01:00Z', draft: false, html_url: 'https://github.com/acme/app/pull/2', user: { login: 'colleague' }, head: { sha: 's2' } },
        ]))
        return
      }
    }
    const prMatch = /^\/repos\/acme\/app\/pulls\/(\d+)$/.exec(u.pathname)
    if (prMatch) {
      singlePrFetches.push(Number(prMatch[1]))
      if (prMatch[1] === '1') {
        res.end(JSON.stringify({
          number: 1,
          title: 'Self PR merged by colleague',
          state: 'closed',
          merged: true,
          merged_at: '2026-12-27T10:00:00Z',
          merged_by: { login: 'colleague' },
          draft: false,
          html_url: 'https://github.com/acme/app/pull/1',
          user: { login: 'owner-bot' },
          head: { sha: 's1' },
        }))
        return
      }
      if (prMatch[1] === '2') {
        res.end(JSON.stringify({
          number: 2,
          title: 'Colleague PR merged by self',
          state: 'closed',
          merged: true,
          merged_at: '2026-12-27T10:01:00Z',
          merged_by: { login: 'owner-bot' },
          draft: false,
          html_url: 'https://github.com/acme/app/pull/2',
          user: { login: 'colleague' },
          head: { sha: 's2' },
        }))
        return
      }
      res.end(JSON.stringify({
        number: Number(prMatch[1]),
        title: `PR ${prMatch[1]}`,
        state: 'open',
        draft: false,
        html_url: `https://github.com/acme/app/pull/${prMatch[1]}`,
        user: { login: 'colleague' },
        head: { sha: `s${prMatch[1]}` },
      }))
      return
    }
    res.end(JSON.stringify([]))
  })

  const wGh = (await h.call('events-watch-save', {
    watch: {
      name: 'R24 GitHub overflow merged_by',
      kind: 'github',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: {
        repo: 'acme/app',
        apiBase: ghServer.baseUrl,
        tokenSecret: '',
        watch: ['pr_state'],
        maxPrs: 4,
        ignoreActors: ['owner-bot'],
        fastPath: { coalesceMs: 0 },
      },
    },
  })).value.watch
  // Poll 1: baseline PRs 1..4
  await h.rt.events.pollWatch(wGh.id, { nowMs: now + 1000 })
  // Poll 2: PR 1 (self-authored, merged by colleague) AND PR 2 (colleague-authored, merged by self) overflow
  pollPhase = 2
  const poll2 = await h.rt.events.pollWatch(wGh.id, { nowMs: now + 2000 })
  assert.ok(singlePrFetches.includes(1), 'self-authored merged PR lacking merged_by in closed batch must be deferred to single-PR /pulls/1 fetch')
  assert.ok(singlePrFetches.includes(2), 'collaborator-authored merged PR lacking merged_by in closed batch must also be deferred to single-PR /pulls/2 fetch')
  assert.ok(poll2.emitted >= 1, `collaborator merge of self-authored overflow PR must NOT be dropped by ignoreSelf (got ${JSON.stringify(poll2)})`)
  const mergedEvents = h.rt.events.ledger.listEvents({ watchId: wGh.id, limit: 20 }).filter(e => e.eventType === 'github.pr.state_changed' && String(e.dedupeKey ?? '').includes(':merged:'))
  assert.equal(mergedEvents.length, 1, 'must emit ONLY PR 1 merge (by colleague) and suppress PR 2 merge (by ignored owner-bot)')
  assert.equal(mergedEvents[0].source?.actor, 'colleague')
  assert.ok(String(mergedEvents[0].threadKey ?? '').endsWith('#1'), 'emitted merge must be PR #1, not self-merged PR #2')
})
