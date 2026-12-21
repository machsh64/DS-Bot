import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))
const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))

const stubs = {
  'cells.js': `
    export const Bubbles = ({ texts }) => ({ type: 'bubbles', props: { texts, children: texts } })
    export const ThinkingRow = ({ text, live }) => ({ type: 'thinking', props: { text, live, children: [text] } })
    export const AgentActivityRow = ({ items, live }) => ({ type: 'agent-activity', props: { items, live, children: items ?? [] } })
    export const EarlierParts = ({ sessionId }) => ({ type: 'earlier-parts', props: { sessionId, children: [] } })
    export const PartLine = () => null
    export const NewDivider = () => ({ type: 'new-divider', props: { children: [] } })
    export const unseenSince = () => false
    export const ChatRows = props => ({ type: 'chat-rows', props: { ...props, children: [] } })
    export const Shimmer = ({ children }) => ({ type: 'shimmer', props: { children: [children] } })
    export const Elapsed = () => null
    export const workPhrase = () => ''
    export const ToolCell = props => ({ type: 'tool-cell', props: { ...props, children: [] } })
    export const isBotTool = name => ['show_view', 'ask_user', 'request_secret', 'message_bot', 'computer_handoff'].includes(name)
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
const effect = (make, deps) => {
  const cell = slot(() => ({}))
  if (!cell.deps || deps === undefined || deps.some((value, index) => !Object.is(value, cell.deps[index]))) {
    current.effects.push(() => { cell.stop?.(); cell.stop = make(); cell.deps = deps })
  }
}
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
  useLayoutEffect: effect,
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
const { Chat, MAX_AUTO_FILL_PAGES, clearScrollPositionCache, mergeLatestPage, prependRoomItems, shouldAutoFillEarlier } = moduleObj.exports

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
    effects: [],
    props,
    render(next = instance.props) {
      flushStateUpdates()
      instance.props = next
      current = instance
      const out = expand(react.createElement(Chat, next))
      current = undefined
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
  const scroller = { ...makeField(), clientHeight: 600, scrollHeight: 180, scrollTop: 0 }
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
