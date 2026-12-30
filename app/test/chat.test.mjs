import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// The app's composer shares the Enter preference with the plugin's: the voice
// buttons read it from the roster, and a plain Enter submits only while it says
// Enter sends; off, the field's own newline stands and the send button submits.
// Parts of the page outside the composer are stubbed: this checks the wiring
// from the chat's hooks down to the textarea and the plugin's voice buttons.
const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))
const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))
const stubs = {
  'cells.js': 'export const Bubbles = ({ texts }) => ({ type: "bubbles", props: { texts, children: texts } })\nexport const ThinkingRow = ({ text, live }) => ({ type: "thinking", props: { text, live, children: [text] } })\nexport const AgentActivityRow = ({ items, live }) => ({ type: "agent-activity", props: { items, live, children: items ?? [] } })\nexport const EarlierParts = () => null\nexport const PartLine = () => null\nexport const ReadAloudButton = () => null\nexport const NewDivider = () => ({ type: "new-divider", props: { className: "bt-new-sep", children: [] } })\nexport const unseenSince = (visit, time) => typeof visit?.seen === "number" && Number.isFinite(time) && time > visit.seen && time <= visit.entered\nexport const ChatRows = (props) => ({ type: "chat-rows", props: { ...props, children: [] } })\nexport const Shimmer = () => null\nexport const Elapsed = () => null\nexport const workPhrase = () => ""\nexport const ToolCell = (props) => ({ type: "tool-cell", props: { ...props, children: [] } })\nexport const isBotTool = name => ["show_view", "ask_user", "request_secret", "message_bot", "computer_handoff"].includes(name)\n',
  'widget-cell.js': 'export const WidgetCell = () => null\nexport const ViewTail = () => null\nexport const AnsweredReply = () => null\n',
  'model-menu.js': 'export const ModelChoiceTail = () => null\nexport const ModelKeyCard = () => null\nexport const ModelMenu = () => null\nexport const Caret = () => null\nexport const useAnchoredMenu = () => ({ open: false, setOpen() {}, triggerRef: { current: null }, menuRef: { current: null }, style: {} })\nexport const modelOf = () => null\nexport const manageModels = () => undefined\n',
  'api.js': 'export const call = (...args) => globalThis.__testCall(...args)\n',
  'primitives.js': 'export const FishLogo = ({ size, className }) => ({ type: "fish-logo", props: { size, className, children: [] } })\nexport const MarkdownText = ({ text }) => ({ type: "markdown", props: { text, children: [text] } })\nexport const JsonBlock = ({ value }) => ({ type: "json-block", props: { value, children: [] } })\nexport const writeClipboard = async () => true\nexport const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ""))?.[1] ?? ""\nexport const fileSizeText = bytes => (Number.isFinite(bytes) ? `${bytes} B` : "")\n',
}
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../ui/src/chat.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser',
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))], write: false, logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'app-chat-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|api|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'app-chat-stub' }
      })
      // Sibling modules inside `ds-bot/src/client/` import `./cells.js`, `./widget-cell.js`,
      // `./model-menu.js`, `./api.js` relatively; stub those too without intercepting `app/ui/src/api.js`.
      bundler.onResolve({ filter: /^\.\/(cells|widget-cell|model-menu|api)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'app-chat-stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'app-chat-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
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
  if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps[index])) {
    current.effects.push(() => { cell.stop?.(); cell.stop = make(); cell.deps = deps })
  }
}
// Null refs get a field stand-in: the composer's own effects touch its style,
// focus and caret before the browser would have attached the real textarea.
const field = {
  style: {}, scrollHeight: 0, selectionStart: 0, selectionEnd: 0,
  focus() {}, closest: () => null, contains: () => false,
  addEventListener() {}, removeEventListener() {}, abort() {},
}
class TestComponent {
  constructor(props) { this.props = props; this.state = {} }
  setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state, this.props) : next) } }
}
const MEMO_TYPE = Symbol.for('react.memo')
const react = {
  Component: TestComponent,
  Fragment: 'fragment',
  Suspense: ({ children }) => children,
  lazy(loader) {
    let resolved = null
    let pending = null
    return function Lazy(props) {
      if (resolved) return react.createElement(resolved, props)
      if (!pending) pending = Promise.resolve().then(loader).then((mod) => { resolved = mod?.default ?? mod })
      return null
    }
  },
  memo: fn => ({ $$typeof: MEMO_TYPE, type: fn }),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  useState: (initial) => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial === null ? field : initial })),
  useEffect: effect, useLayoutEffect: effect,
  useMemo: (make, deps) => {
    const cell = slot(() => ({}))
    if (!cell.deps || !deps || deps.some((value, index) => !Object.is(value, cell.deps[index]))) {
      cell.deps = deps
      cell.value = make()
    }
    return cell.value
  },
  useCallback: fn => fn,
  useId: () => slot(() => ({ id: 'card-id' })).id,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createContext: value => ({ _default: value, Provider: ({ children }) => children }),
  useContext: ctx => ctx?._default,
}
const module = { exports: {} }
const defaultCall = async () => ({ sessionId: 'b1', items: [], cursor: null })
// Controllable SSE stream for `openSessionFollow` (`/api/bot/session?...`).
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
      url,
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
  return { fetch, get: id => streams.get(id), clear: () => { for (const s of streams.values()) s.close(); streams.clear() } }
}
const sse = createSseControl()
const sandbox = {
  module, exports: module.exports,
  __testCall: defaultCall,
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    throw new Error(`no platform module ${name}`)
  },
  AbortController, TextDecoder, URLSearchParams, console,
  window: { addEventListener() {}, removeEventListener() {}, innerHeight: 800 },
  document: { querySelector: () => null, body: { toggleAttribute() {}, removeAttribute() {} }, activeElement: null, addEventListener() {}, removeEventListener() {}, documentElement: { addEventListener() {}, removeEventListener() {} } },
  navigator: { language: 'en' },
  setTimeout: () => 0, clearTimeout() {},
  requestAnimationFrame: fn => setImmediate(() => fn(0)), cancelAnimationFrame: id => clearImmediate(id), performance: { now: () => 0 },
  fetch: (...args) => sse.fetch(...args),
}
runInNewContext(outputFiles[0].text, sandbox)
const { Chat } = module.exports

// Function children stay inert in the React stand-in, so the tree is expanded by
// calling them with per-component fiber buckets so dynamic siblings never shift hook slots.
const resolveType = type => (type && typeof type === 'object' && type.$$typeof === MEMO_TYPE ? type.type : type)

const expand = (node, path = 'root') => {
  if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${path}[${child?.props?.key ?? idx}]`))
  if (!node || typeof node !== 'object') return node
  const fn = resolveType(node.type)
  // SelectMenu stays unexpanded so tests can drive it by its props
  // (value/options/onChange) instead of simulating portal menus; its own
  // rendering is covered by select-menu.test.js.
  if (typeof fn === 'function' && fn.name === 'SelectMenu') return node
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
  return { ...node, props: { ...node.props, children: node.props.children.map((child, idx) => expand(child, `${path}.${idx}`)) } }
}
const mount = (props) => {
  const instance = {
    fibers: new Map(), effects: [], props,
    render(next = instance.props) {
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
  return [...(check(node) ? [node] : []), ...all(node.props.children, check)]
}
const textarea = node => all(node, child => child.type === 'textarea' && child.props?.['data-bt-composer-input'] !== undefined)[0]
const sendButton = node => all(node, child => child.type === 'button' && child.props?.className === 'dsb-send')[0]
const answerField = node => all(node, child => child.props?.className === 'bt-q-input')[0]
const enter = (extra = {}) => ({
  key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false }, prevented: false,
  preventDefault() { this.prevented = true }, ...extra,
})
const tick = () => new Promise(resolve => setImmediate(resolve))
const plain = value => JSON.parse(JSON.stringify(value))

// Mounts a Bot's chat with `prefs` in the roster, types a draft, and returns the
// send log plus the rendered tree accessor.
const view = (prefs, ready = true, question, { ui = {}, uiActions = {}, waitForSend, stageFile = async () => ({ id: 'staged-follow-up' }), readOnly = false } = {}) => {
  const listeners = new Set()
  const sent = []
  const answered = []
  const roster = { ready, readOnly: readOnly ? { pid: 1 } : null, prefs, byId: { b1: { id: 'b1', name: 'Bot' } }, roomsById: {}, exchangeTurns: {}, questions: question ? { b1: question } : {} }
  const team = {
    actions: {
      ...uiActions,
      noteSent() {},
      stageFile,
      send: async (sessionId, text, options) => { sent.push([sessionId, text]); await waitForSend?.(options) },
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
      answerQuestion: async (sessionId, id, answer) => { answered.push([sessionId, id, answer]) },
      dismissQuestion() {},
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select(ui),
      useTurnClock: select => select({}),
      useSessionStatus: select => select(new Map()),
    },
    chat: { on: fn => { listeners.add(fn); return () => listeners.delete(fn) } },
  }
  const instance = mount({ sessionId: 'b1', team })
  textarea(instance.render()).props.onChange({ target: { value: 'hi' } })
  return {
    sent,
    answered,
    setBot: patch => { roster.byId.b1 = { ...roster.byId.b1, ...patch } },
    emit: (event, data) => { for (const listener of listeners) listener(event, data) },
    pushFrame: (frame, id = 'b1') => sse.get(id)?.push('frame', frame),
    tree: () => instance.render(),
    unmount: () => instance.unmount(),
  }
}

test('Bot chat Retry waits for a same-code credential block from another session to clear', async () => {
  const resumed = []
  const { tree, pushFrame, unmount, setBot } = view({}, true, undefined, {
    uiActions: { resume: async (botId, target) => resumed.push([botId, target]) },
  })
  const retry = () => all(tree(), node => node.type === 'button' && node.props.className === 'dsb-continue-btn')[0]
  try {
    textarea(tree()).props.onChange({ target: { value: '' } })
    setBot({ blocked: { code: 'AUTH', sessionId: 'b1' } })
    pushFrame({ type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 1, hasMore: false,
      records: [{ event: { type: 'turn/error', seq: 1, time: 100, data: { turn: 1, code: 'AUTH' } } }],
    })
    await tick()
    tree()
    assert.equal(retry(), undefined)
    setBot({ blocked: { code: 'AUTH', roomId: 'desk', sessionId: 'desk-b1' } })
    tree()
    assert.equal(retry(), undefined)

    setBot({ blocked: undefined })
    tree()
    const button = retry()
    assert.ok(button)
    button.props.onClick()
    await tick()
    assert.deepEqual(plain(resumed), [['b1', { sessionId: 'b1' }]])
  } finally {
    unmount()
  }
})

test('with Enter sending on, a plain Enter sends the draft and clears it', async () => {
  const { sent, tree } = view({ enterToSend: true })
  assert.equal(all(tree(), node => node.props?.role === 'tablist').length, 0)
  assert.equal(new URL(sse.get('b1').url, 'http://localhost').searchParams.has('stats'), false)
  const event = enter()
  textarea(tree()).props.onKeyDown(event)
  await tick()
  assert.equal(event.prevented, true)
  assert.deepEqual(plain(sent), [['b1', 'hi']])
  assert.equal(textarea(tree()).props.value, '')
})

test('pressing Enter clears the draft immediately without double-submitting while awaiting host confirmation', async () => {
  let acknowledge
  const waitForSend = () => new Promise(resolve => { acknowledge = resolve })
  const { sent, tree, unmount } = view({ enterToSend: true }, true, undefined, { waitForSend })
  try {
    textarea(tree()).props.onKeyDown(enter())
    await tick()
    assert.equal(textarea(tree()).props.value, '')
    const emptyBtn = sendButton(tree())
    assert.equal(emptyBtn.props.disabled, true)
    assert.equal(emptyBtn.props['data-blocked'], undefined)
    // Pressing Enter again immediately while the send is in flight must not submit twice.
    textarea(tree()).props.onKeyDown(enter())
    await tick()
    assert.deepEqual(plain(sent), [['b1', 'hi']])
    acknowledge(true)
    await tick()
    assert.equal(textarea(tree()).props.value, '')
  } finally {
    unmount()
  }
})

test('a failed send restores into an empty composer with the same requestId for idempotent retry', async () => {
  const ids = []
  let rejectFirst
  const waitForSend = ({ requestId }) => {
    ids.push(requestId)
    if (ids.length === 1) return new Promise((_, reject) => { rejectFirst = reject })
    if (ids.length === 2) throw Object.assign(new Error('offline'), { code: 'bot/unavailable', details: { requestId } })
    return true
  }
  const { tree, unmount } = view({ enterToSend: true }, true, undefined, { waitForSend })
  try {
    textarea(tree()).props.onKeyDown(enter())
    await tick()
    assert.equal(textarea(tree()).props.value, '')
    rejectFirst(Object.assign(new Error('offline'), { code: 'bot/unavailable', details: { requestId: ids[0] } }))
    await tick()
    await tick()
    assert.equal(textarea(tree()).props.value, 'hi')
    assert.ok(all(tree(), n => n.type === 'p' && n.props?.className === 'dsb-composer-error').length === 1)
    textarea(tree()).props.onKeyDown(enter())
    await tick()
    assert.equal(textarea(tree()).props.value, '')
    assert.equal(ids.length, 3)
    assert.equal(ids[1], ids[0])
    assert.equal(ids[2], ids[0])
  } finally {
    unmount()
  }
})

test('disabled composer with draft text marks send as blocked and CSS hides voice swap while sending or blocked', async () => {
  const { tree, unmount } = view({ enterToSend: true }, true, undefined, { readOnly: true })
  try {
    const blockedBtn = sendButton(tree())
    assert.equal(textarea(tree()).props.value, 'hi')
    assert.equal(blockedBtn.props.disabled, true)
    assert.equal(blockedBtn.props['data-blocked'], '')
    assert.equal(blockedBtn.props['data-sending'], undefined)
  } finally {
    unmount()
  }
  const appCss = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  assert.match(appCss, /\.dsb-send:disabled:not\(\[data-blocked\]\):not\(\[data-sending\]\)\{display:none\}/)
  assert.match(appCss, /\[data-bt-composer\]:has\(\.dsb-send:disabled:not\(\[data-blocked\]\):not\(\[data-sending\]\)\):not\(\[data-running\]\):not\(:has\(\.dsb-continue-btn\)\) \.bt-voice\{display:inline-grid\}/)
  // Only the send button wears the accent; an empty group composer leaves the mic quiet.
  assert.doesNotMatch(appCss, /\.bt-mic:not\(\[aria-pressed=true\]\)\{[^}]*--bt-accent/)
})

test('the inline quote-note editor uses the row focus ring instead of a textarea outline', () => {
  const appCss = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  assert.match(appCss, /\.dsb-quote-row \.dsb-quote-note-input:focus\{outline:none\}/)
  assert.match(appCss, /\.dsb-quote-row\[data-editing\]\{border-color:color-mix\(in srgb,var\(--bt-accent\) 55%,var\(--bt-line-2\)\);box-shadow:0 0 0 1px color-mix\(in srgb,var\(--bt-accent\) 24%,transparent\);background:var\(--bt-main\)\}/)
})

test('Composer Send and Stop have enabled-only press feedback without scale under reduced motion', () => {
  const appCss = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  assert.match(appCss, /\.dsb-send,\.dsb-stop\{[^}]*transition:[^}]*var\(--bt-tap-scale-transition,scale \.15s ease\)/)
  assert.match(appCss, /\.dsb-send:not\(:disabled\):active,\.dsb-stop:not\(:disabled\):active\{scale:\.9\}/)
  assert.match(appCss, /@media \(prefers-reduced-motion:reduce\)\{\.dsb-send:not\(:disabled\):active,\.dsb-stop:not\(:disabled\):active\{scale:none;opacity:\.8\}\}/)
  assert.match(appCss, /body:is\(\[data-bt-effects=reduced\],\[data-bt-effects=off\],\[data-bt-motion=quiet\]\) :is\(\.dsb-send,\.dsb-stop\)\{transition:none\}/)
  assert.match(appCss, /body:is\(\[data-bt-effects=reduced\],\[data-bt-effects=off\],\[data-bt-motion=quiet\]\) :is\(\.dsb-send,\.dsb-stop\):not\(:disabled\):active\{scale:none;opacity:\.8\}/)
  assert.match(appCss, /\.dsb-send:focus-visible,\.dsb-stop:focus-visible,[^{]+\{outline:/)
})

test('clearing an unconfirmed draft and typing the same message starts a new send', async () => {
  const ids = []
  const waitForSend = ({ requestId }) => {
    ids.push(requestId)
    if (ids.length <= 2) {
      throw Object.assign(new Error('Not confirmed'), { code: 'bot/unavailable', details: { requestId } })
    }
    return true
  }
  const { tree, unmount } = view({ enterToSend: true }, true, undefined, { waitForSend })
  try {
    sendButton(tree()).props.onClick()
    await tick()
    assert.equal(textarea(tree()).props.value, 'hi')
    assert.equal(ids.length, 2)
    assert.equal(ids[1], ids[0])
    textarea(tree()).props.onChange({ target: { value: '' } })
    textarea(tree()).props.onChange({ target: { value: 'hi' } })
    sendButton(tree()).props.onClick()
    await tick()
    assert.equal(ids.length, 3)
    assert.notEqual(ids[2], ids[0])
    assert.equal(textarea(tree()).props.value, '')
  } finally {
    unmount()
  }
})

test('clearing and retyping an in-flight draft starts a new send after an unconfirmed reply', async () => {
  const ids = []
  let rejectRetry
  const waitForSend = ({ requestId }) => {
    ids.push(requestId)
    const unavailable = () => Object.assign(new Error('Not confirmed'), {
      code: 'bot/unavailable', details: { requestId },
    })
    if (ids.length === 1) throw unavailable()
    if (ids.length === 2) return new Promise((_, reject) => { rejectRetry = () => reject(unavailable()) })
    return true
  }
  const { tree, unmount } = view({ enterToSend: true }, true, undefined, { waitForSend })
  try {
    sendButton(tree()).props.onClick()
    await tick()
    assert.deepEqual(ids, [ids[0], ids[0]])
    textarea(tree()).props.onChange({ target: { value: '' } })
    textarea(tree()).props.onChange({ target: { value: 'hi' } })
    rejectRetry()
    await tick()
    assert.equal(textarea(tree()).props.value, 'hi')
    sendButton(tree()).props.onClick()
    await tick()
    assert.equal(ids.length, 3)
    assert.notEqual(ids[2], ids[0])
    assert.equal(textarea(tree()).props.value, '')
  } finally {
    unmount()
  }
})

test('undoing an attachment addition keeps the unconfirmed send request ID', async () => {
  const ids = []
  const waitForSend = ({ requestId }) => {
    ids.push(requestId)
    if (ids.length <= 2) {
      throw Object.assign(new Error('Not confirmed'), { code: 'bot/unavailable', details: { requestId } })
    }
    return true
  }
  const { tree, unmount } = view({ enterToSend: true }, true, undefined, { waitForSend })
  try {
    sendButton(tree()).props.onClick()
    await tick()
    assert.equal(textarea(tree()).props.value, 'hi')
    assert.equal(ids.length, 2)
    const file = { name: 'extra.txt', type: 'text/plain', size: 1, arrayBuffer: async () => new Uint8Array([1]).buffer }
    const picker = all(tree(), n => n.type === 'input' && n.props?.type === 'file')[0]
    picker.props.onChange({ target: { files: [file], value: '' } })
    await tick()
    all(tree(), n => n.props?.className === 'dsb-attach-x')[0].props.onClick()
    sendButton(tree()).props.onClick()
    await tick()
    assert.deepEqual(ids, [ids[0], ids[0], ids[0]])
    assert.equal(textarea(tree()).props.value, '')
  } finally {
    unmount()
  }
})

async function checkStoredSendRetry(withAttachment) {
  const attempts = []
  const replies = []
  let staged = 0
  const waitForSend = options => {
    attempts.push(options)
    return new Promise((resolve, reject) => { replies.push({ resolve, reject }) })
  }
  const { tree, pushFrame, unmount } = view({ enterToSend: true }, true, undefined, {
    waitForSend,
    stageFile: async () => ({ id: `staged-${++staged}` }),
  })
  const pendingCount = () => all(tree(), n => n.props?.className === 'dsb-pending-meta').length
  try {
    await tick()
    pushFrame({ type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false })
    const file = { name: 'receipt.txt', type: 'text/plain', size: 1, arrayBuffer: async () => new Uint8Array([1]).buffer }
    const addFile = () => {
      all(tree(), n => n.type === 'input' && n.props?.type === 'file')[0].props.onChange({ target: { files: [file], value: '' } })
    }
    if (withAttachment) {
      addFile()
      await tick()
    }
    sendButton(tree()).props.onClick()
    await tick()
    assert.equal(pendingCount(), 1)

    const { requestId } = attempts[0]
    const unavailable = () => Object.assign(new Error('Not confirmed'), {
      code: 'bot/unavailable', details: { requestId },
    })
    pushFrame({ type: 'event', event: { type: 'user/message', seq: 1, time: Date.now(), data: {
      source: { kind: 'user', rpcId: requestId },
      content: [
        { type: 'text', text: 'hi' },
        ...(withAttachment ? [{ type: 'file', attachment: { attachmentId: 'stored-file', name: file.name, bytes: file.size } }] : []),
      ],
    } } })
    await tick()
    assert.equal(pendingCount(), 0)
    replies[0].reject(unavailable())
    await tick()
    assert.equal(attempts.length, 2)
    assert.equal(pendingCount(), 0, 'retry does not add another bubble')
    replies[1].reject(unavailable())
    await tick()

    if (!withAttachment) {
      addFile()
      await tick()
      all(tree(), n => n.props?.className === 'dsb-attach-x')[0].props.onClick()
    }
    sendButton(tree()).props.onClick()
    await tick()
    assert.equal(attempts.length, 3)
    assert.ok(attempts.every(attempt => attempt.requestId === requestId))
    if (withAttachment) assert.equal(new Set(attempts.map(attempt => attempt.files[0])).size, 1)
    else assert.ok(attempts.every(attempt => attempt.files === undefined))
    assert.equal(pendingCount(), 0, 'manual retry does not reinsert a bubble for an already stored send')
    replies[2].resolve(true)
    await tick()
    assert.equal(pendingCount(), 0, 'a real ack does not leave a second bubble after the stored row')
    assert.equal(textarea(tree()).props.value, '')
    assert.equal(all(tree(), n => n.props?.className === 'bt-umsg').length, 1, 'the stored user row remains')
  } finally {
    unmount()
  }
}

test('a stored attachment send does not regain a pending bubble when retried', () => checkStoredSendRetry(true))
test('a stored text-only send does not regain a pending bubble after adding and removing a file', () => checkStoredSendRetry(false))

test('acknowledging sent text leaves a follow-up attachment without the sent text', async () => {
  let acknowledge
  const waitForSend = () => new Promise(resolve => { acknowledge = resolve })
  const { tree, unmount } = view({ enterToSend: true }, true, undefined, { waitForSend })
  try {
    sendButton(tree()).props.onClick()
    await tick()
    assert.equal(textarea(tree()).props.value, '')
    const file = { name: 'follow-up.txt', type: 'text/plain', size: 1, arrayBuffer: async () => new Uint8Array([1]).buffer }
    const picker = all(tree(), n => n.type === 'input' && n.props?.type === 'file')[0]
    picker.props.onChange({ target: { files: [file], value: '' } })
    await tick()
    assert.equal(textarea(tree()).props.value, '')
    acknowledge(true)
    await tick()
    assert.equal(textarea(tree()).props.value, '')
    assert.equal(all(tree(), n => n.props?.className === 'dsb-attach-chip').length, 1)
    const remove = all(tree(), n => n.props?.className === 'dsb-attach-x')[0]
    remove.props.onClick()
    tree()
  } finally {
    unmount()
  }
})

test('DM jump reopens the session once after its initial load fails', async () => {
  const ui = { messageJump: null }
  const notices = []
  const scrolled = []
  const highlights = []
  const fetch = sandbox.fetch
  let opens = 0
  sandbox.fetch = (url, ...args) => {
    if (new URL(url, 'http://localhost').searchParams.get('id') === 'b1') opens += 1
    return fetch(url, ...args)
  }
  field.querySelectorAll = () => []
  const { tree, pushFrame, unmount } = view({}, true, undefined, {
    ui,
    uiActions: {
      notice: text => notices.push(text),
      finishMessageJump: jump => {
        assert.equal(jump, ui.messageJump)
        ui.messageJump = null
      },
    },
  })
  try {
    assert.equal(opens, 1)
    const first = sse.get('b1')
    first.close()
    await tick()
    const failedTree = tree()
    assert.ok(all(failedTree, node => node.props?.className === 'dsb-session-error').length)
    ui.messageJump = { sessionId: 'b1', role: 'response', messageId: 'event:2' }
    tree()
    await tick()
    assert.equal(opens, 2, 'the jump must reopen the failed initial session')
    assert.notEqual(sse.get('b1'), first)
    pushFrame({
      type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 2, hasMore: false,
      records: [
        { event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } },
        { event: { type: 'assistant/message', seq: 2, time: 110, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Recovered reply' }] } } } },
      ],
    })
    await tick()
    field.querySelectorAll = () => [{
      getAttribute: name => ({ 'data-bt-message-session': 'b1', 'data-bt-message-role': 'response', 'data-bt-message-id': 'event:2' })[name],
      scrollIntoView: ({ block }) => scrolled.push(block),
      classList: { add: name => highlights.push(name), remove() {} },
    }]
    assert.match(JSON.stringify(tree()), /Recovered reply/)
    await tick()
    await tick()
    assert.equal(opens, 2)
    assert.equal(ui.messageJump, null)
    assert.deepEqual(scrolled, ['center'])
    assert.deepEqual(highlights, ['bt-message-jump'])
    assert.deepEqual(notices, [])
  } finally {
    unmount()
    sandbox.fetch = fetch
    delete field.querySelectorAll
  }
})

test('DM jump reports a missing result when no earlier history remains', async () => {
  const ui = { messageJump: null }
  const notices = []
  field.querySelectorAll = () => []
  const { tree, pushFrame, unmount } = view({}, true, undefined, {
    ui,
    uiActions: { notice: text => notices.push(text), finishMessageJump: () => { ui.messageJump = null } },
  })
  try {
    pushFrame({
      type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 1, hasMore: false,
      records: [{ event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } }],
    })
    await tick()
    tree()
    ui.messageJump = { sessionId: 'b1', role: 'response', messageId: 'event:2' }
    tree()
    assert.equal(ui.messageJump, null)
    assert.deepEqual(notices, ['Message not found in history'])
  } finally {
    unmount()
    delete field.querySelectorAll
  }
})

test('with Enter sending off, a plain Enter is a newline and the send button sends', async () => {
  const { sent, tree } = view({ enterToSend: false })
  const event = enter()
  textarea(tree()).props.onKeyDown(event)
  await tick()
  assert.equal(event.prevented, false)
  assert.deepEqual(plain(sent), [])
  assert.equal(textarea(tree()).props.value, 'hi')
  // The explicit send control carries the same send.
  sendButton(tree()).props.onClick()
  await tick()
  assert.deepEqual(plain(sent), [['b1', 'hi']])
  assert.equal(textarea(tree()).props.value, '')
})

test('a roster without the flag keeps the default: Enter sends', async () => {
  const { sent, tree } = view({})
  const event = enter()
  textarea(tree()).props.onKeyDown(event)
  await tick()
  assert.equal(event.prevented, true)
  assert.deepEqual(plain(sent), [['b1', 'hi']])
})

// The Bot's ask_user card shares the composer preference: off, a plain Enter in
// the own-answer field is the field's newline and the card's Submit answers.
test('the ask_user own-answer field honors the Enter preference', async () => {
  const question = { id: 'q1', question: 'Pick?', options: ['Alpha', 'Beta'], allowCustom: true }
  const sending = view({ enterToSend: true }, true, question)
  answerField(sending.tree()).props.onChange({ target: { value: 'own' } })
  const on = enter()
  answerField(sending.tree()).props.onKeyDown(on)
  await tick()
  assert.equal(on.prevented, true)
  assert.deepEqual(plain(sending.answered), [['b1', 'q1', { selected: [], custom: 'own' }]])
  const keeping = view({ enterToSend: false }, true, question)
  answerField(keeping.tree()).props.onChange({ target: { value: 'own' } })
  const off = enter()
  answerField(keeping.tree()).props.onKeyDown(off)
  await tick()
  assert.equal(off.prevented, false)
  assert.deepEqual(plain(keeping.answered), [])
})

test('Shift+Enter and IME confirmation keep their default behavior', async () => {
  for (const extra of [{ shiftKey: true }, { nativeEvent: { isComposing: true } }]) {
    const { sent, tree } = view({ enterToSend: true })
    const event = enter(extra)
    textarea(tree()).props.onKeyDown(event)
    await tick()
    assert.equal(event.prevented, false)
    assert.deepEqual(plain(sent), [])
  }
})


test('a parallel part cannot write or clear the viewed part stream', async () => {
  const { emit, pushFrame, tree, unmount } = view({})
  try {
    await tick()
    const text = node => JSON.stringify(node)
    pushFrame({ type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false })
    pushFrame({ type: 'event', event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } })
    pushFrame({ type: 'assistant-stream', frame: { type: 'start', attemptId: 'front', revision: 1, turn: 1, step: 1, startedAfterSeq: 1 } })
    pushFrame({ type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'front', revision: 2, index: 0, time: 110, chunk: { type: 'block-start', index: 0, blockType: 'text' } } })
    pushFrame({ type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'front', revision: 3, index: 1, time: 111, chunk: { type: 'text-delta', index: 0, text: 'foreground reply' } } })
    await tick()
    await tick()
    // Background part activity on the team feed cannot inject or clear the viewed session's stream.
    emit('stream', { botId: 'b1', sessionId: 'background', attemptId: 'back', phase: 'start' })
    emit('stream', { botId: 'b1', sessionId: 'background', attemptId: 'back', text: 'background reply' })
    assert.match(text(tree()), /foreground reply/)
    assert.doesNotMatch(text(tree()), /background reply/)
    emit('message', { botId: 'b1', sessionId: 'background', item: { kind: 'bot', text: 'done', time: 100 } })
    assert.match(text(tree()), /foreground reply/)
  } finally {
    unmount()
  }
})

function mountRoom(callImpl, ui = {}, uiActions = {}) {
  sandbox.__testCall = callImpl
  const listeners = new Set()
  const sent = []
  const roster = {
    ready: true,
    prefs: { enterToSend: true },
    byId: {
      b1: { id: 'b1', name: 'Alpha', color: 'blue' },
      b2: { id: 'b2', name: 'Beta', color: 'green' },
    },
    roomsById: { r1: { id: 'r1', name: 'Design', members: ['b1', 'b2'], admin: 'b1' } },
    questions: {},
  }
  const team = {
    actions: {
      ...uiActions,
      noteSent() {},
      send: async (sessionId, text) => { sent.push([sessionId, text]) },
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select(ui),
      useSessionStatus: select => select(new Map()),
    },
    chat: { on: fn => { listeners.add(fn); return () => listeners.delete(fn) } },
  }
  const instance = mount({ sessionId: 'r1', team })
  instance.render()
  const rowsOf = () => {
    const t = instance.render()
    const rows = all(t, child => child.type === 'chat-rows')
    const main = rows[0]?.props.items ?? []
    const pendingWrap = all(t, child => child.type === 'div' && child.props?.className === 'dsb-pending')[0]
    const pending = pendingWrap ? all(pendingWrap, child => child.type === 'div' && child.props?.className === 'bt-umsg') : []
    return { tree: t, main, pending }
  }
  return {
    sent,
    instance,
    rowsOf,
    emit: (event, data) => { for (const listener of listeners) listener(event, data) },
    unmount: () => { instance.unmount(); sandbox.__testCall = defaultCall },
  }
}

test('group chat adapts room-chat bot/event items to post/relay and preserves earlier pages across room SSE refreshes', async () => {
  let latestItems = [
    { id: '3', kind: 'bot', botId: 'b1', name: 'Alpha', color: 'blue', text: 'First', time: 300 },
    { id: '4', kind: 'event', event: 'done', botId: 'b1', name: 'Alpha', color: 'blue', time: 400 },
    { id: '5', kind: 'event', event: 'failed', botId: 'b2', name: 'Beta', color: 'green', code: 'INVALID_REQUEST', status: 400, requestId: 'req-400', text: '400 {"error":{"message":"Unknown parameter"}}', time: 500 },
  ]
  const earlierItems = [
    { id: '1', kind: 'user', text: 'Older prompt', time: 100 },
    { id: '2', kind: 'bot', botId: 'b2', name: 'Beta', color: 'green', text: 'Older reply', time: 200 },
  ]
  const room = mountRoom(async (name, body) => {
    assert.equal(name, 'room-chat')
    if (body.cursor) return { roomId: 'r1', items: earlierItems, cursor: null }
    return { roomId: 'r1', items: latestItems, cursor: { part: 0, beforeSeq: 3 } }
  })
  try {
    await tick()
    let { tree, main } = room.rowsOf()
    assert.deepEqual(plain(main.map(i => [i.id, i.kind])), [['3', 'post'], ['4', 'relay'], ['5', 'relay']])
    assert.equal(main[0].botId, 'b1')
    assert.equal(main[1].reply.kind, 'done')
    assert.equal(main[2].reply.kind, 'failed')
    assert.equal(main[2].reply.status, 400)
    assert.equal(main[2].reply.requestId, 'req-400')

    // User loads earlier page: items become [1, 2, 3, 4, 5] and cursor becomes null.
    const loadEarlierBtn = all(tree, child => child.type === 'button' && child.props?.className === 'bt-soft')[0]
    assert.ok(loadEarlierBtn, 'Load earlier button should show while cursor is present')
    loadEarlierBtn.props.onClick()
    await tick()
    ;({ tree, main } = room.rowsOf())
    assert.deepEqual(plain(main.map(i => i.id)), ['1', '2', '3', '4', '5'])
    assert.equal(all(tree, child => child.type === 'button' && child.props?.className === 'bt-soft').length, 0, 'cursor is null after loading all history')

    // A room SSE event arrives with a new reply on the newest page -> earlier items [1, 2]
    // and cursor (null) MUST be preserved, not overwritten.
    latestItems = [
      ...latestItems,
      { id: '6', kind: 'bot', botId: 'b2', name: 'Beta', color: 'green', text: 'New reply', time: 600 },
    ]
    room.emit('room', { roomId: 'r1' })
    await tick()
    ;({ tree, main } = room.rowsOf())
    assert.deepEqual(plain(main.map(i => i.id)), ['1', '2', '3', '4', '5', '6'])
    assert.equal(all(tree, child => child.type === 'button' && child.props?.className === 'bt-soft').length, 0, 'SSE refresh must not rewind cursor')
  } finally {
    room.unmount()
  }
})

test('group chat cancels queued reload when unmounted during an in-flight request', async () => {
  let calls = 0
  let resolveFirst
  const room = mountRoom(() => {
    calls += 1
    if (calls === 1) return new Promise((resolve) => { resolveFirst = resolve })
    return Promise.resolve({ roomId: 'r1', items: [], cursor: null })
  })
  try {
    assert.equal(calls, 1)
    // Emit room SSE while first load is still in flight -> sets reloadQueued = true.
    room.emit('room', { roomId: 'r1' })
    // Unmount BEFORE first load resolves.
    room.unmount()
    resolveFirst({ roomId: 'r1', items: [{ id: '1', kind: 'user', text: 'hi', time: 100 }], cursor: null })
    await tick()
    await tick()
    assert.equal(calls, 1, 'unmounted component must not fire queued reload in finally')
  } finally {
    sandbox.__testCall = defaultCall
  }
})

test('a synthetic group message jump pages within the searched part until it finds the reply or exhausts it', async () => {
  for (const [snippet, rendered, found] of [
    ['Use **palette jump** to open the message.', 'Use palette jump to open the message.', true],
    ['Done', 'Done', true],
    ['Done', 'Done', false],
  ]) {
    const cursors = []
    const scrolled = []
    const target = { sessionId: 'r1', turn: 5, snippet, synthetic: true, role: 'response', messageId: 'line:1', group: true }
    const ui = { messageJump: target }
    const row = (id, sessionId = 'r1') => ({
      textContent: rendered,
      getAttribute: name => ({ 'data-bt-message-session': sessionId, 'data-bt-message-role': 'response', 'data-bt-message-id': id })[name],
      scrollIntoView: ({ block }) => scrolled.push([id, block]),
      classList: { add() {}, remove() {} },
    })
    const newer = row('line:2')
    const otherSession = row('line:1', 'other-part')
    field.querySelectorAll = () => []
    const room = mountRoom(async (name, body) => {
      assert.equal(name, 'room-chat')
      cursors.push(body.cursor?.beforeSeq)
      const older = body.cursor?.beforeSeq === 10
      field.querySelectorAll = () => older && found ? [newer, otherSession, row('line:1')] : [newer, otherSession]
      const next = body.cursor === undefined ? { part: 1, beforeSeq: 10 } : null
      const id = older ? 'line:1' : 'line:2'
      return { roomId: 'r1', items: older && !found ? [] : [{ id, messageId: id, sessionId: 'r1', kind: 'bot', botId: 'b1', text: snippet }], cursor: next }
    }, ui, {
      finishMessageJump: (jump) => { assert.equal(jump, target); ui.messageJump = null },
    })
    try {
      for (let i = 0; i < 4; i += 1) {
        await tick()
        room.rowsOf()
      }
      await tick()
      await tick()
      assert.deepEqual(cursors, [undefined, 10])
      assert.deepEqual(scrolled, found ? [['line:1', 'center']] : [])
      assert.equal(ui.messageJump, null)
    } finally {
      room.unmount()
      delete field.querySelectorAll
    }
  }
})

test('group jump crosses empty parts and finds a reply anchored to an older part', async () => {
  const calls = []
  const notices = []
  const scrolled = []
  const target = { sessionId: 'r1', group: true, role: 'response', messageId: 'line:1', sessionIds: ['r1', 'old-part'] }
  const ui = { messageJump: target }
  const row = {
    getAttribute: name => ({ 'data-bt-message-session': 'old-part', 'data-bt-message-role': 'response', 'data-bt-message-id': 'line:1' })[name],
    scrollIntoView: () => scrolled.push('line:1'),
    classList: { add() {}, remove() {} },
  }
  field.querySelectorAll = () => []
  const room = mountRoom(async (_name, body) => {
    calls.push(body.cursor ?? null)
    if (!body.cursor) return { roomId: 'r1', items: [], cursor: { part: 2, beforeSeq: 10 } }
    if (body.cursor.beforeSeq === 10) return { roomId: 'r1', items: [], cursor: { part: 1 } }
    if (body.cursor.part === 1) return { roomId: 'r1', items: [], cursor: { part: 0 } }
    field.querySelectorAll = () => [row]
    return { roomId: 'r1', items: [{ id: '1', messageId: 'line:1', sessionId: 'old-part', kind: 'bot', botId: 'b1', text: 'Earlier' }], cursor: null }
  }, ui, {
    notice: text => notices.push(text),
    finishMessageJump: jump => { assert.equal(jump, target); ui.messageJump = null },
  })
  try {
    for (let i = 0; i < 12 && ui.messageJump; i += 1) { await tick(); room.rowsOf() }
    await tick()
    await tick()
    assert.deepEqual(plain(calls), [null, { part: 2, beforeSeq: 10 }, { part: 1 }, { part: 0 }])
    assert.deepEqual(scrolled, ['line:1'])
    assert.deepEqual(notices, [])
    assert.equal(ui.messageJump, null)
  } finally {
    room.unmount()
    delete field.querySelectorAll
  }
})

test('group jump reports exhausted history, failed pages, and the 20 page limit distinctly', async () => {
  for (const scenario of ['missing', 'failed', 'limit', 'stalled']) {
    const calls = []
    const notices = []
    const target = { sessionId: 'r1', group: true, role: 'response', messageId: 'line:1' }
    const ui = { messageJump: target }
    field.querySelectorAll = () => []
    const room = mountRoom(async (_name, body) => {
      calls.push(body.cursor ?? null)
      if (scenario === 'failed' && body.cursor) throw new Error('network')
      const index = calls.length
      const cursor = scenario === 'missing' ? null : scenario === 'stalled' ? { part: 0, beforeSeq: 10 } : { part: 0, beforeSeq: 1000 - index }
      return { roomId: 'r1', items: [], cursor }
    }, ui, { notice: text => notices.push(text), finishMessageJump: () => { ui.messageJump = null } })
    try {
      for (let i = 0; i < 80 && ui.messageJump; i += 1) { await tick(); room.rowsOf() }
      assert.equal(ui.messageJump, null, scenario)
      assert.equal(notices.length, 1, scenario)
      if (scenario === 'missing') assert.equal(notices[0], 'Message not found in history')
      if (scenario === 'failed' || scenario === 'stalled') assert.equal(notices[0], 'Could not load earlier messages')
      if (scenario === 'limit') {
        assert.equal(notices[0], 'Message is further back; scroll up to load more')
        assert.equal(calls.length, 21, 'one initial page and at most 20 automatic earlier pages')
      }
    } finally {
      room.unmount()
      delete field.querySelectorAll
    }
  }
})

test('a newer jump or leaving the chat cancels the old jump without a stale notice', async () => {
  for (const mode of ['replace', 'leave']) {
    const notices = []
    const scrolled = []
    let resolvePage
    const first = { sessionId: 'r1', group: true, role: 'response', messageId: 'line:1' }
    const second = { sessionId: 'r1', group: true, role: 'response', messageId: 'line:2' }
    const ui = { messageJump: first }
    field.querySelectorAll = () => []
    const room = mountRoom(async (_name, body) => {
      if (!body.cursor) return { roomId: 'r1', items: [], cursor: { part: 0, beforeSeq: 10 } }
      return new Promise(resolve => { resolvePage = resolve })
    }, ui, { notice: text => notices.push(text), finishMessageJump: jump => { if (ui.messageJump === jump) ui.messageJump = null } })
    try {
      for (let i = 0; i < 5 && !resolvePage; i += 1) { await tick(); room.rowsOf() }
      assert.equal(typeof resolvePage, 'function')
      ui.messageJump = mode === 'replace' ? second : null
      room.rowsOf()
      if (mode === 'replace') {
        field.querySelectorAll = () => [{
          getAttribute: name => ({ 'data-bt-message-session': 'r1', 'data-bt-message-role': 'response', 'data-bt-message-id': 'line:2' })[name],
          scrollIntoView: () => scrolled.push('line:2'), classList: { add() {}, remove() {} },
        }]
      }
      resolvePage({ roomId: 'r1', items: [], cursor: null })
      for (let i = 0; i < 5 && ui.messageJump; i += 1) { await tick(); room.rowsOf() }
      await tick()
      await tick()
      assert.deepEqual(notices, [], mode)
      assert.deepEqual(scrolled, mode === 'replace' ? ['line:2'] : [], mode)
      assert.equal(ui.messageJump, null)
    } finally {
      room.unmount()
      delete field.querySelectorAll
    }
  }
})

test('a failed page requested by an older jump does not fail its replacement', async () => {
  let rejectOld
  let loads = 0
  const notices = [], scrolled = []
  const first = { sessionId: 'r1', group: true, role: 'response', messageId: 'line:1' }
  const second = { sessionId: 'r1', group: true, role: 'response', messageId: 'line:2' }
  const ui = { messageJump: first }
  field.querySelectorAll = () => []
  const room = mountRoom(async (_name, body) => {
    if (!body.cursor) return { roomId: 'r1', items: [], cursor: { part: 0, beforeSeq: 10 } }
    loads += 1
    if (loads === 1) return new Promise((_resolve, reject) => { rejectOld = reject })
    field.querySelectorAll = () => [{
      getAttribute: name => ({ 'data-bt-message-session': 'r1', 'data-bt-message-role': 'response', 'data-bt-message-id': 'line:2' })[name],
      scrollIntoView: () => scrolled.push('line:2'), classList: { add() {}, remove() {} },
    }]
    return { roomId: 'r1', items: [], cursor: null }
  }, ui, { notice: text => notices.push(text), finishMessageJump: jump => { if (ui.messageJump === jump) ui.messageJump = null } })
  try {
    for (let i = 0; i < 5 && !rejectOld; i += 1) { await tick(); room.rowsOf() }
    assert.equal(typeof rejectOld, 'function')
    ui.messageJump = second
    room.rowsOf()
    rejectOld(new Error('old request failed'))
    for (let i = 0; i < 10 && ui.messageJump; i += 1) { await tick(); room.rowsOf() }
    await tick(); await tick()
    assert.deepEqual(notices, [])
    assert.deepEqual(scrolled, ['line:2'])
    assert.equal(loads, 2)
  } finally {
    room.unmount()
    delete field.querySelectorAll
  }
})

for (const scenario of [
  { name: 'a new jump retries after a previous jump failed', firstJump: true },
  { name: 'a first jump retries when manual paging fails in flight', jumpDuringLoad: true },
  { name: 'a mounted result is highlighted without a request after paging failed', mounted: true },
]) {
  test(scenario.name, async () => {
    const cursor = { part: 0, beforeSeq: 10 }
    const result = { id: '1', kind: 'bot', botId: 'b1', text: 'Result', messageId: 'line:1' }
    const target = { sessionId: 'r1', group: true, role: 'response', messageId: result.messageId }
    const requests = []
    const notices = []
    const scrolled = []
    const highlights = []
    let rejectPage
    let mounted = scenario.mounted === true
    const row = {
      getAttribute: key => ({ 'data-bt-message-session': 'r1', 'data-bt-message-role': 'response', 'data-bt-message-id': result.messageId })[key],
      scrollIntoView: options => scrolled.push(options.block),
      classList: { add: value => highlights.push(value), remove() {} },
    }
    const ui = { messageJump: null }
    field.querySelectorAll = () => mounted ? [row] : []
    const room = mountRoom(async (name, body) => {
      assert.equal(name, 'room-chat')
      requests.push(body.cursor ?? null)
      if (!body.cursor) return { roomId: 'r1', items: mounted ? [result] : [], cursor }
      if (requests.length === 2) return new Promise((_resolve, reject) => { rejectPage = reject })
      mounted = true
      return { roomId: 'r1', items: [result], cursor: null }
    }, ui, {
      notice: text => notices.push(text),
      finishMessageJump: jump => {
        assert.equal(jump, ui.messageJump)
        ui.messageJump = null
      },
    })
    try {
      await tick()
      if (scenario.firstJump) ui.messageJump = { ...target }
      const { tree } = room.rowsOf()
      if (!scenario.firstJump) {
        const [loadEarlier] = all(tree, node => node.type === 'button' && node.props.children.includes('Load earlier'))
        assert.ok(loadEarlier)
        void loadEarlier.props.onClick()
      }
      assert.deepEqual(plain(requests), [null, cursor])
      if (scenario.jumpDuringLoad) {
        ui.messageJump = { ...target }
        room.rowsOf()
      }
      rejectPage(new Error('network'))
      await tick()
      room.rowsOf()
      if (!scenario.jumpDuringLoad) {
        assert.equal(ui.messageJump, null)
        assert.deepEqual(notices, scenario.firstJump ? ['Could not load earlier messages'] : [])
        assert.deepEqual(plain(requests), [null, cursor], 'an idle jump must stop after its own page fails')
        room.rowsOf()
        notices.length = 0
        ui.messageJump = { ...target }
        room.rowsOf()
      }
      await tick()
      room.rowsOf()
      await tick()
      await tick()
      assert.deepEqual(plain(requests), scenario.mounted ? [null, cursor] : [null, cursor, cursor])
      assert.deepEqual(notices, [])
      assert.deepEqual(scrolled, ['center'])
      assert.deepEqual(highlights, ['bt-message-jump'])
      assert.equal(ui.messageJump, null)
    } finally {
      room.unmount()
      delete field.querySelectorAll
    }
  })
}

test('group chat pending dedup does not drop repeated short messages like "继续" against older history or other copies', async () => {
  let serverItems = [
    { id: '10', kind: 'user', text: '继续', time: 1000 },
  ]
  const room = mountRoom(async () => ({ roomId: 'r1', items: serverItems, cursor: null }))
  try {
    await tick()
    room.rowsOf()

    // Send "继续" twice while an older "继续" (id: 10) already exists in history.
    const sendText = async (value) => {
      const t = room.rowsOf().tree
      textarea(t).props.onChange({ target: { value } })
      sendButton(room.rowsOf().tree).props.onClick()
      await tick()
    }
    await sendText('继续')
    await sendText('继续')
    assert.equal(room.rowsOf().pending.length, 2, 'both newly sent messages start pending')

    // SSE refresh arrives before either new message lands (only old id 10 + bot reply exist).
    serverItems = [...serverItems, { id: '11', kind: 'bot', botId: 'b1', name: 'Alpha', text: 'working', time: 2000 }]
    room.emit('room', { roomId: 'r1' })
    await tick()
    assert.equal(room.rowsOf().pending.length, 2, 'historical "继续" must not clear newly sent pending messages')

    // First new "继续" lands (id: 15) -> clears exactly ONE pending entry.
    serverItems = [...serverItems, { id: '15', kind: 'user', text: '继续', time: 3000 }]
    room.emit('room', { roomId: 'r1' })
    await tick()
    assert.equal(room.rowsOf().pending.length, 1, 'one server message must clear only one matching pending entry')

    // Another unrelated SSE refresh before second "继续" lands -> remaining pending entry stays.
    serverItems = [...serverItems, { id: '16', kind: 'bot', botId: 'b2', name: 'Beta', text: 'step', time: 3500 }]
    room.emit('room', { roomId: 'r1' })
    await tick()
    assert.equal(room.rowsOf().pending.length, 1, 'already-matched id 15 must not clear the second pending entry')

    // Second new "继续" lands (id: 17) -> clears remaining pending entry.
    serverItems = [...serverItems, { id: '17', kind: 'user', text: '继续', time: 4000 }]
    room.emit('room', { roomId: 'r1' })
    await tick()
    assert.equal(room.rowsOf().pending.length, 0, 'second server message clears second pending entry')
  } finally {
    room.unmount()
  }
})

test('composer supports file picker, clipboard paste, drag-drop, attachment-only send, failure recovery, and Stop button for DM and group', async () => {
  const createdUrls = []
  const revokedUrls = []
  sandbox.URL = {
    createObjectURL: (file) => {
      const url = `blob:test/${createdUrls.length + 1}/${file.name}`
      createdUrls.push(url)
      return url
    },
    revokeObjectURL: (url) => { revokedUrls.push(url) },
  }
  const stagedImages = []
  const stagedFiles = []
  const sentCalls = []
  const attemptedSends = []
  const stoppedBots = []
  const stoppedRooms = []
  let failSendOnce = false
  let unconfirmedOnRetry = false
  const statusMap = new Map([['b1', { running: true }]])
  const roster = {
    ready: true,
    prefs: { enterToSend: true },
    bots: [{ id: 'b1', name: 'Chief', color: 'blue', sessionId: 'b1', parts: [] }],
    byId: { b1: { id: 'b1', name: 'Chief', color: 'blue', sessionId: 'b1', parts: [] } },
    rooms: [{ id: 'r1', name: 'Design', admin: 'b1', members: ['b1'] }],
    roomsById: { r1: { id: 'r1', name: 'Design', admin: 'b1', members: ['b1'] } },
    questions: {},
    views: {},
    exchangeTurns: {},
  }
  const team = {
    actions: {
      noteSent() {},
      noteLive() {},
      stageImage: async (mediaType, data) => {
        stagedImages.push({ mediaType, data })
        return { id: `img-${stagedImages.length}` }
      },
      stageFile: async (name, data, mediaType) => {
        stagedFiles.push({ name, data, mediaType })
        return { id: `file-${stagedFiles.length}` }
      },
      send: async (...args) => {
        attemptedSends.push(args)
        if (failSendOnce) { failSendOnce = false; throw new Error('Network dropped') }
        if (unconfirmedOnRetry) {
          unconfirmedOnRetry = false
          throw Object.assign(new Error('Not stored yet'), {
            code: 'bot/unavailable',
            details: { requestId: 'host-id' },
          })
        }
        sentCalls.push(args)
      },
      stopChat: async (botId) => { stoppedBots.push(botId) },
      stopRoomWork: async (roomId) => { stoppedRooms.push(roomId) },
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select({}),
      useSessionStatus: select => select(statusMap),
    },
    chat: { on: () => () => {} },
  }

  const dm = mount({ sessionId: 'b1', team })
  try {
    let tree = dm.render()
    // Hidden file input sits inside [data-composer-card] so ComposerPlus surfaces "Add files".
    const fileInputs = all(tree, n => n.type === 'input' && n.props?.type === 'file')
    assert.equal(fileInputs.length, 1)
    assert.equal(fileInputs[0].props.multiple, true)

    // Running DM shows Stop button and calls stopChat(bot.id).
    const stopBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-stop')[0]
    assert.ok(stopBtn, 'running DM renders Stop button')
    stopBtn.props.onClick()
    await tick()
    assert.deepEqual(stoppedBots, ['b1'])

    // Clipboard paste with an image attaches it and prevents default when no plain text.
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const imageFile = { name: 'shot.png', type: 'image/png', size: pngBytes.length, arrayBuffer: async () => pngBytes.buffer }
    let prevented = false
    textarea(tree).props.onPaste({
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => imageFile }],
        getData: () => '',
      },
      preventDefault() { prevented = true },
    })
    assert.equal(prevented, true)

    // Drag-and-drop attaches a regular file AND rejects an oversized (>16MB) file with alert.
    const txtBytes = new TextEncoder().encode('hello attachment')
    const txtFile = { name: 'readme.txt', type: 'text/plain', size: txtBytes.length, arrayBuffer: async () => txtBytes.buffer }
    const hugeFile = { name: 'huge.bin', type: 'application/octet-stream', size: 17 * 1024 * 1024, arrayBuffer: async () => new ArrayBuffer(0) }
    const chatRoot = all(dm.render(), n => n.type === 'div' && n.props?.className === 'dsb-chat')[0]
    chatRoot.props.onDragEnter({ dataTransfer: { types: ['Files'] }, preventDefault() {} })
    assert.equal(all(dm.render(), n => n.type === 'div' && n.props?.className === 'dsb-dropzone').length, 1)
    chatRoot.props.onDrop({ dataTransfer: { files: [txtFile, hugeFile] }, preventDefault() {} })
    tree = dm.render()
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-dropzone').length, 0)
    assert.equal(all(tree, n => n.type === 'p' && n.props?.className === 'dsb-composer-error').length, 1, 'oversized file surfaces error')
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-attach-thumb').length, 1)
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-attach-chip').length, 1)

    // Attachment-only send is gated while uploading, then enabled once staged; failure restores both attachments cleanly!
    failSendOnce = true
    assert.equal(sendButton(tree).props.disabled, true, 'send is gated while attachments are uploading')
    await tick()
    await tick()
    tree = dm.render()
    assert.equal(sendButton(tree).props.disabled, false)
    sendButton(tree).props.onClick()
    await tick()
    await tick()
    tree = dm.render()
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-attach-thumb').length, 1, 'failed send restores image attachment')
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-attach-chip').length, 1, 'failed send restores file attachment')
    assert.equal(revokedUrls.length, 0, 'failed send must not revoke restored preview URL')

    // Retry succeeds and reuses/stages image + file before calling actions.send.
    unconfirmedOnRetry = true
    sendButton(tree).props.onClick()
    await tick()
    await tick()
    assert.equal(stagedImages.at(-1).mediaType, 'image/png')
    assert.equal(stagedFiles.at(-1).name, 'readme.txt')
    const lastSent = JSON.parse(JSON.stringify(sentCalls.at(-1)))
    assert.equal(lastSent[0], 'b1')
    assert.equal(lastSent[1], '')
    assert.equal(lastSent[2]?.images?.length, 1)
    assert.equal(lastSent[2]?.files?.length, 1)
    const [initial, resend, confirmed] = attemptedSends.slice(-3).map(args => args[2])
    assert.ok(initial.requestId, 'the first attempt has a client request ID')
    assert.equal(resend.requestId, initial.requestId, 'manual resend keeps the original request ID')
    assert.equal(confirmed.requestId, 'host-id', 'retry uses the ID returned by the host')
    assert.deepEqual(confirmed.images, resend.images)
    assert.deepEqual(confirmed.files, resend.files)

    // Removing a staged image revokes its preview URL immediately.
    const img2 = { name: 'two.png', type: 'image/png', size: pngBytes.length, arrayBuffer: async () => pngBytes.buffer }
    fileInputs[0].props.onChange({ target: { files: [img2], value: 'x' } })
    tree = dm.render()
    const removeBtn = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-attach-x')[0]
    removeBtn.props.onClick()
    assert.ok(revokedUrls.some(url => url.includes('two.png')))
  } finally {
    dm.unmount()
  }

  // Group chat running Stop button calls stopRoomWork(room.id) and passes renderUserAttachments to ChatRows.
  statusMap.set('r1', { running: true })
  const grp = mount({ sessionId: 'r1', team })
  try {
    const grpTree = grp.render()
    const stopBtn = all(grpTree, n => n.type === 'button' && n.props?.className === 'dsb-stop')[0]
    assert.ok(stopBtn, 'running group chat renders Stop button')
    stopBtn.props.onClick()
    await tick()
    assert.deepEqual(stoppedRooms, ['r1'])
    const rowsNode = all(grpTree, n => n.type === 'chat-rows')[0]
    assert.equal(typeof rowsNode?.props?.renderUserAttachments, 'function', 'group chat passes renderUserAttachments to ChatRows')
  } finally {
    grp.unmount()
  }
})

test('composer guards read-only mode, resets Stop on queued turns, preserves blob URL across rollover failure, and matches pending attachments by counts', async () => {
  const createdUrls = []
  const revokedUrls = []
  sandbox.URL = {
    createObjectURL: (file) => {
      const url = `blob:ro/${createdUrls.length + 1}/${file.name}`
      createdUrls.push(url)
      return url
    },
    revokeObjectURL: (url) => { revokedUrls.push(url) },
  }
  let resolveSend = null
  let rejectSend = null
  let stopCalls = 0
  const statusMap = new Map([['b1', { running: true }]])
  const roster = {
    ready: true,
    // Real host contract: non-empty explanatory string when locked, null when writable.
    readOnly: 'The Bot team is open in another dsh',
    prefs: { enterToSend: true },
    bots: [{ id: 'b1', name: 'Chief', color: 'blue', sessionId: 'b1', parts: [] }],
    byId: { b1: { id: 'b1', name: 'Chief', color: 'blue', sessionId: 'b1', parts: [] } },
    rooms: [],
    roomsById: {},
    questions: {},
    views: {},
    exchangeTurns: {},
  }
  const team = {
    actions: {
      noteSent() {},
      noteLive() {},
      stageImage: async () => ({ id: 'img-ro' }),
      stageFile: async () => ({ id: 'file-ro' }),
      send: () => new Promise((resolve, reject) => { resolveSend = resolve; rejectSend = reject }),
      stopChat: async () => { stopCalls += 1 },
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select({}),
      useSessionStatus: select => select(statusMap),
    },
    chat: { on: () => () => {} },
  }

  const inst = mount({ sessionId: 'b1', team })
  try {
    // Read-only window (reason string): textarea & send disabled, no Stop button, paste & drag-drop ignored.
    let tree = inst.render()
    assert.equal(textarea(tree).props.disabled, true)
    assert.equal(all(tree, n => n.type === 'button' && n.props?.className === 'dsb-stop').length, 0)
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const imageFile = { name: 'keep.png', type: 'image/png', size: pngBytes.length, arrayBuffer: async () => pngBytes.buffer }
    textarea(tree).props.onPaste({
      clipboardData: { items: [{ kind: 'file', getAsFile: () => imageFile }], getData: () => '' },
      preventDefault() {},
    })
    const chatRoot = all(tree, n => n.type === 'div' && n.props?.className === 'dsb-chat')[0]
    chatRoot.props.onDrop({ dataTransfer: { files: [imageFile] }, preventDefault() {} })
    tree = inst.render()
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-attach-thumb').length, 0, 'read-only blocks paste & drop')

    // Unlock read-only (null): Stop resolves while running stays true (queued turn) -> Stop button unlocks again!
    roster.readOnly = null
    tree = inst.render()
    const stopBtn1 = all(tree, n => n.type === 'button' && n.props?.className === 'dsb-stop')[0]
    assert.equal(stopBtn1.props.disabled, false)
    stopBtn1.props.onClick()
    await tick()
    tree = inst.render()
    assert.equal(stopCalls, 1)
    assert.equal(all(tree, n => n.type === 'button' && n.props?.className === 'dsb-stop')[0].props.disabled, false, 'Stop must re-enable after resolving even while queued turn keeps running=true')

    // Batch staging budget (64 MB): selecting 5 x 14 MB files caps at 4 and reports an error so a batch cannot self-evict.
    const bigBatch = Array.from({ length: 5 }, (_, idx) => ({
      name: `doc-${idx}.bin`, type: 'application/octet-stream', size: 14 * 1024 * 1024, arrayBuffer: async () => new ArrayBuffer(0),
    }))
    all(tree, n => n.type === 'input' && n.props?.type === 'file')[0].props.onChange({ target: { files: bigBatch, value: '' } })
    tree = inst.render()
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-attach-chip').length, 4, 'at most 4 x 14MB fit inside 64MB batch budget')
    assert.equal(all(tree, n => n.type === 'p' && n.props?.className === 'dsb-composer-error').length, 1)
    // Clear those 4 chips before the rollover test.
    for (const btn of all(tree, n => n.type === 'button' && n.props?.className === 'dsb-attach-x')) {
      btn.props.onClick()
      tree = inst.render()
    }

    // Foreground rollover while send is in flight and then fails -> restored preview URL must NOT be revoked!
    textarea(tree).props.onPaste({
      clipboardData: { items: [{ kind: 'file', getAsFile: () => imageFile }], getData: () => '' },
      preventDefault() {},
    })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(createdUrls.length, 1)
    sendButton(tree).props.onClick()
    await tick()
    // Session rolls over from b1 -> b1-p2 while send is still pending.
    roster.byId['b1-p2'] = { id: 'b1-p2', name: 'Chief', color: 'blue', sessionId: 'b1-p2', parts: ['b1'] }
    inst.render({ sessionId: 'b1-p2', team })
    assert.equal(revokedUrls.length, 0, 'unsettled pending preview URL must not be revoked on rollover')
    // Send now rejects -> Composer restores the image attachment with its live blob URL intact!
    rejectSend(new Error('offline'))
    await tick()
    await tick()
    tree = inst.render({ sessionId: 'b1-p2', team })
    assert.equal(all(tree, n => n.type === 'div' && n.props?.className === 'dsb-attach-thumb').length, 1)
    assert.equal(revokedUrls.length, 0, 'restored preview URL must still be unrevoked')

    // Fast SSE / rollover removes pending BEFORE actions.send resolves AND WITHOUT an intermediate render:
    // once actions.send resolves, entry.removed guarantees the blob URL is revoked exactly once!
    sendButton(tree).props.onClick()
    await tick()
    // Simulate rollover clearing pending before React re-renders, while send is still in flight.
    roster.byId['b1-p3'] = { id: 'b1-p3', name: 'Chief', color: 'blue', sessionId: 'b1-p3', parts: ['b1', 'b1-p2'] }
    inst.render({ sessionId: 'b1-p3', team })
    // Notice pendingRef was updated on render, OR even with fast SSE without re-render: resolveSend now settles!
    resolveSend()
    await tick()
    await tick()
    assert.equal(revokedUrls.filter(url => url.includes('keep.png')).length, 1, 'settled & already-removed preview URL is revoked exactly once')
  } finally {
    inst.unmount()
  }

  // Pending dedup distinguishes attachment-only sends by imageCount & fileCount.
  let serverItems = []
  const room = mountRoom(async () => ({ roomId: 'r1', items: serverItems, cursor: null }))
  try {
    await tick()
    room.rowsOf()
    const fileA = { name: 'a.txt', type: 'text/plain', size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }
    const imgA = { name: 'p.png', type: 'image/png', size: 4, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }
    // Send 1 file-only message and 1 image-only message (both with empty text '').
    let tree = room.rowsOf().tree
    all(tree, n => n.type === 'input' && n.props?.type === 'file')[0].props.onChange({ target: { files: [fileA], value: '' } })
    await tick()
    await tick()
    sendButton(room.rowsOf().tree).props.onClick()
    await tick()
    await tick()
    tree = room.rowsOf().tree
    all(tree, n => n.type === 'input' && n.props?.type === 'file')[0].props.onChange({ target: { files: [imgA], value: '' } })
    await tick()
    await tick()
    sendButton(room.rowsOf().tree).props.onClick()
    await tick()
    await tick()
    assert.equal(room.rowsOf().pending.length, 2)

    // Server settles ONLY the image message (text: '', images: 1) -> must NOT clear the file-only pending entry!
    serverItems = [{ id: '20', kind: 'user', text: '', images: 1, imageRefs: [{ attachmentId: 'att-img' }], time: Date.now() }]
    room.emit('room', { roomId: 'r1' })
    await tick()
    assert.equal(room.rowsOf().pending.length, 1)
    assert.equal(all(room.rowsOf().pending[0], n => n.props?.className === 'bt-ufile').length, 1, 'remaining pending entry is the file attachment')
  } finally {
    room.unmount()
  }

  // Fast SSE clears pending BEFORE actions.send resolves and WITHOUT an intermediate React render ->
  // once actions.send resolves, entry.removed guarantees the preview URL is still revoked exactly once!
  let fastResolve = null
  let fastItems = []
  const fastListeners = new Set()
  const fastRoster = {
    ready: true, readOnly: null, prefs: { enterToSend: true },
    bots: [{ id: 'b1', name: 'Alpha' }], byId: { b1: { id: 'b1', name: 'Alpha' } },
    rooms: [{ id: 'r2', name: 'Fast', members: ['b1'], sessionId: 'r2' }],
    roomsById: { r2: { id: 'r2', name: 'Fast', members: ['b1'], sessionId: 'r2' } },
    questions: {}, views: {}, exchangeTurns: {},
  }
  sandbox.__testCall = async () => ({ roomId: 'r2', items: fastItems, cursor: null })
  const fastTeam = {
    actions: {
      noteSent() {}, noteLive() {},
      stageImage: async () => ({ id: 'img-fast' }),
      send: () => new Promise(resolve => { fastResolve = resolve }),
      speech: () => undefined, openVoice() {}, clearQuote() {}, canReferenceChat: () => false,
    },
    hooks: {
      useRoster: s => s(fastRoster), useUi: s => s({}), useSessionStatus: s => s(new Map()),
    },
    chat: { on: fn => { fastListeners.add(fn); return () => fastListeners.delete(fn) } },
  }
  const fast = mount({ sessionId: 'r2', team: fastTeam })
  try {
    fast.render()
    await tick()
    const fastImg = { name: 'fast-sse.png', type: 'image/png', size: 4, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }
    all(fast.render(), n => n.type === 'input' && n.props?.type === 'file')[0].props.onChange({ target: { files: [fastImg], value: '' } })
    await tick()
    await tick()
    sendButton(fast.render()).props.onClick()
    await tick()
    // SSE echoes the image BEFORE fastResolve() and WITHOUT any intermediate fast.render()!
    fastItems = [{ id: '99', kind: 'user', text: '', images: 1, imageRefs: [{ attachmentId: 'att-fast' }], time: Date.now() }]
    for (const fn of fastListeners) fn('room', { roomId: 'r2' })
    await tick()
    await tick()
    assert.equal(revokedUrls.filter(url => url.includes('fast-sse.png')).length, 0, 'unsettled URL not revoked yet')
    fastResolve()
    await tick()
    await tick()
    assert.equal(revokedUrls.filter(url => url.includes('fast-sse.png')).length, 1, 'revoked once on settle even with no intermediate render')
  } finally {
    fast.unmount()
    sandbox.__testCall = defaultCall
  }
})

test('DSH Agent blank session renders AgentEmptyHero with workspace folder and full + composer menu', async () => {
  const openedFiles = []
  const openedTerminals = []
  const roster = {
    ready: true,
    readOnly: null,
    prefs: { enterToSend: true },
    bots: [],
    byId: {},
    rooms: [],
    roomsById: {},
    agents: [{ id: 'a1', name: 'DSH Agent', sessions: ['agent-s1'] }],
    agentsById: { a1: { id: 'a1', name: 'DSH Agent', sessions: ['agent-s1'] } },
    agentOf: { 'agent-s1': 'a1' },
    questions: {},
    views: {},
    exchangeTurns: {},
  }
  const sessionsState = { ids: ['agent-s1'], byId: { 'agent-s1': { id: 'agent-s1', blank: true } } }
  const team = {
    actions: {
      noteSent() {},
      noteLive() {},
      send: async () => {},
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
      openFiles: () => { openedFiles.push(true) },
      canOpenTerminal: () => true,
      newTerminal: () => { openedTerminals.push(true) },
    },
    hooks: {
      useRoster: s => s(roster),
      useSessions: s => s(sessionsState),
      useUi: s => s({}),
      useSessionStatus: s => s(new Map()),
    },
    chat: { on: () => () => {} },
  }

  const view = mount({ sessionId: 'agent-s1', team })
  const calls = []
  const setTimeout = sandbox.setTimeout
  const clearTimeout = sandbox.clearTimeout
  const cursorTimers = new Set()
  sandbox.setTimeout = (callback, delay) => {
    if (delay === 500) { queueMicrotask(callback); return 0 }
    if (delay !== 300) return setTimeout(callback, delay)
    cursorTimers.add(callback)
    return callback
  }
  sandbox.clearTimeout = timer => { cursorTimers.delete(timer); clearTimeout(timer) }
  let holdTrace = () => false
  let finishTraceReload
  let traceSignal
  let newestTurn = 2
  sandbox.__testCall = async (endpoint, payload, signal) => {
    calls.push([endpoint, plain(payload)])
    if (endpoint === 'session-subagents') return { sessionId: 'agent-s1', descendants: [
      { id: 'child', parentId: 'agent-s1', depth: 1, title: 'Inspect', mode: 'continuable', status: 'running', transcriptAvailable: true },
      { id: 'nested', parentId: 'child', depth: 2, title: 'Check', mode: 'one-shot', status: 'inactive', transcriptAvailable: true },
      { id: 'external', parentId: 'agent-s1', depth: 1, external: true, transcriptAvailable: false },
    ] }
    if (endpoint === 'session-trace') {
      const last = payload.beforeSeq ? 1 : newestTurn
      const first = Math.max(1, last - 199)
      const steps = Array.from({ length: last - first + 1 }, (_, i) => ({ turn: first + i, step: 1 }))
      const selected = { turn: payload.turn ?? last, step: 1 }
      const result = { sessionId: 'agent-s1', steps, nextBeforeSeq: payload.beforeSeq ? null : 16, selected,
        prompt: { header: { model: `turn-${selected.turn}` }, omitted: { messages: 1 }, messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'Recorded prompt text' }] }] } }
      if (holdTrace(payload)) return new Promise(resolve => {
        traceSignal = signal
        finishTraceReload = () => resolve(result)
      })
      return result
    }
    return defaultCall()
  }
  try {
    let tree = view.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-classic-subagents').length, 0, 'subagent picker stays hidden when session has no subagents')
    await tick()
    sse.get('agent-s1')?.push('frame', {
      type: 'snapshot',
      header: { id: 'agent-s1', cwd: '/tmp/project-alpha' },
      records: [],
      nextSeq: 1,
      hasMore: false,
      activeAttempt: null,
    })
    await tick()
    await tick()
    tree = view.render()

    // Blank DSH Agent session renders the centered hero with official FishLogo and workspace pill.
    const hero = all(tree, n => n.props?.['data-agent-hero'] !== undefined)
    assert.equal(hero.length, 1, 'blank DSH Agent session renders AgentEmptyHero')
    const folderBtn = all(hero[0], n => n.type === 'button' && n.props?.className === 'dsb-agent-hero-folder')[0]
    assert.ok(folderBtn, 'hero renders clickable workspace folder pill')
    assert.equal(folderBtn.props.title, '/tmp/project-alpha')
    folderBtn.props.onClick()
    assert.equal(openedFiles.length, 1)

    // Composer exposes the "+" button for DSH Agent sessions, labels the input for DSH Agent,
    // marks the chat container as classic DSH, and omits DS Bot's live voice-call control.
    assert.equal(all(tree, n => String(n.props?.className ?? '').includes('dsb-classic-chat')).length, 1, 'DSH Agent chat adds .dsb-classic-chat scope')
    assert.equal(all(tree, n => n.type === 'voice').length, 0, 'DSH Agent composer omits DS Bot voice-call control')
    const plusBtns = all(tree, n => n.type === 'button' && n.props?.className === 'bt-plus')
    assert.equal(plusBtns.length, 1, 'DSH Agent composer renders the + trigger')
    assert.match(textarea(tree).props.placeholder, /DSH Agent/)

    // Clicking "+" opens the menu with Add files, Files, and Terminal.
    plusBtns[0].props.onClick()
    tree = view.render()
    const menuItems = all(tree, n => n.type === 'button' && n.props?.role === 'menuitem')
    assert.equal(menuItems.length, 3, 'DSH Agent + menu offers Add files, Files, and Terminal')
    menuItems[2].props.onClick()
    assert.equal(openedTerminals.length, 1)

    assert.equal(new URL(sse.get('agent-s1').url, 'http://localhost').searchParams.get('stats'), '1')
    assert.equal(calls.some(([endpoint]) => endpoint === 'session-trace'), false, 'trace is loaded on demand')
    const emptyStats = all(tree, n => n.type === 'footer' && n.props.className === 'dsb-classic-stats')[0]
    assert.equal(all(emptyStats, n => n.props?.['data-classic-stat'] !== undefined).length, 0, 'empty stats dock renders no pills')

    // Malformed ttftSteps without finite ttftMs must never produce a NaN or blank-label activity pill.
    sse.get('agent-s1').push('classic-stats', { kind: 'snapshot', sessionId: 'agent-s1', asOfSeq: 3,
      values: { sessionStats: { turns: 0, steps: 0, llmMs: 0, toolMs: 0, ttftSteps: 2 } } })
    await tick()
    tree = view.render()
    assert.equal(all(tree, n => n.props?.['data-classic-stat'] !== undefined).length, 0, 'non-finite ttftMs yields no empty pill')

    sse.get('agent-s1').push('classic-stats', { kind: 'snapshot', sessionId: 'agent-s1', asOfSeq: 4,
      values: { tokenUsage: { outputTokens: 12 }, contextPressure: { percent: 32 } } })
    sse.get('agent-s1').push('classic-stats', { kind: 'delta', sessionId: 'agent-s1', asOfSeq: 5,
      values: { tokenUsage: { outputTokens: 25 } } })
    await tick()
    tree = view.render()
    const stats = () => all(tree, n => n.type === 'footer' && n.props.className === 'dsb-classic-stats')[0]
    const statPill = id => all(stats(), n => n.props?.['data-classic-stat'] === id)[0]
    assert.ok(statPill('activity'), 'activity pill renders in composer dock')
    assert.ok(statPill('usage'), 'usage pill renders in composer dock')
    assert.equal(all(stats(), n => n.type === 'dd').length, 0, 'breakdown stays hidden until a pill is clicked')
    assert.doesNotMatch(JSON.stringify(stats()), /cost|currency/i)
    all(statPill('usage'), n => n.type === 'button')[0].props.onClick()
    tree = view.render()
    assert.ok(all(stats(), n => n.type === 'dd').some(n => n.props.children[0] === '25'))
    assert.doesNotMatch(JSON.stringify(stats()), /cost|currency/i)
    all(statPill('activity'), n => n.type === 'button')[0].props.onClick()
    tree = view.render()
    assert.ok(all(stats(), n => n.type === 'dd').some(n => n.props.children[0] === '32%'))
    // Session stats with turns/steps/speed use official DSH activity format without duplicating context% in the pill label.
    sse.get('agent-s1').push('classic-stats', { kind: 'delta', sessionId: 'agent-s1', asOfSeq: 6,
      values: { sessionStats: { turns: 1, steps: 3, llmMs: 21800, toolMs: 5500, decodeMs: 2000, decodeTokens: 100 } } })
    await tick()
    tree = view.render()
    assert.equal(all(statPill('activity'), n => n.props?.className === 'dsb-classic-stat-label')[0].props.children[0], '1 turn 3 steps · 50.0 tok/s')
    all(statPill('activity'), n => n.type === 'button')[0].props.onClick()
    tree = view.render()
    assert.equal(all(stats(), n => n.type === 'dd').length, 0, 'clicking the active pill closes the popover')

    const conversation = () => all(tree, n => n.props?.className === 'dsb-classic-conversation')[0]
    const transcript = () => all(conversation(), n => n.props?.className === 'dsb-scroll')[0]
    const selectTab = label => all(tree, n => n.props.role === 'tab' && n.props.children[0] === label)[0].props.onClick()
    let savedTop = 1500
    const scroller = {
      get scrollTop() { return conversation().props.hidden ? 0 : savedTop },
      set scrollTop(value) { if (!conversation().props.hidden) savedTop = value },
      get scrollHeight() { return conversation().props.hidden ? 0 : 2000 },
      get clientHeight() { return conversation().props.hidden ? 0 : 500 },
      querySelector: () => ({}),
    }
    const resizeCallbacks = new Set()
    const simulateResize = () => { for (const resize of resizeCallbacks) resize() }
    sandbox.ResizeObserver = class {
      constructor(resize) { this.resize = resize }
      observe() { resizeCallbacks.add(this.resize) }
      disconnect() { resizeCallbacks.delete(this.resize) }
    }
    const scrollerRef = transcript().props.ref
    scrollerRef.current = scroller
    // Install the observer with the DOM stand-in attached.
    tree = view.render()
    assert.equal(resizeCallbacks.size, 1)
    scroller.scrollTop = 100
    transcript().props.onScroll()
    tree = view.render()
    assert.equal(transcript().props['data-bt-following-tail'], 'false')
    selectTab('Prompt trace')
    tree = view.render()
    assert.equal(conversation().props.inert, true)
    simulateResize()
    selectTab('Conversation')
    tree = view.render()
    simulateResize()
    tree = view.render()
    assert.equal(conversation().props.inert, false)
    assert.equal(transcript().props.ref, scrollerRef)
    assert.equal(scroller.scrollTop, 100)
    assert.equal(transcript().props['data-bt-following-tail'], 'false')

    selectTab('Prompt trace')
    view.render()
    await tick()
    tree = view.render()
    assert.ok(all(tree, n => n.type === 'pre' && n.props.children[0] === 'Recorded prompt text').length)
    assert.ok(all(tree, n => n.type === 'p' && /omitted/.test(n.props.children[0])).length)

    const tracePanel = () => all(tree, n => n.props?.className === 'dsb-classic-trace')[0]
    const stepSelector = () => all(tracePanel(), n => n.type?.name === 'SelectMenu')[0]
    const loadingTrace = () => all(tracePanel(), n => n.props.role === 'status' && n.props.children[0] === 'Loading…').length
    const hasModel = model => all(tracePanel(), n => n.type === 'pre' && n.props.children[0] === JSON.stringify({ model }, null, 2)).length
    const chooseStep = value => stepSelector().props.onChange(value)
    const updateTranscript = async cursor => {
      sse.get('agent-s1').push('frame', {
        type: 'snapshot', header: { id: 'agent-s1', cwd: '/tmp/project-alpha' },
        records: [], cursor, hasMore: false, activeAttempt: null,
      })
      await tick()
      await tick()
      view.render()
      view.render()
      for (const callback of cursorTimers) callback()
      cursorTimers.clear()
      view.render()
      tree = view.render()
    }
    // Leaving the Prompt trace tab disables the step menu, which closes its portal automatically.
    assert.equal(stepSelector().props.disabled, false)
    selectTab('Conversation')
    view.render()
    tree = view.render()
    assert.equal(stepSelector().props.disabled, true, 'inactive trace step menu disables so its portal closes')
    selectTab('Prompt trace')
    view.render()
    await tick()
    tree = view.render()
    assert.equal(stepSelector().props.disabled, false)

    // Select explicit step 2:1 (the second option after the Latest step entry, which shares the label while on latest).
    stepSelector().props.onChange('2:1')
    view.render()
    await tick()
    tree = view.render()
    holdTrace = payload => payload.turn === 2
    await updateTranscript(2)
    assert.equal(typeof finishTraceReload, 'function', 'a transcript update reloads the selected step')
    assert.ok(all(tracePanel(), n => n.props.role === 'status' && n.props.children[0] === 'Loading…').length)
    assert.ok(all(tracePanel(), n => n.type === 'summary' && n.props.children[0] === 'Request configuration').length,
      'the recorded configuration stays mounted while refreshing the selected step')
    assert.equal(hasModel('turn-2'), 1)
    const finishOldTurn = finishTraceReload
    const oldTurnSignal = traceSignal
    selectTab('Conversation')
    tree = view.render()
    assert.equal(oldTurnSignal.aborted, true)
    holdTrace = payload => payload.turn === 1 || payload.beforeSeq === 16
    selectTab('Prompt trace')
    view.render()
    await tick()
    tree = view.render()
    stepSelector().props.onChange('1:1')
    tree = view.render()
    assert.equal(stepSelector().props.value, '1:1')
    assert.equal(loadingTrace(), 1)
    assert.equal(hasModel('turn-2'), 0)
    assert.equal(hasModel('turn-1'), 0)
    finishTraceReload()
    await tick()
    tree = view.render()
    assert.equal(hasModel('turn-1'), 1)
    finishOldTurn()
    await tick()
    tree = view.render()
    assert.equal(hasModel('turn-2'), 0, 'an aborted response cannot overwrite the selected step')
    assert.equal(hasModel('turn-1'), 1)

    newestTurn = 200
    holdTrace = () => false
    await updateTranscript(200)
    await tick()
    tree = view.render()
    assert.equal(stepSelector().props.options.flatMap(entry => entry.options ?? [entry]).length, 201)
    newestTurn = 201
    holdTrace = () => true
    const disconnected = sse.get('agent-s1')
    disconnected.close()
    await tick()
    assert.notEqual(sse.get('agent-s1'), disconnected)
    await updateTranscript(201)
    assert.equal(loadingTrace(), 1)
    assert.equal(hasModel('turn-1'), 1, 'the same explicit selection remains visible during a reload')
    finishTraceReload()
    await tick()
    tree = view.render()
    const flatOptions = el => el.props.options.flatMap(entry => entry.options ?? [entry])
    const option = value => flatOptions(stepSelector()).filter(o => o.value === value)
    assert.equal(stepSelector().props.value, '1:1')
    assert.equal(option('1:1').length, 1)
    assert.equal(option('1:1')[0].label, 'Turn 1 · Step 1')
    assert.equal(option('201:1').length, 1)
    assert.equal(option('')[0].label, 'Latest step')
    assert.equal(hasModel('turn-1'), 1)
    stepSelector().props.onChange('')
    tree = view.render()
    assert.equal(loadingTrace(), 1)
    assert.equal(hasModel('turn-1'), 0)
    assert.deepEqual(calls.at(-1), ['session-trace', { sessionId: 'agent-s1' }])
    finishTraceReload()
    await tick()
    tree = view.render()
    assert.equal(hasModel('turn-201'), 1)

    all(tree, n => n.type === 'button' && n.props.children[0] === 'Older steps')[0].props.onClick()
    tree = view.render()
    assert.equal(loadingTrace(), 1)
    assert.equal(hasModel('turn-201'), 0, 'changing pages also hides the previous prompt')
    finishTraceReload()
    await tick()
    assert.deepEqual(calls.at(-1), ['session-trace', { sessionId: 'agent-s1', beforeSeq: 16 }])
    tree = view.render()
    assert.equal(stepSelector().props.value, '1:1', 'the historical page identifies its step, not global latest')
    assert.equal(hasModel('turn-1'), 1)
    const traceRequestCount = () => calls.filter(([endpoint]) => endpoint === 'session-trace').length
    const olderCount = traceRequestCount()
    newestTurn = 202
    await updateTranscript(202)
    assert.equal(traceRequestCount(), olderCount, 'a newer snapshot does not refresh a fixed historical page')
    assert.equal(hasModel('turn-1'), 1)
    chooseStep('')
    tree = view.render()
    assert.equal(loadingTrace(), 1)
    assert.equal(hasModel('turn-1'), 0)
    assert.deepEqual(calls.at(-1), ['session-trace', { sessionId: 'agent-s1' }])
    const rootSignal = traceSignal
    const finishRoot = finishTraceReload
    assert.equal(all(tree, n => n.type?.name === 'SelectMenu').flatMap(el => el.props.options.flatMap(o => o.options ?? [o])).find(o => o.value === 'external').disabled, true)
    const bar = all(tree, n => n.props.className === 'dsb-classic-session-bar')[0]
    all(bar, n => n.type?.name === 'SelectMenu')[0].props.onChange('nested')
    tree = view.render()
    assert.equal(tracePanel().props.hidden, true)
    assert.equal(rootSignal.aborted, true, 'opening a child cancels the visible root trace read')
    const follow = new URL(sse.get('nested').url, 'http://localhost').searchParams
    assert.equal(follow.get('parent'), 'child')
    assert.equal(follow.get('mode'), 'one-shot')
    assert.equal(follow.has('stats'), false)
    assert.equal(all(tree, n => n.type === 'footer' && n.props.className === 'dsb-classic-stats').length, 0)
    finishRoot()
    await tick()
    selectTab('Prompt trace')
    tree = view.render()
    assert.deepEqual(calls.at(-1), ['session-trace', { sessionId: 'agent-s1' }])
    finishTraceReload()
    await tick()
    tree = view.render()
    assert.equal(hasModel('turn-202'), 1)
  } finally {
    view.unmount()
    delete sandbox.ResizeObserver
    sandbox.setTimeout = setTimeout
    sandbox.clearTimeout = clearTimeout
    sandbox.__testCall = defaultCall
  }
})

test('adaptRoomItem preserves presented files on group Bot messages for ChatRows', () => {
  const { adaptRoomItem } = module.exports
  const file = { name: 'report.pdf', path: '/work/report.pdf', description: 'Final', sessionId: 'm1', seq: 5, index: 0 }
  const adapted = adaptRoomItem({ id: 'r1:0', kind: 'bot', botId: 'b1', name: 'Writer', text: 'Ready.', time: 100, files: [file], messageId: 'line:1' })
  assert.equal(adapted.messageId, 'line:1')
  assert.equal(adapted.kind, 'post')
  assert.deepEqual(adapted.presented, [file])
  assert.equal(adaptRoomItem({ id: '42', kind: 'user', text: 'Hello', time: 101 }).seq, 42)
  assert.equal(adaptRoomItem({ id: 'call-1:0', kind: 'user', text: 'Steered', time: 102 }).seq, undefined)
})

test('composer stays editable when bot.waiting has a model, focuses on card click, and respects IME composition end', async () => {
  const sent = []
  const roster = {
    ready: true,
    readOnly: null,
    bots: [
      { id: 'b-with-model', name: 'Chief', color: 'blue', sessionId: 'b-with-model', waiting: true, model: 'deepseek/deepseek-chat' },
      { id: 'b-no-model', name: 'Newbie', color: 'green', sessionId: 'b-no-model', waiting: true },
    ],
    rooms: [],
    byId: {},
    roomsById: {},
    questions: {},
    views: {},
    exchangeTurns: {},
  }
  roster.byId['b-with-model'] = roster.bots[0]
  roster.byId['b-no-model'] = roster.bots[1]
  const team = {
    actions: {
      noteSent() {},
      noteLive() {},
      send: async (_sid, text) => { sent.push(text) },
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select({}),
      useSessionStatus: select => select(new Map()),
    },
    chat: { on: () => () => {} },
  }

  // 1. Bot waiting with no model still locks composer and asks to pick a model.
  const noModelInst = mount({ sessionId: 'b-no-model', team })
  try {
    const tree = noModelInst.render()
    assert.equal(textarea(tree).props.disabled, true)
    assert.match(textarea(tree).props.placeholder, /Pick a model/)
  } finally {
    noModelInst.unmount()
  }

  // 2. Bot waiting WITH a model (e.g. kickoff held after quota/auth failure) stays editable.
  const inst = mount({ sessionId: 'b-with-model', team })
  try {
    let tree = inst.render()
    const ta = textarea(tree)
    assert.equal(ta.props.disabled, false, 'waiting bot with an assigned model must keep composer enabled')
    assert.match(ta.props.placeholder, /Message Chief/)

    // Clicking padding on [data-composer-card] focuses the textarea; clicking a button, label,
    // slider, or a React portal child rendered outside currentTarget does not.
    let focused = 0
    ta.props.ref.current = { focus() { focused += 1 }, style: {}, scrollHeight: 30 }
    const card = all(tree, n => n.props?.['data-bt-composer'] !== undefined)[0]
    assert.ok(card)
    let prevented = 0
    const insideTarget = { closest: () => null }
    const cardDom = { contains: el => el === insideTarget }
    card.props.onMouseDown({ button: 0, currentTarget: cardDom, target: insideTarget, preventDefault() { prevented += 1 } })
    assert.equal(focused, 1)
    assert.equal(prevented, 1)
    card.props.onMouseDown({ button: 0, currentTarget: { contains: () => true }, target: { closest: sel => (sel.includes('button') ? {} : null) }, preventDefault() { prevented += 1 } })
    assert.equal(focused, 1, 'clicking an interactive control inside composer card must not hijack focus')
    card.props.onMouseDown({ button: 0, currentTarget: { contains: () => true }, target: { closest: sel => (sel.includes('label') ? {} : null) }, preventDefault() { prevented += 1 } })
    assert.equal(focused, 1, 'clicking a label inside composer card must not hijack focus')
    card.props.onMouseDown({ button: 0, currentTarget: cardDom, target: { closest: () => null }, preventDefault() { prevented += 1 } })
    assert.equal(focused, 1, 'portal events bubbling from outside currentTarget DOM must not hijack focus')

    // Real IME order: compositionStart -> compositionEnd -> onChange -> immediate Enter must NOT submit;
    // Enter after Enter keyUp submits.
    textarea(tree).props.onCompositionStart()
    textarea(tree).props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
    assert.equal(sent.length, 0, 'Enter during active IME composition must not submit')
    textarea(tree).props.onCompositionEnd()
    textarea(tree).props.onChange({ target: { value: '你好', selectionStart: 2 } })
    tree = inst.render()
    textarea(tree).props.onKeyUp({ key: 'a', target: { selectionStart: 2 } })
    textarea(tree).props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
    assert.equal(sent.length, 0, 'Enter fired immediately after compositionend + onChange must not submit')
    textarea(tree).props.onKeyUp({ key: 'Enter', target: { selectionStart: 2 } })
    textarea(tree).props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
    await tick()
    assert.deepEqual(sent, ['你好'])

    // In-place chatKey flip (e.g. startup roster hydration) must not steal focus from another input/terminal.
    const prevActive = sandbox.document.activeElement
    let hydrationFocusCalls = 0
    ta.props.ref.current = { focus() { hydrationFocusCalls += 1 }, style: {}, scrollHeight: 30 }
    sandbox.document.activeElement = { closest: sel => (sel.includes('.dsb-term') ? {} : null) }
    try {
      roster.byId['b-with-model'] = { ...roster.bots[0], id: 'b-hydrated' }
      inst.render()
      assert.equal(hydrationFocusCalls, 0, 'in-place chatKey flip must not steal focus from terminal/input')
    } finally {
      roster.byId['b-with-model'] = roster.bots[0]
      sandbox.document.activeElement = prevActive
    }
  } finally {
    inst.unmount()
  }
})

test('room chat and classic controls skip hello reload when resumed: true, and PendingUserRows marks unconfirmed sends', async () => {
  // 1. Room chat skips room-chat reload on hello { resumed: true }, reloads on resumed: false.
  let roomCalls = 0
  const room = mountRoom(async (name) => {
    if (name === 'room-chat') roomCalls += 1
    return { sessionId: 'r1', items: [{ id: '1', kind: 'user', text: 'hi', time: 100 }], cursor: null }
  })
  try {
    await tick()
    await tick()
    assert.equal(roomCalls, 1)
    room.emit('hello', { revision: 1, resumed: true })
    await tick()
    assert.equal(roomCalls, 1, 'resumed hello must not reload room-chat')
    room.emit('hello', { revision: 1, resumed: false })
    await tick()
    assert.equal(roomCalls, 2, 'unresumed hello must reload room-chat')
  } finally {
    room.unmount()
  }

  // 2. Classic controls skip reload on hello { resumed: true } and reload on resumed: false;
  //    pending sends show Sending… when connected and Waiting to confirm… while reconnecting.
  let controlCalls = 0
  let connectionState = { status: 'connected', lostSince: null, fatal: false, message: null }
  let releaseSend = null
  const listeners = new Set()
  const classicRoster = {
    ready: true,
    prefs: { enterToSend: true },
    bots: [],
    rooms: [],
    byId: {},
    roomsById: {},
    questions: {},
  }
  const classicSessions = { ids: ['s-classic'], byId: { 's-classic': { id: 's-classic', title: 'Agent' } } }
  const classicTeam = {
    actions: {
      noteSent() {},
      send: () => new Promise((resolve) => { releaseSend = resolve }),
      sessionControls: async () => { controlCalls += 1; return {} },
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: select => select(classicRoster),
      useSessions: select => select(classicSessions),
      useUi: select => select({}),
      useTurnClock: select => select({}),
      useSessionStatus: select => select(new Map()),
      useConnection: select => select(connectionState),
    },
    chat: { on: fn => { listeners.add(fn); return () => listeners.delete(fn) } },
  }
  const inst = mount({ sessionId: 's-classic', team: classicTeam })
  try {
    inst.render()
    await tick()
    assert.equal(controlCalls, 1)
    for (const fn of listeners) fn('hello', { revision: 1, resumed: true })
    await tick()
    assert.equal(controlCalls, 1, 'resumed hello must not reload classic session controls')
    for (const fn of listeners) fn('hello', { revision: 1, resumed: false })
    await tick()
    assert.equal(controlCalls, 2, 'unresumed hello must reload classic session controls')

    // Send a message that stays in flight -> PendingUserRows marks it Sending…, then Waiting to confirm… when reconnecting.
    textarea(inst.render()).props.onChange({ target: { value: 'pending msg' } })
    textarea(inst.render()).props.onKeyDown(enter())
    await tick()
    let tree = inst.render()
    let meta = all(tree, n => n.props?.className === 'dsb-pending-meta')
    assert.equal(meta.length, 1)
    assert.match(JSON.stringify(meta[0]), /Sending/)

    connectionState = { status: 'reconnecting', lostSince: 1, fatal: false, message: null }
    tree = inst.render()
    meta = all(tree, n => n.props?.className === 'dsb-pending-meta')
    assert.equal(meta.length, 1)
    assert.match(JSON.stringify(meta[0]), /Waiting to confirm/)

    releaseSend?.()
    await tick()
  } finally {
    inst.unmount()
  }

  // 3. Bot mode PendingUserRows also switches between Sending… and Waiting to confirm….
  let botConn = { status: 'connected', lostSince: null, fatal: false, message: null }
  let releaseBotSend = null
  const botRoster = { ready: true, prefs: { enterToSend: true }, byId: { b1: { id: 'b1', name: 'Bot' } }, roomsById: {}, questions: {} }
  const botTeam = {
    actions: {
      noteSent() {},
      send: () => new Promise((resolve) => { releaseBotSend = resolve }),
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: select => select(botRoster),
      useUi: select => select({}),
      useTurnClock: select => select({}),
      useSessionStatus: select => select(new Map()),
      useConnection: select => select(botConn),
    },
    chat: { on: () => () => {} },
  }
  const botInst = mount({ sessionId: 'b1', team: botTeam })
  try {
    textarea(botInst.render()).props.onChange({ target: { value: 'bot pending' } })
    textarea(botInst.render()).props.onKeyDown(enter())
    await tick()
    let meta = all(botInst.render(), n => n.props?.className === 'dsb-pending-meta')
    assert.equal(meta.length, 1)
    assert.match(JSON.stringify(meta[0]), /Sending/)

    botConn = { status: 'reconnecting', lostSince: 1, fatal: false, message: null }
    meta = all(botInst.render(), n => n.props?.className === 'dsb-pending-meta')
    assert.equal(meta.length, 1)
    assert.match(JSON.stringify(meta[0]), /Waiting to confirm/)
    releaseBotSend?.()
    await tick()
  } finally {
    botInst.unmount()
  }
})

test('W4 part 3: group chat sends incremental `after` on room feed events and auto-loads earlier page when scrolled up to top', async () => {
  const calls = []
  const tip1 = { part: 0, seq: 10, roomSeq: 2, openCounts: {} }
  const tip2 = { part: 0, seq: 11, roomSeq: 3, openCounts: {} }
  const listeners = new Set()
  const observers = []
  const origIO = sandbox.IntersectionObserver
  sandbox.IntersectionObserver = class FakeIO {
    constructor(cb, options) {
      this.cb = cb
      this.options = options
      this.targets = []
      observers.push(this)
    }
    observe(target) { this.targets.push(target) }
    disconnect() { this.disconnected = true }
  }
  const origCall = sandbox.__testCall
  sandbox.__testCall = async (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint === 'room-chat') {
      if (body.cursor) {
        return {
          roomId: 'r1',
          sessionId: 'r1',
          items: [{ id: '1', kind: 'user', text: 'older message', time: 500 }],
          cursor: null,
        }
      }
      if (body.after) {
        return {
          roomId: 'r1',
          sessionId: 'r1',
          incremental: true,
          tip: tip2,
          items: [{ id: '11', kind: 'bot', botId: 'b1', name: 'Chief', text: 'new delta reply', time: 2000 }],
        }
      }
      return {
        roomId: 'r1',
        sessionId: 'r1',
        tip: tip1,
        items: [{ id: '10', kind: 'user', text: 'latest message', time: 1000 }],
        cursor: { part: 0, beforeSeq: 10 },
      }
    }
    return {}
  }

  const roomRoster = {
    ready: true,
    prefs: { enterToSend: true },
    bots: [{ id: 'b1', name: 'Chief' }],
    byId: { b1: { id: 'b1', name: 'Chief' } },
    rooms: [{ id: 'r1', name: 'Launch', members: ['b1'] }],
    roomsById: { r1: { id: 'r1', name: 'Launch', members: ['b1'] } },
    questions: {},
  }
  const roomTeam = {
    actions: {
      noteSent() {},
      send: async () => {},
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: select => select(roomRoster),
      useUi: select => select({}),
      useTurnClock: select => select({}),
      useSessionStatus: select => select(new Map()),
    },
    chat: {
      on: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    },
  }

  const plain = value => JSON.parse(JSON.stringify(value))
  const inst = mount({ sessionId: 'r1', team: roomTeam })
  try {
    await tick()
    inst.render()
    assert.equal(calls.length, 1)
    assert.deepEqual(plain(calls[0]), ['room-chat', { roomId: 'r1' }])

    // Live `room` feed event requests incremental `after: tip1` instead of full page.
    for (const fn of listeners) fn('room', { roomId: 'r1' })
    await tick()
    const treeAfterDelta = inst.render()
    assert.equal(calls.length, 2)
    assert.deepEqual(plain(calls[1]), ['room-chat', { roomId: 'r1', after: tip1 }])
    const chatRowsNode = all(treeAfterDelta, n => n.type === 'chat-rows')[0]
    assert.deepEqual(plain(chatRowsNode.props.items.map(i => i.id)), ['10', '11'])

    // While following tail (`following === true`), no top auto-load observer is active.
    assert.equal(observers.length, 0, 'top auto-load observer stays inactive while following tail')

    // Simulate user scrolling up away from bottom -> observer attaches and loads earlier page on intersection.
    const scrollEl = all(treeAfterDelta, n => n.props?.className === 'dsb-scroll')[0]
    scrollEl.props.ref.current = { scrollHeight: 2000, scrollTop: 100, clientHeight: 500 }
    scrollEl.props.onScroll()
    const treeScrolledUp = inst.render()
    const topEl = all(treeScrolledUp, n => n.props?.className === 'bt-earlier-top')[0]
    assert.ok(topEl, 'earlier top sentinel rendered')
    assert.equal(observers.length, 1, 'IntersectionObserver attaches once user scrolls up')
    observers[0].cb([{ isIntersecting: true }])
    await tick()
    const treeAfterEarlier = inst.render()
    assert.equal(calls.length, 3)
    assert.deepEqual(plain(calls[2]), ['room-chat', { roomId: 'r1', cursor: { part: 0, beforeSeq: 10 } }])
    const chatRowsAfterEarlier = all(treeAfterEarlier, n => n.type === 'chat-rows')[0]
    assert.deepEqual(plain(chatRowsAfterEarlier.props.items.map(i => i.id)), ['1', '10', '11'])
  } finally {
    inst.unmount()
    sandbox.__testCall = origCall
    sandbox.IntersectionObserver = origIO
  }
})

test('W4 part 3: group chat part rollover merges new part onto displayed history and queues top auto-load during live refresh', async () => {
  const listeners = new Set()
  const observers = []
  const calls = []
  let phase = 0
  let releaseRefresh = null
  const origIO = sandbox.IntersectionObserver
  sandbox.IntersectionObserver = class FakeIO {
    constructor(cb, options) {
      this.cb = cb
      this.options = options
      observers.push(this)
    }
    observe() {}
    disconnect() {}
  }
  const origCall = sandbox.__testCall
  sandbox.__testCall = async (endpoint, body) => {
    calls.push([endpoint, body])
    if (endpoint !== 'room-chat') return {}
    if (body.cursor) {
      return {
        roomId: 'r1',
        items: [{ id: '1', sessionId: 'r1', kind: 'user', text: 'part 0 earlier', time: 500 }],
        cursor: null,
      }
    }
    phase += 1
    if (phase === 1) {
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1', part: 0, seq: 10, roomSeq: 1, openCounts: {} },
        items: [{ id: '10', sessionId: 'r1', kind: 'user', text: 'part 0 message', time: 1000 }],
        cursor: { part: 0, beforeSeq: 10 },
      }
    }
    if (phase === 2) {
      // Host rolled over to part 1 (`r1-part-2`) and fell back from incremental `after` to full page.
      return {
        roomId: 'r1',
        tip: { boot: 'b1', sessionId: 'r1-part-2', part: 1, seq: 1, roomSeq: 2, openCounts: {} },
        items: [{ id: '1', sessionId: 'r1-part-2', kind: 'user', text: 'part 1 message', time: 2000 }],
        cursor: { part: 0 },
      }
    }
    // Phase 3: in-flight incremental refresh in part 1 whose item shares bare id '10' with part 0!
    await new Promise((resolve) => { releaseRefresh = resolve })
    return {
      roomId: 'r1',
      incremental: true,
      tip: { boot: 'b1', sessionId: 'r1-part-2', part: 1, seq: 10, roomSeq: 3, openCounts: {} },
      items: [{ id: '10', sessionId: 'r1-part-2', kind: 'user', text: 'part 1 message ten', time: 2100 }],
    }
  }
  const roomRoster = {
    ready: true,
    prefs: { enterToSend: true },
    bots: [{ id: 'b1', name: 'Chief' }],
    byId: { b1: { id: 'b1', name: 'Chief' } },
    rooms: [{ id: 'r1', name: 'Launch', members: ['b1'] }],
    roomsById: { r1: { id: 'r1', name: 'Launch', members: ['b1'] } },
    questions: {},
  }
  const roomTeam = {
    actions: { noteSent() {}, send: async () => {}, speech: () => undefined, openVoice() {}, clearQuote() {}, canReferenceChat: () => false },
    hooks: { useRoster: s => s(roomRoster), useUi: s => s({}), useTurnClock: s => s({}), useSessionStatus: s => s(new Map()) },
    chat: { on: (fn) => { listeners.add(fn); return () => listeners.delete(fn) } },
  }
  const plain = value => JSON.parse(JSON.stringify(value))
  const props = { sessionId: 'r1', team: roomTeam }
  const inst = mount(props)
  try {
    inst.render()
    await tick()
    inst.render()
    // Simulate `App` updating `sessionId` to the rolled-over part while `room.id` stays `'r1'`.
    roomRoster.roomsById['r1-part-2'] = roomRoster.roomsById.r1
    inst.render({ sessionId: 'r1-part-2', team: roomTeam })
    await tick()
    const tree = inst.render({ sessionId: 'r1-part-2', team: roomTeam })
    const chatRowsNode = all(tree, n => n.type === 'chat-rows')[0]
    assert.deepEqual(
      plain(chatRowsNode.props.items.map(i => i.text)),
      ['part 0 message', 'part 1 message'],
      'part rollover full refresh must append new part onto existing displayed history without wiping part 0',
    )

    // Scroll up so top auto-load observer attaches, then trigger an in-flight silent incremental refresh
    // AND intersect `.bt-earlier-top` while that refresh is busy -> earlier load must be queued, not dropped!
    const scrollEl = all(tree, n => n.props?.className === 'dsb-scroll')[0]
    scrollEl.props.ref.current = { scrollHeight: 2000, scrollTop: 50, clientHeight: 500 }
    scrollEl.props.onScroll()
    inst.render()
    assert.ok(observers.length >= 1, 'top observer attached after scrolling up')

    for (const fn of listeners) fn('room', { roomId: 'r1' })
    observers.at(-1).cb([{ isIntersecting: true }])
    releaseRefresh?.()
    await tick()
    await tick()
    const treeAfter = inst.render()
    const rowsAfter = all(treeAfter, n => n.type === 'chat-rows')[0]
    assert.deepEqual(
      plain(rowsAfter.props.items.map(i => i.text)),
      ['part 0 earlier', 'part 0 message', 'part 1 message', 'part 1 message ten'],
      'part 1 incremental message with colliding bare id appends without overwriting part 0, and queued top auto-load runs after busy refresh',
    )
  } finally {
    inst.unmount()
    sandbox.__testCall = origCall
    sandbox.IntersectionObserver = origIO
  }
})

test('Transcript keeps clicked cards anchored on expand/collapse at tail and restores follow cleanly when collapsed back', async () => {
  const origRO = sandbox.ResizeObserver
  const origCSS = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  assert.doesNotMatch(origCSS, /\.dsb-scroll\{[^}]*overflow-anchor:none/, 'preserve native scroll anchoring for content-visibility:auto upward scrollback')
  assert.match(origCSS, /\.dsb-flow>:nth-last-child\(-n\+(?:12|24)\):not\(\.bt-earlier\)/)
  assert.match(origCSS, /\.dsb-tool-wrap:has\(> \.bt-q-inline\[data-claimed\]\)/)

  let roCb = null
  const column = {}
  let scrollHeight = 2000
  let scrollTop = 1500
  const clientHeight = 500
  const scroller = {
    get scrollHeight() { return scrollHeight },
    get clientHeight() { return clientHeight },
    get scrollTop() { return scrollTop },
    set scrollTop(v) { scrollTop = Math.max(0, Math.min(v, Math.max(0, scrollHeight - clientHeight))) },
    querySelector: sel => (sel === ':scope > .dsb-column' ? column : null),
  }
  sandbox.ResizeObserver = class {
    constructor(cb) { this.cb = cb }
    observe() { roCb = this.cb }
    disconnect() { if (roCb === this.cb) roCb = null }
  }
  const roster = {
    ready: true,
    prefs: { enterToSend: true },
    bots: [{ id: 'b1', sessionId: 'b1', name: 'Chief' }],
    byId: { b1: { id: 'b1', sessionId: 'b1', name: 'Chief' } },
    rooms: [],
    roomsById: {},
    questions: {},
  }
  const team = {
    actions: { noteSent() {}, send: async () => {}, speech: () => undefined, openVoice() {}, clearQuote() {}, canReferenceChat: () => false },
    hooks: {
      useRoster: s => s(roster),
      useUi: s => s({}),
      useTurnClock: s => s({}),
      useSessionStatus: s => s(new Map()),
      useSessions: s => s({ ids: ['b1'], byId: { b1: { id: 'b1' } } }),
    },
    chat: { on: () => () => {} },
  }
  const inst = mount({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    const scrollNode = () => all(tree, n => n.props?.className === 'dsb-scroll')[0]
    const flowNode = () => all(tree, n => n.props?.className === 'dsb-flow')[0]
    scrollNode().props.ref.current = scroller
    tree = inst.render()
    assert.ok(roCb, 'ResizeObserver attached to transcript')
    assert.equal(scrollNode().props['data-bt-following-tail'], 'true')

    // Click a settled card fold button inside .dsb-flow: expanding +60px must keep scrollTop at 1500 (0px jump).
    const foldButton = { nodeType: 1, closest: sel => (sel.includes('.bt-q-fold') ? {} : null) }
    flowNode().props.onPointerDownCapture({ target: foldButton })
    scrollHeight = 2060
    roCb([{ target: column }])
    tree = inst.render()
    assert.equal(scrollTop, 1500, 'expanding a card at bottom must not pinTail away from the clicked card')
    assert.equal(scrollNode().props['data-bt-following-tail'], 'true', 'small expansion (< FOLLOW_PX) stays quiet without flickering to-bottom button')

    // Expanding further (+120px total >= FOLLOW_PX) flips following=false without moving scrollTop.
    scrollHeight = 2120
    roCb([{ target: column }])
    tree = inst.render()
    assert.equal(scrollTop, 1500)
    assert.equal(scrollNode().props['data-bt-following-tail'], 'false')

    // Collapsing back to 2000 restores following=true without jumping scrollTop or leaving a ghost button.
    flowNode().props.onPointerDownCapture({ target: foldButton })
    scrollHeight = 2000
    roCb([{ target: column }])
    tree = inst.render()
    assert.equal(scrollTop, 1500)
    assert.equal(scrollNode().props['data-bt-following-tail'], 'true')

    // Once the interaction window settles, a non-interactive column resize (e.g. streaming reply or image load) still pins the tail.
    await new Promise(resolve => setTimeout(resolve, 650))
    scrollHeight = 2090
    roCb([{ target: column }])
    assert.equal(scrollTop, 1590, 'non-local tail growth continues pinning to bottom')
  } finally {
    inst.unmount()
    sandbox.ResizeObserver = origRO
  }

  // While streaming (`running === true`), non-disclosure buttons (e.g. Copy) and cancelled pointerdowns
  // must NOT leave a ghost to-bottom button; only a committed disclosure click that grows the column breaks follow.
  let roStream = null
  scrollHeight = 2000
  scrollTop = 1500
  sandbox.ResizeObserver = class {
    constructor(cb) { this.cb = cb }
    observe() { roStream = this.cb }
    disconnect() { if (roStream === this.cb) roStream = null }
  }
  const streamingTeam = {
    ...team,
    hooks: {
      ...team.hooks,
      useSessionStatus: s => s(new Map([['b1', { running: true }]])),
    },
  }
  const instStream = mount({ sessionId: 'b1', team: streamingTeam })
  try {
    let tree = instStream.render()
    const scrollNode = () => all(tree, n => n.props?.className === 'dsb-scroll')[0]
    const flowNode = () => all(tree, n => n.props?.className === 'dsb-flow')[0]
    scrollNode().props.ref.current = scroller
    tree = instStream.render()
    assert.equal(scrollNode().props['data-bt-following-tail'], 'true')

    const copyBtn = { nodeType: 1, closest: sel => (sel.includes('button') && !sel.startsWith('.bt-q-fold') ? {} : sel.includes(',button,') ? {} : null) }
    flowNode().props.onClickCapture({ target: copyBtn })
    scrollHeight = 2100
    roStream([{ target: column }])
    tree = instStream.render()
    assert.equal(scrollTop, 1600, 'clicking non-disclosure Copy while streaming still pins tail')
    assert.equal(scrollNode().props['data-bt-following-tail'], 'true')

    // Pointerdown dragged off a disclosure button (no click event, no resize) never shows a ghost to-bottom button.
    const foldButton = { nodeType: 1, closest: sel => (sel.includes('.bt-q-fold') ? {} : null) }
    flowNode().props.onPointerDownCapture({ target: foldButton })
    tree = instStream.render()
    assert.equal(scrollNode().props['data-bt-following-tail'], 'true')

    // Committed click on a disclosure that actually grows the column breaks follow cleanly while keeping scrollTop anchored.
    flowNode().props.onClickCapture({ target: foldButton })
    scrollHeight = 2160
    roStream([{ target: column }])
    tree = instStream.render()
    assert.equal(scrollTop, 1600, 'expanding a disclosure while streaming keeps the card anchored')
    assert.equal(scrollNode().props['data-bt-following-tail'], 'false')
  } finally {
    instStream.unmount()
    sandbox.ResizeObserver = origRO
  }
})

test('Chat passes explicit placement (queued / steering / transcript) to noteSent', async () => {
  const noted = []
  let running = true
  const roster = {
    ready: true,
    prefs: { enterToSend: true },
    bots: [{ id: 'b1', sessionId: 'b1', name: 'Chief' }],
    byId: { b1: { id: 'b1', sessionId: 'b1', name: 'Chief' } },
    rooms: [],
    roomsById: {},
    questions: {},
  }
  const team = {
    actions: {
      noteSent: (sessionId, meta) => { noted.push({ sessionId, ...meta }); return () => {} },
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
      useSessionStatus: s => s(new Map(running ? [['b1', { running: true }]] : [])),
      useSessions: s => s({ ids: ['b1'], byId: { b1: { id: 'b1' } } }),
    },
    chat: { on: () => () => {} },
  }
  const inst = mount({ sessionId: 'b1', team })
  try {
    const sendWith = async (text, keyEvent) => {
      let tree = inst.render()
      textarea(tree).props.onChange({ target: { value: text } })
      tree = inst.render()
      textarea(tree).props.onKeyDown({ key: 'Enter', preventDefault() {}, ...keyEvent })
      await tick()
    }
    await sendWith('queued while running', {})
    await sendWith('steered while running', { metaKey: true })
    running = false
    inst.render()
    await sendWith('normal while idle', {})
    assert.deepEqual(noted.map(item => item.placement), ['queued', 'steering', 'transcript'])
  } finally {
    inst.unmount()
  }
})

test('Chat preserves in-flight Sending… bubble across chat switches, removes it on failure while switched away, and only marks first attempts fresh', async () => {
  const sendCalls = []
  let settleSend
  let rejectSend
  const feedListeners = new Set()
  const sharedFeed = {
    on(fn) {
      feedListeners.add(fn)
      return () => feedListeners.delete(fn)
    },
  }
  const roster = {
    ready: true,
    prefs: { enterToSend: true },
    bots: [{ id: 'chief', sessionId: 'chief', name: 'Chief', color: 'blue' }],
    byId: { chief: { id: 'chief', sessionId: 'chief', name: 'Chief', color: 'blue' } },
    rooms: [{ id: 'r1', sessionId: 'r1', name: 'Dev Group', members: ['chief'] }],
    roomsById: { r1: { id: 'r1', sessionId: 'r1', name: 'Dev Group', members: ['chief'] } },
    questions: {},
  }
  let serverRoomItems = [{ id: '1', kind: 'bot', botId: 'chief', name: 'Chief', text: 'Working on it', time: 1000 }]
  const origCall = sandbox.__testCall
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'room-chat') return { roomId: 'r1', items: serverRoomItems, cursor: null }
    return {}
  }
  const makeTeam = () => ({
    actions: {
      noteSent: () => () => {},
      send: (sessionId, text, opts) => {
        sendCalls.push({ sessionId, text, opts })
        return new Promise((resolve, reject) => {
          settleSend = resolve
          rejectSend = reject
        })
      },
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
      useSessions: s => s({ ids: ['r1', 'chief'], byId: { r1: { id: 'r1' }, chief: { id: 'chief' } } }),
    },
    chat: sharedFeed,
  })
  const extractText = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(extractText).join('')
    if (node && typeof node === 'object') return extractText(node.props?.children)
    return ''
  }
  const pendingTexts = (tree) => all(tree, n => n.type === 'div' && n.props?.className === 'dsb-pending')
    .flatMap(node => all(node, child => child.type === 'div' && child.props?.className === 'bt-ubody'))
    .map(node => extractText(node))

  const team = makeTeam()
  let inst = mount({ sessionId: 'r1', team })
  try {
    await tick()
    let tree = inst.render()
    textarea(tree).props.onChange({ target: { value: '测试消息不用管。' } })
    tree = inst.render()
    textarea(tree).props.onKeyDown({ key: 'Enter', preventDefault() {} })
    await tick()
    tree = inst.render()
    assert.deepEqual(pendingTexts(tree), ['测试消息不用管。'], 'optimistic bubble renders immediately on send')
    assert.equal(sendCalls.length, 1)
    assert.equal(sendCalls[0].opts.fresh, true, 'brand-new first attempt must send fresh:true')
    const firstReqId = sendCalls[0].opts.requestId

    // Switch away to Chief (full unmount + remount just like app.js `key: chatKey`).
    inst.unmount()
    inst = mount({ sessionId: 'chief', team })
    await tick()
    tree = inst.render()
    assert.deepEqual(pendingTexts(tree), [], 'switched-to chat must not leak another chat pending bubble')

    // Switch back to r1 while POST /send is STILL in flight: the pending bubble must still be visible!
    inst.unmount()
    inst = mount({ sessionId: 'r1', team })
    await tick()
    tree = inst.render()
    assert.deepEqual(pendingTexts(tree), ['测试消息不用管。'], 'switching back while still in flight must preserve Sending… bubble')

    // Once host delivers the message in room-chat (matching requestId) and send resolves, it hands off cleanly.
    serverRoomItems = [
      ...serverRoomItems,
      { id: '2', kind: 'user', text: '测试消息不用管。', requestId: firstReqId, durable: true, time: 2000 },
    ]
    for (const fn of feedListeners) fn('room', { roomId: 'r1' })
    settleSend(true)
    await tick()
    await tick()
    tree = inst.render()
    assert.deepEqual(pendingTexts(tree), [], 'matching room-chat item clears the preserved pending bubble')

    // Second send: fail while switched away -> pending bubble must be cleared and retry must NOT carry fresh:true.
    textarea(tree).props.onChange({ target: { value: '切换时失败的消息' } })
    tree = inst.render()
    textarea(tree).props.onKeyDown({ key: 'Enter', preventDefault() {} })
    await tick()
    tree = inst.render()
    assert.deepEqual(pendingTexts(tree), ['切换时失败的消息'])
    assert.equal(sendCalls[1].opts.fresh, true)

    inst.unmount()
    inst = mount({ sessionId: 'chief', team })
    await tick()
    rejectSend(Object.assign(new Error('network down'), { code: 'NETWORK', transport: true }))
    await tick()
    await tick()

    // Switch back to r1: no ghost Sending… bubble left behind after in-flight failure.
    inst.unmount()
    inst = mount({ sessionId: 'r1', team })
    await tick()
    tree = inst.render()
    assert.deepEqual(pendingTexts(tree), [], 'failed in-flight send while switched away must not leave a ghost pending bubble')
  } finally {
    inst.unmount()
    sandbox.__testCall = origCall
  }
})

test('room chat renders pendingInbox separately from paginated items so rolled-over empty parts never duplicate on commit', async () => {
  const feedListeners = new Set()
  const sharedFeed = {
    on(fn) {
      feedListeners.add(fn)
      return () => feedListeners.delete(fn)
    },
  }
  const roster = {
    ready: true,
    prefs: { enterToSend: true },
    bots: [{ id: 'chief', sessionId: 'chief', name: 'Chief', color: 'blue' }],
    byId: { chief: { id: 'chief', sessionId: 'chief', name: 'Chief', color: 'blue' } },
    rooms: [{ id: 'r-roll', sessionId: 'r-roll-p2', name: 'Rollover Group', members: ['chief'] }],
    roomsById: { 'r-roll': { id: 'r-roll', sessionId: 'r-roll-p2', name: 'Rollover Group', members: ['chief'] } },
    questions: {},
  }
  let pageResponse = {
    roomId: 'r-roll',
    // Part 2 is empty -> host backfilled Part 1 in `items`, and put Part 2's queued user message in `pendingInbox`.
    items: [{ id: '1', sessionId: 'r-roll-p1', kind: 'user', text: 'Set up the project.', time: 1000 }],
    pendingInbox: [{ id: 'inbox:m2', sessionId: 'r-roll-p2', kind: 'user', text: 'Run tests.', requestId: 'req-roll-2', live: true, time: 2000 }],
    cursor: null,
    tip: { boot: 'b', sessionId: 'r-roll-p2', part: 1, seq: -1, roomSeq: 1, ledgerGen: 0, openCounts: {}, pendingInboxSig: 'inbox:m2:req-roll-2' },
  }
  const origCall = sandbox.__testCall
  sandbox.__testCall = async (endpoint) => {
    if (endpoint === 'room-chat') return pageResponse
    return {}
  }
  const team = {
    actions: {
      noteSent: () => () => {},
      send: async () => true,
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
      useSessions: s => s({ ids: ['r-roll'], byId: { 'r-roll': { id: 'r-roll' } } }),
    },
    chat: sharedFeed,
  }
  const renderedRoomTexts = (tree) => {
    const rows = all(tree, n => n.type === 'chat-rows')[0]
    return Array.from(rows?.props?.items ?? [], item => item.text)
  }
  const inst = mount({ sessionId: 'r-roll', team })
  try {
    inst.render()
    await tick()
    await tick()
    let tree = inst.render()
    assert.deepEqual(renderedRoomTexts(tree), ['Set up the project.', 'Run tests.'])

    // Part 2 commits 'Run tests.' with bare cursor `{ part: 0 }` and clears `pendingInbox`.
    pageResponse = {
      roomId: 'r-roll',
      items: [{ id: '1', sessionId: 'r-roll-p2', kind: 'user', text: 'Run tests.', requestId: 'req-roll-2', durable: true, time: 2000 }],
      pendingInbox: [],
      cursor: { part: 0 },
      tip: { boot: 'b', sessionId: 'r-roll-p2', part: 1, seq: 1, roomSeq: 1, ledgerGen: 0, openCounts: {} },
    }
    for (const fn of feedListeners) fn('room', { roomId: 'r-roll' })
    await tick()
    await tick()
    tree = inst.render()
    assert.deepEqual(
      renderedRoomTexts(tree),
      ['Set up the project.', 'Run tests.'],
      'committing first message on rolled-over part must not leave a duplicate queued inbox copy',
    )
  } finally {
    inst.unmount()
    sandbox.__testCall = origCall
  }
})
