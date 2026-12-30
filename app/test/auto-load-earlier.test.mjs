import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { pageByMessageBudget } from './helpers/page-by-message-budget.mjs'

const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))
const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))

const stubs = {
  'cells.js': `
    export const Bubbles = ({ texts }) => ({ type: 'bubbles', props: { texts, children: texts } })
    export const ThinkingRow = ({ text, live }) => ({ type: 'thinking', props: { text, live, children: [text] } })
    export const AgentActivityRow = ({ items, live }) => ({ type: 'agent-activity', props: { items, live, children: items ?? [] } })
    export const EarlierParts = ({ sessionId }) => ({ type: 'earlier-parts', props: { sessionId, children: [] } })
    export const PartLine = () => null
    export const ReadAloudButton = () => null
    export const NewDivider = () => ({ type: 'new-divider', props: { children: [] } })
    export const unseenSince = () => false
    export const ChatRows = props => ({ type: 'chat-rows', props: { ...props, children: [] } })
    export const Shimmer = ({ children }) => ({ type: 'shimmer', props: { children: [children] } })
    export const Elapsed = () => null
    export const workPhrase = () => ''
    export const ToolCell = props => ({ type: 'tool-cell', props: { ...props, children: [] } })
    export const isBotTool = name => ['show_view', 'ask_user', 'request_secret', 'message_bot', 'computer_handoff', 'read_group_chat', 'bot_remember', 'create_bot', 'update_bot', 'ask_user_question'].includes(name)
  `,
  'widget-cell.js': `
    export const WidgetCell = () => null
    export const ViewTail = () => null
    export const AnsweredReply = () => null
    export const ViewCard = () => null
  `,
  'model-menu.js': `
    export const ModelChoiceTail = () => null
    export const ModelKeyCard = () => null
    export const ModelMenu = () => null
    export const Caret = () => null
    export const useAnchoredMenu = () => ({ open: false, setOpen() {}, triggerRef: { current: null }, menuRef: { current: null }, style: {} })
    export const modelOf = () => null
    export const manageModels = () => undefined
  `,
  'api.js': 'export const call = (...args) => globalThis.__testCall(...args)\n',
  'primitives.js': `
    export const FishLogo = () => null
    export const MarkdownText = ({ text }) => ({ type: 'markdown', props: { text, children: [text] } })
    export const JsonBlock = () => null
    export const writeClipboard = async () => true
    export const fileExtension = () => ''
    export const fileSizeText = () => ''
  `,
}

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { Chat } from './ui/src/chat.js'
      export {
        MAX_AUTO_FILL_PAGES,
        clearScrollPositionCache,
        mergeLatestPage,
        prependRoomItems,
        shouldAutoFillEarlier,
      } from './ui/src/chat-transcript.js'
      export { EMPTY_AUTO_FILL_PAGE_SIZE } from './ui/src/session-chat.js'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'auto-load-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|api|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'al-stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|widget-cell|model-menu|api)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'al-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'al-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }],
})

let current
const slot = (make) => {
  const bucket = current.fiber
  const index = bucket.index++
  return bucket.slots[index] ??= make()
}
const makeEffect = kind => (make, deps) => {
  const cell = slot(() => ({}))
  if (!cell.deps || deps === undefined || deps.some((value, index) => !Object.is(value, cell.deps[index]))) {
    current[kind].push(() => { cell.stop?.(); cell.stop = make(); cell.deps = deps })
  }
}
const effect = makeEffect('effects')
const layoutEffect = makeEffect('layoutEffects')
const makeField = () => ({
  style: {},
  scrollHeight: 0,
  scrollTop: 0,
  selectionStart: 0,
  selectionEnd: 0,
  focus() {},
  closest: () => null,
  contains: () => false,
  querySelector: () => ({}),
  addEventListener() {},
  removeEventListener() {},
  abort() {},
})
let defaultField = makeField()
class TestComponent {
  constructor(props) { this.props = props; this.state = {} }
  setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state, this.props) : next) } }
}
const MEMO_TYPE = Symbol.for('react.memo')
let deferStateUpdaters = false
let strictDoubleInvoke = false
let pendingStateUpdates = []
function flushStateUpdates() {
  const queue = pendingStateUpdates.splice(0)
  for (const run of queue) run()
}
const react = {
  Component: TestComponent,
  Fragment: 'fragment',
  memo: fn => ({ $$typeof: MEMO_TYPE, type: fn }),
  startTransition: fn => fn(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
  useState: (initial) => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, (next) => {
      const apply = () => {
        if (typeof next === 'function') {
          if (strictDoubleInvoke) next(cell.value)
          cell.value = next(cell.value)
        } else {
          cell.value = next
        }
      }
      if (deferStateUpdaters) pendingStateUpdates.push(apply)
      else apply()
    }]
  },
  useRef: initial => slot(() => ({ current: initial === null ? defaultField : initial })),
  useEffect: effect,
  useLayoutEffect: layoutEffect,
  useMemo: (make, deps) => {
    const cell = slot(() => ({}))
    if (!cell.deps || !deps || deps.some((value, index) => !Object.is(value, cell.deps[index]))) {
      cell.deps = deps
      cell.value = make()
    }
    return cell.value
  },
  useCallback: fn => fn,
  useId: () => slot(() => ({ id: 'id' })).id,
  useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
  createContext: value => ({ _default: value, Provider: ({ children }) => children }),
  useContext: ctx => ctx?._default,
}

function createSseControl() {
  const streams = new Map()
  const encoder = new TextEncoder()
  const fetch = async (url, { signal } = {}) => {
    const parsed = new URL(url, 'http://localhost')
    const id = parsed.searchParams.get('id') ?? ''
    const queue = []
    let waiter = null
    let closed = false
    const finish = () => {
      if (closed) return
      closed = true
      if (waiter) { const w = waiter; waiter = null; w({ value: undefined, done: true }) }
    }
    signal?.addEventListener?.('abort', finish)
    const entry = {
      push(event, data) {
        if (closed) return
        const chunk = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        if (waiter) { const w = waiter; waiter = null; w({ value: chunk, done: false }) }
        else queue.push(chunk)
      },
      close: finish,
    }
    streams.set(id, entry)
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: () => {
            if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
            if (closed) return Promise.resolve({ value: undefined, done: true })
            return new Promise((resolve) => { waiter = resolve })
          },
          cancel: () => { finish(); return Promise.resolve() },
        }),
      },
    }
  }
  return { fetch, get: id => streams.get(id), reset: () => { for (const s of streams.values()) s.close(); streams.clear() } }
}

const sse = createSseControl()
const moduleObj = { exports: {} }
const sandbox = {
  module: moduleObj,
  exports: moduleObj.exports,
  IS_REACT_ACT_ENVIRONMENT: true,
  __testCall: async () => ({ items: [], cursor: null }),
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    throw new Error(`Unexpected require: ${name}`)
  },
  AbortController,
  TextDecoder,
  URLSearchParams,
  console,
  window: { addEventListener() {}, removeEventListener() {}, innerHeight: 800 },
  document: {
    querySelector: () => null,
    body: { toggleAttribute() {}, removeAttribute() {} },
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    documentElement: { addEventListener() {}, removeEventListener() {} },
  },
  navigator: { language: 'en' },
  setTimeout: () => 0,
  clearTimeout() {},
  requestAnimationFrame: fn => setImmediate(() => fn(0)),
  cancelAnimationFrame: id => clearImmediate(id),
  performance: { now: () => 0 },
  fetch: (...args) => sse.fetch(...args),
}
runInNewContext(outputFiles[0].text, sandbox)
const { Chat, EMPTY_AUTO_FILL_PAGE_SIZE, MAX_AUTO_FILL_PAGES, clearScrollPositionCache, mergeLatestPage, prependRoomItems, shouldAutoFillEarlier } = moduleObj.exports

const resolveType = type => (type && typeof type === 'object' && type.$$typeof === MEMO_TYPE ? type.type : type)
const expand = (node, path = 'root') => {
  if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}[${child?.props?.key ?? idx}]`))
  if (!node || typeof node !== 'object') return node
  const fn = resolveType(node.type)
  if (typeof fn === 'function') {
    const id = `${path}/${fn.name || 'fn'}:${node.props?.key ?? ''}`
    let bucket = current.fibers.get(id)
    if (!bucket) { bucket = { slots: [], index: 0 }; current.fibers.set(id, bucket) }
    bucket.index = 0
    const prev = current.fiber
    current.fiber = bucket
    try {
      if (fn.prototype instanceof TestComponent) {
        const comp = new fn(node.props)
        return expand(comp.render(), id)
      }
      return expand(fn(node.props), id)
    } finally {
      current.fiber = prev
    }
  }
  const children = Array.isArray(node.props?.children) ? node.props.children.map((child, idx) => expand(child, `${path}.${idx}`)) : []
  return { ...node, props: { ...node.props, children } }
}
const mount = (props) => {
  const instance = {
    fibers: new Map(),
    layoutEffects: [],
    effects: [],
    props,
    render(next = instance.props) {
      flushStateUpdates()
      instance.props = next
      current = instance
      const out = expand(react.createElement(Chat, next))
      current = undefined
      for (const run of instance.layoutEffects.splice(0)) run()
      for (const run of instance.effects.splice(0)) run()
      return out
    },
    unmount() {
      for (const bucket of instance.fibers.values()) {
        for (const cell of bucket.slots) cell?.stop?.()
      }
    },
  }
  return instance
}
const all = (node, check) => {
  if (Array.isArray(node)) return node.flatMap(child => all(child, check))
  if (!node || typeof node !== 'object') return []
  return [...(check(node) ? [node] : []), ...all(node.props?.children ?? [], check)]
}
const tick = () => new Promise(resolve => setImmediate(resolve))
const plain = value => JSON.parse(JSON.stringify(value))

function makeRoomTeam(rooms = [{ id: 'r1', name: 'YTC01', members: ['b1'] }]) {
  clearScrollPositionCache()
  const listeners = new Set()
  const roomsById = Object.fromEntries(rooms.map(room => [room.id, room]))
  const roster = {
    ready: true,
    prefs: { enterToSend: true },
    bots: [{ id: 'b1', name: 'Chief', color: 'blue' }],
    byId: { b1: { id: 'b1', name: 'Chief', color: 'blue' } },
    rooms,
    roomsById,
    questions: {},
    exchangeTurns: {},
  }
  return {
    roster,
    emit: (event, data) => { for (const fn of listeners) fn(event, data) },
    team: {
      actions: {
        noteSent() {},
        send: async () => {},
        speech: () => undefined,
        openVoice() {},
        clearQuote() {},
        canReferenceChat: () => false,
      },
      hooks: {
        useRoster: s => s(roster),
        useUi: s => s({}),
        useTurnClock: s => s({}),
        useSessionStatus: s => s(new Map()),
      },
      chat: {
        on: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
      },
    },
  }
}

test('pure helpers: mergeLatestPage preserves displayed items on empty part rollover and keeps resumable cursor on intra-part empty scan', () => {
  const existing = [{ id: '1', sessionId: 'r1', kind: 'user', text: 'hello', time: 10 }]
  const cur = { part: 0, beforeSeq: 1 }
  assert.deepEqual(plain(mergeLatestPage(existing, cur, [], { part: 0 })), { items: existing, cursor: cur })
  assert.deepEqual(plain(mergeLatestPage(existing, cur, [], { part: 0 }, { emptyScanCheckpoint: true })), { items: [], cursor: { part: 0 } })
  assert.deepEqual(plain(mergeLatestPage(existing, null, [], { part: 0, beforeSeq: 1021 })), { items: [], cursor: { part: 0, beforeSeq: 1021 } })
  assert.deepEqual(plain(mergeLatestPage(existing, cur, [], null)), { items: [], cursor: null })
})

test('pure helpers: prependRoomItems deduplicates matching (sessionId, id) while keeping distinct parts', () => {
  const current = [
    { id: '2', sessionId: 'r1-p1', kind: 'user', text: 'p1-2' },
    { id: '1', sessionId: 'r1-p2', kind: 'user', text: 'p2-1' },
  ]
  const earlier = [
    { id: '1', sessionId: 'r1-p1', kind: 'user', text: 'p1-1' },
    { id: '2', sessionId: 'r1-p1', kind: 'user', text: 'dup-p1-2' },
  ]
  const merged = prependRoomItems(current, earlier)
  assert.deepEqual(plain(merged.map(item => `${item.sessionId}:${item.id}:${item.text}`)), [
    'r1-p1:1:p1-1',
    'r1-p1:2:p1-2',
    'r1-p2:1:p2-1',
  ])
})

test('pure helpers: shouldAutoFillEarlier checks emptiness, viewport fill, deferHead, follow state, cap, and tried set', () => {
  const base = {
    messageJump: false,
    canAutoLoadEarlier: true,
    deferringHead: false,
    following: true,
    isEmpty: false,
    scroller: { clientHeight: 600, scrollHeight: 200 },
    cursorKey: '0:20',
    fillCount: 0,
    tried: new Set(),
    maxPages: MAX_AUTO_FILL_PAGES,
  }
  assert.equal(shouldAutoFillEarlier(base), true, 'underfilled measured viewport auto-fills')
  assert.equal(shouldAutoFillEarlier({ ...base, scroller: { clientHeight: 600, scrollHeight: 601 } }), true, '1px tolerance counts as unscrollable')
  assert.equal(shouldAutoFillEarlier({ ...base, scroller: { clientHeight: 600, scrollHeight: 800 } }), false, 'overflowed viewport waits for scroll-up')
  assert.equal(shouldAutoFillEarlier({ ...base, scroller: { scrollHeight: 0 } }), false, 'unmeasured non-empty viewport does not auto-fill')
  assert.equal(shouldAutoFillEarlier({ ...base, isEmpty: true, scroller: null }), true, 'empty visible transcript auto-fills even before measurement')
  assert.equal(shouldAutoFillEarlier({ ...base, deferringHead: true }), false, 'waits until deferred head finishes mounting')
  assert.equal(shouldAutoFillEarlier({ ...base, following: false }), false, 'delegates scrolled-up state to IntersectionObserver')
  assert.equal(shouldAutoFillEarlier({ ...base, messageJump: true }), false, 'yields to active messageJump')
  assert.equal(shouldAutoFillEarlier({ ...base, fillCount: MAX_AUTO_FILL_PAGES }), false, 'pauses at maxPages')
  assert.equal(shouldAutoFillEarlier({ ...base, tried: new Set(['0:20']) }), false, 'does not retry identical cursor')
})

test('group chat automatically loads earlier page while following when initial page is empty', async () => {
  defaultField = makeField()
  const calls = []
  sandbox.__testCall = async (endpoint, body) => {
    calls.push([endpoint, plain(body)])
    if (!body.cursor) {
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1-p2', part: 1, seq: 0, roomSeq: 1, openCounts: {} },
        items: [],
        cursor: { part: 0 },
      }
    }
    return {
      roomId: 'r1',
      items: [{ id: '1', sessionId: 'r1', kind: 'user', text: 'Recovered from earlier part', time: 100 }],
      cursor: null,
    }
  }
  const { team } = makeRoomTeam()
  const inst = mount({ sessionId: 'r1', team })
  try {
    inst.render()
    await tick()
    inst.render()
    await tick()
    const tree = inst.render()
    assert.deepEqual(calls, [
      ['room-chat', { roomId: 'r1' }],
      ['room-chat', { roomId: 'r1', cursor: { part: 0 } }],
    ])
    const rows = all(tree, n => n.type === 'chat-rows')[0]
    assert.deepEqual(plain(rows.props.items.map(i => i.text)), ['Recovered from earlier part'])
    assert.equal(all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft').length, 0)
  } finally {
    inst.unmount()
  }
})

test('group chat auto-fills underfilled viewport while following, pins tail, stops once filled, and resumes on ResizeObserver growth', async () => {
  defaultField = makeField()
  const scroller = { ...makeField(), clientHeight: 600, scrollHeight: 180, scrollTop: 0, getBoundingClientRect: () => ({ top: 0 }) }
  defaultField = scroller
  const resizeCallbacks = []
  const origRO = sandbox.ResizeObserver
  sandbox.ResizeObserver = class FakeRO {
    constructor(cb) { resizeCallbacks.push(cb) }
    observe() {}
    disconnect() {}
  }
  const calls = []
  sandbox.__testCall = async (_endpoint, body) => {
    calls.push(plain(body))
    if (!body.cursor) {
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 30, roomSeq: 3, openCounts: {} },
        items: [{ id: '30', sessionId: 'r1', kind: 'user', text: 'latest', time: 300 }],
        cursor: { part: 0, beforeSeq: 30 },
      }
    }
    if (body.cursor.beforeSeq === 30) {
      scroller.scrollHeight = 900
      return {
        roomId: 'r1',
        items: [{ id: '20', sessionId: 'r1', kind: 'user', text: 'middle', time: 200 }],
        cursor: { part: 0, beforeSeq: 20 },
      }
    }
    scroller.scrollHeight = 1500
    return {
      roomId: 'r1',
      items: [{ id: '10', sessionId: 'r1', kind: 'user', text: 'oldest', time: 100 }],
      cursor: null,
    }
  }
  const { team } = makeRoomTeam()
  const inst = mount({ sessionId: 'r1', team })
  try {
    inst.render()
    await tick()
    inst.render()
    await tick()
    let tree = inst.render()
    assert.equal(calls.length, 2, 'stops auto-filling once scrollHeight > clientHeight')
    assert.equal(scroller.scrollTop, 300, 'tail stays pinned to bottom (900 - 600)')
    assert.equal(all(tree, n => n.props?.['data-bt-following-tail'] === 'true').length, 1)

    // Window grows taller so existing messages no longer fill the viewport -> ResizeObserver triggers next auto-fill.
    scroller.clientHeight = 1200
    for (const cb of resizeCallbacks) cb()
    await tick()
    tree = inst.render()
    assert.equal(calls.length, 3, 'resumes auto-fill when viewport grows taller than transcript')
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['oldest', 'middle', 'latest'])
    assert.equal(scroller.scrollTop, 300, 'tail stays pinned after resize-driven auto-fill (1500 - 1200)')
  } finally {
    inst.unmount()
    sandbox.ResizeObserver = origRO
  }
})

test('group chat pauses auto-fill at MAX_AUTO_FILL_PAGES with Load earlier visible, and manual click resumes past the cap', async () => {
  defaultField = makeField()
  const calls = []
  let seq = 500
  sandbox.__testCall = async (_endpoint, body) => {
    calls.push(plain(body))
    seq -= 10
    if (calls.length <= MAX_AUTO_FILL_PAGES + 1) {
      return {
        roomId: 'r1',
        ...(body.cursor ? {} : { tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 500, roomSeq: 0, openCounts: {} } }),
        items: [],
        cursor: { part: 0, beforeSeq: seq },
      }
    }
    return {
      roomId: 'r1',
      items: [{ id: '1', sessionId: 'r1', kind: 'user', text: 'Beyond cap', time: 10 }],
      cursor: null,
    }
  }
  const { team } = makeRoomTeam()
  const inst = mount({ sessionId: 'r1', team })
  try {
    let tree
    for (let i = 0; i < MAX_AUTO_FILL_PAGES + 5; i += 1) {
      tree = inst.render()
      await tick()
    }
    tree = inst.render()
    assert.equal(calls.length, 1 + MAX_AUTO_FILL_PAGES, '1 initial load + bounded MAX_AUTO_FILL_PAGES auto-fills')
    const btn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft')[0]
    assert.ok(btn, 'Load earlier stays visible when paused at auto-fill cap')

    btn.props.onClick()
    await tick()
    tree = inst.render()
    assert.equal(calls.length, 2 + MAX_AUTO_FILL_PAGES)
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['Beyond cap'])
  } finally {
    inst.unmount()
  }
})

test('room switch never leaks previous room cursor or stale gen responses, and mismatched incremental delta triggers full reload', async () => {
  defaultField = makeField()
  const calls = []
  let releaseR1 = null
  let fullReloadSeen = false
  sandbox.__testCall = async (_endpoint, body) => {
    calls.push(plain(body))
    if (body.roomId === 'r1' && body.cursor) {
      await new Promise((resolve) => { releaseR1 = resolve })
      return { roomId: 'r1', items: [{ id: 'stale', sessionId: 'r1', kind: 'user', text: 'stale r1' }], cursor: null }
    }
    if (body.roomId === 'r1') {
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 10, roomSeq: 1, openCounts: {} },
        items: [],
        cursor: { part: 0, beforeSeq: 10 },
      }
    }
    if (body.roomId === 'r2' && body.after) {
      // Simulate mismatched incremental delta (different partSessionId) -> must NOT wipe items and must trigger full reload.
      return {
        roomId: 'r2',
        incremental: true,
        tip: { boot: 'b1', sessionId: 'r2-unexpected-part', part: 2, seq: 5, roomSeq: 9, openCounts: {} },
        items: [],
      }
    }
    if (body.roomId === 'r2') {
      if (calls.filter(c => c.roomId === 'r2' && !c.after).length >= 2) fullReloadSeen = true
      return {
        roomId: 'r2',
        tip: { boot: 'b1', sessionId: 'r2-p1', part: 0, seq: 2, roomSeq: 2, openCounts: {} },
        items: [{ id: '2', sessionId: 'r2-p1', kind: 'user', text: 'r2 kept', time: 200 }],
        cursor: null,
      }
    }
    return { items: [], cursor: null }
  }
  const { team, emit } = makeRoomTeam([
    { id: 'r1', name: 'Room 1', members: ['b1'] },
    { id: 'r2', name: 'Room 2', members: ['b1'] },
  ])
  const inst = mount({ sessionId: 'r1', team })
  try {
    inst.render()
    await tick()
    inst.render() // starts r1 cursor load (in flight)
    inst.render({ sessionId: 'r2', team })
    releaseR1?.()
    await tick()
    let tree = inst.render({ sessionId: 'r2', team })

    assert.equal(calls.some(c => c.roomId === 'r2' && c.cursor !== undefined), false, 'r1 cursor must never leak into r2')
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['r2 kept'])

    // Trigger incremental delta with mismatched partSessionId.
    emit('room', { roomId: 'r2' })
    await tick()
    await tick()
    tree = inst.render({ sessionId: 'r2', team })
    assert.equal(fullReloadSeen, true, 'mismatched incremental response queues a full non-incremental reload')
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['r2 kept'])
  } finally {
    inst.unmount()
  }
})

test('scrolled-up group chat allows unlimited non-empty scrollback and pauses after MAX_AUTO_FILL_PAGES consecutive empty pages', async () => {
  defaultField = makeField()
  const observers = []
  const origIO = sandbox.IntersectionObserver
  sandbox.IntersectionObserver = class FakeIO {
    constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this) }
    observe() {}
    disconnect() { this.disconnected = true }
  }
  const calls = []
  let mode = 'visible'
  let seq = 1000
  sandbox.__testCall = async (_endpoint, body) => {
    calls.push(plain(body))
    if (!body.cursor) {
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1', part: 0, seq, roomSeq: 1, openCounts: {} },
        items: [{ id: `${seq}`, sessionId: 'r1', kind: 'user', text: 'head', time: seq }],
        cursor: { part: 0, beforeSeq: seq },
      }
    }
    seq -= 10
    if (mode === 'visible') {
      return {
        roomId: 'r1',
        items: [{ id: `${seq}`, sessionId: 'r1', kind: 'user', text: `msg-${seq}`, time: seq }],
        cursor: { part: 0, beforeSeq: seq },
      }
    }
    return { roomId: 'r1', items: [], cursor: { part: 0, beforeSeq: seq } }
  }
  const { team } = makeRoomTeam()
  const inst = mount({ sessionId: 'r1', team })
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    const scrollEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
    scrollEl.props.ref.current = { ...makeField(), scrollHeight: 2400, scrollTop: 100, clientHeight: 600 }
    scrollEl.props.onScroll()
    tree = inst.render()

    // Non-empty pages load past MAX_AUTO_FILL_PAGES without pausing.
    for (let i = 0; i < MAX_AUTO_FILL_PAGES + 2; i += 1) {
      observers.at(-1).cb([{ isIntersecting: true }])
      await tick()
      tree = inst.render()
    }
    assert.equal(calls.length, 1 + MAX_AUTO_FILL_PAGES + 2)

    // Switch to empty pages: pauses after MAX_AUTO_FILL_PAGES consecutive empty fetches.
    mode = 'empty'
    const beforeEmpty = calls.length
    for (let i = 0; i < MAX_AUTO_FILL_PAGES + 4; i += 1) {
      const obs = observers.at(-1)
      if (!obs || obs.disconnected) break
      obs.cb([{ isIntersecting: true }])
      await tick()
      tree = inst.render()
    }
    assert.equal(calls.length, beforeEmpty + MAX_AUTO_FILL_PAGES)
    assert.ok(all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft')[0], 'Load earlier visible after empty pause')
  } finally {
    inst.unmount()
    sandbox.IntersectionObserver = origIO
  }
})

test('DM auto-loads earlier session-page while following when tail contains only hidden rows, and clears hasMore on empty exhausted page', async () => {
  sse.reset()
  defaultField = makeField()
  const pageCalls = []
  let phase = 0
  sandbox.__testCall = async (endpoint, body) => {
    assert.equal(endpoint, 'session-page')
    pageCalls.push(plain(body))
    phase += 1
    if (phase === 1) {
      // First earlier page still has only a hidden Bot-to-Bot exchange turn (turn 1).
      return {
        records: [
          { type: 'event', event: { seq: 8, time: 80, type: 'turn/start', data: { turn: 1 } } },
          { type: 'event', event: { seq: 9, time: 90, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'hidden exchange' }] } } } },
        ],
        hasMore: true,
      }
    }
    // Exhausted current part with zero older records -> must clear hasMore and mount EarlierParts.
    return { records: [], hasMore: false }
  }

  const bot = { id: 'b1', name: 'Chief', color: 'blue', sessionId: 'b1-p2', parts: ['b1-p1'] }
  const roster = {
    ready: true,
    prefs: { showThinking: false },
    bots: [bot],
    byId: { b1: bot, 'b1-p2': bot },
    rooms: [],
    roomsById: {},
    questions: {},
    exchangeTurns: { 'b1-p2': [1, 2] },
  }
  const team = {
    actions: {
      earlier: async () => ({ items: [], cursor: null }),
      canReferenceChat: () => false,
      speech: () => undefined,
    },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({}),
      useTurnClock: s => s({}),
      useSessionStatus: s => s(new Map()),
    },
  }

  const inst = mount({ sessionId: 'b1-p2', team })
  try {
    inst.render()
    await tick()
    sse.get('b1-p2').push('frame', {
      type: 'snapshot',
      header: { id: 'b1-p2' },
      cursor: 11,
      hasMore: true,
      records: [
        { type: 'event', event: { seq: 10, time: 100, type: 'turn/start', data: { turn: 2 } } },
        { type: 'event', event: { seq: 11, time: 110, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'hidden tail turn' }] } } } },
      ],
    })
    await tick()
    inst.render() // triggers first auto-fill (beforeSeq: 10)
    await tick()
    inst.render() // triggers second auto-fill (beforeSeq: 8)
    await tick()
    const tree = inst.render()

    assert.deepEqual(pageCalls.map(c => c.beforeSeq), [10, 8])
    assert.equal(all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft').length, 0, 'hasMore cleared after empty exhausted page')
    assert.equal(all(tree, n => n.type === 'earlier-parts').length, 1, 'EarlierParts mounts once empty current segment finishes paging')
  } finally {
    inst.unmount()
    sse.reset()
  }
})

test('group chat recovers sandwiched visible messages in order after an empty filtered tail refresh', async () => {
  defaultField = makeField()
  const calls = []
  let fullPhase = 0
  sandbox.__testCall = async (_endpoint, body) => {
    calls.push(plain(body))
    if (body.cursor) {
      assert.deepEqual(plain(body.cursor), { part: 0, beforeSeq: 1021 })
      return {
        roomId: 'r1',
        items: [
          { id: '1000', sessionId: 'r1', kind: 'user', text: 'M-1000', time: 1000 },
          { id: '1005', sessionId: 'r1', kind: 'user', text: 'V-1005 sandwiched', time: 1005 },
        ],
        cursor: null,
      }
    }
    fullPhase += 1
    if (fullPhase === 1) {
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 1000, roomSeq: 1, openCounts: {} },
        items: [{ id: '1000', sessionId: 'r1', kind: 'user', text: 'M-1000', time: 1000 }],
        cursor: null,
      }
    }
    // Reconnect full refresh after >480 invisible tail events returned an empty scan checkpoint.
    return {
      roomId: 'r1',
      tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 1500, roomSeq: 2, openCounts: {} },
      items: [],
      cursor: { part: 0, beforeSeq: 1021 },
    }
  }
  const { team, emit } = makeRoomTeam()
  const inst = mount({ sessionId: 'r1', team })
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['M-1000'])

    emit('hello', { resumed: false })
    await tick()
    inst.render() // sees empty view + resumable cursor 1021 -> triggers auto-fill immediately
    await tick()
    tree = inst.render()
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), [
      'M-1000',
      'V-1005 sandwiched',
    ])
    assert.equal(all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft').length, 0)
  } finally {
    inst.unmount()
  }
})

test('group chat stops auto-fill on a non-advancing repeating cursor and allows manual retry', async () => {
  defaultField = makeField()
  const calls = []
  sandbox.__testCall = async (_endpoint, body) => {
    calls.push(plain(body))
    if (body.cursor) {
      return { roomId: 'r1', items: [], cursor: plain(body.cursor) }
    }
    return {
      roomId: 'r1',
      tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 50, roomSeq: 1, openCounts: {} },
      items: [],
      cursor: { part: 0, beforeSeq: 50 },
    }
  }
  const { team } = makeRoomTeam()
  const inst = mount({ sessionId: 'r1', team })
  try {
    for (let i = 0; i < 4; i += 1) {
      inst.render()
      await tick()
    }
    const tree = inst.render()
    assert.equal(calls.filter(c => c.cursor?.beforeSeq === 50).length, 1, 'repeating cursor auto-tried once only')
    const loadBtn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft')[0]
    assert.ok(loadBtn, 'Load earlier stays visible for manual retry')
    loadBtn.props.onClick()
    await tick()
    assert.equal(calls.filter(c => c.cursor?.beforeSeq === 50).length, 2, 'manual click clears tried cursor and retries')
  } finally {
    inst.unmount()
  }
})

test('group chat drops stale queued earlier cursor under deferred React 19 state batching and StrictMode double-invoked updaters', async () => {
  defaultField = makeField()
  deferStateUpdaters = true
  strictDoubleInvoke = true
  const calls = []
  let releaseRefresh = null
  let phase = 0
  sandbox.__testCall = async (_endpoint, body) => {
    calls.push(plain(body))
    if (body.cursor) {
      return { roomId: 'r1', items: [{ id: '1', sessionId: 'r1', kind: 'user', text: 'stale-old' }], cursor: null }
    }
    phase += 1
    if (phase === 1) {
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 10, roomSeq: 1, openCounts: {} },
        items: [{ id: '10', sessionId: 'r1', kind: 'user', text: 'old-10', time: 10 }],
        cursor: { part: 0, beforeSeq: 10 },
      }
    }
    await new Promise((resolve) => { releaseRefresh = resolve })
    return {
      roomId: 'r1',
      tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 160, roomSeq: 2, openCounts: {} },
      items: [{ id: '160', sessionId: 'r1', kind: 'user', text: 'burst-160', time: 160 }],
      cursor: { part: 0, beforeSeq: 100 },
    }
  }
  const { team, emit } = makeRoomTeam()
  const inst = mount({ sessionId: 'r1', team })
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    const loadBtn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft')[0]
    emit('hello', { resumed: false })
    loadBtn.props.onClick() // queues stale { part: 0, beforeSeq: 10 }
    releaseRefresh?.()
    // Updaters remain queued (unflushed) while finally() decides whether to run earlierQueued.
    await tick()
    await tick()
    assert.equal(calls.some(c => c.cursor?.beforeSeq === 10), false, 'stale queued cursor dropped before setView updaters flush')
    tree = inst.render()
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['burst-160'])
  } finally {
    inst.unmount()
    flushStateUpdates()
    deferStateUpdaters = false
    strictDoubleInvoke = false
  }
})

test('group chat drops stale queued earlier cursor when a full refresh replaces window with newer burst cursor', async () => {
  defaultField = makeField()
  const calls = []
  let releaseRefresh = null
  let phase = 0
  sandbox.__testCall = async (_endpoint, body) => {
    calls.push(plain(body))
    if (body.cursor) {
      return { roomId: 'r1', items: [{ id: '1', sessionId: 'r1', kind: 'user', text: 'stale-old' }], cursor: null }
    }
    phase += 1
    if (phase === 1) {
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 10, roomSeq: 1, openCounts: {} },
        items: [{ id: '10', sessionId: 'r1', kind: 'user', text: 'old-10', time: 10 }],
        cursor: { part: 0, beforeSeq: 10 },
      }
    }
    await new Promise((resolve) => { releaseRefresh = resolve })
    return {
      roomId: 'r1',
      tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 160, roomSeq: 2, openCounts: {} },
      items: [{ id: '160', sessionId: 'r1', kind: 'user', text: 'burst-160', time: 160 }],
      cursor: { part: 0, beforeSeq: 100 },
    }
  }
  const { team, emit } = makeRoomTeam()
  const inst = mount({ sessionId: 'r1', team })
  try {
    inst.render()
    await tick()
    let tree = inst.render()
    const loadBtn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft')[0]
    emit('hello', { resumed: false })
    loadBtn.props.onClick() // queues stale { part: 0, beforeSeq: 10 }
    releaseRefresh?.()
    await tick()
    await tick()
    tree = inst.render()

    assert.equal(calls.some(c => c.cursor?.beforeSeq === 10), false, 'stale queued cursor dropped after full refresh moved cursor to 100')
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['burst-160'])
  } finally {
    inst.unmount()
  }
})

test('DM auto-fills underfilled viewport while following and stops once scrollHeight exceeds clientHeight', async () => {
  sse.reset()
  const scroller = { ...makeField(), clientHeight: 600, scrollHeight: 180, scrollTop: 0 }
  defaultField = scroller
  const pageCalls = []
  sandbox.__testCall = async (endpoint, body) => {
    assert.equal(endpoint, 'session-page')
    pageCalls.push(plain(body))
    scroller.scrollHeight = 960
    return {
      records: [
        { type: 'event', event: { seq: 9, time: 90, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Earlier prompt' }] } } },
      ],
      hasMore: true,
    }
  }
  const bot = { id: 'b1', name: 'Chief', color: 'blue', sessionId: 'b1', parts: [] }
  const roster = {
    ready: true,
    prefs: { showThinking: false },
    bots: [bot],
    byId: { b1: bot },
    rooms: [],
    roomsById: {},
    questions: {},
    exchangeTurns: {},
  }
  const team = {
    actions: { canReferenceChat: () => false, speech: () => undefined },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({}),
      useTurnClock: s => s({}),
      useSessionStatus: s => s(new Map()),
    },
  }
  const inst = mount({ sessionId: 'b1', team })
  try {
    inst.render()
    await tick()
    sse.get('b1').push('frame', {
      type: 'snapshot',
      header: { id: 'b1' },
      cursor: 10,
      hasMore: true,
      records: [
        { type: 'event', event: { seq: 10, time: 100, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Latest short line' }] } } },
      ],
    })
    await tick()
    inst.render()
    await tick()
    inst.render()
    await tick()
    inst.render()
    assert.deepEqual(pageCalls.map(c => c.beforeSeq), [10], 'fills once then stops once scrollHeight > clientHeight')
    assert.equal(scroller.scrollTop, 360, 'keeps tail pinned at bottom (960 - 600)')
  } finally {
    inst.unmount()
    sse.reset()
  }
})

test('Uncached room and Bot DM show delayed initial Loading… status while opening and clear once history lands', async () => {
  // 1. Uncached group chat (`roomChat.view.sessionId === null`, `loading === true`) renders `.dsb-initial-loading`
  //    instead of an empty white canvas, and clears it as soon as `room-chat` resolves.
  defaultField = { ...makeField(), clientHeight: 600, scrollHeight: 900, scrollTop: 0 }
  let resolveRoom
  sandbox.__testCall = async (endpoint) => {
    assert.equal(endpoint, 'room-chat')
    return await new Promise((resolve) => { resolveRoom = resolve })
  }
  const { team: roomTeam } = makeRoomTeam([{ id: 'r-init-loading', name: 'Fullstack', members: ['b1'] }])
  const roomInst = mount({ sessionId: 'r-init-loading', team: roomTeam })
  try {
    const loadingTree = roomInst.render()
    const initSpinners = all(loadingTree, n => n.props?.className === 'dsb-initial-loading')
    assert.equal(initSpinners.length, 1, 'uncached group chat renders delayed Loading… indicator while initial room-chat is in flight')
    assert.equal(initSpinners[0].props.role, 'status')
    assert.equal(all(initSpinners[0], n => n.type === 'shimmer')[0]?.props?.children?.flat?.()[0], 'Loading…')

    resolveRoom({
      items: [{ id: '1', sessionId: 'r-init-loading', kind: 'user', text: 'Loaded room message', time: 100 }],
      cursor: null,
    })
    await tick()
    const loadedTree = roomInst.render()
    assert.equal(all(loadedTree, n => n.props?.className === 'dsb-initial-loading').length, 0, 'Loading… indicator clears after initial room-chat resolves')
    assert.deepEqual(plain(all(loadedTree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['Loaded room message'])
  } finally {
    roomInst.unmount()
  }

  // 2. Uncached 1:1 Bot DM renders `.dsb-initial-loading` while initial snapshot is pending (`header === null`)
  //    and clears it as soon as the opening snapshot arrives.
  sse.reset()
  const bot = { id: 'b-init', name: 'Chief', color: 'blue', sessionId: 'b-init', parts: [] }
  const roster = {
    ready: true,
    prefs: { showThinking: false },
    bots: [bot],
    byId: { 'b-init': bot },
    rooms: [],
    roomsById: {},
    questions: {},
    exchangeTurns: {},
  }
  const dmTeam = {
    actions: { canReferenceChat: () => false, speech: () => undefined },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({}),
      useTurnClock: s => s({}),
      useSessionStatus: s => s(new Map()),
    },
  }
  const dmInst = mount({ sessionId: 'b-init', team: dmTeam })
  try {
    const dmLoadingTree = dmInst.render()
    const dmSpinners = all(dmLoadingTree, n => n.props?.className === 'dsb-initial-loading')
    assert.equal(dmSpinners.length, 1, 'uncached Bot DM renders delayed Loading… indicator while opening snapshot is pending')
    assert.equal(all(dmSpinners[0], n => n.type === 'shimmer')[0]?.props?.children?.flat?.()[0], 'Loading…')

    sse.get('b-init').push('frame', {
      type: 'snapshot',
      header: { id: 'b-init' },
      cursor: 1,
      hasMore: false,
      records: [
        { type: 'event', event: { seq: 1, time: 100, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Hi Chief' }] } } },
      ],
    })
    await tick()
    const dmLoadedTree = dmInst.render()
    assert.equal(all(dmLoadedTree, n => n.props?.className === 'dsb-initial-loading').length, 0, 'Loading… indicator clears once Bot DM snapshot arrives')
  } finally {
    dmInst.unmount()
    sse.reset()
  }
})

test('DM empty auto-fill uses larger EMPTY_AUTO_FILL_PAGE_SIZE to recover past long running tool tails and ignores settled-only/deleted-group Bot tools', async () => {
  sse.reset()
  defaultField = makeField()
  const pageCalls = []
  const fullRecords = [
    { type: 'event', event: { seq: 1, time: 10, type: 'turn/start', data: { turn: 1 } } },
    { type: 'event', event: { seq: 2, time: 20, type: 'user/message', data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Run full diagnosis' }] } } },
  ]
  // 420 tool-call assistant/message steps (> 40 + 8*40 = 360 regular-page cap; counted toward DSH's `maxMessages`
  // budget alongside interleaved tool/call & tool/result), a settled `read_group_chat` targeting a deleted group
  // (renders CellEmpty), and a running `read_group_chat` (CellEmpty until settled).
  let seq = 3
  for (let i = 0; i < 420; i += 1) {
    const callId = `bash-${i}`
    fullRecords.push({ type: 'event', event: { seq: seq++, time: 30 + i, type: 'assistant/message', data: { turn: 1, step: i + 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: { command: `echo ${i}` } }] } } } })
    fullRecords.push({ type: 'event', event: { seq: seq++, time: 30 + i, type: 'tool/call', data: { turn: 1, step: i + 1, callId, name: 'bash', arguments: { command: `echo ${i}` } } } })
    fullRecords.push({ type: 'event', event: { seq: seq++, time: 30 + i, type: 'tool/result', data: { turn: 1, step: i + 1, callId, message: { source: { callId }, content: [{ type: 'text', text: 'ok' }] } } } })
  }
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 995, type: 'assistant/message', data: { turn: 1, step: 251, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'rgc-deleted', name: 'read_group_chat', arguments: { group: 'DeletedGroup' } }] } } } })
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 996, type: 'tool/call', data: { turn: 1, step: 251, callId: 'rgc-deleted', name: 'read_group_chat', arguments: { group: 'DeletedGroup' } } } })
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 997, type: 'tool/result', data: { turn: 1, step: 251, callId: 'rgc-deleted', name: 'read_group_chat', message: { source: { callId: 'rgc-deleted' }, content: [{ type: 'text', text: 'ok' }] } } } })
  // Settled create_bot / update_bot targeting deleted Bots and malformed ask_user_question also render CellEmpty.
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 997, type: 'assistant/message', data: { turn: 1, step: 251, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'cb-deleted', name: 'create_bot', arguments: { name: 'DeletedBot' } }] } } } })
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 997, type: 'tool/call', data: { turn: 1, step: 251, callId: 'cb-deleted', name: 'create_bot', arguments: { name: 'DeletedBot' } } } })
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 997, type: 'tool/result', data: { turn: 1, step: 251, callId: 'cb-deleted', name: 'create_bot', message: { source: { callId: 'cb-deleted' }, content: [{ type: 'text', text: 'Created DeletedBot' }] } } } })
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 997, type: 'assistant/message', data: { turn: 1, step: 251, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'ub-deleted', name: 'update_bot', arguments: { bot: 'DeletedBot' } }] } } } })
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 997, type: 'tool/call', data: { turn: 1, step: 251, callId: 'ub-deleted', name: 'update_bot', arguments: { bot: 'DeletedBot' } } } })
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 997, type: 'tool/result', data: { turn: 1, step: 251, callId: 'ub-deleted', name: 'update_bot', message: { source: { callId: 'ub-deleted' }, content: [{ type: 'text', text: 'Updated DeletedBot' }] } } } })
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 997, type: 'assistant/message', data: { turn: 1, step: 251, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'auq-empty', name: 'ask_user_question', arguments: { questions: [] } }] } } } })
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 997, type: 'tool/call', data: { turn: 1, step: 251, callId: 'auq-empty', name: 'ask_user_question', arguments: { questions: [] } } } })
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 997, type: 'tool/result', data: { turn: 1, step: 251, callId: 'auq-empty', name: 'ask_user_question', message: { source: { callId: 'auq-empty' }, content: [{ type: 'text', text: '{}' }] } } } })
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 998, type: 'assistant/message', data: { turn: 1, step: 252, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'rgc-live', name: 'read_group_chat', arguments: { group: 'Fullstack' } }] } } } })
  fullRecords.push({ type: 'event', event: { seq: seq++, time: 999, type: 'tool/call', data: { turn: 1, step: 252, callId: 'rgc-live', name: 'read_group_chat', arguments: { group: 'Fullstack' } } } })

  sandbox.__testCall = async (endpoint, body) => {
    assert.equal(endpoint, 'session-page')
    pageCalls.push(plain(body))
    const older = fullRecords.filter(r => r.event.seq < body.beforeSeq)
    return pageByMessageBudget(older, body.maxMessages)
  }

  const bot = { id: 'b-long', name: 'Chief', color: 'blue', sessionId: 'b-long', parts: [] }
  const roster = {
    ready: true,
    prefs: { showThinking: false },
    bots: [bot],
    byId: { 'b-long': bot },
    rooms: [{ id: 'r-existing', name: 'ExistingGroup' }],
    roomsById: { 'r-existing': { id: 'r-existing', name: 'ExistingGroup' } },
    questions: {},
    exchangeTurns: {},
  }
  const team = {
    actions: { canReferenceChat: () => false, speech: () => undefined },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({}),
      useTurnClock: s => s({}),
      useSessionStatus: s => s(new Map()),
    },
  }
  const inst = mount({ sessionId: 'b-long', team })
  try {
    inst.render()
    await tick()
    const opening = pageByMessageBudget(fullRecords, 40).records
    sse.get('b-long').push('frame', {
      type: 'snapshot',
      header: { id: 'b-long' },
      cursor: opening.at(-1).event.seq,
      hasMore: true,
      records: opening,
    })
    let tree
    for (let i = 0; i < 6; i += 1) {
      await tick()
      tree = inst.render()
    }
    assert.ok(pageCalls.length >= 2 && pageCalls.length <= 4, `expected 2..4 large empty auto-fill fetches, got ${pageCalls.length}`)
    assert.ok(pageCalls.every(c => c.maxMessages === EMPTY_AUTO_FILL_PAGE_SIZE), 'empty DM auto-fill requests EMPTY_AUTO_FILL_PAGE_SIZE records per page')
    const renderedText = JSON.stringify(tree)
    assert.ok(renderedText.includes('Run full diagnosis'), 'recovered opening user message past 500+ invisible tool events and running read_group_chat')
  } finally {
    inst.unmount()
    sse.reset()
  }

  // Verify the converse: a settled `read_group_chat` targeting an EXISTING group in `roster.rooms`
  // renders visibly, so transcript is NOT treated as empty and regular PAGE_SIZE (40) is used if paging occurs.
  sse.reset()
  defaultField = makeField({ scrollHeight: 2000, clientHeight: 500, scrollTop: 1500 })
  const existingCalls = []
  sandbox.__testCall = async (endpoint, body) => {
    existingCalls.push({ endpoint, ...plain(body) })
    return { records: [], hasMore: false }
  }
  const instExisting = mount({ sessionId: 'b-long', team })
  try {
    instExisting.render()
    await tick()
    sse.get('b-long').push('frame', {
      type: 'snapshot',
      header: { id: 'b-long' },
      cursor: 12,
      hasMore: true,
      records: [
        { type: 'event', event: { seq: 10, time: 100, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'rgc-existing', name: 'read_group_chat', arguments: { group: 'ExistingGroup' } }] } } } },
        { type: 'event', event: { seq: 11, time: 101, type: 'tool/call', data: { turn: 1, step: 1, callId: 'rgc-existing', name: 'read_group_chat', arguments: { group: 'ExistingGroup' } } } },
        { type: 'event', event: { seq: 12, time: 102, type: 'tool/result', data: { turn: 1, step: 1, callId: 'rgc-existing', name: 'read_group_chat', message: { source: { callId: 'rgc-existing' }, content: [{ type: 'text', text: 'ok' }] } } } },
      ],
    })
    await tick()
    instExisting.render()
    await tick()
    assert.equal(existingCalls.length, 0, 'settled read_group_chat for an existing group counts as visible and does not trigger empty auto-fill')
  } finally {
    instExisting.unmount()
    sse.reset()
  }
})

test('DM part-start row while hasMore is true does not suppress empty-transcript auto-fill', async () => {
  sse.reset()
  defaultField = makeField()
  const pageCalls = []
  sandbox.__testCall = async (endpoint, body) => {
    assert.equal(endpoint, 'session-page')
    pageCalls.push(plain(body))
    return {
      records: [
        { type: 'event', event: { seq: 1, time: 10, type: 'turn/start', data: { turn: 1 } } },
        { type: 'event', event: { seq: 2, time: 20, type: 'user/message', data: { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Recovered before handoff' }] } } },
      ],
      hasMore: false,
    }
  }
  const bot = { id: 'b-hs', name: 'Chief', color: 'blue', sessionId: 'b-hs', parts: ['b-hs-old'] }
  const roster = {
    ready: true,
    prefs: { showThinking: false },
    bots: [bot],
    byId: { 'b-hs': bot },
    rooms: [],
    roomsById: {},
    questions: {},
    exchangeTurns: {},
  }
  const team = {
    actions: { earlier: async () => ({ items: [], cursor: null }), canReferenceChat: () => false, speech: () => undefined },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({}),
      useTurnClock: s => s({}),
      useSessionStatus: s => s(new Map()),
    },
  }
  const inst = mount({ sessionId: 'b-hs', team })
  try {
    inst.render()
    await tick()
    sse.get('b-hs').push('frame', {
      type: 'snapshot',
      header: { id: 'b-hs' },
      cursor: 3,
      hasMore: true,
      records: [
        { type: 'event', event: { seq: 3, time: 30, type: 'user/message', data: { turn: 2, source: { kind: 'bot', handoff: true }, content: [{ type: 'text', text: '' }] } } },
      ],
    })
    await tick()
    inst.render()
    await tick()
    const tree = inst.render()
    assert.equal(pageCalls.length, 1, 'auto-fill ran despite part-start row while hasMore was true')
    assert.ok(JSON.stringify(tree).includes('Recovered before handoff'))
  } finally {
    inst.unmount()
    sse.reset()
  }
})

test('group chat resets auto-fill budget after full-refresh empty-tail wipe and does not burn budget during background refresh storm', async () => {
  defaultField = makeField()
  const calls = []
  let seq = 500
  let phase = 'exhaust'
  let releaseRefresh = null
  sandbox.__testCall = async (_endpoint, body) => {
    calls.push(plain(body))
    if (phase === 'exhaust') {
      seq -= 10
      if (!body.cursor) {
        return {
          roomId: 'r1',
          tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 500, roomSeq: 1, openCounts: {} },
          items: [],
          cursor: { part: 0, beforeSeq: 490 },
        }
      }
      return {
        roomId: 'r1',
        items: calls.length === 1 + MAX_AUTO_FILL_PAGES ? [{ id: '400', sessionId: 'r1', kind: 'user', text: 'Pre-refresh history', time: 400 }] : [],
        cursor: { part: 0, beforeSeq: seq },
      }
    }
    if (phase === 'storm-refresh') {
      await new Promise((resolve) => { releaseRefresh = resolve })
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 1500, roomSeq: 2, openCounts: {} },
        items: [],
        cursor: { part: 0, beforeSeq: 1020 },
      }
    }
    if (body.cursor?.beforeSeq === 1020) {
      return {
        roomId: 'r1',
        items: [{ id: '1010', sessionId: 'r1', kind: 'user', text: 'Recovered after budget exhaustion', time: 1010 }],
        cursor: null,
      }
    }
    return { roomId: 'r1', items: [], cursor: null }
  }
  const { team, emit } = makeRoomTeam()
  const inst = mount({ sessionId: 'r1', team })
  try {
    // 1. Exhaust all MAX_AUTO_FILL_PAGES auto-fills on initial open.
    for (let i = 0; i < MAX_AUTO_FILL_PAGES + 2; i += 1) {
      inst.render()
      await tick()
    }
    let tree = inst.render()
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['Pre-refresh history'])

    // 2. Start a background full refresh (`refresh === true`) that returns an intra-part empty scan wipe.
    //    While it is in flight (`refreshing === true`), auto-fill must NOT speculatively fire or burn budget.
    phase = 'storm-refresh'
    const callsBeforeRefresh = calls.length
    emit('hello', { resumed: false })
    inst.render()
    assert.equal(calls.filter(c => c.cursor?.beforeSeq === seq).length, 0, 'no speculative auto-fill while background refresh is in flight')

    // 3. Once the full refresh finishes with a wiped window (`items: [], cursor: 1020`), windowEpoch advances,
    //    resetting autoLoadRef so auto-fill immediately recovers history despite prior exhaustion.
    phase = 'recover'
    releaseRefresh?.()
    await tick()
    inst.render()
    await tick()
    tree = inst.render()
    assert.ok(calls.length > callsBeforeRefresh + 1, 'auto-fill fired immediately after full-refresh wipe')
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['Recovered after budget exhaustion'])
  } finally {
    inst.unmount()
  }
})

test('group chat surfaces Retry control if a full refresh fails while the transcript is empty', async () => {
  defaultField = makeField()
  let attempt = 0
  sandbox.__testCall = async () => {
    attempt += 1
    if (attempt === 1) {
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 0, roomSeq: 0, openCounts: {} },
        items: [],
        cursor: null,
      }
    }
    throw new Error('timeout')
  }
  const { team, emit } = makeRoomTeam()
  const inst = mount({ sessionId: 'r1', team })
  try {
    inst.render()
    await tick()
    inst.render()
    emit('hello', { resumed: false })
    await tick()
    const tree = inst.render()
    const retryBtn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft')[0]
    assert.ok(retryBtn, 'failed refresh on an empty room view surfaces a Retry button instead of silent blank')
  } finally {
    inst.unmount()
  }
})

test('group chat preserves backfill progress across identical empty-tail refreshes, preserves recovered history on reconnect, and yields/cancels queued reloads via timer', async () => {
  defaultField = makeField()
  const calls = []
  let releaseFirstRefresh = null
  let mode = 'identical-tail'
  const origSetTimeout = sandbox.setTimeout
  const origClearTimeout = sandbox.clearTimeout
  let nextTimerId = 1
  const timers = new Map()
  const clearedIds = []
  sandbox.setTimeout = (fn, ms) => {
    const id = nextTimerId++
    timers.set(id, { fn, ms })
    return id
  }
  sandbox.clearTimeout = (id) => {
    if (timers.delete(id)) clearedIds.push(id)
  }
  const yieldTimerCount = () => [...timers.values()].filter(e => e.ms === 0).length
  const flushYieldTimers = () => {
    const entries = [...timers.entries()].filter(([, e]) => e.ms === 0)
    for (const [id] of entries) timers.delete(id)
    for (const [, entry] of entries) entry.fn()
  }
  sandbox.__testCall = async (_endpoint, body) => {
    calls.push(plain(body))
    if (mode === 'identical-tail') {
      if (!body.cursor) {
        return {
          roomId: 'r1',
          tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 100, roomSeq: 1, openCounts: {} },
          items: [],
          cursor: { part: 0, beforeSeq: 100 },
        }
      }
      const next = body.cursor.beforeSeq - 1
      return {
        roomId: 'r1',
        items: [],
        cursor: { part: 0, beforeSeq: next },
      }
    }
    if (mode === 'incremental-ephemeral') {
      return {
        roomId: 'r1',
        incremental: true,
        tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 151, roomSeq: 2, openCounts: {} },
        items: [{ id: '151', sessionId: 'r1', kind: 'user', text: 'Incremental ephemeral', time: 151 }],
        cursor: null,
      }
    }
    if (mode === 'recovered-then-same-empty-tail') {
      if (!body.cursor) {
        return {
          roomId: 'r1',
          tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 150, roomSeq: 1, openCounts: {} },
          items: [],
          cursor: { part: 0, beforeSeq: 150 },
        }
      }
      return {
        roomId: 'r1',
        items: [{ id: '140', sessionId: 'r1', kind: 'user', text: 'Already recovered message', time: 140 }],
        cursor: null,
      }
    }
    if (mode === 'non-empty-to-same-cursor-empty') {
      if (!body.cursor) {
        return {
          roomId: 'r1',
          tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 180, roomSeq: 2, openCounts: {} },
          items: [],
          cursor: { part: 0, beforeSeq: 180 },
        }
      }
      return {
        roomId: 'r1',
        items: [{ id: '170', sessionId: 'r1', kind: 'user', text: 'Real history after retracted ephemeral', time: 170 }],
        cursor: null,
      }
    }
    if (mode === 'non-empty-seed') {
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 180, roomSeq: 1, openCounts: {} },
        items: [{ id: '180', sessionId: 'r1', kind: 'user', text: 'Ephemeral message', time: 180 }],
        cursor: { part: 0, beforeSeq: 180 },
      }
    }
    if (mode === 'storm-yield') {
      if (!body.cursor) {
        if (!releaseFirstRefresh) {
          await new Promise((resolve) => { releaseFirstRefresh = resolve })
          return {
            roomId: 'r1',
            tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 200, roomSeq: 2, openCounts: {} },
            items: [],
            cursor: { part: 0, beforeSeq: 200 },
          }
        }
        return {
          roomId: 'r1',
          ...(body.after ? { incremental: true } : {}),
          tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 200, roomSeq: 2, openCounts: {} },
          items: [],
          cursor: { part: 0, beforeSeq: 200 },
        }
      }
      return {
        roomId: 'r1',
        items: [{ id: '190', sessionId: 'r1', kind: 'user', text: 'Recovered during room event storm', time: 190 }],
        cursor: null,
      }
    }
    if (mode === 'cancel-on-unmount') {
      if (!body.cursor) {
        if (!releaseFirstRefresh) {
          await new Promise((resolve) => { releaseFirstRefresh = resolve })
          return {
            roomId: 'r1',
            tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 300, roomSeq: 3, openCounts: {} },
            items: [],
            cursor: { part: 0, beforeSeq: 300 },
          }
        }
        return {
          roomId: 'r1',
          tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 300, roomSeq: 3, openCounts: {} },
          items: [],
          cursor: { part: 0, beforeSeq: 300 },
        }
      }
      return { roomId: 'r1', items: [], cursor: null }
    }
    return { roomId: 'r1', items: [], cursor: null }
  }
  const { team, emit } = makeRoomTeam()
  const inst = mount({ sessionId: 'r1', team })
  try {
    // 1. Exhaust 8 empty backfill pages (100 -> 92) on initial load.
    for (let i = 0; i < MAX_AUTO_FILL_PAGES + 2; i += 1) {
      inst.render()
      await tick()
    }
    const callsAfterExhaust = calls.length
    assert.equal(callsAfterExhaust, 1 + MAX_AUTO_FILL_PAGES)

    // 2. Repeated full refresh returning the SAME tail cursor (100) must NOT advance windowEpoch or re-scan 8 pages.
    emit('hello', { resumed: false })
    await tick()
    inst.render()
    await tick()
    inst.render()
    assert.equal(calls.length, callsAfterExhaust + 1, 'identical empty tail refresh must not trigger a fresh 8-page rescan')

    // 3. New empty tail (150) recovers a message and reaches cursor=null; a subsequent reconnect returning the SAME
    //    empty tail (150) must PRESERVE the recovered message instead of wiping it to blank.
    mode = 'recovered-then-same-empty-tail'
    emit('hello', { resumed: false })
    await tick()
    inst.render()
    await tick()
    let tree = inst.render()
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['Already recovered message'])
    const callsBeforeSameTailReconnect = calls.length
    emit('hello', { resumed: false })
    await tick()
    tree = inst.render()
    assert.equal(calls.length, callsBeforeSameTailReconnect + 1, 'reconnect issued one full refresh')
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['Already recovered message'], 'same empty-tail reconnect preserves already-recovered history')

    // 3a. Non-empty incremental page after empty-tail backfill clears emptyTailKey so a subsequent
    //     same-cursor empty-tail reconnect does NOT retain a retracted incremental message.
    mode = 'incremental-ephemeral'
    emit('room', { roomId: 'r1' })
    await tick()
    tree = inst.render()
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['Already recovered message', 'Incremental ephemeral'])
    mode = 'recovered-then-same-empty-tail'
    emit('hello', { resumed: false })
    await tick()
    inst.render()
    await tick()
    tree = inst.render()
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['Already recovered message'], 'non-empty incremental page cleared emptyTailKey so retracted incremental item is wiped and real history re-recovered')

    // 3b. Non-empty tail with cursor 180 followed by same-cursor empty tail (e.g., retracted ephemeral message)
    //     must NOT preserve the stale ephemeral message; it wipes, advances windowEpoch, and auto-fills real history.
    mode = 'non-empty-seed'
    emit('hello', { resumed: false })
    await tick()
    tree = inst.render()
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['Ephemeral message'])
    mode = 'non-empty-to-same-cursor-empty'
    emit('hello', { resumed: false })
    await tick()
    inst.render()
    await tick()
    tree = inst.render()
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['Real history after retracted ephemeral'], 'non-empty tail -> same-cursor empty tail clears stale ephemeral message and recovers history')

    // 4. New tail (200) arrives during a continuous event storm: another room event queues a reload while the first
    //    refresh is in flight. Verify auto-fill claims the request slot BEFORE the yielded timer fires, AND the
    //    queued room refresh runs immediately after auto-fill (clearing the pending timer).
    mode = 'storm-yield'
    const stormStart = calls.length
    emit('hello', { resumed: false })
    await tick()
    emit('room', { roomId: 'r1' }) // queues reload while first refresh is in flight
    releaseFirstRefresh?.()
    await tick()
    assert.equal(yieldTimerCount(), 1, 'yielded reload scheduled via setTimeout(fn, 0) when empty view has cursor')
    inst.render()
    await tick()
    const stormCalls = calls.slice(stormStart)
    assert.equal(stormCalls.length, 3, 'initial full refresh + auto-fill + queued room refresh all issued')
    assert.equal(stormCalls[1]?.cursor?.beforeSeq, 200, 'auto-fill claimed the request slot immediately after yielded refresh')
    assert.equal(stormCalls[2]?.cursor, undefined, 'third request is the queued room refresh (not another earlier page)')
    assert.ok(stormCalls[2]?.after && typeof stormCalls[2].after === 'object', 'queued room refresh carried incremental after cursor')
    assert.equal(yieldTimerCount(), 0, 'pending yielded timer was cleared once queued refresh ran')
    tree = inst.render()
    assert.deepEqual(plain(all(tree, n => n.type === 'chat-rows')[0].props.items.map(i => i.text)), ['Recovered during room event storm'])

    // 5. When auto-fill does not claim the slot before the timer fires, flushing the yielded timer delivers the queued refresh.
    mode = 'cancel-on-unmount'
    releaseFirstRefresh = null
    emit('hello', { resumed: false })
    await tick()
    emit('room', { roomId: 'r1' })
    releaseFirstRefresh?.()
    await tick()
    assert.equal(yieldTimerCount(), 1, 'yielded timer scheduled before render')
    const callsBeforeTimerFlush = calls.length
    flushYieldTimers()
    await tick()
    assert.equal(calls.length, callsBeforeTimerFlush + 1, 'flushing yielded timer directly executes queued room refresh')

    // 6. Unmounting while a yielded reload timer is pending cancels the timer so stale reloads never fire.
    releaseFirstRefresh = null
    emit('hello', { resumed: false })
    await tick()
    emit('room', { roomId: 'r1' })
    releaseFirstRefresh?.()
    await tick()
    assert.equal(yieldTimerCount(), 1, 'yielded timer pending before unmount')
    const callsBeforeUnmount = calls.length
    inst.unmount()
    assert.equal(yieldTimerCount(), 0, 'unmount cleared pending yielded reload timer')
    assert.ok(clearedIds.length >= 1, 'clearTimeout was called for pending yielded timer')
    flushYieldTimers()
    await tick()
    assert.equal(calls.length, callsBeforeUnmount, 'no stale reload fired after unmount')
  } finally {
    inst.unmount()
    sandbox.setTimeout = origSetTimeout
    sandbox.clearTimeout = origClearTimeout
  }
})

test('empty-room full refresh failure with a resumable cursor surfaces Retry instead of silent Load earlier', async () => {
  defaultField = makeField()
  let attempt = 0
  let failRefresh = true
  sandbox.__testCall = async () => {
    attempt += 1
    if (attempt === 1) {
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 50, roomSeq: 1, openCounts: {} },
        items: [],
        cursor: { part: 0, beforeSeq: 50 },
      }
    }
    if (failRefresh) throw new Error('transient refresh error')
    return {
      roomId: 'r1',
      tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 50, roomSeq: 1, openCounts: {} },
      items: [{ id: 'm1', sessionId: 'r1', kind: 'user', text: 'recovered after retry', time: 100 }],
      cursor: null,
    }
  }
  const { team, emit } = makeRoomTeam()
  const inst = mount({ sessionId: 'r1', team })
  try {
    inst.render()
    await tick()
    inst.render()
    emit('hello', { resumed: false })
    await tick()
    const tree = inst.render()
    const retryBtn = all(tree, n => n.type === 'button' && n.props?.className === 'bt-soft' && JSON.stringify(n.props?.children ?? '').includes('Retry'))[0]
    assert.ok(retryBtn, 'empty-room refresh failure with resumable cursor must render Retry button')
    failRefresh = false
    retryBtn.props.onClick()
    await tick()
    const afterTree = inst.render()
    assert.ok(JSON.stringify(afterTree).includes('recovered after retry'), 'clicking Retry reloads room and recovers history')
  } finally {
    inst.unmount()
  }
})

test('non-empty underfilled DM escalates to EMPTY_AUTO_FILL_PAGE_SIZE after a stalled page and crosses >320 counted messages', async () => {
  sse.reset()
  const scroller = { ...makeField(), clientHeight: 800, scrollHeight: 220, scrollTop: 0 }
  defaultField = scroller
  const allRecords = []
  let seq = 1
  const push = (type, data) => allRecords.push({ type: 'event', event: { seq: seq++, time: seq * 1000, type, data } })
  // Older visible turn far above the hidden tool gap.
  push('turn/start', { turn: 1 })
  push('user/message', { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'older prompt' }] })
  push('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'older reply' }] } })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  // 420 hidden tool-call assistant messages (>320 remaining after the 40-message opening tail).
  push('turn/start', { turn: 2 })
  for (let i = 0; i < 420; i += 1) {
    const callId = `tc-${i}`
    push('assistant/message', { turn: 2, step: i + 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'edit_file', arguments: { path: `f${i}.js` } }] } })
    push('tool/call', { turn: 2, step: i + 1, callId, name: 'edit_file', arguments: { path: `f${i}.js` } })
    push('tool/result', { turn: 2, step: i + 1, callId, message: { source: { callId }, content: [{ type: 'text', text: 'ok' }] } })
  }
  push('assistant/message', { turn: 2, step: 421, message: { role: 'assistant', content: [{ type: 'text', text: 'opening reply' }] } })
  const openingTail = pageByMessageBudget(allRecords, 40).records
  const pageCalls = []
  let filledOnce = false
  sandbox.__testCall = async (endpoint, body) => {
    assert.equal(endpoint, 'session-page')
    pageCalls.push(plain(body))
    const beforeSeq = body.beforeSeq ?? Infinity
    const maxMessages = body.maxMessages ?? 40
    const older = allRecords.filter(r => r.event.seq < beforeSeq)
    const page = pageByMessageBudget(older, maxMessages)
    if (!filledOnce && page.records.some(r => r.event.data?.turn === 1)) {
      filledOnce = true
      scroller.scrollHeight = 1200
    }
    return page
  }
  const bot = { id: 'b-uf', name: 'Chief', color: 'blue', sessionId: 'b-uf', parts: [] }
  const roster = {
    ready: true,
    prefs: { showThinking: false },
    bots: [bot],
    byId: { 'b-uf': bot },
    rooms: [],
    roomsById: {},
    questions: {},
    exchangeTurns: {},
  }
  const team = {
    actions: { canReferenceChat: () => false, speech: () => undefined },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({}),
      useTurnClock: s => s({}),
      useSessionStatus: s => s(new Map()),
    },
  }
  const inst = mount({ sessionId: 'b-uf', team })
  try {
    inst.render()
    await tick()
    sse.get('b-uf').push('frame', {
      type: 'snapshot',
      header: { id: 'b-uf' },
      cursor: allRecords.at(-1).event.seq,
      hasMore: true,
      records: openingTail,
    })
    for (let i = 0; i < MAX_AUTO_FILL_PAGES + 2; i += 1) {
      await tick()
      inst.render()
      if (filledOnce) break
    }
    assert.equal(filledOnce, true, 'must cross >320 counted hidden tool messages and load older turn within MAX_AUTO_FILL_PAGES')
    assert.equal(pageCalls[0].maxMessages, 40, 'first underfilled non-empty page keeps default page size')
    assert.ok(pageCalls.length >= 2 && pageCalls.length <= MAX_AUTO_FILL_PAGES)
    assert.ok(pageCalls.slice(1).every(c => c.maxMessages === EMPTY_AUTO_FILL_PAGE_SIZE), `subsequent stalled pages must escalate to 200 (got ${JSON.stringify(pageCalls.map(c => c.maxMessages))})`)
  } finally {
    inst.unmount()
    sse.reset()
  }
})

test('completed classic turn with collapsed TurnProcessBar and text progress rows escalates to EMPTY_AUTO_FILL_PAGE_SIZE', async () => {
  sse.reset()
  const scroller = { ...makeField(), clientHeight: 800, scrollHeight: 240, scrollTop: 0 }
  defaultField = scroller
  const allRecords = []
  let seq = 1
  const push = (type, data) => allRecords.push({ type: 'event', event: { seq: seq++, time: seq * 1000, type, data } })
  push('turn/start', { turn: 1 })
  push('user/message', { turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'older classic prompt' }] })
  push('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'older classic reply' }] } })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  push('turn/start', { turn: 2 })
  for (let i = 0; i < 420; i += 1) {
    if (i > 0 && i % 10 === 0) {
      push('assistant/message', { turn: 2, step: i + 1, message: { role: 'assistant', content: [{ type: 'text', text: `progress update ${i}` }] } })
    }
    const callId = `cl-tc-${i}`
    push('assistant/message', { turn: 2, step: i + 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'edit_file', arguments: { path: `c${i}.js` } }] } })
    push('tool/call', { turn: 2, step: i + 1, callId, name: 'edit_file', arguments: { path: `c${i}.js` } })
    push('tool/result', { turn: 2, step: i + 1, callId, message: { source: { callId }, content: [{ type: 'text', text: 'ok' }] } })
  }
  push('assistant/message', { turn: 2, step: 421, message: { role: 'assistant', content: [{ type: 'text', text: 'closing classic reply' }] } })
  push('turn/end', { turn: 2, reason: { kind: 'completed' } })
  const openingTail = pageByMessageBudget(allRecords, 40).records
  const pageCalls = []
  let filledOnce = false
  sandbox.__testCall = async (endpoint, body) => {
    assert.equal(endpoint, 'session-page')
    pageCalls.push(plain(body))
    const beforeSeq = body.beforeSeq ?? Infinity
    const maxMessages = body.maxMessages ?? 40
    const older = allRecords.filter(r => r.event.seq < beforeSeq)
    const page = pageByMessageBudget(older, maxMessages)
    if (!filledOnce && page.records.some(r => r.event.data?.turn === 1)) {
      filledOnce = true
      scroller.scrollHeight = 1200
    }
    return page
  }
  const bot = { id: 'b-classic-uf', name: 'Agent', color: 'blue', sessionId: 'b-classic-uf', parts: [] }
  const roster = {
    ready: true,
    prefs: { showThinking: false },
    bots: [bot],
    byId: { 'b-classic-uf': bot },
    rooms: [],
    roomsById: {},
    questions: {},
    exchangeTurns: {},
  }
  const team = {
    actions: { canReferenceChat: () => false, speech: () => undefined },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({}),
      useTurnClock: s => s({}),
      useSessionStatus: s => s(new Map()),
    },
  }
  const inst = mount({ sessionId: 'b-classic-uf', team, classic: true })
  try {
    inst.render()
    await tick()
    sse.get('b-classic-uf').push('frame', {
      type: 'snapshot',
      header: { id: 'b-classic-uf' },
      cursor: allRecords.at(-1).event.seq,
      hasMore: true,
      records: openingTail,
    })
    let tree
    for (let i = 0; i < MAX_AUTO_FILL_PAGES + 2; i += 1) {
      await tick()
      tree = inst.render()
      if (filledOnce) break
    }
    const procBars = all(tree, n => n.props?.['data-turn-process'] === '2')
    assert.ok(procBars.some(p => !p.props['data-running'] && !p.props['data-errored'] && !p.props['data-open']), 'turn 2 process bar must stay completed and collapsed')
    assert.equal(filledOnce, true, `collapsed turn-process text progress rows must not block escalation to 200/page (pages=${JSON.stringify(pageCalls.map(c => c.maxMessages))})`)
    assert.equal(pageCalls[0].maxMessages, 40, 'first underfilled page keeps default page size')
    assert.ok(pageCalls.length >= 2 && pageCalls.length <= MAX_AUTO_FILL_PAGES, `expected <= ${MAX_AUTO_FILL_PAGES} pages, got ${pageCalls.length}`)
    assert.ok(pageCalls.slice(1).every(c => c.maxMessages === EMPTY_AUTO_FILL_PAGE_SIZE), `stalled pages must escalate to 200 (got ${JSON.stringify(pageCalls.map(c => c.maxMessages))})`)
  } finally {
    inst.unmount()
    sse.reset()
  }
})

test('ordinary non-empty underfilled DM keeps default page size while each page adds visible rows, and resets scan state once filled', async () => {
  sse.reset()
  const scroller = { ...makeField(), clientHeight: 800, scrollHeight: 200, scrollTop: 0 }
  defaultField = scroller
  const pageCalls = []
  let phase = 0
  const resizeCallbacks = []
  const origRO = sandbox.ResizeObserver
  sandbox.ResizeObserver = class FakeRO {
    constructor(cb) { resizeCallbacks.push(cb) }
    observe() {}
    disconnect() {}
  }
  sandbox.__testCall = async (endpoint, body) => {
    assert.equal(endpoint, 'session-page')
    pageCalls.push(plain(body))
    phase += 1
    if (phase === 1) {
      return {
        records: [{ type: 'event', event: { seq: 99, time: 99, type: 'user/message', data: { turn: 9, source: { kind: 'user' }, content: [{ type: 'text', text: 'visible page 1' }] } } }],
        hasMore: true,
      }
    }
    if (phase === 2) {
      // Hidden page (no new visible rows) while still underfilled -> page 3 escalates to 200.
      return {
        records: [{ type: 'event', event: { seq: 98, time: 98, type: 'tool/result', data: { turn: 8, callId: 'c1', message: { source: { callId: 'c1' }, content: [{ type: 'text', text: 'ok' }] } } } }],
        hasMore: true,
      }
    }
    if (phase === 3) {
      scroller.scrollHeight = 1100
      return {
        records: [{ type: 'event', event: { seq: 97, time: 97, type: 'user/message', data: { turn: 7, source: { kind: 'user' }, content: [{ type: 'text', text: 'fills viewport' }] } } }],
        hasMore: true,
      }
    }
    return {
      records: [{ type: 'event', event: { seq: 96, time: 96, type: 'user/message', data: { turn: 6, source: { kind: 'user' }, content: [{ type: 'text', text: 'after resize' }] } } }],
      hasMore: false,
    }
  }
  const bot = { id: 'b-ord', name: 'Chief', color: 'blue', sessionId: 'b-ord', parts: [] }
  const roster = {
    ready: true,
    prefs: { showThinking: false },
    bots: [bot],
    byId: { 'b-ord': bot },
    rooms: [],
    roomsById: {},
    questions: {},
    exchangeTurns: {},
  }
  const team = {
    actions: { canReferenceChat: () => false, speech: () => undefined },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({}),
      useTurnClock: s => s({}),
      useSessionStatus: s => s(new Map()),
    },
  }
  const inst = mount({ sessionId: 'b-ord', team })
  try {
    inst.render()
    await tick()
    sse.get('b-ord').push('frame', {
      type: 'snapshot',
      header: { id: 'b-ord' },
      cursor: 100,
      hasMore: true,
      records: [{ type: 'event', event: { seq: 100, time: 100, type: 'user/message', data: { turn: 10, source: { kind: 'user' }, content: [{ type: 'text', text: 'opening visible' }] } } }],
    })
    for (let i = 0; i < 4; i += 1) {
      await tick()
      inst.render()
    }
    assert.deepEqual(pageCalls.map(c => c.maxMessages), [40, 40, EMPTY_AUTO_FILL_PAGE_SIZE])

    // Grow viewport taller after viewport had been filled -> emptyScanActive must reset so next fill requests 40 again.
    scroller.clientHeight = 1500
    for (const cb of resizeCallbacks) cb()
    await tick()
    inst.render()
    assert.deepEqual(pageCalls.map(c => c.maxMessages), [40, 40, EMPTY_AUTO_FILL_PAGE_SIZE, 40])
  } finally {
    inst.unmount()
    sandbox.ResizeObserver = origRO
    sse.reset()
  }
})

test('group room underfilled empty pages never request EMPTY_AUTO_FILL_PAGE_SIZE', async () => {
  const scroller = { ...makeField(), clientHeight: 800, scrollHeight: 200, scrollTop: 0 }
  defaultField = scroller
  const calls = []
  let seq = 100
  sandbox.__testCall = async (_endpoint, body) => {
    calls.push(plain(body))
    seq -= 10
    if (!body.cursor) {
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 100, roomSeq: 1, openCounts: {} },
        items: [{ id: '100', sessionId: 'r1', kind: 'user', text: 'opening', time: 100 }],
        cursor: { part: 0, beforeSeq: 100 },
      }
    }
    return { roomId: 'r1', items: [], cursor: seq > 60 ? { part: 0, beforeSeq: seq } : null }
  }
  const { team } = makeRoomTeam()
  const inst = mount({ sessionId: 'r1', team })
  try {
    for (let i = 0; i < 6; i += 1) {
      inst.render()
      await tick()
    }
    assert.ok(calls.length >= 3)
    assert.ok(calls.every(c => c.maxMessages === undefined), `group room must never pass maxMessages (got ${JSON.stringify(calls)})`)
  } finally {
    inst.unmount()
  }
})
