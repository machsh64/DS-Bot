// Issue #4162 edge coverage for the Team (Bot) transcript hot paths:
// 1. Derived turn-outline / turn-clock caches must invalidate when the outline is
//    appended or updated in place, when hidden exchange turns change, and when the
//    turn clock snapshot is replaced.
// 2. N trigger cells (including relayed peers and the unread opening) share one scan
//    per snapshot instead of scanning the turn clock N times.
// 3. Unsettled group_relay rows share one room-progress poller per room, keep the
//    exponential backoff / 1000ms reset, and clear their timer when the last row
//    unmounts; rows naming the same range share an in-flight group-rows request and
//    separate actions objects never share state.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')
const flush = () => new Promise(resolve => setImmediate(resolve))

function makeStorage() {
  const map = new Map()
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    clear: () => { map.clear() },
  }
}

async function loadCells() {
  const bundled = await build({
    stdin: {
      contents: "export { TriggerCell, ToolCell, openingTurn } from './src/client/cells.js'",
      resolveDir: dirname(dirname(fileURLToPath(import.meta.url))),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
  Object.defineProperty(dom.window.document, 'hidden', { value: false, configurable: true })
  const mod = { exports: {} }
  let effects = []
  const sets = []
  const timers = new Map()
  let timerSeq = 0
  const react = {
    Component: class {},
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    createContext: (initial) => {
      const ctx = { value: initial }
      ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
      return ctx
    },
    useContext: ctx => ctx.value,
    useId: () => 'test-id',
    useCallback: fn => fn,
    useMemo: make => make(),
    useRef: initial => ({ current: initial }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, value => { sets.push(value) }],
    useEffect: effect => { effects.push(effect) },
    useLayoutEffect: effect => { effects.push(effect) },
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  const platform = {
    react,
    'react-dom': { createPortal: node => node },
    '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: ({ text }) => text, writeClipboard: () => Promise.resolve(true) },
  }
  const vmSandbox = {
    module: mod,
    exports: mod.exports,
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    localStorage: makeStorage(),
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
    URL,
    URLSearchParams,
    TextEncoder,
    Blob,
    queueMicrotask,
    setImmediate,
    setTimeout: (fn, ms) => {
      const id = (timerSeq += 1)
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout: (id) => { timers.delete(id) },
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    AbortController,
    AbortSignal,
    btoa,
    atob,
    console,
    require: (name) => {
      if (name in platform) return platform[name]
      throw new Error(`unexpected require ${name}`)
    },
  }
  runInNewContext(bundled.outputFiles[0].text, vmSandbox)
  return {
    exports: mod.exports,
    sets,
    timers,
    clearEffects: () => { effects = [] },
    mount() {
      const cleanups = effects.map(effect => effect()).filter(cleanup => typeof cleanup === 'function')
      effects = []
      return () => { for (const cleanup of cleanups) cleanup() }
    },
    async fireTimers() {
      const current = Array.from(timers.entries())
      for (const [id, timer] of current) {
        if (!timers.has(id)) continue
        timers.delete(id)
        timer.fn()
      }
      await flush()
    },
  }
}

function hasClass(node, className) {
  if (node === null || node === undefined || typeof node === 'boolean') return false
  if (Array.isArray(node)) return node.some(child => hasClass(child, className))
  if (typeof node !== 'object') return false
  if (String(node.props?.className ?? '').split(/\s+/).includes(className)) return true
  return hasClass(node.props?.children, className)
}

const find = (node, match) => {
  if (Array.isArray(node)) return node.map(child => find(child, match)).find(Boolean)
  if (!node || typeof node !== 'object') return undefined
  return match(node) ? node : find(node.props?.children, match)
}

const text$ = value => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
const call = (name, callId, { args = {}, content = '', subCalls = [], running = false, isError = false } = {}) => (running
  ? { phase: 'start', name, callId, argsRaw: JSON.stringify(args), subCalls, turn: 0 }
  : { kind: 'tool-result', name, callId, call: { name, argsRaw: JSON.stringify(args) }, content: text$(content), isError, subCalls })
const program = (subCalls, over = {}) => call('run_code', 'program', { subCalls, ...over })

const writer = { id: 'writer', name: 'Writer', color: 'blue' }
const chief = { id: 'chief', name: 'Chief', color: 'green' }
const room = { id: 'room', name: 'Ops', members: ['writer', 'chief'], admin: 'chief' }
const team = (over = {}) => ({
  bots: [writer, chief],
  byId: { writer, chief },
  rooms: [room],
  roomsById: { room },
  exchangeTurns: {},
  questions: {},
  secretRequests: {},
  secrets: [],
  ...over,
})
const toolProps = (root, { sessionId = 'room', roster = team(), actions = {}, turn = 1 } = {}) => ({
  node: { key: 'node', data: { root }, location: { turn: { turn } } },
  sessionId,
  openFile: undefined,
  useRoster: select => select(roster),
  useUi: select => select({ reactions: {}, visits: {} }),
  actions,
  useHeldCards: select => select({}),
})
function relayElement(env, callId, actions, { content, running = false, sessionId = 'room' } = {}) {
  const root = running
    ? program([call('group_relay', callId, { running: true })], { running: true })
    : call('group_relay', callId, { content })
  const tree = env.exports.ToolCell(toolProps(root, { sessionId, actions, roster: team() }))
  const relay = find(tree, node => node.type?.name === 'GroupReplies')
  assert.ok(relay, `GroupReplies element for ${callId}`)
  return relay
}

test('outline append/update, hidden-turn change and a replaced turnClock invalidate the cached order/opening (#4162)', async () => {
  const env = await loadCells()
  const sessionId = 's1'
  let outline = []
  let roster = { bots: [], byId: { s1: { id: 'b1', name: 'A' } }, rooms: [], roomsById: {}, exchangeTurns: { s1: [2] }, prefs: {}, closedCards: {} }
  let turns = { 1: { first: 1000 } }
  const visit = { seen: 0, entered: 5000 }
  const render = (turn) => {
    const list = { byId: { [sessionId]: { projectionValues: { turnOutline: outline } } }, projectionsBySession: { [sessionId]: { values: { turnOutline: outline } } } }
    return env.exports.TriggerCell({
      node: { key: `t${turn}`, location: { turn: { turn } }, data: { seq: turn, time: 1000, source: { kind: 'user' }, content: text$('hi') } },
      sessionId,
      useRoster: select => select(roster),
      useSessions: select => select(list),
      useTurnClock: select => select({ [sessionId]: turns }),
      useUi: select => select({ visits: { [sessionId]: visit } }),
      actions: { noteTurnPeer() {}, openExchange() {}, openSession() {} },
    })
  }

  // No outline yet: the opening turn is not listed, so there is no unread opening.
  assert.equal(hasClass(render(1), 'bt-open-new'), false)
  // An in-place append onto the SAME array must invalidate the cached order string.
  outline.push({ turn: 1, start: 1000 })
  assert.equal(hasClass(render(1), 'bt-open-new'), true)
  // A same-length in-place update of the last entry must invalidate too:
  // [{2},{1}] lists turn 1 after hidden 2, so the opening is turn 1 ...
  outline = [{ turn: 2 }, { turn: 1 }]
  assert.equal(hasClass(render(1), 'bt-open-new'), true)
  // ... while [{2},{3}] no longer lists the clock's earliest turn 1.
  outline[1] = { turn: 3 }
  assert.equal(hasClass(render(1), 'bt-open-new'), false)

  // Changing the hidden exchange turns must recompute openingTurn for the same
  // outline, turns snapshot and clock value.
  outline = [{ turn: 1 }, { turn: 2 }]
  turns = { 2: { first: 2000 } }
  roster = { ...roster, exchangeTurns: { s1: [1] } }
  assert.equal(hasClass(render(2), 'bt-open-new'), true)
  roster = { ...roster, exchangeTurns: { s1: [] } }
  assert.equal(hasClass(render(2), 'bt-open-new'), false)

  // Direct openingTurn cache: hidden turns and a replaced turns snapshot invalidate.
  const clock = { 2: { first: 2000 } }
  const plain = value => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(env.exports.openingTurn(clock, '1,2', [1])), { turn: 2, start: 2000 })
  assert.equal(env.exports.openingTurn(clock, '1,2', []), null)
  assert.equal(env.exports.openingTurn({ 2: { first: 3000 } }, '1,2', []), null)
  assert.deepEqual(plain(env.exports.openingTurn({ 2: { first: 3000 } }, '1,2', [1])), { turn: 2, start: 3000 })
})

test('60 relayed trigger cells share one outline/peer/opening scan per turnClock snapshot (#4162)', async () => {
  const env = await loadCells()
  const sessionId = 's1'
  const count = 60
  let outlineReads = 0
  const entries = Array.from({ length: count }, (_, i) => ({ turn: i + 1 }))
  const outline = new Proxy(entries, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) outlineReads += 1
      return Reflect.get(target, prop, receiver)
    },
  })
  let ownKeysReads = 0
  const makeTurns = (shift) => new Proxy(
    Object.fromEntries(Array.from({ length: count }, (_, i) => {
      const turn = i + 1 + shift
      return [String(turn), { first: 1000 * turn, peer: 'b-other' }]
    })),
    { ownKeys(target) { ownKeysReads += 1; return Reflect.ownKeys(target) } },
  )
  let turns = makeTurns(0)
  const roster = {
    bots: [],
    byId: { s1: { id: 'b1', name: 'A' }, 'b-other': { id: 'b-other', name: 'Other' } },
    rooms: [],
    roomsById: {},
    exchangeTurns: { s1: [1] },
    prefs: {},
    closedCards: {},
  }
  const visit = { seen: 0, entered: 1e9 }
  const list = { byId: { [sessionId]: { projectionValues: { turnOutline: outline } } }, projectionsBySession: { [sessionId]: { values: { turnOutline: outline } } } }
  const render = (turn) => env.exports.TriggerCell({
    node: {
      key: `t${turn}`,
      location: { turn: { turn } },
      data: { seq: turn, time: 1000, source: { kind: 'bot', role: 'request', senderSessionId: 'b-other', senderName: 'Other' }, content: text$('relay') },
    },
    sessionId,
    useRoster: select => select(roster),
    useSessions: select => select(list),
    useTurnClock: select => select({ [sessionId]: turns }),
    useUi: select => select({ visits: { [sessionId]: visit } }),
    actions: { noteTurnPeer() {}, openExchange() {}, openSession() {} },
  })

  // Snapshot 1: the earliest turn is 1, so only cell 1 shows the unread opening.
  for (let i = 0; i < count; i += 1) assert.equal(hasClass(render(i + 1), 'bt-open-new'), i === 0)
  assert.ok(outlineReads <= count * 2, `outline reads for ${count} cells: ${outlineReads} (expected <= ${count * 2})`)
  assert.ok(ownKeysReads <= 8, `turnClock ownKeys scans for ${count} cells: ${ownKeysReads} (expected <= 8)`)

  // Snapshot 2: a brand-new turns object shifts the earliest turn to 2; the caches
  // must miss once and the opening must move to cell 2.
  const readsBefore = outlineReads
  ownKeysReads = 0
  turns = makeTurns(1)
  for (let i = 0; i < count; i += 1) assert.equal(hasClass(render(i + 2), 'bt-open-new'), i === 0)
  assert.ok(outlineReads - readsBefore <= count * 2, `outline reads for second snapshot: ${outlineReads - readsBefore}`)
  assert.ok(ownKeysReads <= 8, `turnClock ownKeys scans for second snapshot: ${ownKeysReads} (expected <= 8)`)
})

test('unsettled group relays share one room-progress poller, keep backoff and stop on unmount (#4162)', async () => {
  const env = await loadCells()
  let calls = 0
  let behavior = 'array'
  const progress = [{ callId: 'call-1', replies: [{ botId: 'writer', text: 'One.' }], speaking: ['chief'] }]
  const actions = {
    roomProgress: async () => {
      calls += 1
      if (behavior === 'error') throw new Error('network')
      return behavior === 'array' ? progress : undefined
    },
    openGroupActivity() {},
  }
  const relays = ['call-1', 'call-2', 'call-3'].map(callId => relayElement(env, callId, actions, { running: true }))
  const stops = relays.map((relay) => {
    env.clearEffects()
    relay.type({ ...relay.props, useWork: undefined })
    return env.mount()
  })
  await flush()

  assert.equal(calls, 1, 'three unsettled rows share the first room-progress request')
  assert.deepEqual(Array.from(env.timers.values(), timer => timer.ms), [1000])

  // Non-array/error responses double the delay; a successful array resets it to 1000.
  behavior = 'none'
  await env.fireTimers()
  assert.equal(calls, 2)
  assert.deepEqual(Array.from(env.timers.values(), timer => timer.ms), [2000])
  behavior = 'error'
  await env.fireTimers()
  assert.equal(calls, 3)
  assert.deepEqual(Array.from(env.timers.values(), timer => timer.ms), [4000])
  behavior = 'array'
  await env.fireTimers()
  assert.equal(calls, 4)
  assert.deepEqual(Array.from(env.timers.values(), timer => timer.ms), [1000])

  // Unmounting one and two rows keeps the shared poller alive ...
  for (const cleanup of stops.slice(0, 2)) { cleanup(); assert.equal(env.timers.size, 1) }
  // ... and the last unmount clears the timer and the map entry.
  stops.at(-1)()
  assert.equal(env.timers.size, 0)
  await env.fireTimers()
  assert.equal(calls, 4, 'no poll after the last row unmounted')

  // A different actions instance has its own poller for the same room.
  let calls2 = 0
  const actions2 = { roomProgress: async () => { calls2 += 1; return progress }, openGroupActivity() {} }
  const relay2 = relayElement(env, 'call-b1', actions2, { running: true })
  env.clearEffects()
  relay2.type({ ...relay2.props, useWork: undefined })
  const unmount2 = env.mount()
  await flush()
  assert.equal(calls2, 1)
  assert.equal(calls, 4, 'separate actions instances do not share a poller')
  unmount2()
  assert.equal(env.timers.size, 0)
})

test('same-range group rows share one in-flight group-rows request; actions instances stay isolated (#4162)', async () => {
  const env = await loadCells()
  const pending = []
  const calls1 = []
  const calls2 = []
  const actions1 = {
    roomProgress: async () => [],
    groupRows: (sessionId, from, to, anchor) => {
      calls1.push([sessionId, from, to, anchor])
      return new Promise(resolve => { pending.push(resolve) })
    },
  }
  const actions2 = {
    roomProgress: async () => [],
    groupRows: (sessionId, from, to, anchor) => {
      calls2.push([sessionId, from, to, anchor])
      return new Promise(resolve => { pending.push(resolve) })
    },
  }
  const content = { from: 501, to: 509, replies: [] }
  const a = relayElement(env, 'call-a1', actions1, { content })
  const b = relayElement(env, 'call-a2', actions1, { content })
  const c = relayElement(env, 'call-b1', actions2, { content })
  const cleanups = [a, b, c].map((relay) => {
    env.clearEffects()
    relay.type(relay.props)
    return env.mount()
  })
  await flush()

  assert.equal(calls1.length, 1, 'two rows of the same range share one in-flight request')
  assert.equal(calls2.length, 1, 'the other actions instance still makes its own request')
  const rows = { rows: [{ botId: 'writer', text: 'Shared.' }], open: true, active: true }
  for (const resolve of pending.splice(0)) resolve(rows)
  await flush()
  assert.equal(env.sets.filter(value => value && Array.isArray(value.rows)).length, 3)

  // Both cells schedule their next tick; due at once, they share the next request too.
  await env.fireTimers()
  assert.equal(calls1.length, 2)
  assert.equal(calls2.length, 2)
  for (const cleanup of cleanups) cleanup()
  assert.equal(env.timers.size, 0)
})

test('groupRowsOnce scopes in-flight dedup by quiet revision and active subscribers (#4162 Margo 1bcd424f5afa)', async () => {
  const content = { from: 601, to: 605, replies: [] }
  const makeStatefulEnv = async (initialView) => {
    const bundled = await build({
      stdin: {
        contents: "export { ToolCell } from './src/client/cells.js'",
        resolveDir: dirname(dirname(fileURLToPath(import.meta.url))),
      },
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      write: false,
      logLevel: 'silent',
      external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
    })
    const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
    Object.defineProperty(dom.window.document, 'hidden', { value: false, configurable: true })
    const mod = { exports: {} }
    let effects = []
    const views = []
    const stateSlots = [{ replies: [], speaking: [] }, null, initialView]
    let slotIdx = 0
    const react = {
      Component: class {},
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
      createContext: (initial) => {
        const ctx = { value: initial }
        ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
        return ctx
      },
      useContext: ctx => ctx.value,
      useId: () => 'test-id',
      useCallback: fn => fn,
      useMemo: make => make(),
      useRef: initial => ({ current: initial }),
      useState: (initial) => {
        const idx = slotIdx++
        if (idx >= stateSlots.length) stateSlots[idx] = typeof initial === 'function' ? initial() : initial
        return [stateSlots[idx], (value) => { stateSlots[idx] = value; if (idx === 2) views.push(value) }]
      },
      useEffect: effect => { effects.push(effect) },
      useLayoutEffect: effect => { effects.push(effect) },
      useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    }
    const platform = {
      react,
      'react-dom': { createPortal: node => node },
      '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: ({ text }) => text, writeClipboard: () => Promise.resolve(true) },
    }
    runInNewContext(bundled.outputFiles[0].text, {
      module: mod,
      exports: mod.exports,
      window: dom.window,
      document: dom.window.document,
      Element: dom.window.Element,
      HTMLElement: dom.window.HTMLElement,
      localStorage: makeStorage(),
      navigator: { clipboard: { writeText: () => Promise.resolve() } },
      URL,
      URLSearchParams,
      TextEncoder,
      Blob,
      queueMicrotask,
      setImmediate,
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      AbortController,
      AbortSignal,
      btoa,
      atob,
      console,
      require: (name) => {
        if (name in platform) return platform[name]
        throw new Error(`unexpected require ${name}`)
      },
    })
    return {
      ToolCell: mod.exports.ToolCell,
      views,
      renderRelay(actions, revision, callId = 'call-rev') {
        slotIdx = 100
        effects = []
        const root = call('group_relay', callId, { content })
        const roster = team({ revision })
        const tree = mod.exports.ToolCell({
          node: { key: 'node', data: { root }, location: { turn: { turn: 1 } } },
          sessionId: 'room',
          openFile: undefined,
          useRoster: select => select(roster),
          useUi: select => select({ reactions: {}, visits: {} }),
          actions,
          useHeldCards: select => select({}),
        })
        const relay = find(tree, node => node.type?.name === 'GroupReplies')
        slotIdx = 0
        effects = []
        relay.type({ ...relay.props, useRoster: select => select(roster) })
        const cleanups = effects.map(effect => effect()).filter(cleanup => typeof cleanup === 'function')
        effects = []
        return () => { for (const cleanup of cleanups) cleanup() }
      },
    }
  }

  // (1) Revision 5 starts R1 (pending), then revision bumps to 6 before R1 resolves:
  //     the restarted effect must issue fresh R2 and apply R2 even if R1 resolves stale quiet.
  const resolvers = []
  const actions = {
    roomProgress: async () => [],
    groupRows: () => new Promise(resolve => { resolvers.push(resolve) }),
  }
  const s = await makeStatefulEnv({ rows: [{ botId: 'writer', text: 'Old' }], open: true, active: false })
  const stopRev5 = s.renderRelay(actions, 5)
  await flush()
  assert.equal(resolvers.length, 1, 'revision 5 starts R1')
  stopRev5()
  const stopRev6 = s.renderRelay(actions, 6)
  await flush()
  assert.equal(resolvers.length, 2, 'revision 6 must not reuse pending R1 from revision 5')
  resolvers[0]({ rows: [{ botId: 'writer', text: 'Old' }], open: true, active: false })
  await flush()
  assert.equal(s.views.length, 0, 'stale R1 must be ignored after cleanup')
  resolvers[1]({ rows: [{ botId: 'writer', text: 'New' }], open: true, active: true })
  await flush()
  assert.deepEqual(s.views.at(-1), { rows: [{ botId: 'writer', text: 'New' }], open: true, active: true })
  stopRev6()

  // (2) Remount after cleanup while R1 is still pending (same revision) issues fresh R2.
  const remountResolvers = []
  const remountActions = {
    roomProgress: async () => [],
    groupRows: () => new Promise(resolve => { remountResolvers.push(resolve) }),
  }
  const unmountFirst = s.renderRelay(remountActions, 7)
  await flush()
  assert.equal(remountResolvers.length, 1)
  unmountFirst()
  const unmountSecond = s.renderRelay(remountActions, 7)
  await flush()
  assert.equal(remountResolvers.length, 2, 'remount after cleanup must not reuse abandoned R1')
  remountResolvers[0]({ rows: [{ botId: 'writer', text: 'Abandoned' }], open: true, active: false })
  remountResolvers[1]({ rows: [{ botId: 'writer', text: 'Fresh' }], open: true, active: true })
  await flush()
  assert.deepEqual(s.views.at(-1), { rows: [{ botId: 'writer', text: 'Fresh' }], open: true, active: true })
  unmountSecond()

  // (3) Two sibling rows ticking concurrently under the same quiet revision coalesce into 1 RPC.
  // Mount both inside the same VM instance (`s`) so they share the same `groupRowsInflight` WeakMap.
  const siblingResolvers = []
  const siblingActions = {
    roomProgress: async () => [],
    groupRows: () => new Promise(resolve => { siblingResolvers.push(resolve) }),
  }
  const stopSibA = s.renderRelay(siblingActions, 9, 'call-s1')
  const stopSibB = s.renderRelay(siblingActions, 9, 'call-s2')
  await flush()
  assert.equal(siblingResolvers.length, 1, 'siblings under the same quiet revision coalesce onto 1 RPC')
  const beforeCoalesce = s.views.length
  siblingResolvers[0]({ rows: [{ botId: 'writer', text: 'Coalesced' }], open: true, active: true })
  await flush()
  assert.equal(s.views.length - beforeCoalesce, 2, 'both active sibling subscribers receive the coalesced response')
  assert.deepEqual(s.views.at(-1), { rows: [{ botId: 'writer', text: 'Coalesced' }], open: true, active: true })
  stopSibA()
  stopSibB()
})
