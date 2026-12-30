import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createTeamStore } from '../src/client/team-core/store.js'
import { teamActions } from '../src/client/team-core/actions.js'
import { orderedTeamEntries, teamActivityStampsJson } from '../src/client/sidebar-order.js'
import { mainViewSessionOf } from '../src/client/text.js'
import { install as installSessionPool } from '../src/host/session-pool.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const requireFromHarness = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))
const { JSDOM } = requireFromHarness('jsdom')
const React = requireFromHarness('react')
const ReactDOM = requireFromHarness('react-dom')
const { createRoot } = requireFromHarness('react-dom/client')
const { act } = React
const { createElement: h, useLayoutEffect, useState, useSyncExternalStore } = React

const flushMicrotasks = () => new Promise(resolve => setImmediate(resolve))

async function loadTurnProcessCell() {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { TurnProcessCell } from './src/client/cells.js'",
      resolveDir: PLUGIN,
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const mod = { exports: {} }
  const req = (spec) => {
    if (spec === 'react') return React
    if (spec === 'react-dom') return ReactDOM
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
    throw new Error(`unexpected require: ${spec}`)
  }
  runInNewContext(`(function(require, module, exports) {\n${outputFiles[0].text}\n})`, {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    Date,
    Intl,
    Math,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Symbol,
    JSON,
    RegExp,
    Error,
    TypeError,
    get window() { return globalThis.window },
    get document() { return globalThis.document },
    get MutationObserver() { return globalThis.window?.MutationObserver },
  })(req, mod, mod.exports)
  return mod.exports.TurnProcessCell
}

function makeStorage() {
  const map = new Map()
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    clear: () => { map.clear() },
  }
}

async function withDom(run) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    HTMLElement: globalThis.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true })
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const root = createRoot(dom.window.document.getElementById('root'))
  try {
    await run({ dom, root })
  } finally {
    await act(async () => { root.unmount() })
    dom.window.close()
    globalThis.window = prev.window
    globalThis.document = prev.document
    Object.defineProperty(globalThis, 'navigator', { value: prev.navigator, configurable: true, writable: true })
    globalThis.HTMLElement = prev.HTMLElement
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT
  }
}

test('noteCards and noteHeldCard coalesce 80 layout-effect registrations without triggering React #185 (#4162)', async () => {
  const store = createTeamStore({ storage: makeStorage() })
  const actions = teamActions({ call: async () => ({}), after: p => p, partFor: id => id, ...store })
  let cardBroadcasts = 0
  let heldBroadcasts = 0
  const offCards = store.cards.subscribe(() => { cardBroadcasts += 1 })
  const offHeld = store.heldCards.subscribe(() => { heldBroadcasts += 1 })

  try {
    await withDom(async ({ root }) => {
      const ids = Array.from({ length: 80 }, (_, i) => `call-${i}`)
      let observedCardCount = 0
      let observedHeldCount = 0

      function CardCell({ id }) {
        useLayoutEffect(() => {
          actions.noteCards('s-long', [id], 1)
          actions.noteHeldCard('s-long', 'view', id, 1)
          return () => {
            actions.noteCards('s-long', [id], -1)
            actions.noteHeldCard('s-long', 'view', id, -1)
          }
        }, [id])
        return null
      }

      function DockObserver() {
        const cards = useSyncExternalStore(store.cards.subscribe, store.cards.getSnapshot, store.cards.getSnapshot)
        const held = useSyncExternalStore(store.heldCards.subscribe, store.heldCards.getSnapshot, store.heldCards.getSnapshot)
        observedCardCount = Object.keys(cards['s-long'] ?? {}).length
        observedHeldCount = Object.keys(held['s-long'] ?? {}).length
        return h('div', { 'data-count': observedCardCount })
      }

      function App({ mounted }) {
        return h('div', null,
          h(DockObserver),
          mounted ? ids.map(id => h(CardCell, { key: id, id })) : null,
        )
      }

      await act(async () => {
        root.render(h(App, { mounted: true }))
        await flushMicrotasks()
      })

      assert.equal(Object.keys(store.cards.getSnapshot()['s-long'] ?? {}).length, 80)
      assert.equal(Object.keys(store.heldCards.getSnapshot()['s-long'] ?? {}).length, 80)
      assert.equal(observedCardCount, 80)
      assert.equal(observedHeldCount, 80)
      assert.equal(cardBroadcasts, 1, 'all 80 noteCards calls in one commit must coalesce to 1 broadcast')
      assert.equal(heldBroadcasts, 1, 'all 80 noteHeldCard calls in one commit must coalesce to 1 broadcast')

      await act(async () => {
        root.render(h(App, { mounted: false }))
        await flushMicrotasks()
      })

      assert.equal(Object.keys(store.cards.getSnapshot()['s-long'] ?? {}).length, 0)
      assert.equal(Object.keys(store.heldCards.getSnapshot()['s-long'] ?? {}).length, 0)
      assert.equal(observedCardCount, 0)
      assert.equal(observedHeldCount, 0)
      assert.equal(cardBroadcasts, 2, 'all 80 unmount noteCards calls must coalesce to 1 broadcast')
      assert.equal(heldBroadcasts, 2, 'all 80 unmount noteHeldCard calls must coalesce to 1 broadcast')
    })
  } finally {
    offCards()
    offHeld()
  }
})

test('noteLive coalesces burst updates across 37 Bots into a single microtask notification (#4162)', async () => {
  const store = createTeamStore({ storage: makeStorage() })
  const actions = teamActions({ call: async () => ({}), after: p => p, partFor: id => id, ...store })
  let notifications = 0
  const off = store.live.subscribe(() => { notifications += 1 })
  try {
    for (let i = 0; i < 37; i += 1) {
      actions.noteLive(`bot-${i}`, 'tool', { label: 'Working', state: 'tool' })
    }
    assert.equal(Object.keys(store.live.getSnapshot()).length, 37)
    assert.equal(notifications, 0, 'notifications stay batched until microtask flush')
    await flushMicrotasks()
    assert.equal(notifications, 1, '37 noteLive calls must coalesce into 1 notification')
  } finally {
    off()
  }
})

test('TurnProcessCell guards non-settling setOpen(true) against infinite re-render loops (#4162)', async () => {
  const TurnProcessCell = await loadTurnProcessCell()
  await withDom(async ({ root }) => {
    let setOpenCalls = 0
    let setForceTick
    let setOpenState
    let setTurnNum

    function Harness() {
      const [, forceTick] = useState(0)
      const [isOpen, setIsOpen] = useState(false)
      const [turnNum, setTurn] = useState(1)
      setForceTick = forceTick
      setOpenState = setIsOpen
      setTurnNum = setTurn
      // Fresh object identity on every render, matching DSH session projections.
      const turnProcess = {
        foldable: true,
        open: isOpen,
        setOpen: (next) => {
          if (next === true) {
            setOpenCalls += 1
            // Simulate a host/adapter that re-renders without flipping `open` to true.
            forceTick(n => n + 1)
          }
        },
      }
      return h(TurnProcessCell, {
        node: { key: `k-${turnNum}`, location: { turn: { turn: turnNum, start: { time: 1000 } } } },
        sessionId: 's-1',
        turnProcess,
        useRoster: sel => sel({ exchangeTurns: {} }),
        useUi: sel => sel({ visits: {} }),
        useTurnClock: sel => sel({}),
        actions: { noteTurnTime() {} },
      })
    }

    await act(async () => { root.render(h(Harness)) })
    assert.equal(setOpenCalls, 1, 'must call setOpen(true) once and not loop when open stays false')

    // Re-rendering with a fresh turnProcess object while still closed must not re-fire.
    await act(async () => { setForceTick(n => n + 1) })
    assert.equal(setOpenCalls, 1)

    // Once genuinely opened and later collapsed again, it may reopen once.
    await act(async () => { setOpenState(true) })
    await act(async () => { setOpenState(false) })
    assert.equal(setOpenCalls, 2)

    // Switching to another turn opens that turn once.
    await act(async () => { setTurnNum(2) })
    assert.equal(setOpenCalls, 3)
  })
})

test('teamActivityStampsJson ignores non-sidebar sessions while preserving exact team order (#4162)', () => {
  const bots = Array.from({ length: 37 }, (_, i) => ({
    id: `bot-${i}`,
    name: `Bot ${i}`,
    sessionId: `part-bot-${i}`,
  }))
  const rooms = Array.from({ length: 5 }, (_, i) => ({
    id: `room-${i}`,
    name: `Room ${i}`,
    sessionId: `part-room-${i}`,
  }))
  const agents = [{ id: 'agent-1', name: 'DSH Agent', sessions: ['agent-s1', 'agent-s2'] }]
  const roster = { mainBotId: 'bot-0', bots, rooms, agents, sections: [], botTails: {} }

  const byId = {}
  const ids = []
  const add = (id, updatedAt) => { ids.push(id); byId[id] = { id, updatedAt } }
  for (let i = 0; i < bots.length; i += 1) add(`part-bot-${i}`, 1000 + i * 10)
  for (let i = 0; i < rooms.length; i += 1) add(`part-room-${i}`, 2000 + i * 10)
  add('agent-s1', 1500)
  add('agent-s2', 2500)
  // 190 archived parts, subagents, and background task sessions not shown in sidebar order.
  for (let i = 0; i < 190; i += 1) add(`archived-${i}`, 5000 + i)

  const list1 = { ids, byId }
  const json1 = teamActivityStampsJson(roster, list1)
  const stamps1 = JSON.parse(json1)
  assert.equal(stamps1['part-bot-0'], undefined, 'main Bot is excluded from sidebar order list')
  assert.equal(stamps1['archived-0'], undefined, 'archived/unrelated sessions are excluded')
  assert.equal(
    orderedTeamEntries(roster, id => stamps1[id]).map(e => e.item.id).join(','),
    orderedTeamEntries(roster, id => byId[id]?.updatedAt).map(e => e.item.id).join(','),
  )

  // Mutating archived sessions and the Main Bot must produce the exact same serialized key.
  const byId2 = {
    ...byId,
    'part-bot-0': { id: 'part-bot-0', updatedAt: 999_999 },
    'archived-42': { id: 'archived-42', updatedAt: 999_999 },
    'subagent-new': { id: 'subagent-new', updatedAt: 999_999 },
  }
  const list2 = { ids: [...ids, 'subagent-new'], byId: byId2 }
  assert.equal(teamActivityStampsJson(roster, list2), json1)

  // Updating a visible non-main Bot changes the key immediately.
  const byId3 = { ...byId, 'part-bot-5': { id: 'part-bot-5', updatedAt: 888_888 } }
  assert.notEqual(teamActivityStampsJson(roster, { ids, byId: byId3 }), json1)
})

test('mainViewSessionOf finds the main-view session without array allocation (#4162)', () => {
  assert.equal(mainViewSessionOf(undefined), undefined)
  assert.equal(mainViewSessionOf({ byId: {} }), undefined)
  const list = {
    ids: ['s1', 's2', 's3'],
    byId: {
      s1: { id: 's1', retainedBy: { mainView: 0 } },
      s2: { id: 's2', retainedBy: { mainView: 1 }, blank: true },
      s3: { id: 's3', retainedBy: {} },
    },
  }
  assert.equal(mainViewSessionOf(list), list.byId.s2)
})

test('session-pool cleanup tolerates synchronous void handle.dispose() without TypeError (#4162)', async () => {
  const flushErr = new Error('disk full')
  let disposed = 0
  const agents = {
    list: () => [],
    get: () => undefined,
    create: async () => ({
      agent: { id: 's-new', session: { id: 's-new' } },
      // Deliberately returns undefined (sync void) instead of a Promise.
      dispose: () => { disposed += 1 },
    }),
    resume: async () => { throw new Error('unused') },
  }
  const ctx = {
    sessionController: {},
    get(name) {
      if (name === 'sessions') return { flush: async () => { throw flushErr } }
      if (name === 'agents') return agents
      if (name === 'sessionQuery') return { observeSession: async () => ({}) }
      if (name === 'agentDefaultModel') return { currentSelection: () => undefined }
      return undefined
    },
    on() { return () => {} },
    effect() {},
  }
  const rt = {
    ctx,
    home: '/tmp/dsb-test-unused',
    warn() {},
  }
  installSessionPool(rt)
  await assert.rejects(
    () => rt.createManagedSession({ cwd: '/tmp' }),
    err => err === flushErr,
    'must rethrow original flush error rather than TypeError on undefined.catch',
  )
  assert.equal(disposed, 1)
})
