import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

// #1310: a group's own Session never asks the model, but DSH resolves its selection before
// every step. A Session left on a model the provider no longer serves failed with
// UNKNOWN_MODEL, whatever the members ran on.
const TEAM = {
  version: 1,
  mainBotIds: ['a'],
  workspaceId: 'w1',
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1, model: 'deepseek/v4-flash' },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2, model: 'deepseek/v4-flash' },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: { defaultBotModel: 'deepseek/v4-flash' },
  revision: 0,
}

async function start() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-group-host-model-')))
  const home = join(root, 'bot')
  mkdirSync(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const selected = []
  let sessions = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [{ id: 'v4-flash', name: 'v4-flash' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async ({ sessionId, provider, model }) => { selected.push(`${sessionId}:${provider}/${model}`) },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const stop = async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
  return { rt, selected, stop }
}

test('a new group chat\'s own Session is put on the team default model', async (t) => {
  const { rt, selected, stop } = await start()
  t.after(stop)
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  assert.ok(selected.includes(`${room.id}:deepseek/v4-flash`), `selections: ${selected.join(', ')}`)
})

test('ensureGroupMemberSession awaits pending retryModel before waking an existing group member Session', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-group-retry-model-')))
  const home = join(root, 'bot')
  mkdirSync(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const selected = []
  let failGroupSelectOnce = true
  let sessions = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
      ],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async ({ sessionId, provider, model }) => {
        if (failGroupSelectOnce && sessionId === groupMemberSid && model === 'v4-pro') {
          failGroupSelectOnce = false
          throw new Error('transient group session lock')
        }
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let groupMemberSid
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  const ensuredFirst = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  groupMemberSid = ensuredFirst.id
  assert.ok(selected.includes(`${groupMemberSid}:deepseek/v4-flash`))

  // Switch Bot b's model while its group member Session transiently fails selection.
  await rt.updateBot('b', { model: 'deepseek/v4-pro' })
  assert.equal(selected.includes(`${groupMemberSid}:deepseek/v4-pro`), false, 'initial group selection failed transiently')

  // Next wake in the group must synchronously await retryModel and apply v4-pro before returning.
  const ensuredSecond = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  assert.equal(ensuredSecond.id, groupMemberSid)
  assert.equal(selected.includes(`${groupMemberSid}:deepseek/v4-pro`), true, `expected retried group model selection, got: ${selected.join(', ')}`)
})

test('ensureGroupMemberSession retries only the target group session and is not blocked by an unrelated private session failure', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-group-isolated-retry-')))
  const home = join(root, 'bot')
  mkdirSync(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const selected = []
  let dmSelectCalls = 0
  let sessions = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
      ],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async ({ sessionId, provider, model }) => {
        if (sessionId === 'b' && model === 'v4-pro') {
          dmSelectCalls += 1
          throw new Error('corrupt private DM session')
        }
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  const ensuredFirst = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  const groupMemberSid = ensuredFirst.id

  // Switching Bot b fails on its private DM session ('b') while succeeding on its group session.
  await assert.rejects(() => rt.updateBot('b', { model: 'deepseek/v4-pro' }), /corrupt private DM session/)
  assert.equal(selected.includes(`${groupMemberSid}:deepseek/v4-pro`), true)
  const dmAttemptsBeforeGroupWake = dmSelectCalls

  // Next group wake must succeed without re-attempting the failing private DM session.
  const ensuredSecond = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  assert.equal(ensuredSecond.id, groupMemberSid)
  assert.equal(dmSelectCalls, dmAttemptsBeforeGroupWake, 'group wake must not retry unrelated private session failures')
})

test('concurrent updateBot model switch supersedes an in-flight session-scoped retryModel without reverting the group session', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-group-retry-race-')))
  const home = join(root, 'bot')
  mkdirSync(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const selected = []
  let failProOnce = true
  let holdResolveInfo
  let resolveHeldInfo
  let sessions = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
        { id: 'v4-max', name: 'v4-max' },
      ],
      resolveModelInfo: async (_provider, model) => {
        if (holdResolveInfo && model === 'v4-pro') {
          holdResolveInfo = false
          await new Promise(resolve => { resolveHeldInfo = resolve })
        }
        return {}
      },
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async ({ sessionId, provider, model }) => {
        if (failProOnce && sessionId === groupMemberSid && model === 'v4-pro') {
          failProOnce = false
          throw new Error('transient group error on v4-pro')
        }
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let groupMemberSid
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id

  // Step 1: Switch Bot b to v4-pro; group session transiently fails so sessionRetry holds v4-pro.
  await rt.updateBot('b', { model: 'deepseek/v4-pro', effort: undefined })
  assert.equal(selected.filter(item => item.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-flash`)

  // Step 2: Start a group retryModel pass that suspends mid-flight on resolveModelInfo for v4-pro.
  rt.botOf('b').effort = 'high'
  holdResolveInfo = true
  const staleRetry = rt.retryModel('b', groupMemberSid)
  while (resolveHeldInfo === undefined) await new Promise(resolve => setImmediate(resolve))

  // Step 3: Concurrently switch Bot b to v4-max; applyModel updates the group session to v4-max.
  await rt.updateBot('b', { model: 'deepseek/v4-max', effort: null })
  assert.equal(selected.filter(item => item.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-max`)

  // Step 4: Release the stale retryModel pass; it must NOT revert groupMemberSid back to v4-pro.
  resolveHeldInfo()
  await staleRetry
  assert.equal(selected.filter(item => item.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-max`)
})

test('session-scoped retryModel cleans up sessionRetry and stops retrying when selectModel throws session/not-found', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-group-retry-missing-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  let failMode = 'none'
  let groupSelectAttempts = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
      ],
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async ({ sessionId, model }) => {
        if (sessionId === groupMemberSid && model === 'v4-pro') {
          groupSelectAttempts += 1
          if (failMode === 'transient') throw new Error('transient group session lock')
          if (failMode === 'missing') throw Object.assign(new Error('Session not found'), { code: 'session/not-found' })
        }
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id

  // Record a pending retry on the group member session via a transient failure.
  failMode = 'transient'
  await rt.updateBot('b', { model: 'deepseek/v4-pro' })
  assert.equal(groupSelectAttempts, 1)

  // Now the group member session is gone on disk: retryModel must catch session/not-found
  // and clear sessionRetry so subsequent retryModel calls do not keep spinning.
  failMode = 'missing'
  await rt.retryModel('b', groupMemberSid)
  assert.equal(groupSelectAttempts, 2)

  await rt.retryModel('b', groupMemberSid)
  assert.equal(groupSelectAttempts, 2, 'deleted group session must be cleared from sessionRetry after session/not-found')
})

test('session-scoped retryModel settles sessionRetry even when DSH emits model/selection session/event during selectModel', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-group-retry-event-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  let failOnce = true
  let groupSelectAttempts = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
      ],
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async ({ sessionId, provider, model }) => {
        if (sessionId === groupMemberSid && model === 'v4-pro') {
          groupSelectAttempts += 1
          if (failOnce) {
            failOnce = false
            throw new Error('transient group session lock')
          }
          // Mirror real DSH emitting `session/event` (`model/selection`) during selectModel.
          for (const listener of ctx.listeners.get('session/event') ?? []) {
            listener({ id: sessionId }, { type: 'model/selection', data: { provider, model } })
          }
        }
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id

  await rt.updateBot('b', { model: 'deepseek/v4-pro' })
  assert.equal(groupSelectAttempts, 1)

  // Healing retryModel must succeed AND settle sessionRetry despite the self-emitted model/selection event.
  await rt.retryModel('b', groupMemberSid)
  assert.equal(groupSelectAttempts, 2)

  // Subsequent retryModel must be a no-op because sessionRetry was settled.
  await rt.retryModel('b', groupMemberSid)
  assert.equal(groupSelectAttempts, 2, 'sessionRetry must be settled after healing retryModel succeeds')
})

test('initial selectSessionModel failure when creating a new group member session records sessionRetry and heals on next wake', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-group-init-retry-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    bots: {
      ...TEAM.bots,
      b: { ...TEAM.bots.b, model: 'deepseek/v4-pro' },
    },
  }))
  const ctx = fakeContext()
  let sessions = 0
  let failFirstMemberSelect = true
  const applied = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
      ],
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async ({ sessionId, provider, model }) => {
        if (failFirstMemberSelect && model === 'v4-pro') {
          failFirstMemberSelect = false
          throw new Error('transient lock during initial group member session create')
        }
        applied.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })

  // First wake creates member b's group session, but initial selectSessionModel transiently fails.
  const first = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  assert.equal(applied.includes(`${first.id}:deepseek/v4-pro`), false)

  // Next wake must retry and apply deepseek/v4-pro to the persisted group session.
  const second = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  assert.equal(second.id, first.id)
  assert.equal(applied.includes(`${first.id}:deepseek/v4-pro`), true, 'next wake must heal initial group session model failure via sessionRetry')
})

test('fresh group-member part whose selectSessionModel transiently fails records sessionRetry and heals on next wake', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-group-part-retry-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    bots: {
      ...TEAM.bots,
      b: { ...TEAM.bots.b, model: 'deepseek/v4-pro', appliedModel: 'deepseek/v4-pro' },
    },
  }))
  const ctx = fakeContext()
  let sessions = 0
  let failFreshPartOnce = false
  const applied = []
  const makeFakeAgent = sessionId => ({
    id: sessionId,
    status: 'idle',
    inbox: { nextStep: [], nextTurn: [] },
    session: {
      id: sessionId,
      snapshotEvents: () => [],
      deriveMessages: () => [],
      requestHeader: () => ({ config: { provider: 'deepseek', model: 'v4-pro' } }),
    },
    whenIdle: async () => {},
    runMaintenance: fn => fn(new AbortController().signal),
    abort() {},
    send() {},
    steer() {},
    followup() {},
  })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
      ],
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: makeFakeAgent(sessionId) }),
      selectModel: async ({ sessionId, provider, model }) => {
        if (failFreshPartOnce && model === 'v4-pro') {
          failFreshPartOnce = false
          throw new Error('transient lock during fresh group part selectModel')
        }
        applied.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })

  const initial = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  assert.equal(applied.includes(`${initial.id}:deepseek/v4-pro`), true)

  // Rotate the group member to a fresh part while the fresh part's selectModel fails once.
  failFreshPartOnce = true
  await rt.recoverNewPart('b', initial.id, { manual: true, clean: true })
  const freshId = room.sessions.b
  assert.notEqual(freshId, initial.id, 'part rotation must commit a fresh group member session')
  assert.equal(applied.includes(`${freshId}:deepseek/v4-pro`), false, 'initial selectModel on fresh part failed')

  // Next group wake must automatically heal freshId via sessionRetry.
  const woken = await rt.ensureGroupMemberSession(room, rt.botOf('b'))
  assert.equal(woken.id, freshId)
  assert.equal(applied.includes(`${freshId}:deepseek/v4-pro`), true, 'next wake must heal failed fresh-part selectModel via sessionRetry')
})

test('session-scoped retryModel waits for an overlapping applyModel pass to update the group session instead of returning early on stale model', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-group-retry-apply-barrier-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  let failGroupProOnce = true
  let holdRetryResolveInfo = false
  let releaseRetryResolveInfo
  let holdDmSelect = false
  let dmSelectEntered
  let releaseDmSelect
  const selected = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
        { id: 'v4-max', name: 'v4-max' },
      ],
      resolveModelInfo: async (_provider, model) => {
        if (holdRetryResolveInfo && model === 'v4-pro') {
          holdRetryResolveInfo = false
          await new Promise(resolve => { releaseRetryResolveInfo = resolve })
        }
        return {}
      },
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async ({ sessionId, provider, model }) => {
        if (failGroupProOnce && sessionId === groupMemberSid && model === 'v4-pro') {
          failGroupProOnce = false
          throw new Error('transient group lock on v4-pro')
        }
        if (holdDmSelect && sessionId === 'b') {
          holdDmSelect = false
          dmSelectEntered?.()
          await new Promise(resolve => { releaseDmSelect = resolve })
        }
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id

  // (a) Group session fails transiently on v4-pro so sessionRetry holds a pending retry.
  await rt.updateBot('b', { model: 'deepseek/v4-pro', effort: undefined })
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-flash`)

  // Start session-scoped retryModel('b', groupMemberSid) and pause it mid-flight on resolveModelInfo
  // (after capturing expectedWriteGen, before selectSessionModel).
  rt.botOf('b').effort = 'high'
  holdRetryResolveInfo = true
  let retryResolved = false
  const retryP = rt.retryModel('b', groupMemberSid).then(() => { retryResolved = true })
  while (releaseRetryResolveInfo === undefined) await new Promise(resolve => setImmediate(resolve))

  // Concurrently run Bot-wide applyModel (e.g. from updateBot or turn/start retryModel('b'))
  // which advances writeGeneration(groupMemberSid) up front and blocks on slow DM session 'b'.
  holdDmSelect = true
  const dmEnteredP = new Promise(resolve => { dmSelectEntered = resolve })
  const applyP = rt.applyModel(rt.botOf('b'), { force: true })
  await dmEnteredP

  // Resume retryModel while applyModel is still stuck on slow DM 'b' (groupMemberSid still on v4-flash!).
  releaseRetryResolveInfo()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-flash`)
  assert.equal(retryResolved, false, 'retryModel barrier must NOT resolve early while applyModel has not yet switched groupMemberSid')

  // Release slow DM 'b' -> applyModel updates groupMemberSid to v4-pro -> retryModel resolves after!
  releaseDmSelect()
  await Promise.all([applyP, retryP])
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-pro`)

  // (b) Even when sessionRetry is empty, a concurrent updateBot/applyModel pass stuck on slow DM 'b'
  //     must still make retryModel('b', groupMemberSid) wait until groupMemberSid switches to v4-max.
  holdDmSelect = true
  releaseDmSelect = undefined
  const dmEntered2P = new Promise(resolve => { dmSelectEntered = resolve })
  const updateP = rt.updateBot('b', { model: 'deepseek/v4-max' })
  await dmEntered2P

  let barrier2Resolved = false
  const barrier2P = rt.retryModel('b', groupMemberSid).then(() => { barrier2Resolved = true })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-pro`)
  assert.equal(barrier2Resolved, false, 'retryModel barrier must wait for in-flight updateBot/applyModel to update groupMemberSid')

  releaseDmSelect()
  await Promise.all([updateP, barrier2P])
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-max`)
})

test('editBot arms retryModel and clears failover before awaiting save or post-save hooks so concurrent group retries never run on stale model', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-editbot-retry-gap-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  const selected = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
        { id: 'v4-max', name: 'v4-max' },
      ],
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async ({ sessionId, provider, model }) => {
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-flash`)

  const clearedFailover = []
  rt.clearSessionQuotaFailover = sessionId => clearedFailover.push(sessionId)

  // (a) Pause editBot right inside await rt.save() (AFTER mutating bot.model, BEFORE applyModel):
  //     concurrent retryModel('b', groupMemberSid) must see the armed retry and switch immediately!
  const origSave = rt.save.bind(rt)
  let savePaused = false
  const saveEntered = Promise.withResolvers()
  const releaseSave = Promise.withResolvers()
  rt.save = async (...args) => {
    if (!savePaused) {
      savePaused = true
      saveEntered.resolve()
      await releaseSave.promise
    }
    return origSave(...args)
  }

  const updateP = rt.updateBot('b', { model: 'deepseek/v4-pro' })
  await saveEntered.promise
  assert.ok(clearedFailover.includes(groupMemberSid), 'clearSessionQuotaFailover must run before awaiting save')

  await rt.retryModel('b', groupMemberSid)
  assert.equal(
    selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1),
    `${groupMemberSid}:deepseek/v4-pro`,
    'concurrent retryModel during editBot save await must switch groupMemberSid to v4-pro immediately',
  )

  releaseSave.resolve()
  await updateP

  // (b) If a post-save hook (permissionRestarts) throws AFTER rt.save() committed bot.model = v4-max
  //     and BEFORE applyModel() runs, retryModel('b', groupMemberSid) must still apply v4-max!
  clearedFailover.length = 0
  const permFail = Promise.withResolvers()
  rt.prepareBotPermission = async () => ({
    refresh: async () => {},
    apply: () => permFail.promise,
    dispose: () => {},
  })
  const origSaveAfter = rt.save.bind(rt)
  rt.save = async (...args) => {
    const res = await origSaveAfter(...args)
    permFail.reject(new Error('simulated post-save permission restart failure'))
    return res
  }
  await assert.rejects(
    () => rt.updateBot('b', { permission: 'full', model: 'deepseek/v4-max' }),
    /simulated post-save permission restart failure/,
  )
  assert.ok(clearedFailover.includes(groupMemberSid), 'clearSessionQuotaFailover must run before post-save hooks')
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-pro`)

  await rt.retryModel('b', groupMemberSid)
  assert.equal(
    selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1),
    `${groupMemberSid}:deepseek/v4-max`,
    'retryModel after a failed post-save editBot hook must still switch groupMemberSid to v4-max',
  )
})

test('rapid consecutive model switches (A -> B -> C) prevent an earlier in-flight applyModel pass from clearing sessionRetry or reverting group sessions to B', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-apply-epoch-abc-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  let pauseDmPro = false
  const dmProEntered = Promise.withResolvers()
  const releaseDmPro = Promise.withResolvers()
  const selected = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
        { id: 'v4-max', name: 'v4-max' },
      ],
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async ({ sessionId, provider, model }) => {
        if (pauseDmPro && sessionId === 'b' && model === 'v4-pro') {
          pauseDmPro = false
          dmProEntered.resolve()
          await releaseDmPro.promise
        }
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-flash`)

  // 1) Start switching Bot b from A (v4-flash) -> B (v4-pro), pausing Pass 1 on DM session 'b'
  //    before Pass 1 reaches groupMemberSid.
  pauseDmPro = true
  const updateB = rt.updateBot('b', { model: 'deepseek/v4-pro' })
  await dmProEntered.promise

  // 2) Before Pass 1 finishes, switch Bot b again from B (v4-pro) -> C (v4-max), pausing Pass 2
  //    inside rt.save() (AFTER roster.js armed sessionRetry for C, BEFORE Pass 2 calls applyModel).
  const origSave = rt.save.bind(rt)
  let pauseSaveMax = true
  const saveMaxEntered = Promise.withResolvers()
  const releaseSaveMax = Promise.withResolvers()
  rt.save = async (...args) => {
    if (pauseSaveMax && rt.botOf('b')?.model === 'deepseek/v4-max') {
      pauseSaveMax = false
      saveMaxEntered.resolve()
      await releaseSaveMax.promise
    }
    return origSave(...args)
  }
  const updateC = rt.updateBot('b', { model: 'deepseek/v4-max' })
  await saveMaxEntered.promise

  // 3) Release Pass 1 (v4-pro): Pass 1 MUST see bot.model !== startModel, skip writing stale v4-pro
  //    to groupMemberSid, preserve C's sessionRetry barrier, and NOT overwrite bot.appliedModel to v4-pro!
  releaseDmPro.resolve()
  await updateB
  assert.equal(
    selected.filter(s => s.startsWith(`${groupMemberSid}:`)).includes(`${groupMemberSid}:deepseek/v4-pro`),
    false,
    'superseded Pass 1 must NOT write stale v4-pro to groupMemberSid',
  )
  assert.notEqual(rt.botOf('b').appliedModel, 'deepseek/v4-pro', 'superseded Pass 1 must NOT overwrite bot.appliedModel with stale v4-pro')

  // 4) While Pass 2 is STILL paused in rt.save(), concurrent retryModel('b', groupMemberSid) must
  //    still see C's sessionRetry barrier intact and switch groupMemberSid to v4-max immediately!
  await rt.retryModel('b', groupMemberSid)
  assert.equal(
    selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1),
    `${groupMemberSid}:deepseek/v4-max`,
    'group retryModel must see C barrier preserved and switch to v4-max',
  )

  // 5) Release Pass 2 -> final state stays cleanly on v4-max.
  releaseSaveMax.resolve()
  await updateC
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-max`)
  assert.equal(rt.botOf('b').appliedModel, 'deepseek/v4-max')
})

test('retryModel re-loops and applies the model when sessionRetry record is replaced for the same model/effort before applyModel starts', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-retry-record-replace-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  let rt
  let replaceRetryOnce = false
  const selected = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => {
        if (replaceRetryOnce) {
          replaceRetryOnce = false
          // Replace the sessionRetry record object with a new record for the exact same
          // (model, effort) without advancing writeGeneration or entering inFlightApplyModels.
          rt.noteSessionModelRetry('b', groupMemberSid, true)
        }
        return [
          { id: 'v4-flash', name: 'v4-flash' },
          { id: 'v4-pro', name: 'v4-pro' },
        ]
      },
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { id: sessionId, session: { id: sessionId }, followup() {} } }),
      selectModel: async ({ sessionId, provider, model }) => {
        selected.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id
  assert.equal(selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1), `${groupMemberSid}:deepseek/v4-flash`)

  // Mutate bot.model to v4-pro and arm sessionRetry (simulating editBot before applyModel starts).
  rt.botOf('b').model = 'deepseek/v4-pro'
  rt.noteSessionModelRetry('b', groupMemberSid, false)
  rt.dropCatalog()
  replaceRetryOnce = true

  await rt.retryModel('b', groupMemberSid)
  assert.equal(replaceRetryOnce, false, 'test hook must have replaced sessionRetry record during desiredModel')
  assert.equal(
    selected.filter(s => s.startsWith(`${groupMemberSid}:`)).at(-1),
    `${groupMemberSid}:deepseek/v4-pro`,
    'retryModel must re-loop and apply v4-pro when sessionRetry record identity is replaced for the same model/effort',
  )
})

test('superseded retryModel whose guard flips false during selectOnAgent skips agent.model.select, fallback selectModel, and state overwrite', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-select-on-agent-guard-')))
  const home = join(root, 'bot')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let sessions = 0
  let groupMemberSid
  let rt
  const agentSelectCalls = []
  const controllerSelectCalls = []
  let currentGroupSelection = { provider: 'deepseek', model: 'v4-flash' }
  const pauseProResolve = Promise.withResolvers()
  const releaseProResolve = Promise.withResolvers()
  let pausedOnce = false

  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek' }],
      listModels: async () => [
        { id: 'v4-flash', name: 'v4-flash' },
        { id: 'v4-pro', name: 'v4-pro' },
        { id: 'v4-max', name: 'v4-max' },
      ],
      resolveCallConfig: async (sel) => {
        if (!pausedOnce && sel.model === 'v4-pro') {
          pausedOnce = true
          pauseProResolve.resolve()
          await releaseProResolve.promise
        }
        return sel
      },
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: home } : undefined),
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({
        agent: {
          id: sessionId,
          session: { id: sessionId },
          followup() {},
          model: {
            current: () => (sessionId === groupMemberSid ? currentGroupSelection : undefined),
            select: (sel) => {
              agentSelectCalls.push(`${sessionId}:${sel.provider}/${sel.model}`)
              if (sessionId === groupMemberSid) currentGroupSelection = { ...sel }
            },
          },
        },
      }),
      selectModel: async ({ sessionId, provider, model }) => {
        controllerSelectCalls.push(`${sessionId}:${provider}/${model}`)
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  const room = await rt.createRoom({ name: 'Pair', members: ['a', 'b'] })
  groupMemberSid = (await rt.ensureGroupMemberSession(room, rt.botOf('b'))).id
  agentSelectCalls.length = 0
  controllerSelectCalls.length = 0

  // Start retryModel targeting v4-pro; pause inside selectOnAgent's await resolveCallConfig.
  rt.botOf('b').model = 'deepseek/v4-pro'
  rt.noteSessionModelRetry('b', groupMemberSid, true)
  const retryP = rt.retryModel('b', groupMemberSid)
  await pauseProResolve.promise

  // While selectOnAgent is awaiting resolveCallConfig for v4-pro, supersede bot.model to v4-max.
  rt.botOf('b').model = 'deepseek/v4-max'
  rt.noteSessionModelRetry('b', groupMemberSid, true)
  releaseProResolve.resolve()
  await retryP

  assert.equal(
    agentSelectCalls.includes(`${groupMemberSid}:deepseek/v4-pro`),
    false,
    'superseded selectOnAgent must NOT call agent.model.select with stale v4-pro',
  )
  assert.deepEqual(
    controllerSelectCalls,
    [],
    'superseded selectOnAgent must return { superseded: true } instead of falling back to sessionController.selectModel',
  )
  assert.equal(
    agentSelectCalls.at(-1),
    `${groupMemberSid}:deepseek/v4-max`,
    'retryModel must re-loop and apply the newer v4-max selection',
  )
  assert.equal(rt.state.sessionModelSelections?.[groupMemberSid]?.resolved?.model, 'v4-max')
})
