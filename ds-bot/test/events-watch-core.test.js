import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

function makeBaseTeam(workRoot) {
  const b1Dir = join(workRoot, 'ws-b1')
  const b2Dir = join(workRoot, 'ws-b2')
  const privDir = join(workRoot, 'ws-priv1')
  mkdirSync(b1Dir, { recursive: true })
  mkdirSync(b2Dir, { recursive: true })
  mkdirSync(privDir, { recursive: true })
  return {
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1', workDir: b1Dir, instructions: '', createdAt: 1 },
      b2: { id: 'b2', name: 'Builder', role: 'Dev', sessionId: 'b2', workDir: b2Dir, instructions: '', createdAt: 2 },
      b3: { id: 'b3', name: 'Outsider', role: 'QA', sessionId: 'b3', instructions: '', createdAt: 3 },
      priv1: { id: 'priv1', name: 'VaultBot', role: 'Private', private: true, sessionId: 'priv1', workDir: privDir, instructions: '', createdAt: 4 },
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
    _dirs: { b1Dir, b2Dir, privDir },
  }
}

const testDisposers = new WeakMap()

// Hosts are grouped by the home directory they share: manual mid-test disposal of one
// independent host must never tear down unrelated hosts living in OTHER temp homes, while
// sibling hosts re-opening the SAME home (read-only shadow, restart simulation) must always
// be flushed together before that home's rmSync.
function registerHostDisposer(t, home, fn) {
  let byHome = testDisposers.get(t)
  if (!byHome) {
    byHome = new Map()
    testDisposers.set(t, byHome)
  }
  let set = byHome.get(home)
  if (!set) {
    set = new Set()
    byHome.set(home, set)
  }
  set.add(fn)
  return async () => {
    set.delete(fn)
    if (set.size === 0) byHome.delete(home)
    await fn()
  }
}

async function disposeTrackedHosts(t, home = null) {
  const byHome = testDisposers.get(t)
  if (!byHome) return
  const homes = home === null || home === undefined ? Array.from(byHome.keys()) : [home]
  // Run every disposer to completion even when one throws: a failed dispose must never
  // strand the remaining hosts (open handles keep later temp-dir cleanup red on Windows).
  let firstError = null
  for (const key of homes) {
    const set = byHome.get(key)
    if (!set) continue
    for (const fn of Array.from(set)) {
      set.delete(fn)
      try {
        await fn()
      } catch (error) {
        firstError ??= error
      }
    }
    if (set.size === 0) byHome.delete(key)
  }
  if (firstError !== null) throw firstError
}

async function cleanupHomeDirs(t, home, wRoot = null) {
  let firstError = null
  try {
    await disposeTrackedHosts(t, home)
  } catch (error) {
    firstError = error
  } finally {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    } catch (error) {
      firstError ??= error
    }
    if (wRoot) {
      try {
        rmSync(wRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      } catch (error) {
        firstError ??= error
      }
    }
  }
  if (firstError !== null) throw firstError
}

function createHost(t, { home, workRoot, seed, eventsConfig = {}, readOnly = false } = {}) {
  const ownsHome = !home
  const dir = home ?? mkdtempSync(join(tmpdir(), 'dsb-watch-core-'))
  const wRoot = workRoot ?? mkdtempSync(join(tmpdir(), 'dsb-watch-ws-'))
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
        followup(msg, opts) { followups.push({ sessionId: id, msg, opts }) },
        steer(msg, opts) { followups.push({ sessionId: id, msg, opts, steer: true }) },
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
      resolveAgent: async sid => ({ agent: agentOf(sid) }),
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
  }

  let disposed = false
  const disposeHost = registerHostDisposer(t, dir, async () => {
    if (disposed) return
    disposed = true
    let firstError = null
    try {
      await rt.ledger?.flush?.()
    } catch (error) {
      firstError = error
    } finally {
      try {
        await ctx.dispose()
      } catch (error) {
        firstError ??= error
      }
    }
    if (firstError !== null) throw firstError
  })
  const dispose = async () => {
    let firstError = null
    try {
      await disposeHost()
    } catch (error) {
      firstError = error
    } finally {
      if (ownsHome) {
        try {
          // Dispose any secondary hosts sharing this home (e.g., read-only shadow host) before rmSync on Windows.
          await cleanupHomeDirs(t, dir, workRoot ? null : wRoot)
        } catch (error) {
          firstError ??= error
        }
      }
    }
    if (firstError !== null) throw firstError
  }
  t.after(dispose)

  const call = async (endpoint, payload = {}) => {
    const res = await botRoute.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }

  const runTool = async (name, args, botId = 'b1') => {
    const tool = rt.teamTools.find(item => item?.name === name)
    assert.ok(tool, `tool ${name} must be registered`)
    return await tool.execute(args, { agent: { id: botId } })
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

  const emitSessionEvent = (sessionId, type, data = {}) => {
    const ev = { type, data, time: Date.now() }
    for (const fn of ctx.listeners.get('session/event') ?? []) {
      fn({ id: sessionId }, ev)
    }
  }

  const emitAgentStatus = (sessionId, status) => {
    for (const fn of ctx.listeners.get('agent/status') ?? []) {
      fn({ agent: { id: sessionId }, status })
    }
  }

  return { ctx, rt, home: dir, workRoot: wRoot, dirs: team._dirs, followups, call, runTool, runPreStep, emitSessionEvent, emitAgentStatus, dispose }
}

async function startHttpServer(t, handler) {
  const server = createServer(handler)
  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', resolve)
    server.on('error', reject)
  })
  t.after(() => new Promise(done => server.close(() => done())))
  return { baseUrl: `http://127.0.0.1:${server.address().port}` }
}

test('frozen Watch channel contract CRUD, summary, events-read, and legacy subscriptions.json migration', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-watch-migrate-'))
  const wRoot = mkdtempSync(join(tmpdir(), 'dsb-watch-migrate-ws-'))
  t.after(() => cleanupHomeDirs(t, home, wRoot))
  const team = makeBaseTeam(wRoot)
  const clean = { ...team }
  delete clean._dirs
  writeFileSync(join(home, 'state.json'), JSON.stringify(clean))
  mkdirSync(join(home, 'events'), { recursive: true })
  writeFileSync(join(home, 'events', 'subscriptions.json'), JSON.stringify({
    version: 1,
    subscriptions: [{
      id: 'sub_legacy1',
      name: 'Legacy CI hook',
      enabled: true,
      target: { kind: 'bot', botId: 'b1' },
      mode: 'drive',
      match: { sourceId: 'legacy-ci' },
      fastPath: { maxPerHour: 10, coalesceMs: 0 },
    }],
  }))

  const h = createHost(t, { home, workRoot: wRoot, seed: team })
  t.after(() => h.dispose())
  await h.rt.load()

  // Legacy subscription migrated cleanly into watches.json with canonical Watch fields.
  const initialList = (await h.call('events-watches-list', {})).value
  assert.equal(initialList.watches.length, 1)
  assert.equal(initialList.watches[0].id, 'sub_legacy1')
  assert.equal(initialList.watches[0].kind, 'push')
  assert.equal(initialList.watches[0].mode, 'wake')
  assert.equal(initialList.summary.total, 1)
  assert.equal(initialList.summary.active, 1)
  assert.equal(initialList.summary.byTarget['bot:b1'].active, 1)

  // Save canonical Watch using frozen `{ watch }` envelope.
  const saveRes = (await h.call('events-watch-save', {
    watch: {
      name: 'Watch Builder turns',
      kind: 'session',
      persistent: true,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', events: ['turn_done'] },
    },
  })).value
  const w = saveRes.watch
  for (const field of [
    'id', 'name', 'kind', 'enabled', 'persistent', 'mode', 'target', 'config',
    'intervalSec', 'createdBy', 'status', 'pauseReason', 'lastCheckedAt',
    'lastEventAt', 'lastError', 'hitCount', 'createdAt', 'updatedAt',
  ]) {
    assert.ok(Object.hasOwn(w, field), `Watch must expose standard field "${field}"`)
  }
  assert.equal(w.status, 'active')
  assert.equal(w.createdBy, 'user')

  // Filter list by kind and target.
  const filtered = (await h.call('events-watches-list', { kind: 'session', target: { kind: 'bot', botId: 'b1' } })).value
  assert.equal(filtered.watches.length, 1)
  assert.equal(filtered.watches[0].id, w.id)

  // Toggle off -> disabled, resume -> active.
  const off = (await h.call('events-watch-toggle', { id: w.id, enabled: false })).value.watch
  assert.equal(off.enabled, false)
  assert.equal(off.status, 'disabled')
  const resumed = (await h.call('events-watch-resume', { id: w.id })).value.watch
  assert.equal(resumed.enabled, true)
  assert.equal(resumed.status, 'active')

  // Poll returns `{ ok: true, emitted, watch }`.
  const polled = (await h.call('events-watch-poll', { id: w.id })).value
  assert.equal(polled.ok, true)
  assert.equal(typeof polled.emitted, 'number')
  assert.equal(polled.watch.id, w.id)

  // Emit an event and verify frozen `events-list` + `events-read` shapes.
  await h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Build green' })
  const listedEvents = (await h.call('events-list', { watchId: w.id })).value.events
  assert.equal(listedEvents.length, 1)
  const ev = listedEvents[0]
  assert.equal(ev.watchId, w.id)
  assert.equal(ev.trust, 'internal')
  assert.equal(ev.source.kind, 'session')
  const readOne = (await h.call('events-read', { id: ev.id })).value.event
  assert.equal(readOne.id, ev.id)
  assert.match(readOne.body, /Build green/)

  // Delete returns `{ ok: true, id }`.
  const del = (await h.call('events-watch-delete', { id: w.id })).value
  assert.deepEqual(del, { ok: true, id: w.id })
})

test('internal session Watch supports persistent, once auto-complete, idle/blocked/error/part_switch, and self-trigger suppression', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const persistentWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'Persistent Builder monitor',
      kind: 'session',
      persistent: true,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', events: ['turn_done', 'idle', 'blocked', 'error', 'reply', 'part_switch'], fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const onceWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'One-shot Builder completion',
      kind: 'session',
      once: true,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', events: ['turn_done'], fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  assert.equal(onceWatch.persistent, false)

  // First turn_done triggers both watches (`reply` + `turn_done` on persistent, `turn_done` on onceWatch).
  await h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Step 1 done' })
  assert.equal(h.rt.events.router.getWatch(onceWatch.id).status, 'completed')
  assert.equal(h.rt.events.router.getWatch(onceWatch.id).enabled, false)
  assert.equal(h.rt.events.router.getWatch(persistentWatch.id).status, 'active')
  assert.ok(h.followups.some(f => f.sessionId === 'b1' && f.msg.content[0].text.includes('[Internal Event')))

  // Second turn_done fires ONLY persistentWatch (onceWatch stays completed).
  const beforeSecond = h.followups.length
  await h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Step 2 done' })
  assert.ok(h.followups.length > beforeSecond)
  assert.equal(h.rt.events.router.getWatch(onceWatch.id).hitCount, 1)

  // Idle transition via agent/status.
  const beforeIdle = h.followups.length
  h.emitAgentStatus('b2', 'running')
  h.emitAgentStatus('b2', 'idle')
  const idleDeadline = Date.now() + 2000
  while (!h.followups.slice(beforeIdle).some(f => f.msg.source.eventType === 'session.idle') && Date.now() < idleDeadline) {
    await delay(10)
  }
  assert.ok(h.followups.length > beforeIdle)
  assert.ok(h.followups.slice(beforeIdle).some(f => f.msg.source.eventType === 'session.idle'))

  // Blocked and error signals.
  const beforeBlocked = h.followups.length
  await h.rt.eventsOnSessionSignal({ type: 'blocked', botId: 'b2', sessionId: 'b2', reason: 'Waiting approval' })
  await h.rt.eventsOnSessionSignal({ type: 'error', botId: 'b2', sessionId: 'b2', error: 'Context limit' })
  const newTypes = h.followups.slice(beforeBlocked).map(f => f.msg.source.eventType)
  assert.ok(newTypes.includes('session.blocked'))
  assert.ok(newTypes.includes('session.error'))

  // Part switch detected via state.save().
  const beforeSwitch = h.followups.length
  h.rt.state.bots.b2.sessionId = 'b2_part2'
  await h.rt.save()
  const switchDeadline = Date.now() + 2000
  while (!h.followups.slice(beforeSwitch).some(f => f.msg.source.eventType === 'session.part_switch') && Date.now() < switchDeadline) {
    await delay(10)
  }
  assert.ok(h.followups.slice(beforeSwitch).some(f => f.msg.source.eventType === 'session.part_switch'))

  // Self-trigger suppression: signal caused by `persistentWatch` itself MUST NOT re-trigger it.
  const beforeSelf = h.followups.length
  await h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'Loop guard', triggerWatchId: persistentWatch.id })
  assert.equal(h.followups.length, beforeSelf)
})

test('internal work (#W...) Watch tracks blocked/completed/stale via coordDb and enforces privacy', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const w1 = h.rt.coordDb.createWork({
    workId: 'work_1',
    workRef: 'W1',
    botId: 'b2',
    sessionId: 'b2',
    kind: 'task',
    status: 'waiting',
    title: 'Refactor watch router',
    meta: { callerBotId: 'b1' },
  }).work
  h.rt.coordDb.createWork({
    workId: 'work_priv',
    workRef: 'W2',
    botId: 'priv1',
    sessionId: 'priv1',
    kind: 'task',
    status: 'waiting',
    title: 'Private secret work',
    visibility: 'private',
    privacyScoped: true,
    meta: { callerBotId: 'priv1' },
  })

  // Public Bot b1 CANNOT watch private work W2.
  await assert.rejects(
    () => h.runTool('watch', { kind: 'work', config: { workRef: 'W2', events: ['completed'] } }, 'b1'),
    /not found|private|cannot/i,
  )

  // Create work watch on W1 (baseline established on create -> 0 immediate floods).
  const created = await h.runTool('watch', {
    kind: 'work',
    name: 'Track W1',
    config: { workRef: 'W1', events: ['completed', 'blocked', 'failed', 'stale'], staleAfterSec: 60, fastPath: { coalesceMs: 0 } },
  }, 'b1')
  assert.ok(created.watch?.id)
  const w1Watch = created.watch
  assert.equal(h.followups.length, 0)

  // Manual poll at now + 120s detects stale work (>60s without update).
  const stalePoll = await h.rt.events.internal.pollWatch(w1Watch.id, { nowMs: (w1.updatedAt ?? Date.now()) + 120_000 })
  assert.equal(stalePoll.ok, true)
  assert.equal(stalePoll.emitted, 1)
  assert.equal(h.followups.at(-1).msg.source.eventType, 'work.stale')

  // Transition W1 to paused -> blocked.
  h.rt.coordDb.pauseWork('work_1', { reason: 'need_spec', status: 'paused' })
  const blockedPoll = await h.call('events-watch-poll', { id: w1Watch.id })
  assert.equal(blockedPoll.value.emitted, 1)
  assert.equal(h.followups.at(-1).msg.source.eventType, 'work.blocked')

  // Transition W1 to done -> completed.
  h.rt.coordDb.settleWork({ workId: 'work_1', outcome: 'done', force: true, summary: 'Done' })
  const donePoll = await h.call('events-watch-poll', { id: w1Watch.id })
  assert.equal(donePoll.value.emitted, 1)
  assert.equal(h.followups.at(-1).msg.source.eventType, 'work.completed')
})

test('internal room Watch fires message/member_done/goal_change and blocks non-member Bots', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // Non-member Bot b3 is rejected from watching room r1.
  await assert.rejects(
    () => h.runTool('watch', { kind: 'room', config: { roomId: 'r1', events: ['message'] } }, 'b3'),
    /member/i,
  )

  // Member Bot b1 can watch room r1.
  const createdRoomWatch = await h.runTool('watch', {
    kind: 'room',
    name: 'Core Team Watch',
    config: { roomId: 'r1', events: ['message', 'member_done', 'goal_change'], fastPath: { coalesceMs: 0 } },
  }, 'b1')
  assert.ok(createdRoomWatch.watch?.id)

  // Message from b2 in r1 wakes b1 (message from b1 itself is ignored by ignoreSelf).
  await h.rt.eventsOnRoomSignal({ type: 'message', roomId: 'r1', record: { seq: 1, from: 'b1', fromName: 'Chief', text: 'Self msg' } })
  assert.equal(h.followups.length, 0)
  await h.rt.eventsOnRoomSignal({ type: 'message', roomId: 'r1', record: { seq: 2, from: 'b2', fromName: 'Builder', text: 'PR ready' } })
  assert.equal(h.followups.length, 1)
  assert.equal(h.followups[0].msg.source.eventType, 'room.message')

  // member_done triggered when b2 finishes a group turn.
  await h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', roomId: 'r1', sessionId: 'g_b2', reply: 'Finished review' })
  assert.ok(h.followups.some(f => f.msg.source.eventType === 'room.member_done'))

  // goal_change detected when room.goal changes on save.
  h.rt.state.rooms.r1.goal = { title: 'Ship v0.5 Watch Engine', status: 'active', updatedAt: Date.now() }
  await h.rt.save()
  const goalDeadline = Date.now() + 2000
  while (!h.followups.some(f => f.msg.source.eventType === 'room.goal_change') && Date.now() < goalDeadline) {
    await delay(10)
  }
  assert.ok(h.followups.some(f => f.msg.source.eventType === 'room.goal_change'))
})

test('internal Watchdog alerts once when a Bot turn or #W work stalls and resets on progress', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  const wd = (await h.call('events-watch-save', {
    watch: {
      name: 'Builder stall watchdog',
      kind: 'watchdog',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch

  const t0 = 1_700_000_000_000
  // Simulate b2 starting a turn at t0 via real DSH `turn/start` event.
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'turn/start' }, nowMs: t0 })

  // At t0 + 10s -> not stale yet.
  const r1 = await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 10_000 })
  assert.equal(r1.emitted, 0)

  // At t0 + 45s -> stalled -> fires ONCE.
  const r2 = await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 45_000 })
  assert.equal(r2.emitted, 1)
  assert.equal(h.followups.at(-1).msg.source.eventType, 'watchdog.stalled')

  // At t0 + 60s without progress -> does NOT spam duplicate alert.
  const r3 = await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 60_000 })
  assert.equal(r3.emitted, 0)

  // Tool progress at t0 + 65s resets stall clock; ending turn clears active session.
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'tool/result' }, nowMs: t0 + 65_000 })
  const r4 = await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 80_000 })
  assert.equal(r4.emitted, 0)
  h.rt.events.internal.onSessionEvent({ session: { id: 'b2' }, event: { type: 'turn/end' }, nowMs: t0 + 85_000 })
  const r5 = await h.rt.events.internal.pollWatch(wd.id, { nowMs: t0 + 200_000 })
  assert.equal(r5.emitted, 0)
})

test('mode: context persists across restart and silently injects into agent/pre-step; mode: notify writes Inbox without LLM wake', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-watch-modes-'))
  const wRoot = mkdtempSync(join(tmpdir(), 'dsb-watch-modes-ws-'))
  t.after(() => cleanupHomeDirs(t, home, wRoot))
  const team = makeBaseTeam(wRoot)
  const clean = { ...team }
  delete clean._dirs
  writeFileSync(join(home, 'state.json'), JSON.stringify(clean))

  const h1 = createHost(t, { home, workRoot: wRoot, seed: team })
  await h1.rt.load()

  await h1.call('events-watch-save', {
    watch: {
      name: 'Silent context feed',
      kind: 'push',
      mode: 'context',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'ctx-src' }, fastPath: { coalesceMs: 0 } },
    },
  })
  await h1.call('events-watch-save', {
    watch: {
      name: 'Inbox notify only',
      kind: 'push',
      mode: 'notify',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'notify-src' }, fastPath: { coalesceMs: 0 } },
    },
  })

  await h1.rt.events.acceptEvent({
    source: { kind: 'push', id: 'ctx-src', name: 'CI' },
    eventType: 'ci.note',
    title: 'Nightly summary',
    summary: 'All 400 tests passed',
  })
  await h1.rt.events.acceptEvent({
    source: { kind: 'push', id: 'notify-src', name: 'Ops' },
    eventType: 'ops.alert',
    title: 'Disk 85%',
    summary: 'Disk usage crossed 85%',
  })

  // Neither context nor notify wakes the LLM!
  assert.equal(h1.followups.length, 0)
  // Notify item is visible in router.inboxItems().
  assert.ok(h1.rt.events.router.inboxItems().some(i => i.text.includes('Disk 85%')))

  // Restart host before `b1` takes its next turn -> context queue survives on disk!
  await h1.dispose()
  const h2 = createHost(t, { home, workRoot: wRoot, seed: team })
  t.after(() => h2.dispose())
  await h2.rt.load()

  assert.equal(h2.rt.events.router.listPendingContext('bot:b1').length, 1)
  const decision = await h2.runPreStep('b1', [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }])
  const injectedCtx = decision.messages.find(m => m.content?.some?.(part => part.type === 'text' && part.text.includes('All 400 tests passed')))
  assert.ok(injectedCtx)
  // Simulate DSH committing the handed-off user/message to the session log.
  h2.emitSessionEvent('b1', 'user/message', { source: injectedCtx.source, content: injectedCtx.content })
  // Queue is drained after consumption.
  assert.equal(h2.rt.events.router.listPendingContext('bot:b1').length, 0)
  const nextDecision = await h2.runPreStep('b1', [{ role: 'user', content: [{ type: 'text', text: 'Next' }] }])
  assert.equal(nextDecision.messages.some(m => m.content?.some?.(part => part.type === 'text' && part.text.includes('All 400 tests passed'))), false)
})

test('folder Watch diffs created/modified/deleted files and blocks home, private Bot, out-of-workspace, and symlink escapes', async (t) => {
  const h = createHost(t)
  await h.rt.load()
  const { b1Dir, b2Dir, privDir } = h.dirs

  // Security 1: host data dir (`rt.home`) and its ancestor are rejected even for the user.
  const resHome = await h.call('events-watch-save', {
    watch: { name: 'Bad home', kind: 'folder', target: { kind: 'bot', botId: 'b1' }, config: { path: h.home } },
  })
  assert.equal(resHome.ok, false)
  const resParent = await h.call('events-watch-save', {
    watch: { name: 'Bad parent', kind: 'folder', target: { kind: 'bot', botId: 'b1' }, config: { path: join(h.home, '..') } },
  })
  assert.equal(resParent.ok, false)

  // Security 2: Bot b1 cannot watch private Bot's workspace or another Bot's workspace outside b1's folders.
  await assert.rejects(() => h.runTool('watch', { kind: 'folder', config: { path: privDir } }, 'b1'), /private|working directory|outside|not allowed/i)
  await assert.rejects(() => h.runTool('watch', { kind: 'folder', config: { path: b2Dir } }, 'b1'), /working directory|outside|not allowed/i)

  // Security 3: Bot b1 CAN watch its own workspace; create initial file + symlink pointing into privDir.
  writeFileSync(join(b1Dir, 'existing.txt'), 'v1')
  writeFileSync(join(privDir, 'secret.txt'), 'TOP_SECRET')
  symlinkSync(join(privDir, 'secret.txt'), join(b1Dir, 'escape-link.txt'))
  symlinkSync(privDir, join(b1Dir, 'escape-dir'))

  const createdFolder = await h.runTool('watch', {
    kind: 'folder',
    name: 'B1 workspace',
    config: { path: b1Dir, extensions: ['.txt'], fastPath: { coalesceMs: 0 } },
  }, 'b1')
  const folderWatch = createdFolder.watch
  assert.ok(folderWatch)

  // Poll 1: baseline -> 0 events, and symlinks escaping root are never tracked.
  const p1 = (await h.call('events-watch-poll', { id: folderWatch.id })).value
  assert.equal(p1.emitted, 0)
  const snap = h.rt.events.probes.readRuntime(folderWatch.id).folderSnapshot ?? {}
  assert.equal(Object.hasOwn(snap, 'escape-link.txt'), false, 'symlink escaping watched folder must be ignored')
  assert.equal(Object.keys(snap).some(k => k.includes('escape-dir')), false, 'symlinked dir outside root must be ignored')

  // Poll 2: create + modify real files -> emits one aggregated folder.changed event with trust=external_untrusted, ignoring .log.
  writeFileSync(join(b1Dir, 'new.txt'), 'hello')
  writeFileSync(join(b1Dir, 'ignored.log'), 'skip me')
  writeFileSync(join(b1Dir, 'existing.txt'), 'v2-longer')
  const p2 = (await h.call('events-watch-poll', { id: folderWatch.id })).value
  assert.equal(p2.emitted, 1)
  const f2 = h.followups.at(-1)
  assert.equal(f2.msg.source.eventType, 'folder.changed')
  assert.equal(f2.msg.source.trust, 'external_untrusted')
  assert.match(f2.msg.content[0].text, /\+ new\.txt/)
  assert.match(f2.msg.content[0].text, /~ existing\.txt/)
  assert.equal(f2.msg.content[0].text.includes('ignored.log'), false)

  // Poll 3: delete `new.txt` -> folder.changed reporting deletion.
  rmSync(join(b1Dir, 'new.txt'))
  const p3 = (await h.call('events-watch-poll', { id: folderWatch.id })).value
  assert.equal(p3.emitted, 1)
  const f3 = h.followups.at(-1)
  assert.equal(f3.msg.source.eventType, 'folder.changed')
  assert.match(f3.msg.content[0].text, /- new\.txt/)
})

test('GitHub pr_state, HTTP RSS diffing, and Mail graceful degradation when unconfigured', async (t) => {
  let prState = 'open'
  let prMerged = false
  let prDraft = true
  let feedItems = [
    { id: 'item-1', title: 'Release v1.0', link: 'https://example.com/1' },
  ]

  const { baseUrl } = await startHttpServer(t, (req, res) => {
    if (req.url === '/repos/acme/core/pulls/5') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        number: 5,
        title: 'Add watch engine',
        state: prState,
        draft: prDraft,
        merged: prMerged,
        head: { sha: '11112222' },
        user: { login: 'dev1' },
        html_url: 'https://github.com/acme/core/pull/5',
      }))
      return
    }
    if (req.url === '/feed.xml') {
      const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Updates</title>${feedItems.map(i => `<item><guid>${i.id}</guid><title>${i.title}</title><link>${i.link}</link></item>`).join('')}</channel></rss>`
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' })
      res.end(xml)
      return
    }
    res.writeHead(404)
    res.end()
  })

  const h = createHost(t, { eventsConfig: { allowLoopbackHttp: true } })
  await h.rt.load()

  // 1. GitHub pr_state watch (draft -> ready -> merged)
  const ghWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'PR 5 state',
      kind: 'github',
      target: { kind: 'bot', botId: 'b1' },
      config: { owner: 'acme', repo: 'core', pr: 5, watch: ['pr_state'], apiBase: baseUrl, tokenSecret: '', ignoreSelf: false, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  assert.equal((await h.call('events-watch-poll', { id: ghWatch.id })).value.emitted, 0)
  prDraft = false
  assert.equal((await h.call('events-watch-poll', { id: ghWatch.id })).value.emitted, 1)
  assert.equal(h.followups.at(-1).msg.source.eventType, 'github.pr.state_changed')
  prState = 'closed'
  prMerged = true
  assert.equal((await h.call('events-watch-poll', { id: ghWatch.id })).value.emitted, 1)
  assert.match(h.followups.at(-1).msg.content[0].text, /merged/i)

  // 2. HTTP RSS watch (baseline -> 0, new item -> 1, unchanged -> 0)
  const rssWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'Release RSS',
      kind: 'http',
      target: { kind: 'bot', botId: 'b1' },
      config: { url: `${baseUrl}/feed.xml`, mode: 'rss', fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  assert.equal((await h.call('events-watch-poll', { id: rssWatch.id })).value.emitted, 0)
  feedItems.unshift({ id: 'item-2', title: 'Release v2.0', link: 'https://example.com/2' })
  assert.equal((await h.call('events-watch-poll', { id: rssWatch.id })).value.emitted, 1)
  assert.equal(h.followups.at(-1).msg.source.eventType, 'http.rss_item')
  assert.match(h.followups.at(-1).msg.content[0].text, /Release v2\.0/)
  assert.equal((await h.call('events-watch-poll', { id: rssWatch.id })).value.emitted, 0)

  // 3. Mail watch degrades gracefully when mailbox is not configured (never trips error pause)
  const mailWatch = (await h.call('events-watch-save', {
    watch: {
      name: 'Inbox watcher',
      kind: 'mail',
      target: { kind: 'bot', botId: 'b1' },
      config: { folder: 'INBOX', unreadOnly: true },
    },
  })).value.watch
  for (let i = 0; i < 7; i += 1) {
    const res = (await h.call('events-watch-poll', { id: mailWatch.id })).value
    assert.equal(res.ok, true)
    assert.equal(res.emitted, 0)
  }
  assert.equal(h.rt.events.router.getWatch(mailWatch.id).status, 'active')
  assert.equal(h.rt.events.probes.readRuntime(mailWatch.id).errorCount ?? 0, 0)
})

test('Bot tools enforce ownership, private Bot isolation (including privacy.js guardTeam), and read-only host blocks writes', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  // Bot b1 creates a watch via tool.
  const createdRes = await h.runTool('watch', { kind: 'session', name: 'Watch B2', config: { botId: 'b2', events: ['turn_done'] } }, 'b1')
  assert.ok(createdRes.watch?.id)
  const wId = createdRes.watch.id

  // Bot b2 CANNOT delete Bot b1's watch.
  await assert.rejects(() => h.runTool('unwatch', { id: wId }, 'b2'), /only remove watches/i)

  // Bot b1 CANNOT watch private Bot priv1 (blocked by tools AND privacy.js tools/execute guardTeam).
  await assert.rejects(() => h.runTool('watch', { kind: 'session', config: { botId: 'priv1', events: ['turn_done'] } }, 'b1'), /not found|private|cannot/i)
  const execListeners = h.ctx.listeners.get('tools/execute') ?? []
  await assert.rejects(async () => {
    let idx = 0
    const next = async () => {
      if (idx >= execListeners.length) return 'should-not-run'
      const fn = execListeners[idx++]
      return await fn({
        name: 'watch',
        arguments: { kind: 'session', config: { botId: 'priv1' } },
        agent: { id: 'b1' },
      }, next)
    }
    return await next()
  }, /private/i, 'privacy.js guardTeam must also block watch targeting private Bot')

  // Private Bot priv1 CAN watch its own session and read its own private ledger event; b1 CANNOT read it.
  await h.runTool('watch', { kind: 'session', name: 'Self private watch', config: { botId: 'priv1', events: ['turn_done'], ignoreSelf: false } }, 'priv1')
  await h.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'priv1', sessionId: 'priv1', reply: 'Private diary entry' })
  const privEvents = h.rt.events.ledger.listEvents({ privateBotId: 'priv1', includeShared: false })
  assert.equal(privEvents.length, 1)
  const privEventId = privEvents[0].id
  const privRead = await h.runTool('read_event', { id: privEventId }, 'priv1')
  assert.match(privRead.event.body, /Private diary entry/)
  await assert.rejects(() => h.runTool('read_event', { id: privEventId }, 'b1'), /not found/i)

  // list_watches hides priv1's watches from b1.
  const b1List = await h.runTool('list_watches', {}, 'b1')
  assert.equal(b1List.watches.some(w => w.name === 'Self private watch'), false)
  assert.equal(b1List.watches.some(w => w.name === 'Watch B2'), true)

  // Bot b1 removes its own watch cleanly.
  const removed = await h.runTool('unwatch', { id: wId }, 'b1')
  assert.deepEqual(removed, { ok: true, id: wId })

  // Read-only host: allows reads, refuses writes, and never fires internal signals.
  const roHost = createHost(t, { home: h.home, workRoot: h.workRoot, readOnly: true })
  t.after(() => roHost.dispose())
  await roHost.rt.load()
  const roList = await roHost.call('events-watches-list', {})
  assert.equal(roList.ok, true)
  const roSave = await roHost.call('events-watch-save', {
    watch: { kind: 'session', target: { kind: 'bot', botId: 'b1' }, config: { botId: 'b2' } },
  })
  assert.equal(roSave.ok, false)
  assert.equal(roSave.error.code, 'bot/read-only')
  const roEmitted = await roHost.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'priv1', sessionId: 'priv1', reply: 'Ignored in RO' })
  assert.equal(roEmitted, 0)
})

test('Watchdog on #W work, rate-limit pause + DLQ + resume + full restart persistence', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-watch-persist-'))
  const wRoot = mkdtempSync(join(tmpdir(), 'dsb-watch-persist-ws-'))
  t.after(() => cleanupHomeDirs(t, home, wRoot))
  const team = makeBaseTeam(wRoot)
  const clean = { ...team }
  delete clean._dirs
  writeFileSync(join(home, 'state.json'), JSON.stringify(clean))

  const h1 = createHost(t, { home, workRoot: wRoot, seed: team })
  await h1.rt.load()

  // 1. Watchdog on #W9 work stalls once after staleAfterSec.
  const w9 = h1.rt.coordDb.createWork({
    workId: 'work_9',
    workRef: 'W9',
    botId: 'b2',
    sessionId: 'b2',
    kind: 'task',
    status: 'waiting',
    title: 'Long running index',
    meta: { callerBotId: 'b1' },
  }).work
  const wdWork = (await h1.call('events-watch-save', {
    watch: {
      name: 'Watchdog W9',
      kind: 'watchdog',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { workRef: 'W9', staleAfterSec: 30, fastPath: { coalesceMs: 0 } },
    },
  })).value.watch
  const wdPoll = await h1.rt.events.internal.pollWatch(wdWork.id, { nowMs: w9.updatedAt + 60_000 })
  assert.equal(wdPoll.emitted, 1)
  assert.equal(h1.followups.at(-1).msg.source.eventType, 'watchdog.stalled')

  // 2. Push watch with maxPerHour: 1 -> 1st event wakes, 2nd event pauses with pauseReason='rate_limit' & enqueues DLQ.
  const rlWatch = (await h1.call('events-watch-save', {
    watch: {
      name: 'Rate limited hook',
      kind: 'push',
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { match: { sourceId: 'burst' }, fastPath: { maxPerHour: 1, coalesceMs: 0 } },
    },
  })).value.watch
  await h1.rt.events.acceptEvent({ source: { kind: 'push', id: 'burst' }, eventType: 'b.1', title: 'Hit 1', summary: 'First' })
  await h1.rt.events.acceptEvent({ source: { kind: 'push', id: 'burst' }, eventType: 'b.2', title: 'Hit 2', summary: 'Second' })
  const paused = h1.rt.events.router.getWatch(rlWatch.id)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.pauseReason, 'rate_limit')
  assert.equal(paused.enabled, false)
  const dlqBefore = (await h1.call('events-dlq-list', {})).value.items
  assert.equal(dlqBefore.length, 1)
  const dlqId = dlqBefore[0].id

  // 3. Full host restart -> Watch status, pauseReason, hitCount, DLQ, and monthly ledger all persist!
  await h1.dispose()
  const h2 = createHost(t, { home, workRoot: wRoot, seed: team })
  t.after(() => h2.dispose())
  await h2.rt.load()

  const persisted = (await h2.call('events-watches-list', {})).value
  assert.equal(persisted.summary.total, 2)
  assert.equal(persisted.summary.paused, 1)
  const persistedRl = persisted.watches.find(w => w.id === rlWatch.id)
  assert.equal(persistedRl.status, 'paused')
  assert.equal(persistedRl.pauseReason, 'rate_limit')
  assert.equal(persistedRl.hitCount, 1)

  const persistedEvents = (await h2.call('events-list', { watchId: rlWatch.id })).value.events
  assert.ok(persistedEvents.length >= 1)

  // Resume restores status='active', clears pauseReason, and DLQ replay delivers the paused event!
  const resumed = (await h2.call('events-watch-resume', { id: rlWatch.id })).value.watch
  assert.equal(resumed.status, 'active')
  assert.equal(resumed.pauseReason, null)
  assert.equal(resumed.enabled, true)

  const replayed = (await h2.call('events-dlq-replay', { id: dlqId })).value
  assert.equal(replayed.ok, true)
  assert.equal(replayed.replayed, true)
  assert.ok(h2.followups.some(f => f.sessionId === 'b1' && f.msg.content[0].text.includes('Second')))
})

test('internal room Watch tracks Group Task Board (task_change) with zero-flood baseline, status transitions, structured payload, and self-trigger suppression', async (t) => {
  const workRoot = mkdtempSync(join(tmpdir(), 'dsb-watch-tasks-ws-'))
  t.after(() => rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const seed = makeBaseTeam(workRoot)
  // Pre-existing task on disk before startup -> MUST be baselined without flooding!
  seed.rooms.r1.tasks = {
    t_seed01: {
      id: 't_seed01',
      botId: 'b2',
      goal: 'Pre-existing baseline task',
      status: 'active',
      startedAt: 1000,
      updatedAt: 1000,
      progress: 'Already underway',
    },
  }
  const h = createHost(t, { workRoot, seed })
  await h.rt.load()

  // Reviewer Bot b1 watches `r1` for `task_change` events (ignoreSelf: true by default).
  const watchRes = await h.runTool('watch', {
    kind: 'room',
    name: 'Reviewer task board watch',
    config: { roomId: 'r1', events: ['task_change'], fastPath: { coalesceMs: 0 } },
    target: { kind: 'bot', botId: 'b1' },
  }, 'b1')
  assert.ok(watchRes.watch.id)
  assert.deepEqual(watchRes.watch.config.events, ['task_change'])

  const waitUntil = async (pred, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs
    while (!pred() && Date.now() < deadline) await delay(10)
  }

  // Saving unchanged state must NOT fire any event for the pre-seeded baseline task.
  await h.rt.save()
  await delay(50)
  assert.equal(h.followups.length, 0, 'pre-existing room tasks must be baselined without flooding')

  // Builder Bot b2 opens a new task via `group_task` tool in room r1!
  const groupTaskTool = h.rt.teamTools.find(item => item?.name === 'group_task')
  assert.ok(groupTaskTool, 'group_task tool must be registered')
  const openOut = await groupTaskTool.execute(
    { action: 'open', goal: 'Implement task_change watcher' },
    { agent: { id: 'g_b2' } },
  )
  assert.match(openOut, /Opened t_/)
  const openedTask = Object.values(h.rt.state.rooms.r1.tasks).find(task => task.goal === 'Implement task_change watcher')
  assert.ok(openedTask)
  await waitUntil(() => h.followups.filter(f => f.sessionId === 'b1').length >= 1)

  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 1, 'reviewer b1 must wake when b2 opens a task')
  const openedEvents = h.rt.events.ledger.listEvents({ watchId: watchRes.watch.id, eventType: 'room.task_change' })
  assert.equal(openedEvents.length, 1)
  assert.deepEqual(openedEvents[0].payload, {
    roomId: 'r1',
    taskId: openedTask.id,
    botId: 'b2',
    actorId: 'b2',
    status: 'active',
    prevStatus: null,
    goal: 'Implement task_change watcher',
    progress: '',
    result: '',
  })

  // Builder Bot b2 moves the task into `review` with progress -> Reviewer b1 wakes with structured transition!
  await groupTaskTool.execute(
    { action: 'update', id: openedTask.id, status: 'review', progress: 'PR ready for review' },
    { agent: { id: 'g_b2' } },
  )
  await waitUntil(() => h.followups.filter(f => f.sessionId === 'b1').length >= 2)
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 2, 'reviewer b1 must wake on active -> review transition')
  const reviewEv = h.rt.events.ledger.listEvents({ watchId: watchRes.watch.id, eventType: 'room.task_change' })[0]
  assert.deepEqual(reviewEv.payload, {
    roomId: 'r1',
    taskId: openedTask.id,
    botId: 'b2',
    actorId: 'b2',
    status: 'review',
    prevStatus: 'active',
    goal: 'Implement task_change watcher',
    progress: 'PR ready for review',
    result: '',
  })
  assert.equal(reviewEv.meta.prevStatus, 'active')
  assert.equal(reviewEv.meta.status, 'review')

  // Builder Bot b2 completes the task -> Reviewer b1 wakes with result!
  await groupTaskTool.execute(
    { action: 'complete', id: openedTask.id, result: 'All checks passed' },
    { agent: { id: 'g_b2' } },
  )
  await waitUntil(() => h.followups.filter(f => f.sessionId === 'b1').length >= 3)
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, 3)
  const doneEv = h.rt.events.ledger.listEvents({ watchId: watchRes.watch.id, eventType: 'room.task_change' })[0]
  assert.deepEqual(doneEv.payload, {
    roomId: 'r1',
    taskId: openedTask.id,
    botId: 'b2',
    actorId: 'b2',
    status: 'done',
    prevStatus: 'review',
    goal: 'Implement task_change watcher',
    progress: 'PR ready for review',
    result: 'All checks passed',
  })

  // Self-trigger suppression: b1 opening/updating its OWN task does NOT wake b1 when ignoreSelf is true.
  const b1BeforeOwnTask = h.followups.filter(f => f.sessionId === 'b1').length
  await groupTaskTool.execute(
    { action: 'open', goal: 'Reviewer self task' },
    { agent: { id: 'g_b1' } },
  )
  await delay(50)
  assert.equal(h.followups.filter(f => f.sessionId === 'b1').length, b1BeforeOwnTask, 'self-trigger suppression must skip own task changes')
})

test('disposeTrackedHosts isolates hosts by home: manual disposal of one independent host never tears down another home', async (t) => {
  const h1 = createHost(t)
  await h1.rt.load()
  const h2 = createHost(t)
  await h2.rt.load()

  // Mid-test manual disposal of h1 must flush only h1's own home bucket; h2 lives in an
  // independent temp home and must stay fully operational.
  await h1.dispose()

  const h2Save = await h2.call('events-watch-save', {
    watch: {
      name: 'h2 still alive watch',
      kind: 'session',
      persistent: true,
      mode: 'wake',
      target: { kind: 'bot', botId: 'b1' },
      config: { botId: 'b2', events: ['turn_done'] },
    },
  })
  assert.equal(h2Save.ok, true, 'h2 must still accept watch writes after h1 was manually disposed')

  const emitted = await h2.rt.eventsOnSessionSignal({ type: 'turn_done', botId: 'b2', sessionId: 'b2', reply: 'h2 alive' })
  assert.equal(emitted, 1, 'h2 runtime must still process session signals after h1 disposal')
  const h2Events = h2.rt.events.ledger.listEvents({ watchId: h2Save.value.watch.id })
  assert.equal(h2Events.length, 1, 'h2 ledger must still record events after h1 disposal')
})

test('disposeHost and cleanupHomeDirs run ctx.dispose and rmSync even when ledger.flush rejects', async (t) => {
  const h = createHost(t)
  await h.rt.load()

  let ctxDisposed = false
  const origDispose = h.ctx.dispose
  h.ctx.dispose = async (...args) => {
    ctxDisposed = true
    return await origDispose.apply(h.ctx, args)
  }
  h.rt.ledger.flush = async () => {
    throw new Error('simulated flush failure')
  }

  await assert.rejects(() => h.dispose(), /simulated flush failure/)
  assert.equal(ctxDisposed, true, 'ctx.dispose must still run when ledger.flush rejects')
  assert.equal(existsSync(h.home), false, 'temp home directory must still be removed when ledger.flush rejects')
  assert.equal(existsSync(h.workRoot), false, 'temp workRoot directory must still be removed when ledger.flush rejects')
})
