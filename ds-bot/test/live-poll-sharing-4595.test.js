import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTeamPull, createTeamStore } from '../src/client/team-core/index.js'

function makeStorage() {
  const map = new Map()
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: k => { map.delete(k) },
  }
}

function makeRosterResponse(liveKey, overrides = {}) {
  return {
    revision: 1,
    modelsKey: 'm1',
    liveKey,
    bots: [
      { id: 'bot-a', sessionId: 'bot-a-p1', parts: ['bot-a-p1'] },
      { id: 'bot-b', sessionId: 'bot-b-p1', parts: ['bot-b-p1'] },
      { id: 'bot-c', sessionId: 'bot-c-p1', parts: ['bot-c-p1'] },
    ],
    rooms: [{ id: 'room-1', sessionId: 'room-1-p1', ownParts: ['room-1-p1'], members: ['bot-a', 'bot-b'] }],
    agents: [],
    sections: [],
    activity: { 'bot-a': 'thinking', 'bot-b': 'idle', 'bot-c': 'idle' },
    work: {
      bots: {
        'bot-a': { tool: 'read', said: 'reading', since: 100 },
        'bot-b': { tool: 'bash', said: 'testing', since: 101 },
        'bot-c': { tool: 'grep', said: 'searching', since: 102 },
      },
      agents: { 'agent-1': { tool: 'read' } },
      rooms: { 'room-1': [{ botId: 'bot-a', tool: 'read', since: 100 }] },
      delegations: { 'room-1': [{ id: 'd-1', botId: 'bot-b', status: 'running', startedAt: 100 }] },
      activeRooms: ['room-1'],
      approvals: [],
      waiting: {
        'bot-a': [{ id: 'w-1', name: 'bot-b', at: 100 }],
        'bot-b': [{ id: 'w-2', name: 'bot-c', at: 101 }],
      },
      paused: [],
      turns: { 'bot-a-p1': 100, 'bot-b-p1': 101 },
      steered: {},
      canBackground: { 'bot-a-p1': true },
    },
    computerLive: {
      bots: {
        'bot-a': { level: 'background', state: 'idle', steps: [{ id: 1, title: 'step 1' }] },
        'bot-b': { level: 'background', state: 'idle', steps: [{ id: 2, title: 'step 2' }] },
      },
      asks: { 'ask-1': { callId: 'c-1', status: 'open' } },
      holds: { 'bot-a': { reason: 'none' } },
    },
    memoryNews: {
      'bot-a': { at: 10, summary: 'alpha' },
      'bot-b': { at: 20, summary: 'beta' },
    },
    sessionQueues: {
      'bot-a-p1': [{ id: 'q-1', text: 'first' }],
      'bot-b-p1': [],
    },
    botTails: {
      'bot-a': { lastAt: 100, preview: 'Hello A' },
      'bot-b': { lastAt: 200, preview: 'Hello B' },
    },
    ...overrides,
  }
}

test('Issue #4595: single-Bot live updates preserve references for untouched Bots and sub-maps while catching nested edits and removals', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const responses = [makeRosterResponse('lk-1')]
  const { pull } = createTeamPull({ call: async () => responses.shift(), store, storage })

  assert.equal(await pull(), true)
  const act1 = store.activity.getSnapshot()
  const work1 = store.work.getSnapshot()
  const comp1 = store.computer.getSnapshot()

  // Update only bot-b's nested work.bots entry, bot-b's activity, and bot-b's nested computerLive step.
  const next2 = makeRosterResponse('lk-2', { unchanged: true })
  next2.work.bots['bot-b'].said = 'nested edit'
  next2.activity['bot-b'] = 'running'
  next2.computerLive.bots['bot-b'].steps[0].title = 'updated step'
  responses.push(next2)
  assert.equal(await pull(), true)

  const act2 = store.activity.getSnapshot()
  const work2 = store.work.getSnapshot()
  const comp2 = store.computer.getSnapshot()

  // Updated entries reflect nested changes.
  assert.equal(act2['bot-b'], 'running')
  assert.equal(work2.bots['bot-b'].said, 'nested edit')
  assert.equal(comp2.bots['bot-b'].steps[0].title, 'updated step')

  // Untouched sibling entries and untouched sub-maps keep exact object references.
  assert.equal(work2.bots['bot-a'], work1.bots['bot-a'])
  assert.equal(work2.bots['bot-c'], work1.bots['bot-c'])
  assert.equal(work2.agents, work1.agents)
  assert.equal(work2.rooms, work1.rooms)
  assert.equal(work2.delegations, work1.delegations)
  assert.equal(work2.activeRooms, work1.activeRooms)
  assert.equal(work2.approvals, work1.approvals)
  assert.equal(work2.waiting, work1.waiting)
  assert.equal(work2.paused, work1.paused)
  assert.equal(work2.turns, work1.turns)
  assert.equal(work2.steered, work1.steered)
  assert.equal(work2.canBackground, work1.canBackground)
  assert.equal(comp2.bots['bot-a'], comp1.bots['bot-a'])
  assert.equal(comp2.asks, comp1.asks)
  assert.equal(comp2.holds, comp1.holds)
  assert.equal(act2['bot-a'], act1['bot-a'])

  // Removing a Bot drops it cleanly while preserving remaining references.
  const next3 = makeRosterResponse('lk-3', { unchanged: true })
  next3.work.bots['bot-b'].said = 'nested edit'
  next3.activity['bot-b'] = 'running'
  next3.computerLive.bots['bot-b'].steps[0].title = 'updated step'
  delete next3.activity['bot-c']
  delete next3.work.bots['bot-c']
  delete next3.computerLive.bots['bot-b']
  responses.push(next3)
  assert.equal(await pull(), true)

  const act3 = store.activity.getSnapshot()
  const work3 = store.work.getSnapshot()
  const comp3 = store.computer.getSnapshot()
  assert.equal(Object.hasOwn(act3, 'bot-c'), false)
  assert.equal(Object.hasOwn(work3.bots, 'bot-c'), false)
  assert.equal(Object.hasOwn(comp3.bots, 'bot-b'), false)
  assert.equal(work3.bots['bot-a'], work1.bots['bot-a'])
  assert.equal(work3.bots['bot-b'], work2.bots['bot-b'])
  assert.equal(comp3.bots['bot-a'], comp1.bots['bot-a'])
})

test('Issue #4595: existing botTails-only churn updates previews without resetting poll backoff, while cold tails and urgent fields still return true', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const responses = [makeRosterResponse('lk-1')]
  const { pull } = createTeamPull({ call: async () => responses.shift(), store, storage })

  assert.equal(await pull(), true)

  // Updating preview/lastAt on an already-known Bot updates roster.botTails but returns false.
  const tailsOnly = makeRosterResponse('lk-2', { unchanged: true })
  tailsOnly.botTails['bot-a'] = { lastAt: 105, preview: 'Background preview update' }
  responses.push(tailsOnly)
  assert.equal(await pull(), false, 'existing botTails-only churn must not reset poll backoff')
  assert.equal(store.roster.getSnapshot().botTails['bot-a'].preview, 'Background preview update')

  // First-time cold tail for a new Bot key still returns true.
  const coldTail = makeRosterResponse('lk-3', { unchanged: true })
  coldTail.botTails['bot-a'] = { lastAt: 105, preview: 'Background preview update' }
  coldTail.botTails['bot-c'] = { lastAt: 300, preview: 'First tail for C' }
  responses.push(coldTail)
  assert.equal(await pull(), true, 'first-time tail for a previously unseen Bot should wake polling')
  assert.equal(store.roster.getSnapshot().botTails['bot-c'].preview, 'First tail for C')

  // Any approval change still returns true immediately.
  const approvalChange = makeRosterResponse('lk-4', { unchanged: true })
  approvalChange.botTails = structuredClone(coldTail.botTails)
  approvalChange.work.approvals = [{ id: 'ap-1', botId: 'bot-a' }]
  responses.push(approvalChange)
  assert.equal(await pull(), true, 'approval changes must reset poll backoff immediately')
  assert.equal(store.work.getSnapshot().approvals.length, 1)

  // Non-tail roster live field change (readOnly) still returns true immediately.
  const readOnlyChange = makeRosterResponse('lk-5', { unchanged: true, readOnly: 'held by another window' })
  readOnlyChange.botTails = structuredClone(coldTail.botTails)
  readOnlyChange.work.approvals = [{ id: 'ap-1', botId: 'bot-a' }]
  responses.push(readOnlyChange)
  assert.equal(await pull(), true, 'readOnly changes must reset poll backoff immediately')
  assert.equal(store.roster.getSnapshot().readOnly, 'held by another window')
})

test('Issue #4595: sessionQueues reuses unchanged references, passes undefined through, and resets on reset()', async () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  const seenQueues = []
  const responses = [makeRosterResponse('lk-1')]
  const { pull, reset } = createTeamPull({
    call: async () => responses.shift(),
    store,
    storage,
    onLiveValue: value => seenQueues.push(value.sessionQueues),
  })

  await pull()
  const q1 = seenQueues.at(-1)
  assert.ok(q1 !== undefined)

  // Only bot-a's tail changes; sessionQueues is deeply identical and must keep its exact reference.
  const next2 = makeRosterResponse('lk-2', { unchanged: true })
  next2.botTails['bot-a'] = { lastAt: 110, preview: 'New tail' }
  responses.push(next2)
  assert.equal(await pull(), false)
  assert.equal(seenQueues.at(-1), q1, 'unchanged sessionQueues must reuse exact reference')

  // Only bot-b-p1 queue changes; bot-a-p1 array reference stays identical.
  const next3 = makeRosterResponse('lk-3', { unchanged: true })
  next3.botTails = structuredClone(next2.botTails)
  next3.sessionQueues['bot-b-p1'] = [{ id: 'q-2', text: 'second' }]
  responses.push(next3)
  assert.equal(await pull(), true)
  const q3 = seenQueues.at(-1)
  assert.notEqual(q3, q1)
  assert.equal(q3['bot-a-p1'], q1['bot-a-p1'])
  assert.equal(q3['bot-b-p1'][0].text, 'second')

  // Remote poll omitting sessionQueues still passes undefined through.
  const next4 = makeRosterResponse('lk-4', { unchanged: true })
  delete next4.sessionQueues
  responses.push(next4)
  await pull()
  assert.equal(seenQueues.at(-1), undefined)

  // After reset(), the next pull returns a fresh object (no stale cached reference).
  reset()
  const next5 = makeRosterResponse('lk-5', { unchanged: true })
  responses.push(next5)
  await pull()
  assert.notEqual(seenQueues.at(-1), q3)
})

test('Issue #4595: noteMemoryNews avoids redundant broadcasts on equal data and preserves unchanged Bot entries', () => {
  const storage = makeStorage()
  const store = createTeamStore({ storage })
  let notifications = 0
  store.memoryNews.subscribe(() => { notifications += 1 })

  const initial = { 'bot-a': { at: 10, summary: 'alpha' }, 'bot-b': { at: 20, summary: 'beta' } }
  assert.equal(store.noteMemoryNews(initial), true)
  assert.equal(notifications, 1)
  const snap1 = store.memoryNews.getSnapshot()

  // Deeply identical payload emits zero notifications.
  assert.equal(store.noteMemoryNews({ 'bot-a': { at: 10, summary: 'alpha' }, 'bot-b': { at: 20, summary: 'beta' } }), false)
  assert.equal(notifications, 1)

  // Changing bot-b keeps bot-a's exact object reference.
  assert.equal(store.noteMemoryNews({ 'bot-a': { at: 10, summary: 'alpha' }, 'bot-b': { at: 25, summary: 'beta updated' } }), true)
  assert.equal(notifications, 2)
  const snap2 = store.memoryNews.getSnapshot()
  assert.equal(snap2['bot-a'], snap1['bot-a'])
  assert.equal(snap2['bot-b'].summary, 'beta updated')
})
