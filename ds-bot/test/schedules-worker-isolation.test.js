import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', workMode: 'router', createdAt: 1 },
    w1: { id: 'w1', sessionId: 'w2', name: 'Writer', role: '', instructions: '', createdAt: 2, segments: [{ sessionId: 'w1', endedAt: 3 }] },
    p1: { id: 'p1', sessionId: 'p1', name: 'Vault', role: '', instructions: '', private: true, createdAt: 4 },
  },
  rooms: {
    g1: {
      id: 'g1',
      name: 'Launch',
      named: true,
      members: ['m1', 'w1'],
      admin: 'm1',
      mode: 'admin',
      notice: '',
      sessions: { m1: 'g-m1' },
      createdAt: 5,
    },
  },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function hostSchedule() {
  const tasks = new Map()
  const edits = []
  let catalogCalls = 0
  let createCalls = 0
  return {
    tasks,
    edits,
    get catalogCalls() { return catalogCalls },
    get createCalls() { return createCalls },
    resetCounts() { catalogCalls = 0; createCalls = 0 },
    async create({ title, prompt, timing, target }) {
      createCalls += 1
      const id = `created-${createCalls}`
      const record = { id, kind: timing.kind, title, prompt, scheduledAt: timing.at ?? '2030-01-01T01:00:00.000Z' }
      tasks.set(id, { record, target, status: 'active', updatedAt: '2026-01-01T00:00:00.000Z' })
      return { ...record, target, status: 'active', updatedAt: '2026-01-01T00:00:00.000Z' }
    },
    async catalog() {
      catalogCalls += 1
      return [...tasks.values()].map(task => ({
        ...task.record,
        target: task.target,
        status: task.status,
        ...(task.updatedAt === undefined ? {} : { updatedAt: task.updatedAt }),
      }))
    },
    async edit(request) {
      edits.push(request)
      return { id: request.id, code: 'schedule_not_found' }
    },
  }
}

function legacySchedule() {
  const tasks = new Map()
  return {
    tasks,
    async create(sessionId, request) {
      const id = `legacy-${tasks.size + 1}`
      const record = { id, kind: 'at', title: request.title, prompt: request.prompt, scheduledAt: request.at ?? '2030-01-01T01:00:00.000Z' }
      tasks.set(id, { sessionId, record })
      return record
    },
    async list({ sessionId }) {
      return [...tasks.values()].filter(task => task.sessionId === sessionId).map(task => task.record)
    },
    async catalog() {
      return [...tasks.values()].map(task => ({ ...task.record, sessionId: task.sessionId, status: 'active' }))
    },
    async delete({ sessionId, id }) {
      if (tasks.get(id)?.sessionId !== sessionId) return { id, deleted: false, code: 'schedule_not_found' }
      tasks.delete(id)
      return { id, deleted: true }
    },
  }
}

function seedHostTasks(schedule) {
  const entries = [
    ['t-chief', 'm1', 'Chief briefing', 'Summarize router inbox', 'active'],
    ['t-private', 'p1', 'Private vault reminder', 'Secret private prompt', 'active'],
    ['t-writer-old', 'w1', 'Writer legacy', 'From earlier segment', 'active'],
    ['t-writer', 'w2', 'Writer daily', 'Draft update', 'paused'],
    ['t-group-member', 'g-m1', 'Group member reminder', 'Check launch checklist', 'active'],
    ['t-group-relay', 'g1', 'Group broadcast', 'Standup now', 'active'],
    ['t-classic', 'classic-1', 'Classic user cron', 'Personal reminder outside team', 'active'],
  ]
  for (const [id, sessionId, title, prompt, status] of entries) {
    schedule.tasks.set(id, {
      record: { id, kind: 'at', title, prompt, scheduledAt: '2030-01-01T00:00:00.000Z' },
      target: { kind: 'session', sessionId },
      status,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
  }
  schedule.tasks.set('t-new-once', {
    record: { id: 't-new-once', kind: 'at', title: 'Fresh session task', prompt: 'Open new session', scheduledAt: '2030-01-01T00:00:00.000Z' },
    target: { kind: 'new_once' },
    status: 'active',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
}

async function setup(t, schedule = hostSchedule()) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-schedules-worker-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext({ services: { schedule } })
  const rt = createRuntime(ctx, { home, browserPlugin: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  return { ctx, rt, schedule, home }
}

function makeHarness(ctx, schedule) {
  const listOwnSchedules = ctx.listeners.get('tools/execute').find(fn => fn.name === 'listOwnSchedules')
  assert.equal(typeof listOwnSchedules, 'function', 'schedules.js registers listOwnSchedules on tools/execute')

  const preExecute = (name, args, agent) => {
    const exec = { name, arguments: args, agent }
    return ctx.listeners.get('tools/pre-execute').reduceRight(
      (next, gate) => () => gate(exec, next),
      async () => ({ kind: 'allow' }),
    )()
  }

  const runExecuteChain = (name, args, agent, { direct = false } = {}) => {
    let nextCalls = 0
    const asked = []
    const exec = { name, arguments: args, agent }
    const terminal = async () => {
      nextCalls += 1
      asked.push(structuredClone(exec.arguments))
      if (name === 'schedule_list') {
        const { limit = 100, offset = 0, active } = exec.arguments ?? {}
        const all = (await schedule.catalog())
          .filter(entry => active === undefined || (entry.status === 'active') === active)
          .map(entry => ({ id: entry.id, title: entry.title, prompt: entry.prompt, target: entry.target, status: entry.status }))
        const items = all.slice(offset, offset + limit)
        return { isError: false, value: { items, shown: items.length, total: all.length, limit, offset } }
      }
      return { isError: false, value: { ok: true, id: exec.arguments?.id } }
    }
    const invoke = direct
      ? () => listOwnSchedules(exec, terminal)
      : ctx.listeners.get('tools/execute').reduceRight((next, hook) => () => hook(exec, next), terminal)
    return invoke().then(result => ({ result, nextCalls, asked, finalArgs: exec.arguments }))
  }

  return { preExecute, runExecuteChain }
}

test('Router Worker calling schedule_list fails closed with an empty page and never leaks host schedules', async (t) => {
  const schedule = hostSchedule()
  seedHostTasks(schedule)
  const { ctx, rt } = await setup(t, schedule)
  const { preExecute, runExecuteChain } = makeHarness(ctx, schedule)

  // Register a live Router Worker session owned by Router Bot m1.
  const workerSid = 'worker-session-1'
  rt.workerOwners.set(workerSid, {
    id: 'wk-1',
    botId: 'm1',
    sessionId: workerSid,
    status: 'running',
  })
  assert.equal(rt.isBotSession(workerSid), true, 'Router Worker is recognized as a Bot session')

  // Both the full tools/execute pipeline and direct listOwnSchedules invocation must fail closed.
  for (const direct of [false, true]) {
    schedule.resetCounts()
    const def = await runExecuteChain('schedule_list', {}, { id: workerSid }, { direct })
    assert.deepEqual(def.result, { isError: false, value: { items: [], shown: 0, total: 0, limit: 100, offset: 0 } })
    assert.equal(def.nextCalls, 0, 'host-wide schedule_list next() must never be invoked for a Router Worker')
    assert.equal(schedule.catalogCalls, 0, 'service.catalog() must not be read for an unowned Bot session')

    const pagedArgs = { limit: 15, offset: 3, active: true }
    const paged = await runExecuteChain('schedule_list', pagedArgs, { id: workerSid }, { direct })
    assert.deepEqual(paged.result, { isError: false, value: { items: [], shown: 0, total: 0, limit: 15, offset: 3 } })
    assert.deepEqual(paged.finalArgs, pagedArgs, 'caller arguments must not be mutated')
    assert.equal(paged.nextCalls, 0)

    const inactive = await runExecuteChain('schedule_list', { active: false, limit: 5, offset: 0 }, { id: workerSid }, { direct })
    assert.deepEqual(inactive.result, { isError: false, value: { items: [], shown: 0, total: 0, limit: 5, offset: 0 } })
    assert.equal(inactive.nextCalls, 0)

    // Out-of-range / malformed pagination arguments must still fail closed without touching next().
    for (const badArgs of [
      { limit: 501, offset: 0 },
      { limit: 0, offset: 0 },
      { limit: 10, offset: -1 },
      { limit: 'all', offset: Number.NaN },
    ]) {
      const res = await runExecuteChain('schedule_list', badArgs, { id: workerSid }, { direct })
      assert.equal(res.result.isError, false)
      assert.deepEqual(res.result.value.items, [])
      assert.equal(res.result.value.shown, 0)
      assert.equal(res.result.value.total, 0)
      assert.equal(res.nextCalls, 0, `out-of-range args ${JSON.stringify(badArgs)} must not fall through to next()`)
    }

    // Session ID provided only via agent.session.id must also fail closed.
    const sessionOnly = await runExecuteChain('schedule_list', { limit: 20, offset: 1 }, { session: { id: workerSid } }, { direct })
    assert.deepEqual(sessionOnly.result, { isError: false, value: { items: [], shown: 0, total: 0, limit: 20, offset: 1 } })
    assert.equal(sessionOnly.nextCalls, 0)
  }

  // tools/pre-execute stays consistent with normal schedule_list admission while tools/execute fails closed.
  assert.deepEqual(await preExecute('schedule_list', {}, { id: workerSid }), { kind: 'allow' })
})

test('Router Worker and any unknown-owner Bot session fail closed across all schedule tools without ID existence oracle', async (t) => {
  const schedule = hostSchedule()
  seedHostTasks(schedule)
  const { ctx, rt } = await setup(t, schedule)
  const { preExecute, runExecuteChain } = makeHarness(ctx, schedule)

  // 1) A Router Worker session (workerOwners).
  const workerSid = 'worker-session-2'
  rt.workerOwners.set(workerSid, { id: 'wk-2', botId: 'm1', sessionId: workerSid, status: 'running' })

  // 2) An arbitrary Bot session whose isBotSession() returns true but has no entry in chat/group/room/past/worker owners.
  const mysterySid = 'future-bot-derived-session'
  const origIsBotSession = rt.isBotSession
  rt.isBotSession = id => id === mysterySid || origIsBotSession(id)

  const groupScheduleTool = rt.teamTools.find(tool => tool.name === 'group_schedule_create')
  assert.ok(groupScheduleTool, 'group_schedule_create tool is registered')

  for (const sid of [workerSid, mysterySid]) {
    schedule.resetCounts()

    // schedule_list fails closed with zero items and zero host-wide calls.
    const listed = await runExecuteChain('schedule_list', {}, { id: sid }, { direct: true })
    assert.deepEqual(listed.result, { isError: false, value: { items: [], shown: 0, total: 0, limit: 100, offset: 0 } })
    assert.equal(listed.nextCalls, 0)

    // pre-execute denies schedule_view, schedule_edit, schedule_delete (both existing and missing IDs)
    // and schedule_create without touching service.catalog() (no task ID existence oracle).
    for (const toolName of ['schedule_view', 'schedule_edit', 'schedule_delete']) {
      for (const taskId of ['t-chief', 't-private', 't-classic', 't-new-once', 'definitely-missing-id']) {
        const decision = await preExecute(toolName, { id: taskId, action: 'update', title: 'x' }, { id: sid })
        assert.equal(decision.kind, 'deny', `${sid} calling ${toolName}(${taskId}) must be denied`)
      }
    }
    const createDecision = await preExecute('schedule_create', { title: 'Orphan', prompt: 'x', target: 'this_session' }, { id: sid })
    assert.equal(createDecision.kind, 'deny', `${sid} calling schedule_create must be denied`)
    assert.equal(schedule.catalogCalls, 0, `${sid} pre-execute denials must not probe service.catalog()`)

    // Defense-in-depth: direct tools/execute invocation (bypassing pre-execute) also refuses every
    // write/item tool, including an exact no-op schedule_edit match against a private Bot's task.
    await assert.rejects(
      () => runExecuteChain(
        'schedule_edit',
        { id: 't-private', action: 'update', title: 'Private vault reminder', prompt: 'Secret private prompt' },
        { id: sid, session: { id: sid, header: {} } },
        { direct: true },
      ),
      error => error?.code === 'bot/refused',
      `${sid} must never receive a cached no-op schedule_edit record for another chat`,
    )
    for (const toolName of ['schedule_view', 'schedule_delete', 'schedule_create']) {
      await assert.rejects(
        () => runExecuteChain(toolName, { id: 't-private' }, { id: sid }, { direct: true }),
        error => error?.code === 'bot/refused',
        `${sid} direct tools/execute for ${toolName} must fail closed`,
      )
    }
    assert.equal(schedule.catalogCalls, 0)
    assert.equal(schedule.edits.length, 0)

    // group_schedule_create also fails closed without creating a schedule.
    await assert.rejects(
      () => groupScheduleTool.execute(
        { title: 'Injected', prompt: 'Hi', rrule: 'DTSTART:20300101T090000Z\nRRULE:FREQ=DAILY;COUNT=1' },
        { agent: { id: sid, session: { id: sid, header: {} } } },
      ),
      error => error?.code === 'bot/invalid',
      `${sid} calling group_schedule_create must fail closed`,
    )
    assert.equal(schedule.createCalls, 0)
  }
})

test('Classic non-Bot sessions and normal Bot/group sessions preserve exact existing schedule behavior', async (t) => {
  const schedule = hostSchedule()
  seedHostTasks(schedule)
  const { ctx, rt } = await setup(t, schedule)
  const { preExecute, runExecuteChain } = makeHarness(ctx, schedule)

  assert.equal(rt.isBotSession('classic-1'), false)
  assert.equal(rt.isBotSession('outside'), false)

  // Classic non-Bot sessions still pass straight through to host-wide schedule_list and pre-execute allow.
  for (const classicSid of ['classic-1', 'outside']) {
    const listed = await runExecuteChain('schedule_list', {}, { id: classicSid }, { direct: true })
    assert.equal(listed.nextCalls, 1)
    assert.equal(listed.result.value.items.length, 8, 'Classic session sees all host schedules unchanged')
    assert.equal(listed.result.value.total, 8)
    for (const toolName of ['schedule_view', 'schedule_edit', 'schedule_delete', 'schedule_create']) {
      assert.deepEqual(await preExecute(toolName, { id: 't-private' }, { id: classicSid }), { kind: 'allow' })
    }
  }

  // Normal Bot session (w2 -> bot w1, including archived segment w1) sees only its own 2 tasks.
  const writerList = await runExecuteChain('schedule_list', {}, { id: 'w2' }, { direct: true })
  assert.equal(writerList.nextCalls, 1)
  assert.deepEqual(writerList.result.value.items.map(item => item.id), ['t-writer-old', 't-writer'])
  assert.equal(writerList.result.value.total, 2)

  // Active filter still works for normal Bots.
  const writerActive = await runExecuteChain('schedule_list', { active: true }, { id: 'w2' }, { direct: true })
  assert.deepEqual(writerActive.result.value.items.map(item => item.id), ['t-writer-old'])
  assert.equal(writerActive.result.value.total, 1)

  // Private Bot sees only its own task.
  const privateList = await runExecuteChain('schedule_list', {}, { id: 'p1' }, { direct: true })
  assert.deepEqual(privateList.result.value.items.map(item => item.id), ['t-private'])
  assert.equal(privateList.result.value.total, 1)

  // Group member Bot session sees only its own group-member schedule.
  const groupMemberList = await runExecuteChain('schedule_list', {}, { id: 'g-m1' }, { direct: true })
  assert.deepEqual(groupMemberList.result.value.items.map(item => item.id), ['t-group-member'])
  assert.equal(groupMemberList.result.value.total, 1)

  // Normal Bot pre-execute behavior is unchanged: own allowed, other denied, missing allowed for DSH not-found.
  assert.deepEqual(await preExecute('schedule_view', { id: 't-writer-old' }, { id: 'w2' }), { kind: 'allow' })
  assert.equal((await preExecute('schedule_view', { id: 't-private' }, { id: 'w2' })).kind, 'deny')
  assert.deepEqual(await preExecute('schedule_view', { id: 'missing' }, { id: 'w2' }), { kind: 'allow' })
  assert.deepEqual(await preExecute('schedule_create', { title: 'Own', prompt: 'x' }, { id: 'w2' }), { kind: 'allow' })
})

test('legacy non-hostWide schedule service also fails closed for unowned Bot sessions without affecting Classic or Bot callers', async (t) => {
  const schedule = legacySchedule()
  await schedule.create('m1', { title: 'Chief legacy', prompt: 'x', at: '2030-01-01T00:00:00.000Z' })
  await schedule.create('classic-1', { title: 'Classic legacy', prompt: 'x', at: '2030-01-01T00:00:00.000Z' })
  const { ctx, rt } = await setup(t, schedule)
  const { preExecute, runExecuteChain } = makeHarness(ctx, schedule)

  const workerSid = 'worker-legacy-1'
  rt.workerOwners.set(workerSid, { id: 'wk-legacy', botId: 'm1', sessionId: workerSid, status: 'running' })

  const workerList = await runExecuteChain('schedule_list', {}, { id: workerSid }, { direct: true })
  assert.deepEqual(workerList.result, { isError: false, value: { items: [], shown: 0, total: 0, limit: 100, offset: 0 } })
  assert.equal(workerList.nextCalls, 0)

  for (const toolName of ['schedule_view', 'schedule_edit', 'schedule_delete', 'schedule_create']) {
    assert.equal((await preExecute(toolName, { id: 'legacy-1' }, { id: workerSid })).kind, 'deny')
    await assert.rejects(
      () => runExecuteChain(toolName, { id: 'legacy-1' }, { id: workerSid }, { direct: true }),
      error => error?.code === 'bot/refused',
    )
  }

  // Normal Bot and Classic callers pass through on legacy service unchanged.
  assert.equal((await runExecuteChain('schedule_list', {}, { id: 'm1' }, { direct: true })).nextCalls, 1)
  assert.equal((await runExecuteChain('schedule_list', {}, { id: 'classic-1' }, { direct: true })).nextCalls, 1)
  assert.deepEqual(await preExecute('schedule_create', { title: 'Ok', prompt: 'x' }, { id: 'm1' }), { kind: 'allow' })
})
