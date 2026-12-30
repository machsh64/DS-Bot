import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installChanges } from '../src/host/changes.js'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { install as installParts } from '../src/host/parts.js'
import { install as installGroups } from '../src/host/groups.js'
import { install as installUsage } from '../src/host/usage.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { install as installMobile } from '../src/host/mobile.js'
import { install as installResume } from '../src/host/resume.js'
import { hasSessionEventsReader, readSessionEventsPage } from '../src/host/services.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'dsb-events-4244-'))
}

function registerHomeCleanup(t, dir, dispose) {
  t.after(async () => {
    try {
      await dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
}

// A sessionController with DSH master's API: events() only, no deprecated page().
function eventsOnlyController(history, calls) {
  return {
    async events(request) {
      calls.push(request)
      const events = history[request.address.sessionId] ?? []
      const all = events.filter(event =>
        (request.throughSeq === undefined || event.seq <= request.throughSeq)
        && (request.beforeSeq === undefined || event.seq < request.beforeSeq))
      const page = request.maxMessages === undefined ? all : all.slice(-request.maxMessages)
      return { records: page.map(event => ({ event })), hasMore: page.length < all.length }
    },
  }
}

const userEvent = (seq, text) => ({
  seq,
  time: seq,
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
})

test('session event readers prefer events() and fall back to page()', async () => {
  assert.equal(hasSessionEventsReader(undefined), false)
  assert.equal(hasSessionEventsReader({}), false)
  assert.equal(hasSessionEventsReader({ events() {} }), true)
  assert.equal(hasSessionEventsReader({ page() {} }), true)
  const log = []
  const both = {
    events: async () => { log.push('events'); return { records: [], hasMore: false } },
    page: async () => { log.push('page'); return { records: [], hasMore: false } },
  }
  await readSessionEventsPage(both, {}, undefined)
  assert.deepEqual(log, ['events'], 'events() wins when both exist')
  const legacy = { page: async () => { log.push('legacy-page'); return { records: [], hasMore: false } } }
  await readSessionEventsPage(legacy, {}, undefined)
  assert.deepEqual(log, ['events', 'legacy-page'])
  await assert.rejects(readSessionEventsPage({}, {}, undefined), { name: 'TypeError', message: 'sessionController.events is not a function' })
  await assert.rejects(readSessionEventsPage(undefined, {}, undefined), TypeError)
})

test('changes.js reads a cold turn through sessionController.events()', async () => {
  const calls = []
  const summary = { turn: 3, total: 1, added: 1, deleted: 0, files: [{ path: '/repo/a.js', display: 'a.js', added: 1, deleted: 0 }] }
  const ctx = {
    on() {},
    get: name => (name === 'workspaceChanges' ? { summary: id => (id === 's1' ? summary : undefined) } : undefined),
    sessionController: eventsOnlyController({ s1: [{ seq: 7, type: 'workspace/changes', data: { turn: 3 } }] }, calls),
  }
  const rt = { ctx }
  installChanges(rt)
  assert.deepEqual(await rt.turnChanges('s1'), {
    sessionId: 's1',
    seq: 7,
    turn: 3,
    total: 1,
    added: 1,
    deleted: 0,
    files: [{ path: 'a.js', added: 1, deleted: 0 }],
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].address.sessionId, 's1')
})

function partsRuntime(t, history, extra = {}) {
  const eventsCalls = []
  const home = tempHome()
  const ctx = fakeContext()
  const effects = []
  ctx.effect = (execute) => {
    const dispose = execute()
    if (typeof dispose === 'function') effects.push(dispose)
  }
  registerHomeCleanup(t, home, async () => {
    for (const dispose of effects.splice(0).reverse()) await dispose?.()
    await ctx.dispose()
  })
  const bot = { id: 'b1', name: 'B1', createdAt: 0, segments: [{ sessionId: 's1', startedAt: 0, endedAt: 1 }] }
  const rt = {
    home,
    ctx,
    config: { heldBackStartupDelayMs: null },
    state: { exchangeTurns: {} },
    chatOwners: new Map([['s2', 'b1']]),
    pastOwners: new Map([['s1', { botId: 'b1' }], ['s2', { botId: 'b1' }]]),
    roomOwners: new Map(),
    taskOwners: new Map(),
    groupOwners: new Map(),
    botOf: id => (id === 'b1' ? bot : undefined),
    chatOf: id => (id === 'b1' ? 's2' : undefined),
    roomOf: () => undefined,
    sessionOfRoom: () => undefined,
    resolveAgent: async () => undefined,
    projectScheduleContent: (sessionId, content) => content,
    btwPartCards: async () => [],
    clock: time => String(time),
    warn: (...args) => { throw new Error(args.join(' ')) },
    readOnly: () => undefined,
    save: async () => {},
    ...extra,
  }
  rt.ctx.sessionController = eventsOnlyController(history, eventsCalls)
  return { rt, ctx, effects, eventsCalls, home }
}

test('parts.js partPage and turnBefore read earlier parts through sessionController.events()', async (t) => {
  const { rt, eventsCalls } = partsRuntime(t, {
    s1: [{ seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } }, userEvent(2, 'hello')],
  })
  installParts(rt)
  const page = await rt.earlierPage('s2')
  assert.ok(page.items.some(item => item.kind === 'user' && item.text === 'hello'), JSON.stringify(page.items))
  assert.equal(eventsCalls.length, 2, 'the page read plus the turnBefore probe')
  assert.equal(eventsCalls[0].address.sessionId, 's1')
  assert.equal(eventsCalls[1].beforeSeq, 1, 'turnBefore asks DSH for the turn before the first event')
})

test('chat-index browse probes and history reads use sessionController.events()', async (t) => {
  const { rt, effects, eventsCalls } = partsRuntime(t, {
    s1: [userEvent(1, 'hello'), userEvent(2, 'world')],
  })
  installChatIndex(rt)
  const disposeIndex = effects.shift()
  installParts(rt)
  // Dispose the SQLite index so browseOwnChat takes its no-index scan path, which
  // probes the real tail cursor before paging the part.
  await disposeIndex?.()
  const browsed = await rt.browseOwnChat('b1', { partNumber: 1, beforeSeq: 2, limit: 10 })
  assert.equal(browsed.lines.length, 1)
  assert.match(browsed.lines[0], /User: hello$/)
  assert.equal(browsed.hasLater, true)
  assert.ok(eventsCalls.some(request => request.maxMessages === 1), 'the probe read asks for the tail cursor')
  assert.ok(eventsCalls.some(request => request.throughSeq === 2), 'the history scan is bounded by the probed cursor')
})

function groupsRuntime(t, history) {
  const eventsCalls = []
  const home = tempHome()
  const ctx = fakeContext()
  registerHomeCleanup(t, home, () => ctx.dispose())
  const kept = []
  const warnings = []
  const bot = { id: 'b1', name: 'B1' }
  const room = { id: 'r1', name: 'G', createdAt: 0, seq: 2, log: [] }
  const rt = {
    home,
    ctx,
    config: {},
    state: { bots: { b1: bot }, rooms: { r1: room } },
    roomProgress: new Map(),
    teamTools: [],
    botOf: id => (id === 'b1' ? bot : undefined),
    roomOf: id => (id === 'r1' ? room : undefined),
    sessionOfRoom: () => 's1',
    chatOf: () => 's1',
    resolveAgent: async () => ({ session: { seq: 3 } }),
    readOnly: () => undefined,
    save: async () => {},
    warn: (...args) => warnings.push(args.join(' ')),
    ledger: {
      importer() {},
      records: () => kept,
      after: () => [],
      prepend: (_book, lines) => { kept.unshift(...lines); return lines.length },
      written: async () => {},
      record: () => undefined,
    },
  }
  rt.ctx.sessionController = eventsOnlyController(history, eventsCalls)
  return { rt, kept, warnings, eventsCalls }
}

test('groups.js backfill reads the room Session through sessionController.events()', async (t) => {
  const { rt, kept, warnings, eventsCalls } = groupsRuntime(t, { s1: [userEvent(1, 'one'), userEvent(2, 'two')] })
  installGroups(rt)
  await rt.backfillGroupLog('r1', 0)
  assert.deepEqual(kept.map(line => [line.seq, line.text]), [[1, 'one'], [2, 'two']])
  assert.deepEqual(warnings, [])
  assert.equal(eventsCalls.length, 1)
  assert.equal(eventsCalls[0].address.sessionId, 's1')
})

function adapterRuntime(t, history) {
  const eventsCalls = []
  const home = tempHome()
  const ctx = fakeContext()
  registerHomeCleanup(t, home, () => ctx.dispose())
  const warnings = []
  const rt = {
    home,
    ctx,
    config: {},
    state: {},
    readOnly: () => undefined,
    save: async () => {},
    warn: (...args) => warnings.push(args.join(' ')),
  }
  rt.ctx.sessionController = eventsOnlyController(history, eventsCalls)
  return { rt, warnings, eventsCalls }
}

test('dsh-adapter delivery status reads a cold Session through sessionController.events()', async (t) => {
  const { rt, eventsCalls, warnings } = adapterRuntime(t, {
    s1: [{ seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } }, userEvent(2, 'hello')],
  })
  installAdapter(rt)
  const status = await rt.queryDeliveryStatus('s1', {}, {})
  assert.ok(['ok', 'not_found'].includes(status.status), JSON.stringify(status))
  assert.deepEqual(warnings, [])
  assert.ok(eventsCalls.length >= 1)
  assert.equal(eventsCalls[0].address.sessionId, 's1')
})

function usageRuntime(t, history) {
  const eventsCalls = []
  const home = tempHome()
  const ctx = fakeContext()
  registerHomeCleanup(t, home, () => ctx.dispose())
  const warnings = []
  const state = { bots: {}, rooms: {} }
  const projections = async () => ({ asOfSeq: 2 })
  const controller = {
    ...eventsOnlyController(history, eventsCalls),
    projections,
    list: async () => ({ items: [{ sessionId: 's1', updatedAt: 1 }] }),
  }
  const rt = {
    home,
    ctx,
    config: { usageTurnSyncDelayMs: 0, usageViewWaitMs: 50 },
    state,
    load: async () => {},
    readOnly: () => undefined,
    save: async () => {},
    cachedCatalog: () => [],
    botOf: () => undefined,
    roomOf: () => undefined,
    chatOf: () => undefined,
    isRetiring: () => false,
    warn: (...args) => warnings.push(args.join(' ')),
  }
  rt.ctx.sessionController = controller
  return { rt, warnings, eventsCalls }
}

test('usage.js scans Sessions through sessionController.events()', async (t) => {
  const { rt, warnings, eventsCalls } = usageRuntime(t, {
    s1: [userEvent(0, 'hello'), { seq: 1, time: 1, type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } } }],
  })
  installUsage(rt)
  await rt.usageView()
  assert.deepEqual(warnings, [])
  assert.ok(eventsCalls.length >= 1)
  assert.equal(eventsCalls[0].address.sessionId, 's1')
})

function mobileRuntime(t, history) {
  const eventsCalls = []
  const home = tempHome()
  const ctx = fakeContext({ services: { attachments: fakeAttachments() } })
  registerHomeCleanup(t, home, () => ctx.dispose())
  const warnings = []
  const bot = { id: 'b1', name: 'B1', segments: [] }
  const rt = {
    home,
    ctx,
    config: {},
    state: { bots: { b1: bot }, rooms: {} },
    chatOwners: new Map([['s1', 'b1']]),
    pastOwners: new Map(),
    roomOwners: new Map(),
    taskOwners: new Map(),
    groupOwners: new Map(),
    botOf: id => (id === 'b1' ? bot : undefined),
    roomOf: () => undefined,
    partsOf: () => [],
    resolveAgent: async () => undefined,
    resolveLiveAgent: async () => undefined,
    live: new Map(),
    warn: (...args) => warnings.push(args.join(' ')),
  }
  rt.ctx.sessionController = eventsOnlyController(history, eventsCalls)
  return { rt, warnings, eventsCalls }
}

test('mobile image reads a Session through sessionController.events()', async (t) => {
  const { rt, eventsCalls, warnings } = mobileRuntime(t, { s1: [userEvent(1, 'hello')] })
  installMobile(rt)
  await assert.rejects(rt.mobileEndpoint('image', { sessionId: 's1', attachmentId: 'missing' }), /Unknown attachment/)
  assert.deepEqual(warnings, [])
  assert.ok(eventsCalls.length >= 1)
  assert.equal(eventsCalls[0].address.sessionId, 's1')
})

test('resume foreground recovery reads a Session through sessionController.events()', async (t) => {
  const { rt, eventsCalls } = partsRuntime(t, { s1: [{ seq: 1, time: 1, type: 'turn/end', data: { reason: { kind: 'stop' } } }] })
  installChatIndex(rt)
  installResume(rt)
  const coordDb = {
    readonly: false,
    isClosed: () => false,
    importLegacyState() {},
    getForegroundWork: botId => (botId === 'b1' ? { workId: 'w1', status: 'idle', meta: { directTurn: { sessionId: 's1', turn: 1 } } } : undefined),
    listWorks: () => [],
    listWorksBySessionId: () => [],
    listWaits: () => [],
    listCalls: () => [],
    listInbox: () => [],
    listInterruptedWorks: () => [],
    getWork: () => undefined,
    getWorkBySessionId: () => undefined,
    transaction: run => run(),
    sweepStarvedWaitingWorks: () => [],
    unstarveWaitingWork() {},
    noteForegroundTurn() {},
    rebindSession() {},
    receiveMessage() {},
    settleWork() {},
    pauseWork: () => ({ work: {} }),
    reconcileDeliveryStatus: () => ({ action: 'noop' }),
    requeueInterruptedWork() {},
    ensureForegroundWork: () => ({ work: { workId: 'w1', sessionId: 's1' } }),
    resolveWait() {},
  }
  rt.coordDb = coordDb
  rt.live = new Map()
  rt.load = async () => {}
  rt.chatOf = id => (id === 'b1' ? 's1' : undefined)
  rt.state = { bots: { b1: { id: 'b1', name: 'B1', sessions: ['s1'] } }, rooms: {}, works: {}, roomBatches: {}, roomReports: {} }
  await rt.adoptLiveWork()
  assert.ok(eventsCalls.length >= 1, 'foreground recovery read the Session history')
  assert.equal(eventsCalls[0].address.sessionId, 's1')
})
